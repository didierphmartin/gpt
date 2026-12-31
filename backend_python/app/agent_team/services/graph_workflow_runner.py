"""Port of backend/src/AgentTeam/Services/GraphWorkflowRunner.php (3362 lines).

Executes workflows defined as a graph (nodes + edges) from the visual editor.
Traverses from Start node through agent nodes to Output node.

Task 5a scope: the sequential-run spine — `run()`, node traversal/routing,
agent-node execution (single-agent, non-parallel path), output-node
aggregation, merge strategies, execution/trace persistence, and the
conversation_contexts archive. PHP `private`/`protected` methods -> `_name`
(matches the established convention, e.g. `workflow_runner.py`,
`execution_trace_store.py`'s `_pricing`/`_verdict`/`_query`).

Task 5b scope (this pass): true parallel fan-out (`executeAgentsInParallel`
and its whole family: `finalizeParallelNode`, `getParallelExecutor`,
`isClientSideToolName`, `emitClientToolCallInParallel`,
`awaitClientToolResultInParallel`, `executeToolForParallel`,
`buildToolsForParallelAgent`, the deprecated curl_multi twin
`executeAgentsInParallelNoTools` and its `buildAgentLLMRequest`/
`parseAgentLLMResponse` collaborators), and the document-reading leaves
(`getDocumentImages`, `readDocumentContent`, `readFileRaw`, `extractPdfText`,
`basicPdfTextExtract`, `isImageFile`, `getDocumentStorageAdapter`,
`getUserStorageProvider`, `getDocumentLocalPath`).

**Parallel-round ordering/interleaving rule** (PHP 1811-2157,
`executeAgentsInParallel`): agents are initialized into `agentStates` (dict,
insertion-ordered by `agentNodes`); each round calls
`getParallelExecutor().runConcurrentRound(pendingAgents)`
(`ParallelAgentExecutor.dispatchChunk` — real `ThreadPoolExecutor` fan-out,
chunked to `maxConcurrency`), whose contract (see
`parallel_agent_executor.py`'s module docstring) returns results keyed in the
**chunk's original submission order**, not completion order — every request
in a chunk genuinely races (proven via overlapping-interval MockTransport
tests), but the caller-visible dict order is deterministic. Within one round,
`executeAgentsInParallel` then iterates `responses` in that same order:
non-tool-call agents are finalized immediately (`finalizeParallelNode` — one
`node_complete`/`node_trace` event pair per agent, emitted as soon as that
agent's turn in the response dict is processed, NOT batched at the end of
the round); tool-call agents append an assistant+pending-tool message and,
for CLIENT-side tools (`run_skill_script`/`discover_skill`/`Task`), EMIT the
`client_tool_call` event immediately but defer the blocking
`SkillToolBridge.awaitResult()` wait to a second pass (`pendingClientAwaits`)
run only after every agent in the round has had its response processed — so
every skill in a round is dispatched to the browser before any is awaited,
letting the browser's own worker pool run them concurrently (`~max(skill)`
wall time, not `sum(skill)`). Any agent still incomplete after `maxRounds`
(10) is force-finalized as a failure in a final sweep, in `agentStates`
insertion order. `finalizeParallelNode` is idempotent per node id
(`self.parallelEmitted`) so the round loop's immediate finalize and the
end-of-function sweep never double-emit for the same agent.

`runAgentWithClientToolBridge` (PHP 1231-1373) and `buildDocumentsContext`
(PHP 2828-2860) were ported for real in Task 5a (not stubs) — see that task's
report for the justification (both are called unconditionally from
Task-5a-scoped code with no unshipped collaborator to stub out).

`AgentRunner` (Task 2) does not exist yet in this port; accepted via
constructor injection typed loosely (`Any`), exactly like `workflow_runner.py`
already does — its `createParallelExecutor(False)` and `getToolsManager()`
surfaces are called lazily inside the methods below, never imported.
`ParallelAgentExecutor` (Task 3, already on disk) is likewise never
constructed directly here — only via `agentRunner.createParallelExecutor()` —
matching PHP's own `getParallelExecutor()`.
"""
from __future__ import annotations

from app.services import output_schema
import base64
import io
import json
import os
import re
import secrets
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import httpx

from app.agent_team.models.agent import Agent
from app.agent_team.models.workflow import Workflow
from app.agent_team.services.code_node_emit import CodeNodeEmit
from app.agent_team.services.code_node_executor import CodeNodeExecutor
from app.agent_team.services.code_node_step import CodeNodeStep
from app.agent_team.services.dispatch_routing import DispatchRouting
from app.agent_team.services.jev_router import JevRouter
from app.agent_team.services.playbook_node_runner import PlaybookNodeRunner
from app.agent_team.services.playbook_outcome import PlaybookOutcome
from app.agent_team.services.playbook_source import PlaybookSource
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.agent_team.services.execution_trace_store import ExecutionTraceStore
from app.agent_team.services.model_check import ModelCheck
from app.agent_team.services.prompt_template_processor import PromptTemplateProcessor
from app.agent_team.services.session_search_service import SessionSearchService
from app.agent_team.services.skill_tool_bridge import SkillToolBridge
from app.agent_team.services.workflow_output_storage import WorkflowOutputStorage
from app.agent_team.services.workflow_run_log import WorkflowRunLog
from app.agent_team.services.workflow_schema_repository import WorkflowSchemaRepository
from app.config import PHP_BACKEND
from app.exceptions import PricingUnavailableException
from app.providers._http import SHARED_SSL_CONTEXT, headers_list_to_dict as _headers_list_to_dict
from app.services.api_key_crypto import ApiKeyCrypto
from app.services.copilot_access import CopilotAccess
from app.services.decision_key_resolver import DecisionKeyResolver
from app.services.decision_routers import DecisionRouters
from app.services.decision_usage import DecisionUsage
from app.services.pricing_resolver import PricingResolver
from app.services.usage_logger import UsageLogger
from app.support.logger import error_log
from app.support.phpcompat import (
    PHP_TRIM_CHARS,
    is_numeric,
    is_php_array,
    mb_substr,
    php_array,
    php_bool,
    php_coalesce as _coalesce,
    php_date,
    php_empty,
    php_floatval,
    php_intval,
    php_strval,
    php_trim,
)
from app.support.phpjson import dumps, dumps_pretty, php_json_decode, php_json_encode

# Mirrors ClientSideToolsTrait::getClientSideToolNames() (PHP 2173-2176).
_CLIENT_SIDE_TOOL_NAMES = ('run_skill_script', 'discover_skill', 'Task')

# D4 (Phase 5 final-review wave): module-level seam for the Start-node
# "active glow" delay below (PHP `usleep(300000)`, GraphWorkflowRunner.php:
# 328) -- tests monkeypatch this attribute (`graph_workflow_runner._sleep`)
# to a no-op so `run()` doesn't actually block for 300ms on every test;
# production leaves it as the real `time.sleep`, unchanged behaviour.
_sleep = time.sleep

# PCRE's \R: any line break (preg_split('/\R/', ...)).
_PHP_LINE_BREAK = re.compile(r'\r\n|[\n\x0b\x0c\r\x85\u2028\u2029]')

# basicPdfTextExtract's regex scan (PHP 3034-3060), on raw PDF bytes.
_PDF_STREAM_RE = re.compile(rb'stream\s*(.*?)\s*endstream', re.S)
_PDF_TEXT_PAREN_RE = re.compile(rb'\((.*?)\)')
# A '.' or '..' path segment (either slash), refused in document paths
_DOT_SEGMENT = re.compile(r'(^|[/\\])\.\.?([/\\]|$)')


def _pc(providerConfig, key: str):
    """`$providerConfig['key'] ?? null` where $providerConfig may itself be
    null (PHP array-offset-on-null is a warning, not a crash, and `??`
    resolves it to null) -- guards every `getProviderConfig(...)[...]` read
    in `buildAgentLLMRequest`."""
    return providerConfig.get(key) if isinstance(providerConfig, dict) else None




def _listOf(v) -> list:
    """`is_array($v) ? array_values($v) : []`: an envelope's file list."""
    if isinstance(v, list):
        return list(v)
    return list(v.values()) if isinstance(v, dict) else []


def _json_encode_unescaped_unicode(value) -> str:
    """`json_encode($v, JSON_UNESCAPED_UNICODE)`: compact, literal non-ASCII,
    '/' still escaped. Matches GraphWorkflowRunner.php:3204
    (archiveRunToConversationContexts) exactly -- a flag combination
    app/support/phpjson.py's dumps()/dumps_pretty() don't cover on their own,
    kept local here to avoid touching phpjson.py under the Task 5a staging
    restriction (only graph_workflow_runner.py + its test file are staged)."""
    return json.dumps(value, ensure_ascii=False, separators=(',', ':')).replace('/', '\\/')


class NodeLogFormat:
    """Pure formatters for per-node processing-log lines (the node_log event's
    `message`). Ported inline from
    backend/src/AgentTeam/Services/NodeLogFormat.php (58 lines) -- kept in
    this module rather than a separate node_log_format.py, per the Task 5a
    staging restriction (only graph_workflow_runner.py and its test file are
    staged this task). Its oracle, NodeLogFormatTest.php, is ported
    one-to-one in tests/unit/test_graph_workflow_runner_core.py.
    """

    @staticmethod
    def callingProvider(provider: str, model: str | None) -> str:
        return f"calling {provider} ({model})" if model is not None and model != '' else f"calling {provider}"

    @staticmethod
    def modelRequestedTool(tool: str) -> str:
        return f"model requested {tool}"

    @staticmethod
    def modelRespondedText() -> str:
        return 'model responded with text'

    @staticmethod
    def runningSkill(dir_: str) -> str:
        return f"running skill {dir_}"

    @staticmethod
    def skillFinished(exitCode: int | None, byteCount: int | None) -> str:
        exit_ = 'unknown' if exitCode is None else str(exitCode)
        return f"skill finished (exit {exit_}, {php_intval(byteCount)} bytes)"

    @staticmethod
    def skillTimedOut(seconds: int) -> str:
        return f"skill timed out after {seconds}s"

    @staticmethod
    def completed(tokens: int, costUsd: float | None, billing: str | None = None) -> str:
        """billing 'copilot_plan': the GitHub Copilot plan paid the call, no price is shown."""
        if costUsd is None and billing == 'copilot_plan':
            return f"completed ({tokens} tok, Copilot plan)"
        if costUsd is not None:
            return f"completed ({tokens} tok, ${costUsd:.4f})"
        return f"completed ({tokens} tok)"

    @staticmethod
    def httpError(httpCode: int, message: str) -> str:
        return f"HTTP {httpCode} — {message}"


class GraphWorkflowRunner:
    # Document nodes read only under this storage folder
    ROOT_FOLDER = 'synergyaichatroot'

    def __init__(self, db, agentRepository, agentRunner: Any, graphRepository, config: dict | None = None,
                 playbookRunnerFactory=None):
        """playbookRunnerFactory: fn() -> PlaybookNodeRunner (tests build one with fakes)."""
        self.playbookRunnerFactory = playbookRunnerFactory
        self.db = db
        self.traceStore = ExecutionTraceStore(db)
        self.agentRepository = agentRepository
        self.agentRunner = agentRunner
        # The run user's /providers list (ProviderController.providers), None when unreadable; unset: no check.
        self.providerList = None
        self.graphRepository = graphRepository
        self.config = config if config is not None else {}
        self.outputStorage = WorkflowOutputStorage(db, self.config)
        self.schemaRepository = WorkflowSchemaRepository(db)
        self.runLog = WorkflowRunLog(WorkflowRunLog.defaultDir(self.config))
        # Task 5b: ParallelAgentExecutor, lazily constructed by
        # _getParallelExecutor() (a literal stub in this task).
        self.parallelExecutor = None

        self.nodeOutputs: dict = {}
        # node id => the node ids on the exit it took (code / playbook nodes): its other links carry nothing.
        self.routedTo: dict = {}
        # Nodes indexed by id for the current run (DispatchRouting needs target names).
        self.graphNodes: dict = {}
        self.workflowName: str = ''
        self.executionId: int | None = None
        self.streamContext = None
        self.currentUserId: int | None = None

        # Inline `client_skills` map shipped by the browser at run start so
        # folder-backed (local-FS) skills can be resolved server-side.
        self.clientSkills: dict = {}
        # Inline `inline_documents` map shipped by the browser at run start.
        self.inlineDocuments: dict = {}
        # Scratch-file metadata for bound-skill workflows, indexed by doc_id.
        self.scratchFilesByDocId: dict = {}

        self.totalInputTokens: int = 0
        self.totalOutputTokens: int = 0
        # provider => [priceIn, priceOut] per 1M tokens
        self.pricingCache: dict = {}
        self.runId: str = ''
        self.currentWorkflowId: int | None = None
        # skill round-trip result (output/script/argv) keyed by node id
        self.skillResultByNode: dict = {}
        # parallel nodes already finalized/emitted this run
        self.parallelEmitted: dict = {}

        self.templateProcessor: PromptTemplateProcessor | None = None
        self.workflowContext: dict = {}

    def setProviderList(self, providerList) -> 'GraphWorkflowRunner':
        """Check the models before a run (spec 2026-12-15-model-preflight-design): providerList(userId) gives the
        providers the run user has, None when they cannot be read. Without one, nothing is checked."""
        self.providerList = providerList
        return self

    @staticmethod
    def providerListFor(db, config: dict):
        """The production list for setProviderList: what GET /providers gives the run user
        (ProviderController.providers), None when it cannot be read (the run is then not checked, as in the browser)."""
        def providers(userId: int):
            try:
                from app.controllers.provider_controller import ProviderController
                return ProviderController(db, config).providers(userId)
            except Exception as e:  # noqa: BLE001
                error_log('[GraphWorkflowRunner] model check skipped, providers unreadable: ' + str(e))
                return None
        return providers

    def _modelCheckAgents(self, nodes: dict) -> list:
        """The run's agents as ModelCheck reads them, resolved as _executeAgentNode resolves them: a linked agent
        (agent_id) by its own record, an inline one by its node. A node that cannot run (blank, agent gone) is left to
        the run's own error. A node of a used workflow is named by its path: "W › b1"."""
        out = []
        for node in nodes.values():
            if (node.get('node_type') or '') != 'agent':
                continue
            config = node.get('config') if isinstance(node.get('config'), dict) else {}
            agentId = node.get('agent_id')
            if not php_empty(agentId):
                agent = self.agentRepository.findById(agentId)
                if not agent:
                    continue
                name = php_strval(_coalesce(config.get('agent_name'), agent.getName()))
                settings = agent.getSettings()
                settings = settings if isinstance(settings, dict) else {}
                a = {'provider': php_strval(agent.getProvider()), 'model': agent.getModel(),
                     'agent_type': agent.getAgentType(), 'routing_mode': settings.get('routing_mode')}
            elif (not php_empty(config.get('agent_name')) or not php_empty(config.get('instructions'))
                  or not php_empty(config.get('skill')) or not php_empty(config.get('skill_content'))):
                name = php_strval(_coalesce(config.get('agent_name'), config.get('name'), 'Inline Agent'))
                settings = config.get('settings') if isinstance(config.get('settings'), dict) else {}
                a = {'provider': php_strval(_coalesce(config.get('agent_provider'), config.get('provider'), 'openai')),
                     'model': config.get('model'), 'agent_type': _coalesce(config.get('agent_type'), 'worker'),
                     'routing_mode': settings.get('routing_mode')}
            else:
                continue
            path = config.get('path') if isinstance(config.get('path'), list) else []
            out.append({'name': ' › '.join([php_strval(x) for x in path] + [name]), **a})
        return out

    def setAttended(self, attended: bool) -> 'GraphWorkflowRunner':
        """Someone watches this run at the editor (its run-stream): a twin's documentation step then asks them through the
        client-tool bridge. Off by default: a scheduled, API or robot run stops at such a step. A copy of the config,
        as PHP's array: the caller's dict is not changed."""
        self.config = {**self.config, 'attended': attended}
        return self

    def setStreamContext(self, context) -> 'GraphWorkflowRunner':
        self.streamContext = context
        return self

    # ─── Template processing ────────────────────────────────────────────────

    def _initTemplateProcessor(self, workflow: Workflow, userId: int, userPrompt: str) -> None:
        self.templateProcessor = PromptTemplateProcessor()

        userInfo = self._getUserInfo(userId)

        self.workflowContext = {
            'user_id': userId,
            'username': _coalesce(userInfo.get('name'), userInfo.get('username'), 'User'),
            'user_email': userInfo.get('email') if userInfo.get('email') is not None else '',
            'user_locale': userInfo.get('locale') if userInfo.get('locale') is not None else 'en-US',

            'workflow_id': workflow.getId(),
            'workflow_name': workflow.getName(),
            'user_prompt': userPrompt,

            'app_name': _coalesce(self.config.get('app_name'), 'AI Assistant'),
            'app_version': _coalesce(self.config.get('app_version'), '1.0'),

            'custom_vars': [],
        }

        self.templateProcessor.setContext(self.workflowContext)

        if not php_empty(self.config.get('timezone')):
            self.templateProcessor.setTimezone(self.config['timezone'])

    def _processPromptTemplate(self, prompt: str, additionalContext: dict | None = None) -> str:
        if not self.templateProcessor:
            return prompt
        if not php_empty(additionalContext):
            self.templateProcessor.setContext(additionalContext)
        return self.templateProcessor.process(prompt)

    def _getUserInfo(self, userId: int) -> dict:
        try:
            row = self.db.fetch_one("SELECT id, username, email, name FROM users WHERE id = ?", [userId])
            return row if row else {}
        except Exception:  # noqa: BLE001 -- mirrors PHP catch (\Exception $e)
            return {}

    # ─── Events ──────────────────────────────────────────────────────────────

    def _emitNodeEvent(self, type_: str, node: dict, extra: dict | None = None) -> None:
        data = {
            'type': type_,
            'node_id': node.get('id'),
            'node_type': node.get('node_type'),
            'drawflow_id': node.get('drawflow_node_id'),
            'agent_id': node.get('agent_id'),
            'agent_name': extra.get('agent_name') if extra else None,
            'timestamp': time.time(),
        }
        # A node copied from a workflow used as a step: the Workflow node it shows on, and the way there.
        ncfg = node.get('config') if isinstance(node.get('config'), dict) else {}
        if ncfg.get('host_id') is not None:
            data['host_id'] = php_intval(ncfg['host_id'])
            data['path'] = _coalesce(ncfg.get('path'), [])
            # Its entry and exit: when the Workflow node starts and ends on A's canvas (WorkflowNode.liveEvents).
            if ncfg.get('role') is not None:
                data['role'] = php_strval(ncfg['role'])

        if extra:
            data.update(extra)

        # Persist first so the event survives even with no SSE / a dead run.
        if self.runId != '':
            self.runLog.append(self.runId, data)

        if self.streamContext:
            self.streamContext.emit(data)

    def _nodeLog(self, node: dict, level: str, phase: str, message: str, data: dict | None = None) -> None:
        """Narrate one per-node processing milestone: write it to the server
        log AND emit a structured node_log event. Never throws into the run path."""
        error_log(f"[GraphWorkflowRunner] node {node.get('id', '?')} {phase}: {message}")
        self._emitNodeEvent('node_log', node, {
            'level': level,
            'phase': phase,
            'message': message,
            'data': data if data is not None else {},
        })

    def _emitWorkflowEvent(self, type_: str, workflow: Workflow, extra: dict | None = None) -> None:
        data = {
            'type': type_,
            'workflow_id': workflow.getId(),
            'workflow_name': workflow.getName(),
            'timestamp': time.time(),
        }

        if extra:
            data.update(extra)

        if self.runId != '':
            self.runLog.append(self.runId, data)

        if self.streamContext:
            self.streamContext.emit(data)

    # ─── run() ───────────────────────────────────────────────────────────────

    def run(
        self,
        workflow: Workflow,
        userId: int,
        inputVariables: dict | None = None,
        clientSkills: dict | None = None,
        inlineDocuments: dict | None = None,
        scratchFiles: list | None = None,
    ) -> dict:
        """Run a graph-based workflow (PHP 251-628)."""
        inputVariables = inputVariables if inputVariables is not None else {}
        clientSkills = clientSkills if clientSkills is not None else {}
        inlineDocuments = inlineDocuments if inlineDocuments is not None else {}
        scratchFiles = scratchFiles if scratchFiles is not None else []

        self.nodeOutputs = {}
        self.routedTo = {}
        # Phase 0: one run_id correlates all node traces of this workflow run.
        self.runId = secrets.token_hex(16)
        self.currentWorkflowId = workflow.getId() if hasattr(workflow, 'getId') else None
        self.skillResultByNode = {}
        self.parallelEmitted = {}
        self.currentUserId = userId
        self.clientSkills = clientSkills
        self.inlineDocuments = inlineDocuments
        # Index scratch files by doc_id so readDocumentContent can swap
        # them in for the inline body in O(1).
        self.scratchFilesByDocId = {}
        for sf in scratchFiles:
            if not isinstance(sf, dict):
                continue
            id_ = sf.get('doc_id')
            if isinstance(id_, str) and id_ != '':
                self.scratchFilesByDocId[id_] = sf
        self.totalInputTokens = 0
        self.totalOutputTokens = 0
        startTime = time.time()

        userPrompt = _coalesce(inputVariables.get('prompt'), inputVariables.get('input'), '')

        self._initTemplateProcessor(workflow, userId, userPrompt)

        self.executionId = self._createExecution(workflow, userId, inputVariables)

        try:
            startNode = self.graphRepository.findStartNode(workflow.getId())
            if not startNode:
                raise RuntimeError('Workflow has no Start node')

            startCfg = startNode.get('config')
            startCfg = startCfg if isinstance(startCfg, dict) else {}
            runtimeMode = _coalesce(startCfg.get('runtime_mode'), 'batch')
            if runtimeMode == 'realtime':
                raise RuntimeError(
                    'This workflow is configured for realtime audio. Use the browser-based realtime runner instead.'
                )

            startOutput = userPrompt
            startDocumentsContext = self._buildDocumentsContext(startNode)
            if not php_empty(startDocumentsContext):
                startOutput = startDocumentsContext + "\n\n---\n\n" + userPrompt
                error_log("[GraphWorkflowRunner] Start node has attached documents, prepending to output")

            self.nodeOutputs[startNode['id']] = {
                'type': 'start',
                'output': startOutput,
                'documents': _coalesce(startCfg.get('documents'), []),
            }

            # Get all nodes and edges for traversal -- only what Start reaches: an
            # unconnected canvas node is not part of the workflow, and as a parent of
            # a reached node it would hold that node's merge wait forever.
            graph = GraphWorkflowRunner.configuredTemplatesAsAgents(
                WorkflowGraphAnalyzer.reachableGraph(self.graphRepository.getGraph(workflow.getId())))
            nodes = self._indexNodesById(graph['nodes'])
            self.graphNodes = nodes
            self.workflowName = php_strval(workflow.getName())
            edges = graph['edges']

            # Models checked before a run: a model or provider the run user can't reach refuses the run, naming each.
            if self.providerList is not None:
                refusal = ModelCheck.refusal(ModelCheck.problems(self._modelCheckAgents(nodes), self.providerList(userId)))
                if refusal != '':
                    raise RuntimeError(refusal)

            self._emitWorkflowEvent('workflow_start', workflow, {
                'run_id': self.runId,
                'execution_id': self.executionId,
                'total_nodes': len(nodes),
            })
            # The live overlay follows this workflow's latest run (LiveFeed).
            self.runLog.markCurrent(php_intval(workflow.getId()), self.runId)

            self._emitNodeEvent('node_start', startNode, {'input': userPrompt})
            _sleep(0.3)  # 300ms delay so the active glow is visible before completion
            self._emitNodeEvent('node_complete', startNode, {'success': True})

            executedNodes = [startNode['id']]
            queue = self._getNextNodeIds(startNode['id'], edges)
            finalOutput = None
            outputsReached: dict = {}   # Output node id => its answer
            runFailure = None
            thrownMessage = None  # the raw message of the first node that threw (callers read 'error')

            error_log("[GraphWorkflowRunner] Starting traversal with queue: " + php_json_encode(queue))

            # Check for parallel execution right after Start node
            startParallelAgents = self._findAgentNodesInList(queue, nodes, edges, executedNodes)
            if len(startParallelAgents) > 1:
                error_log(
                    f"[GraphWorkflowRunner] Detected {len(startParallelAgents)} parallel agents "
                    "from Start node (implicit parallelism)"
                )

                parallelResults = self._executeAgentsInParallel(
                    startParallelAgents, userId, userPrompt, edges, executedNodes
                )

                # Start's other children (code, playbook, a Workflow node's entry, a dispatcher) still run, as after
                # any other node -- dropped, a node merging them waited forever.
                startChildren = queue
                queue = []
                error_log(f"[GraphWorkflowRunner] Storing {len(parallelResults)} parallel results")
                for nodeId, result in parallelResults.items():
                    agentName = _coalesce(result.get('agent_name'), 'Unknown')
                    outputLen = len(_coalesce(result.get('output'), ''))
                    error_log(
                        f"[GraphWorkflowRunner] Storing output for node {nodeId} ({agentName}), "
                        f"output length: {outputLen}"
                    )

                    self.nodeOutputs[nodeId] = result = self._answeredBy(result)
                    executedNodes.append(nodeId)
                    f = self._failureOf(nodes.get(nodeId, {'node_type': 'agent'}), result)
                    if f is not None:
                        runFailure = runFailure if runFailure is not None else f
                        self._skipAfterFailure(php_intval(nodeId), edges, executedNodes)
                        continue

                    agentNextIds = self._getNextNodeIds(nodeId, edges)
                    error_log(f"[GraphWorkflowRunner] Node {nodeId} next nodes: " + php_json_encode(agentNextIds))
                    for nextId in agentNextIds:
                        if nextId not in queue and nextId not in executedNodes:
                            queue.append(nextId)

                for id_ in startChildren:
                    if id_ not in executedNodes and id_ not in queue:
                        queue.append(id_)

                self._ensureDbConnection()

                error_log(
                    "[GraphWorkflowRunner] Start parallel execution complete, queue now: "
                    + php_json_encode(queue)
                )

            while queue:
                currentNodeId = queue.pop(0)
                error_log(f"[GraphWorkflowRunner] Processing node ID: {currentNodeId}")

                if currentNodeId in executedNodes:
                    error_log(f"[GraphWorkflowRunner] Node {currentNodeId} already executed, skipping")
                    continue

                node = nodes.get(currentNodeId)
                if not node:
                    error_log(f"[GraphWorkflowRunner] Node {currentNodeId} not found in nodes array")
                    continue

                error_log(f"[GraphWorkflowRunner] Node {currentNodeId} type: {node.get('node_type')}")

                # Check if all incoming nodes are executed (for merge nodes)
                if not self._canExecuteNode(currentNodeId, edges, executedNodes):
                    queue.append(currentNodeId)
                    error_log(f"[GraphWorkflowRunner] Node {currentNodeId} not ready, re-queued")
                    continue

                # Build input context for agent nodes before emitting node_start
                nodeInput = None
                if node.get('node_type') == 'agent':
                    cfg = node.get('config')
                    cfg = cfg if isinstance(cfg, dict) else {}
                    mergeStrategy = _coalesce(cfg.get('merge_strategy'), 'labeled')
                    context = self._buildContextForNode(node['id'], edges, executedNodes, mergeStrategy)
                    nodeInput = (f"Do your job on the following input:\n\n{context}" if not php_empty(context)
                                 else self._promptFor(node, userPrompt))
                elif node.get('node_type') in ('code', 'playbook', 'output', 'passthrough', 'twin-pause'):
                    # what the node receives: its parents' output, as its run reads it (the form's Input tab)
                    parents = CodeNodeStep.parents(php_intval(node.get('id')), edges, self.graphNodes, self.nodeOutputs)
                    nodeInput = '\n\n'.join(str(p['text']) for p in parents) if parents else self._promptFor(node, userPrompt)

                self._emitNodeEvent('node_start', node, {'input': nodeInput})

                error_log(f"[GraphWorkflowRunner] Executing node {currentNodeId}...")
                try:
                    output = self._executeNode(node, userId, userPrompt, edges, executedNodes)
                except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Throwable $e)
                    # A node that throws is a failed node: the run names it and skips what follows.
                    error_log(f"[GraphWorkflowRunner] Node {currentNodeId} threw: {e}")
                    thrownMessage = thrownMessage if thrownMessage is not None else str(e)
                    ncfg = node.get('config') if isinstance(node.get('config'), dict) else {}
                    output = {'type': node.get('node_type'), 'output': f'Error: {e}', 'success': False,
                              'agent_name': _coalesce(ncfg.get('agent_name'), ncfg.get('name'))}
                error_log(
                    f"[GraphWorkflowRunner] Node {currentNodeId} executed, output type: "
                    + _coalesce(output.get('type'), 'unknown')
                )

                # Ensure DB connection is alive after potentially long LLM call
                self._ensureDbConnection()

                self.nodeOutputs[currentNodeId] = output = self._answeredBy(output)
                executedNodes.append(currentNodeId)

                usage = output.get('usage')
                usage = usage if isinstance(usage, dict) else {}
                inputTokens = _coalesce(usage.get('input_tokens'), usage.get('prompt_tokens'), 0)
                outputTokens = _coalesce(usage.get('output_tokens'), usage.get('completion_tokens'), 0)
                if node.get('node_type') == 'agent':
                    self.totalInputTokens += inputTokens
                    self.totalOutputTokens += outputTokens

                # Derive node success from the executed output.
                nodeSuccess = bool(output['success']) if 'success' in output else (output.get('type') != 'error')

                self._emitNodeEvent('node_complete', node, {
                    'agent_name': output.get('agent_name'),
                    'server_name': output.get('server_name'),
                    'success': nodeSuccess,
                    'output': output.get('output'),
                    'input_tokens': inputTokens,
                    'output_tokens': outputTokens,
                    'cost_usd': self._computeNodeCost(output.get('provider'), inputTokens, outputTokens),
                    # A dispatcher's choice, so a viewer of the run log (the live overlay) can fade the other links.
                    'route': output.get('route'),
                    **self._billing(),
                })

                # Phase 0: record an execution trace for agent nodes.
                if output.get('type') == 'agent':
                    self._recordExecutionTrace(
                        node, output.get('provider'), output.get('model'),
                        nodeSuccess, output.get('output'), inputTokens, outputTokens,
                    )

                # A failed node (threw, success false, or a STOP: reply) stops what follows it: the run fails
                # and names this node, never a later node's confusing error.
                if node.get('node_type') != 'output':
                    failure = self._failureOf(node, output)
                    if failure is not None:
                        runFailure = runFailure if runFailure is not None else failure
                        self._skipAfterFailure(php_intval(currentNodeId), edges, executedNodes)
                        continue

                # If output node, capture final output
                if node.get('node_type') == 'output':
                    # The answer is the first Output, by id, that ran (the editor's and every compile target's rule).
                    outputsReached[int(currentNodeId)] = self._collectFinalOutput(currentNodeId, edges)
                    finalOutput = self.firstOutputThatRan(outputsReached)
                    error_log("[GraphWorkflowRunner] Output node reached, final output collected")
                    continue  # Don't queue nodes after output

                # Code node: continue on the exit it took; the other exits' branches are skipped.
                codeRoute = output.get('code_route')
                if codeRoute is not None:
                    for skipId in DispatchRouting.skipSet(codeRoute['skip'], edges, php_intval(currentNodeId)):
                        if skipId not in executedNodes:
                            executedNodes.append(skipId)
                    self.routedTo[php_intval(currentNodeId)] = [php_intval(c) for c in codeRoute['chosen']]
                    for nextId in codeRoute['chosen']:
                        if nextId not in queue and nextId not in executedNodes:
                            queue.append(nextId)
                    self.nodeOutputs[currentNodeId].pop('code_route', None)
                    continue

                # Dispatcher routing: one chosen branch, siblings skipped.
                if self._applyRoute(currentNodeId, output, edges, queue, executedNodes):
                    continue

                # A decision model that could not classify the request: no branch runs, and the
                # "Not classified" message is the answer. (A failed dispatcher was handled above.)
                if self._haltUnrouted(currentNodeId, output, edges, executedNodes):
                    finalOutput = output.get('output')
                    continue

                # Check for parallel execution opportunity
                nextNodeIds = self._getNextNodeIds(currentNodeId, edges)
                parallelAgents = self._findAgentNodesInList(nextNodeIds, nodes, edges, executedNodes)

                if len(parallelAgents) > 1:
                    error_log(
                        f"[GraphWorkflowRunner] Detected {len(parallelAgents)} parallel agents "
                        f"from node {currentNodeId} (implicit parallelism)"
                    )

                    parallelResults = self._executeAgentsInParallel(
                        parallelAgents, userId, userPrompt, edges, executedNodes
                    )

                    for nodeId, result in parallelResults.items():
                        self.nodeOutputs[nodeId] = result = self._answeredBy(result)
                        executedNodes.append(nodeId)
                        f = self._failureOf(nodes.get(nodeId, {'node_type': 'agent'}), result)
                        if f is not None:
                            runFailure = runFailure if runFailure is not None else f
                            self._skipAfterFailure(php_intval(nodeId), edges, executedNodes)
                            continue

                        agentNextIds = self._getNextNodeIds(nodeId, edges)
                        for nextId in agentNextIds:
                            if nextId not in queue and nextId not in executedNodes:
                                queue.append(nextId)

                    # Queue the next nodes that were not part of the round (non-agents, dispatchers)
                    for nextId in nextNodeIds:
                        if nodes.get(nextId) and nextId not in executedNodes and nextId not in queue:
                            queue.append(nextId)

                    self._ensureDbConnection()

                    error_log(
                        "[GraphWorkflowRunner] Parallel execution complete, queue now: " + php_json_encode(queue)
                    )
                    continue  # Skip normal queuing since we handled it

                # Queue next nodes (normal sequential flow)
                nextNodeIds = self._getNextNodeIds(currentNodeId, edges)
                error_log(f"[GraphWorkflowRunner] Next nodes for {currentNodeId}: " + php_json_encode(nextNodeIds))
                for nextId in nextNodeIds:
                    if nextId not in queue and nextId not in executedNodes:
                        queue.append(nextId)
                error_log("[GraphWorkflowRunner] Queue now: " + php_json_encode(queue))

            error_log(f"[GraphWorkflowRunner] Traversal complete, executed {len(executedNodes)} nodes")

            responseTime = (time.time() - startTime) * 1000
            if runFailure is None:
                runFailure = self._unreachedExit(nodes, executedNodes)

            # A failed node ends the run as an error: the result names the node and its error line.
            if runFailure is not None:
                message = thrownMessage if thrownMessage is not None else runFailure
                self._emitWorkflowEvent('workflow_error', workflow, {
                    'execution_id': self.executionId,
                    'error': message,
                })
                self._failExecution(self.executionId, message)
                return {
                    'success': False,
                    'error': message,
                    'output': runFailure,
                    'execution_id': self.executionId,
                    'workflow': {'id': workflow.getId(), 'name': workflow.getName()},
                    'partial_outputs': self.nodeOutputs,
                    'nodes_executed': len(executedNodes),
                }

            # A poll that found nothing (a code node ran, no work node did) leaves no trace:
            # no execution row, no run log. An error exit or a failed code node is never quiet.
            summary = CodeNodeStep.summarize(self.nodeOutputs, edges, nodes)
            if summary['quiet']:
                self._ensureDbConnection()
                self.db.execute('DELETE FROM agent_workflow_executions WHERE id = ?', [self.executionId])
                try:
                    os.unlink(self.runLog.pathFor(self.runId))
                except OSError:
                    pass
                # An attached browser still needs the end of the run; it is not persisted.
                if self.streamContext:
                    self.streamContext.emit({'type': 'workflow_complete', 'workflow_id': workflow.getId(),
                                             'workflow_name': workflow.getName(), 'timestamp': time.time(), 'success': True,
                                             'quiet': True, 'execution_id': None, 'output': None})
                return {'success': True, 'quiet': True, 'drain': False, 'execution_id': None,
                        'output': None, 'node_outputs': self.nodeOutputs, 'nodes_executed': len(executedNodes)}

            # Complete execution. A run in which a code node took its error exit keeps its row with the
            # error recorded, but is neither saved to output storage nor archived as a chat (it would be
            # one more chat per tick while a mailbox is down).
            errorExits = CodeNodeStep.errorExits(self.nodeOutputs, nodes)
            self._completeExecution(self.executionId, self.nodeOutputs, responseTime,
                                    '; '.join(errorExits) if errorExits else None)

            self._emitWorkflowEvent('workflow_complete', workflow, {
                'execution_id': self.executionId,
                'success': True,
                'nodes_executed': len(executedNodes),
                'response_time_ms': round(responseTime, 2),
                'output': finalOutput,
                'node_outputs': self.nodeOutputs,
                'total_input_tokens': self.totalInputTokens,
                'total_output_tokens': self.totalOutputTokens,
                'total_tokens': self.totalInputTokens + self.totalOutputTokens,
            })

            # Save output to storage if enabled
            storageSaveResult = None
            if errorExits == []:
                try:
                    storageSaveResult = self.outputStorage.saveOutput(
                        workflow.getId(),
                        userId,
                        {
                            'execution_id': self.executionId,
                            'workflow_id': workflow.getId(),
                            'workflow_name': workflow.getName(),
                            'timestamp': php_date('c'),
                            'response_time_ms': round(responseTime, 2),
                            'nodes_executed': len(executedNodes),
                            'output': finalOutput,
                            'node_outputs': self.nodeOutputs,
                            'input_variables': inputVariables,
                        },
                    )

                    if storageSaveResult.get('success'):
                        error_log(
                            "[GraphWorkflowRunner] Output saved to storage: "
                            + php_strval(_coalesce(storageSaveResult.get('path'), 'unknown'))
                        )
                except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Exception $e)
                    error_log(f"[GraphWorkflowRunner] Failed to save output to storage: {e}")

                # Archive the run into conversation_contexts so it shows up in
                # the chat sidebar and is searchable via session_search. This is
                # best-effort — a failure here never fails the workflow.
                try:
                    self._archiveRunToConversationContexts(
                        userId,
                        php_intval(workflow.getId()),
                        php_strval(workflow.getName()),
                        php_strval(userPrompt),
                        php_strval(_coalesce(finalOutput, '')),
                    )
                except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Throwable $e)
                    error_log(f"[GraphWorkflowRunner] Archive to conversation_contexts failed: {e}")

            return {
                'success': True,
                'quiet': False,
                'drain': summary['drain'],
                'execution_id': self.executionId,
                'workflow': {'id': workflow.getId(), 'name': workflow.getName()},
                'output': finalOutput,
                'node_outputs': self.nodeOutputs,
                'nodes_executed': len(executedNodes),
                'response_time_ms': round(responseTime, 2),
                'storage': storageSaveResult,
            }

        except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Exception $e)
            self._emitWorkflowEvent('workflow_error', workflow, {
                'execution_id': self.executionId,
                'error': str(e),
            })

            self._failExecution(self.executionId, str(e))

            return {
                'success': False,
                'error': str(e),
                'execution_id': self.executionId,
                'workflow': {'id': workflow.getId(), 'name': workflow.getName()},
                'partial_outputs': self.nodeOutputs,
            }

        finally:
            # Python-only addition (no PHP counterpart -- curl_multi opens no
            # persistent client, so PHP has nothing to release at the end of
            # a run). `_getParallelExecutor()` lazily builds and caches a
            # `ParallelAgentExecutor` that owns an httpx.Client for the
            # lifetime of this run; release its connection pool once
            # traversal is over rather than leaking it across runs in a
            # long-lived worker process. `close()` is idempotent and a no-op
            # when an httpx client was injected by the caller (see
            # ParallelAgentExecutor.close()'s docstring), and this method is
            # never called at all when no parallel round ever ran.
            if self.parallelExecutor is not None:
                self.parallelExecutor.close()

    @staticmethod
    def stopLine(text: str | None) -> str | None:
        """The STOP line of a reply: its last non-empty line, trimmed, when it starts with "STOP:". Same answer as
        the browser's NodeEnvelope.isStop."""
        if text is None:
            return None
        lines = _PHP_LINE_BREAK.split(text)
        for line in reversed(lines):
            line = php_trim(line)
            if line == '':
                continue
            return line if line.startswith('STOP:') else None
        return None

    def _failureOf(self, node: dict, output: dict) -> str | None:
        """"<name> failed: <error line>" when the node failed (success false, or an agent reply ending in a STOP:
        line); else None."""
        # A request a decision model could not classify ends normally (haltUnrouted); any other halt is a failure.
        if not php_empty(output.get('halt_branches')) and not php_empty(output.get('success')):
            return None
        failed = (not php_bool(output['success'])) if 'success' in output else (_coalesce(output.get('type'), '') == 'error')
        text = output.get('output') if isinstance(output.get('output'), str) else None
        stop = GraphWorkflowRunner.stopLine(text) if _coalesce(node.get('node_type'), '') == 'agent' else None
        if not failed and stop is None:
            return None
        line = stop
        if line is None:
            source = php_strval(text) if php_trim(php_strval(text)) != '' else php_strval(_coalesce(output.get('error'), ''))
            for l in _PHP_LINE_BREAK.split(source):
                if php_trim(l) != '':
                    line = php_trim(l)
                    break
            line = re.sub(r'^Error:\s*', '', php_strval(line))
        cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
        name = (php_trim(php_strval(_coalesce(cfg.get('name'), ''))) or php_trim(php_strval(_coalesce(cfg.get('agent_name'), '')))
                or php_trim(php_strval(_coalesce(output.get('agent_name'), ''))) or php_strval(_coalesce(node.get('node_type'), 'Node')))
        wf = php_strval(_coalesce(cfg.get('workflow_name'), ''))
        if wf != '':   # a node of a workflow used as a step
            return f'Workflow "{wf}" failed at "{name}"' + (f": {line}" if line != '' else '')
        return f"{name} failed: {line}" if line != '' else f"{name} failed"

    def _unreachedExit(self, nodes: dict, executedNodes: list) -> str | None:
        """'Workflow "<B>" ended at "<node>" without reaching its Output' for the first workflow used as a step whose
        entry ran but whose exit did not (a dispatcher inside it chose a branch that ends elsewhere); else None."""
        for id_, n in nodes.items():
            cfg = n.get('config') if isinstance(n.get('config'), dict) else {}
            if (_coalesce(n.get('node_type'), '') != 'passthrough' or _coalesce(cfg.get('role'), '') != 'exit'
                    or php_intval(id_) in self.nodeOutputs):
                continue
            entry = php_intval(_coalesce(cfg.get('entry_id'), 0))
            if entry not in self.nodeOutputs:
                continue
            last = php_strval(_coalesce(cfg.get('name'), 'Workflow'))
            for ran in reversed(executedNodes):
                rn = nodes.get(ran)
                rc = rn.get('config') if isinstance(rn, dict) and isinstance(rn.get('config'), dict) else {}
                if php_intval(ran) in self.nodeOutputs and php_intval(_coalesce(rc.get('prompt_from'), 0)) == entry:
                    last = php_strval(_coalesce(rc.get('name'), '') or _coalesce(rc.get('agent_name'), '') or ran)
                    break
            return 'Workflow "' + php_strval(_coalesce(cfg.get('workflow_name'), '')) + f'" ended at "{last}" without reaching its Output'
        return None

    def _skipAfterFailure(self, failedId: int, edges: list, executedNodes: list) -> None:
        """Every node reachable from a failed node that has not run yet is skipped (marked executed, never queued).
        executedNodes is mutated in place (PHP's array &$executedNodes)."""
        todo = self._getNextNodeIds(failedId, edges)
        while todo:
            id_ = php_intval(todo.pop(0))
            if id_ in executedNodes:
                continue
            executedNodes.append(id_)
            todo.extend(self._getNextNodeIds(id_, edges))

    # ─── Graph traversal helpers ─────────────────────────────────────────────

    def _indexNodesById(self, nodes: list) -> dict:
        """Index nodes by ID for quick lookup (PHP 633-640)."""
        return {n['id']: n for n in nodes}

    def _applyRoute(self, nodeId: int, output: dict, edges: list, queue: list, executedNodes: list) -> bool:
        """Dispatcher routing (PHP 649-664): when a node's output carries a
        'route', queue ONLY the chosen target and mark the unchosen branches
        — and everything reachable solely through them — as done. Returns
        False (and touches nothing) for ordinary outputs. `queue` and
        `executedNodes` are mutated in place (PHP's `array &$queue`/
        `array &$executedNodes`)."""
        route = output.get('route')
        if not isinstance(route, dict) or 'id' not in route:
            return False
        chosen = php_intval(route['id'])
        nextIds = self._getNextNodeIds(nodeId, edges)
        unchosen = [i for i in nextIds if i != chosen]
        for skipId in DispatchRouting.skipSet(unchosen, edges, php_intval(nodeId)):
            if skipId not in executedNodes:
                executedNodes.append(skipId)
        if chosen not in queue and chosen not in executedNodes:
            queue.append(chosen)
        error_log(
            f"[GraphWorkflowRunner] Dispatcher {nodeId} routed to {chosen} ({route.get('name')}); "
            "skipped " + php_json_encode(unchosen)
        )
        return True

    def _haltUnrouted(self, nodeId: int, output: dict, edges: list, executedNodes: list) -> bool:
        """Decision-model dispatcher that could not classify ('halt_branches'): mark every branch -- and
        everything reachable solely through them -- as done without running it, so no child agent or
        model is called. A dispatcher that failed (no route_to call, a decision error) never gets here:
        it is a failed node (_failureOf). Returns False (and touches nothing) otherwise."""
        if php_empty(output.get('halt_branches')):
            return False
        branches = self._getNextNodeIds(nodeId, edges)
        for skipId in DispatchRouting.skipSet(branches, edges, php_intval(nodeId)):
            if skipId not in executedNodes:
                executedNodes.append(skipId)
        error_log(f"[GraphWorkflowRunner] Dispatcher {nodeId} did not route (decision model only); skipped "
                  + php_json_encode(branches))
        return True

    def _makeDecisionRouter(self, resolved: dict, floor: float):
        """The decision router for one dispatcher decision. A seam so tests can replace the HTTP
        transport; production always talks to the real service."""
        return DecisionRouters.make(resolved, floor)

    def _recordDecisionUsage(self, userId: int, providerKey: str, model: str, out: dict) -> None:
        """Test seam: where an answered decision call is written as usage."""
        DecisionUsage.record(
            UsageLogger(self.db, True, _coalesce(self.config.get('contexts_database'), self.config.get('database'))),
            userId, providerKey, model, out,
        )

    def _getNextNodeIds(self, nodeId: int, edges: list) -> list:
        """Get IDs of nodes connected from the given node (PHP 669-678)."""
        return [php_intval(e.get('to_node_id')) for e in edges if php_intval(e.get('from_node_id')) == nodeId]

    def _canExecuteNode(self, nodeId: int, edges: list, executedNodes: list) -> bool:
        """Check if a node can be executed: all incoming dependencies satisfied (PHP 683-693)."""
        for e in edges:
            if php_intval(e.get('to_node_id')) == nodeId:
                if php_intval(e.get('from_node_id')) not in executedNodes:
                    return False
        return True

    def _executeNode(self, node: dict, userId: int, userPrompt: str, edges: list, executedNodes: list) -> dict:
        """Execute a single node (PHP 698-717)."""
        nodeType = node.get('node_type')
        config = node.get('config')
        config = config if isinstance(config, dict) else {}
        userPrompt = self._promptFor(node, userPrompt)

        # Disabled node: a debugging no-op.
        if not php_empty(config.get('disabled')):
            self._nodeLog(node, 'info', 'done', 'disabled node — skipped')
            return {'type': nodeType, 'output': 'disabled node', 'success': True}

        if nodeType == 'agent':
            return self._executeAgentNode(node, userId, userPrompt, edges, executedNodes)
        if nodeType == 'agent-template':
            raise RuntimeError(
                "Unconfigured agent template node found. Please configure all agent nodes before running the workflow."
            )
        if nodeType == 'playbook':
            return self._executePlaybookNode(node, userId, userPrompt, edges)
        if nodeType == 'code':
            return self._executeCodeNode(node, userId, userPrompt, edges)
        if nodeType == 'output':
            return self._executeOutputNode(node, edges, executedNodes)
        if nodeType == 'passthrough':
            return self._executePassthroughNode(node, edges, executedNodes, userPrompt)
        if nodeType == 'twin-pause':
            return self._executeTwinPause(node, edges)
        if nodeType == 'workflow':
            raise RuntimeError('Workflow node "' + php_strval(_coalesce(config.get('name'), node.get('id'))) + '" was not expanded.')
        return {'type': nodeType, 'output': None}

    def _promptFor(self, node: dict, userPrompt: str) -> str:
        """The user prompt as node sees it: a node copied from a workflow used as a step sees what its Workflow node
        received (config.prompt_from = that copy's entry), never the outer workflow's prompt."""
        cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
        from_ = cfg.get('prompt_from')
        if from_ is None or php_intval(from_) not in self.nodeOutputs:
            return userPrompt
        out = self.nodeOutputs[php_intval(from_)]
        # What the entry received (its 'prompt'), not its output, which starts with the used workflow's Start documents.
        text = _coalesce(out.get('prompt'), out.get('output'), '')
        return text if isinstance(text, str) else php_json_encode(text)

    def _executePassthroughNode(self, node: dict, edges: list, executedNodes: list, userPrompt: str) -> dict:
        """The two ends of a workflow used as a step (WorkflowNodeGraph). The entry passes on what the Workflow node
        received, after the used workflow's Start documents, as its Start would. The exit passes on what the used
        workflow's Output produced (the Output rule)."""
        cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
        if _coalesce(cfg.get('role'), '') == 'exit':
            out = self._executeOutputNode(node, edges, executedNodes)
        else:
            parents = CodeNodeStep.parents(php_intval(node.get('id')), edges, self.graphNodes, self.nodeOutputs)
            text = '\n\n'.join(str(p['text']) for p in parents) if parents else userPrompt
            docs = self._buildDocumentsContext(node)
            out = {'output': docs + "\n\n---\n\n" + text if docs != '' else text, 'prompt': text}
        result = {'type': 'passthrough', 'output': _coalesce(out.get('output'), ''),
                  'agent_name': php_strval(_coalesce(cfg.get('name'), 'Workflow')), 'success': True}
        if out.get('prompt') is not None:
            result['prompt'] = out['prompt']
        # Entry and exit pass on their lone parent's envelope (its files and data too) with their own text: the entry
        # what the Workflow node received, the exit what the used workflow's Output produced.
        from_ = list(dict.fromkeys(php_intval(e.get('from_node_id')) for e in edges
                                   if php_intval(e.get('to_node_id')) == php_intval(node.get('id'))))
        parent = self.nodeOutputs.get(from_[0]) if len(from_) == 1 else None
        env = parent.get('envelope') if isinstance(parent, dict) else None
        if isinstance(env, dict):
            result['envelope'] = {'text': php_strval(_coalesce(out.get('output'), '')), 'data': env.get('data'),
                                  'files': _listOf(env.get('files'))}
        return result

    @staticmethod
    def configuredTemplatesAsAgents(graph: dict) -> dict:
        """An agent-template node set up on the canvas -- linked to a saved agent, or defined in the node
        (agent_name, instructions or a skill; a dispatcher keeps its type, provider and routing in config) --
        runs as an agent, as it does in the editor's browser run. One never set up (isTemplate, or nothing
        filled in) keeps its type and stops the run in executeNode."""
        nodes = graph.get('nodes') if graph.get('nodes') is not None else []
        out = None
        for i, n in enumerate(nodes):
            c = n.get('config') if isinstance(n.get('config'), dict) else {}
            if WorkflowGraphAnalyzer.typeOf(n) != 'agent-template' or c.get('isTemplate') is True:
                continue
            agentId = n.get('agent_id') if php_bool(n.get('agent_id')) else c.get('agent_id')
            inline = (php_trim(php_strval(_coalesce(c.get('agent_name'), ''))) != ''
                      or php_trim(php_strval(_coalesce(c.get('instructions'), ''))) != ''
                      or php_trim(php_strval(_coalesce(c.get('skill_content'), ''))) != ''
                      or WorkflowGraphAnalyzer.skillEntries(c) != [])
            if not php_bool(agentId) and not inline:
                continue
            if out is None:
                out = dict(graph)
                out['nodes'] = list(nodes)
            out['nodes'][i] = {**n, 'node_type': 'agent', 'agent_id': agentId if php_bool(agentId) else None}
        return out if out is not None else graph

    @staticmethod
    def unsupportedNodeMessage(nodeType: str, config: dict | None = None) -> str | None:
        """Why this runner cannot execute a node of nodeType, or None when it can."""
        if nodeType == 'code':
            return None if CodeNodeExecutor.enabled(config if config is not None else {}) else (
                'Code nodes are switched off on this server (CODE_NODES_SERVER_SIDE=0); '
                'run from the editor or a compiled workflow.')
        return None

    # ─── Agent node execution ────────────────────────────────────────────────

    def _executeAgentNode(self, node: dict, userId: int, userPrompt: str, edges: list, executedNodes: list) -> dict:
        """Execute an agent node (PHP 722-1051)."""
        self._ensureDbConnection()

        agentId = node.get('agent_id')
        config = node.get('config')
        config = config if isinstance(config, dict) else {}

        agent = None
        # Dispatcher routing targets (filled once the agent's type is known).
        dispatchTargets: list = []

        agentContext = {
            'agent_name': _coalesce(config.get('agent_name'), config.get('name'), ''),
            'node_id': node.get('id'),
            'node_name': _coalesce(config.get('name'), f"Node {node.get('id')}"),
            'user_prompt': userPrompt,
        }

        # Node-level skill content resolution.
        self.assertBoundSkillRunnable(config, self.clientSkills)
        skillContent = ''
        primarySkill = self._primarySkill(config)
        if primarySkill is not None:
            dirName = php_strval(primarySkill['dir_name'])
            entry = self.clientSkills.get(dirName) if dirName != '' else None
            if dirName != '' and isinstance(entry, dict):
                skillContent = php_strval(_coalesce(entry.get('skill_content'), ''))
        if skillContent == '':
            skillContent = php_trim(_coalesce(config.get('skill_content'), ''))

        # Memory is a CONVERSATION-ONLY feature — workflows run memory-free.
        userMemoryBlock = ''
        userProfileBlock = ''

        if not php_empty(agentId):
            error_log(f"[GraphWorkflowRunner] Looking up agent ID: {agentId}")
            agentRow = self.agentRepository.findById(agentId)
            if not agentRow:
                raise RuntimeError(f"Agent not found: {agentId}")

            agentContext['agent_name'] = agentRow.getName()
            processedInstructions = self._processPromptTemplate(agentRow.getInstructions(), agentContext)
            processedDescription = self._processPromptTemplate(agentRow.getDescription(), agentContext)

            if skillContent != '':
                processedSkill = self._processPromptTemplate(skillContent, agentContext)
                processedInstructions = processedInstructions.rstrip(PHP_TRIM_CHARS) + "\n\n## Skill\n" + processedSkill

            if userMemoryBlock != '':
                processedInstructions = processedInstructions.rstrip(PHP_TRIM_CHARS) + "\n\n## Memory\n" + userMemoryBlock
            if userProfileBlock != '':
                processedInstructions = processedInstructions.rstrip(PHP_TRIM_CHARS) + "\n\n## User\n" + userProfileBlock

            agent = Agent({
                'id': agentRow.getId(),
                'user_id': agentRow.getUserId(),
                'name': agentRow.getName(),
                'description': processedDescription,
                'agent_type': agentRow.getAgentType(),
                'provider': agentRow.getProvider(),
                'model': agentRow.getModel(),
                'instructions': processedInstructions,
                'tools': agentRow.getTools(),
                'settings': agentRow.getSettings(),
            })
        elif (not php_empty(config.get('agent_name')) or not php_empty(config.get('instructions'))
              or skillContent != ''):
            error_log("[GraphWorkflowRunner] Creating inline agent from node config")

            agentName = _coalesce(config.get('agent_name'), config.get('name'), 'Inline Agent')
            agentContext['agent_name'] = agentName

            processedInstructions = self._processPromptTemplate(_coalesce(config.get('instructions'), ''), agentContext)
            processedDescription = self._processPromptTemplate(_coalesce(config.get('description'), ''), agentContext)

            if skillContent != '':
                processedSkill = self._processPromptTemplate(skillContent, agentContext)
                processedInstructions = processedInstructions.rstrip(PHP_TRIM_CHARS) + "\n\n## Skill\n" + processedSkill

            if userMemoryBlock != '':
                processedInstructions = processedInstructions.rstrip(PHP_TRIM_CHARS) + "\n\n## Memory\n" + userMemoryBlock
            if userProfileBlock != '':
                processedInstructions = processedInstructions.rstrip(PHP_TRIM_CHARS) + "\n\n## User\n" + userProfileBlock

            agent = Agent({
                'id': None,
                'user_id': userId,
                'name': agentName,
                'description': processedDescription,
                'agent_type': _coalesce(config.get('agent_type'), 'worker'),
                'provider': _coalesce(config.get('agent_provider'), config.get('provider'), 'openai'),
                'model': config.get('model'),
                'instructions': processedInstructions,
                'tools': _coalesce(config.get('tools'), []),
                'settings': _coalesce(config.get('settings'), []),
            })
        else:
            raise RuntimeError("Agent node has no agent_id and no inline configuration")

        # A blank node must not inherit the user's conversation persona.
        if php_trim(agent.getInstructions()) == '':
            agent = Agent({
                **agent.toArray(),
                'instructions': DispatchRouting.defaultInstructions(
                    agent.getName(), php_strval(agent.getDescription()), self.workflowName
                ),
            })
        # The node a dispatcher routed to is told so (and not to re-route).
        routedBy = DispatchRouting.routedBy(php_intval(node.get('id')), edges, self.nodeOutputs)
        if routedBy is not None:
            agent = Agent({
                **agent.toArray(),
                'instructions': (
                    agent.getInstructions().rstrip(PHP_TRIM_CHARS) + "\n\n"
                    + DispatchRouting.routedPrompt(agent.getName(), routedBy['from'], routedBy['notes'])
                ),
            })

        # Dispatcher agents: outgoing edges are a MENU of branches.
        if agent.getAgentType() == 'dispatcher':
            dispatchTargets = DispatchRouting.targets(php_intval(node.get('id')), edges, self.graphNodes)
            if dispatchTargets != []:
                agent = Agent({
                    **agent.toArray(),
                    'instructions': agent.getInstructions().rstrip(PHP_TRIM_CHARS) + "\n\n" + DispatchRouting.promptBlock(dispatchTargets),
                })
            else:
                error_log(
                    f"[GraphWorkflowRunner] Dispatcher node {node.get('id')} has no downstream agent "
                    "— running as a plain agent."
                )

        # Build context from previous nodes.
        mergeStrategy = _coalesce(config.get('merge_strategy'), 'labeled')
        context = self._buildContextForNode(php_intval(node.get('id')), edges, executedNodes, mergeStrategy)

        # Add attached documents to context.
        documentsContext = self._buildDocumentsContext(node)
        if not php_empty(documentsContext):
            context = documentsContext + "\n\n" + context

        if not php_empty(context):
            task = f"Do your job on the following input:\n\n{context}"
        else:
            task = userPrompt

        # Extract tools filter from node config (if specified). [] = no tools.
        toolsFilter = None
        cfgTools = config.get('tools')
        if is_php_array(cfgTools):
            toolsFilter = cfgTools
            error_log("[GraphWorkflowRunner] Using node-level tools filter: " + php_json_encode(toolsFilter))

        # A dispatcher's answer is its route: its schema is never applied (editor and compiled programs alike).
        outputSchema = None if agent.getAgentType() == 'dispatcher' else self._resolveOutputSchema(config, userId)

        extraTools: list = []
        skillMetadata = None
        skillScripts = self._getBoundSkillScripts(config)
        skillDirName = (self._primarySkill(config) or {}).get('dir_name')
        if not php_empty(skillScripts) and isinstance(skillDirName, str) and skillDirName != '':
            skillMetadata = {'dir_name': skillDirName, 'scripts': skillScripts}
            extraTools.append(self._buildRunSkillScriptTool(skillMetadata))

        runContext = {
            'workflow_execution_id': self.executionId,
            'node_id': node.get('id'),
            'tools_filter': toolsFilter,
            'output_schema': outputSchema,
            'extra_tools': extraTools,
            'skill_metadata': skillMetadata,
        }

        # Force run_skill_script on the FIRST agent turn.
        if not php_empty(skillScripts) and isinstance(skillDirName, str) and skillDirName != '':
            runContext['tool_choice'] = {'type': 'function', 'function': {'name': 'run_skill_script'}}

        # Dispatcher routing mode (settings.routing_mode) -- always exactly one:
        #   'llm'  -> the model only; no decision provider is consulted.
        #   a key  -> that decision provider only (a saved 'jev' is the jev row's key); the model is
        #             never called. When it cannot decide (unclear, below the minimum confidence, unknown
        #             provider, not in the plan, no key, error, timeout) the run stops with "did not
        #             route" and none of the branches run -- unless the form names an unclear branch
        #             for a not-classified outcome.
        #   unset  -> the first decision provider the user's plan allows, else the model.
        # A decision model answers the dispatcher's CLOSED question with an answer constrained to the
        # options supplied (see the PHP runner for the full rationale).
        if dispatchTargets != []:
            routingSettings = agent.getSettings() if isinstance(agent.getSettings(), dict) else {}
            saved = php_trim(php_strval(_coalesce(routingSettings.get('routing_mode'), '')))
            # GitHub Copilot chosen: always the model (through Copilot); no
            # decision provider is consulted and the stored setting is kept,
            # so switching back to provider keys restores it.
            routingMode = 'llm' if CopilotAccess.isActive(self.config) else (
                saved if saved != '' else _coalesce(DecisionKeyResolver.defaultProvider(self.db, userId), 'llm'))
            if routingMode != 'llm':
                # Same clamp as DispatchController (browser path): [0,1], else the default.
                floorSetting = _coalesce(routingSettings.get('min_confidence'), routingSettings.get('jev_min_confidence'))
                floor = (max(0.0, min(1.0, php_floatval(floorSetting))) if is_numeric(floorSetting)
                         else JevRouter.DEFAULT_CONFIDENCE_FLOOR)
                # The key the plan allows (user row, package key, global row); none = "did not route".
                resolved = DecisionKeyResolver.resolve(self.db, self.config, userId, routingMode)
                router = self._makeDecisionRouter(resolved, floor) if resolved['key'] != '' else None
                out = (router.route(task, dispatchTargets,
                                    DispatchRouting.defaultInstructions(agent.getName(), php_strval(agent.getDescription()),
                                                                        self.workflowName))
                       if router is not None else DecisionRouters.unavailable(resolved, routingMode))
                # The only place a decision call is written as usage (answered calls only).
                resolvedRow = resolved.get('row') if isinstance(resolved.get('row'), dict) else {}
                self._recordDecisionUsage(userId, routingMode, php_strval(_coalesce(resolvedRow.get('model'), '')), out)
                conf = '%.2f' % out['confidence'] if out.get('confidence') is not None else '?'
                outUsage = out.get('usage') if isinstance(out.get('usage'), dict) else {}
                usage = {'input_tokens': php_intval(_coalesce(outUsage.get('input_tokens'), 0)),
                         'output_tokens': php_intval(_coalesce(outUsage.get('output_tokens'), 0))}
                if out['outcome'] == 'routed':
                    target = out['target']
                    # Same shape the LLM path returns below, minus notes: a decision model writes no
                    # prose, so the child gets the task alone.
                    self._nodeLog(node, 'info', 'routing',
                                  f"{routingMode} routed to {target['name']} (confidence {conf}, "
                                  f"{php_strval(out.get('ms'))}ms, no LLM turn)")
                    return {
                        'type': 'agent', 'agent_id': agentId, 'agent_name': agent.getName(), 'input': task,
                        'output': task,
                        'route': {'id': target['id'], 'name': target['name'], 'notes': ''},
                        'success': True,
                        'usage': usage,
                        'provider': routingMode,
                    }
                why = f"{out['outcome']}: {php_strval(out.get('reason'))}"
                # The log lines add the confidence, which a low-confidence reason already states.
                whyLog = why + ('' if out['outcome'] == 'low_confidence' else f', confidence {conf}')
                # Not classified (unclear / low confidence) goes to the branch the form names for it,
                # when there is one: a normal route, not a fallback model.
                unclear = DispatchRouting.unclearBranch(routingSettings, dispatchTargets, php_strval(out['outcome']))
                if unclear is not None:
                    self._nodeLog(node, 'info', 'routing',
                                  f"{routingMode} did not classify ({whyLog}) — sent to the unclear branch {unclear['name']}")
                    return {
                        'type': 'agent', 'agent_id': agentId, 'agent_name': agent.getName(), 'input': task,
                        'output': task,
                        'route': {'id': unclear['id'], 'name': unclear['name'], 'notes': ''},
                        'success': True,
                        'usage': usage,
                        'provider': routingMode,
                    }
                # No model fallback, no other provider: the run stops here and says why. A request no
                # branch fits is a normal ending; anything else is an error.
                notClassified = out['outcome'] in DispatchRouting.NOT_CLASSIFIED
                self._nodeLog(node, 'info' if notClassified else 'error', 'routing',
                              f"{routingMode} did not route ({whyLog}) — decision-model dispatcher, no model fallback")
                return {
                    'type': 'agent', 'agent_id': agentId, 'agent_name': agent.getName(), 'input': task,
                    'output': ('Not classified' if notClassified else 'Error')
                    + f': dispatcher "{agent.getName()}" did not route the request ({routingMode}: {why}).',
                    'success': notClassified,
                    'usage': usage,
                    'provider': routingMode,
                    # The run loop reads this: no branch may run (see _haltUnrouted).
                    'halt_branches': True,
                }

        # Dispatcher: declare route_to and force the call.
        if dispatchTargets != []:
            runContext['extra_tools'].append(DispatchRouting.toolDefinition(dispatchTargets))
            runContext['tool_choice'] = (
                'required' if agent.getProvider().lower() in ('grok', 'deepseek')
                else {'type': 'function', 'function': {'name': DispatchRouting.TOOL_NAME}}
            )

        self._nodeLog(node, 'info', 'llm', NodeLogFormat.callingProvider(agent.getProvider(), agent.getModel()))
        result = self._runAgentWithClientToolBridge(agent, task, [], userId, runContext, node)

        # Dispatcher: resolve the route_to choice here.
        if dispatchTargets != []:
            if result.get('success', True) is False:
                err = php_strval(_coalesce(result.get('error'), 'agent execution failed'))
                self._nodeLog(node, 'error', 'llm', err)
                return {
                    'type': 'agent', 'agent_id': agentId, 'agent_name': agent.getName(), 'input': task,
                    'output': f"Error: {err}", 'success': False, 'usage': result.get('usage'),
                    'provider': agent.getProvider(),
                }
            route = DispatchRouting.resolve(_coalesce(result.get('pending_tool_calls'), []), dispatchTargets)
            if route is None:
                names = ', '.join(t['name'] for t in dispatchTargets)
                self._nodeLog(node, 'error', 'routing', f"dispatcher did not call route_to with one of: {names}")
                return {
                    'type': 'agent', 'agent_id': agentId, 'agent_name': agent.getName(), 'input': task,
                    'output': (
                        f'Error: dispatcher "{agent.getName()}" did not route the request. '
                        f'Expected a route_to call with target in [{names}].'
                    ),
                    'success': False, 'usage': result.get('usage'), 'provider': agent.getProvider(),
                }
            self._nodeLog(
                node, 'info', 'routing',
                f"routed to {route['name']}" + (f" — {route['notes']}" if route['notes'] != '' else '')
            )
            return {
                'type': 'agent', 'agent_id': agentId, 'agent_name': agent.getName(), 'input': task,
                'output': task + (f"\n\n## Dispatcher notes\n{route['notes']}" if route['notes'] != '' else ''),
                'route': route, 'success': True, 'usage': result.get('usage'), 'provider': agent.getProvider(),
            }

        rawOutput = _coalesce(result.get('text'), result.get('output'), '')
        self._nodeLog(node, 'info', 'analysis', 'generating final output')
        structured = None
        if outputSchema is not None and isinstance(rawOutput, str) and rawOutput != '':
            decoded = php_json_decode(rawOutput)
            if decoded is not None and isinstance(decoded, (list, dict)):
                structured = decoded
            else:
                error_log(
                    f"[GraphWorkflowRunner] Schema-constrained output was not valid JSON for node {node.get('id')}"
                )

        return {
            'type': 'agent',
            'agent_id': agentId,
            'agent_name': agent.getName(),
            'input': task,
            'output': rawOutput,
            'structured': structured,
            'schema_name': outputSchema.get('name') if outputSchema is not None else None,
            'success': _coalesce(result.get('success'), True),
            'error': php_strval(result['error']) if result.get('error') is not None else None,
            'usage': result.get('usage'),
            'provider': agent.getProvider(),
        }

    # ─── Pricing / cost ──────────────────────────────────────────────────────

    def _getProviderPricing(self, provider: str) -> list:
        """Per-1M-token pricing [input, output] in USD for a provider (PHP 1059-1078)."""
        provider = provider.lower()
        aliases = {'anthropic': 'claude', 'google': 'gemini'}
        key = aliases.get(provider, provider)

        if key in self.pricingCache:
            return self.pricingCache[key]

        try:
            resolver = PricingResolver(self.db)
            in_, out_ = resolver.resolve(key)
        except PricingUnavailableException:
            # Forecast/trace surface: unknown pricing renders "—", not a guessed number.
            in_, out_ = None, None

        self.pricingCache[key] = [in_, out_]
        return self.pricingCache[key]

    def _recordExecutionTrace(
        self, node: dict, provider: str | None, model: str | None, success: bool,
        outputText: str | None, inTok: int, outTok: int,
    ) -> None:
        """Assemble + persist one execution trace for a workflow agent node (PHP 1091-1132)."""
        nodeId = php_intval(node.get('id'))
        config = node.get('config')
        config = config if isinstance(config, dict) else {}
        sr = self.skillResultByNode.get(nodeId, {})
        out = sr.get('output') if isinstance(sr.get('output'), dict) else {}
        skillDir = (self._primarySkill(config) or {}).get('dir_name')

        self.traceStore.insert({
            'run_id': self.runId,
            'ts': php_date('Y-m-d H:i:s'),
            'env': 'workflow',
            'invocation_mode': 'workflow_node',
            'workflow_id': self.currentWorkflowId,
            'node_id': nodeId,
            # Through GitHub Copilot the call went to the bridge, whatever provider the node names.
            'provider': CopilotAccess.PROVIDER if self._copilotActive() else provider,
            'model': model,
            'skill_dir': skillDir,
            'script': sr.get('script'),
            'argv': _coalesce(sr.get('argv'), []),
            'skill_exit_code': out.get('exit_code'),
            'skill_stdout': out.get('stdout'),
            'skill_log_messages': out.get('log_messages'),
            'output_files': list(out['outputs'].keys()) if isinstance(out.get('outputs'), dict) else [],
            'final_text': outputText,
            'success': success,
            'error_text': None if success else outputText,
            'tokens_in': inTok,
            'tokens_out': outTok,
            'cost_usd': self._computeNodeCost(provider, inTok, outTok),
            **self._billing(),
        })
        # Mirror the skill stdout/logs into the per-run event log.
        self._emitNodeEvent('node_trace', node, {
            'skill_dir': skillDir,
            'skill_exit_code': out.get('exit_code'),
            'skill_stdout': out.get('stdout'),
            'skill_log_messages': out.get('log_messages'),
            'final_text': outputText,
            'success': success,
            'error_text': None if success else outputText,
        })

    @staticmethod
    def assertBoundSkillRunnable(config: dict, clientSkills: dict) -> None:
        """A node bound to a skill needs the browser that runs it: with no `client_skills` entry for its dir_name
        (scheduled, event-triggered, robot and API runs) the run stops here instead of silently running the node
        without its skill. Called before any LLM call."""
        # Numbered and checked skills alike: the first one the browser did not ship stops the run.
        for e in WorkflowGraphAnalyzer.skillEntries(config):
            d = e['dir_name']
            if not isinstance((clientSkills or {}).get(d), dict):
                raise RuntimeError(f'Skill "{d}" can only run from the editor or in a compiled program: this run has no browser to run it.')

    @staticmethod
    def firstOutputThatRan(outputsReached: dict) -> str | None:
        """The run's answer among the Outputs reached (id => answer): the first by id with an answer, else the first
        reached by id, else None."""
        for i in sorted(outputsReached):
            if isinstance(outputsReached[i], str) and outputsReached[i] != '':
                return outputsReached[i]
        return str(outputsReached[min(outputsReached)]) if outputsReached else None

    @staticmethod
    def _primarySkill(config: dict) -> dict | None:
        """The node's first skill entry (numbered steps first), or None when it has none."""
        entries = WorkflowGraphAnalyzer.skillEntries(config)
        return entries[0] if entries else None

    def _answeredBy(self, output: dict) -> dict:
        """A node output with the provider that answered: GitHub Copilot when it is chosen, whatever the node stores."""
        if isinstance(output, dict) and output.get('provider') is not None and self._copilotActive():
            return {**output, 'provider': CopilotAccess.PROVIDER}
        return output

    def _copilotActive(self) -> bool:
        """Whether this run's model calls go through GitHub Copilot (the config the runner was built on)."""
        return CopilotAccess.isActive(self.config)

    def _billing(self) -> dict:
        """{'billing': 'copilot_plan'} when the Copilot plan pays this run's calls, else nothing (keys runs unchanged)."""
        return {'billing': 'copilot_plan'} if self._copilotActive() else {}

    def _computeNodeCost(self, provider: str | None, inputTokens: int, outputTokens: int) -> float | None:
        """Compute USD cost for a node from its token usage and provider pricing (PHP 1134-1140).
        Returns None when pricing is unknown so the UI can show "—" rather than a misleading $0.00."""
        # The Copilot plan pays: no price is shown, never one of the named provider's (None, not 0.0 = "$0.00").
        if self._copilotActive():
            return None
        if php_empty(provider):
            return None
        priceIn, priceOut = self._getProviderPricing(provider)
        if priceIn is None and priceOut is None:
            return None
        return (inputTokens * (priceIn if priceIn is not None else 0)
                + outputTokens * (priceOut if priceOut is not None else 0)) / 1_000_000

    # ─── Bound-skill tooling ─────────────────────────────────────────────────

    def _getBoundSkillScripts(self, config: dict) -> list:
        """Pull the executable script list for a node's bound folder-backed
        skill out of the inline `client_skills` bundle (PHP 1149-1167)."""
        bs = self._primarySkill(config)
        if bs is None or _coalesce(bs.get('source'), '') != 'local':
            return []
        dir_ = _coalesce(bs.get('dir_name'), '')
        if not isinstance(dir_, str) or dir_ == '':
            return []
        entry = self.clientSkills.get(dir_)
        if not isinstance(entry, dict):
            return []
        scripts = entry.get('scripts')
        if not isinstance(scripts, list):
            return []
        out: list = []
        seen: set = set()
        for s in scripts:
            if not isinstance(s, str):
                continue
            s = php_trim(s)
            if s == '' or s.startswith('/') or '..' in s:
                continue
            if s not in seen:
                seen.add(s)
                out.append(s)
        return out

    def _buildRunSkillScriptTool(self, metadata: dict) -> dict:
        """Build the run_skill_script tool definition for a node (PHP 1176-1218)."""
        dirName = metadata['dir_name']
        scripts = metadata['scripts']

        description = (
            f'Execute one of the Python scripts bundled with the active skill "{dirName}". '
            'This tool IS available to you and you should call it whenever the workflow input '
            "maps to one of the skill's scripts — do not attempt the transformation manually if a "
            'script can do it. Available scripts: ' + ', '.join(scripts) + '. '
            'OUTPUT: files MUST be written to absolute paths under /outputs/ '
            '(e.g. -o /outputs/foo.html in argv) AND listed in read_outputs.'
        )

        return {
            'name': 'run_skill_script',
            'description': description,
            'input_schema': {
                'type': 'object',
                'properties': {
                    'script': {
                        'type': 'string',
                        'description': 'Path to the script within the skill folder. Must be one of the listed scripts.',
                        'enum': scripts,
                    },
                    'argv': {
                        'type': 'array',
                        'description': 'Command-line arguments passed to the script (sys.argv[1:]). Output paths (e.g. -o, --output) MUST start with /outputs/.',
                        'items': {'type': 'string'},
                    },
                    'input_files': {
                        'type': 'object',
                        'description': 'OPTIONAL — small synthesized files to write before running the script. Keys are absolute paths, values are file contents.',
                        'additionalProperties': {'type': 'string'},
                    },
                    'read_outputs': {
                        'type': 'array',
                        'description': 'Paths whose contents should be returned to you after the script finishes. Use absolute /outputs/<filename> paths.',
                        'items': {'type': 'string'},
                    },
                },
                'required': ['script'],
            },
        }

    # ─── Client-tool bridge (real port — see module docstring) ──────────────

    def _runAgentWithClientToolBridge(
        self,
        agent: Agent,
        task: str,
        conversationHistory: list,
        userId: int,
        runContext: dict,
        node: dict,
    ) -> dict:
        """Run an agent and, if the LLM emits a client-side tool call,
        round-trip through the browser via SkillToolBridge before resuming
        (PHP 1231-1373). Bound to MAX_ROUNDS so a runaway tool loop can't
        pin the worker."""
        MAX_ROUNDS = 3
        bridge = SkillToolBridge()
        history = list(conversationHistory)
        currentTask = task
        result: dict | None = None

        for round_ in range(MAX_ROUNDS + 1):
            result = self.agentRunner.run(agent, currentTask, history, userId, runContext)

            uRaw = _coalesce(result.get('usage'), {})
            u = uRaw if isinstance(uRaw, dict) else {}
            error_log(
                "[BridgeUsage] node=%s provider=%s round=%d pending=%s in=%s out=%s keys=[%s]" % (
                    node.get('id', '?'), agent.getProvider(), round_,
                    'no' if php_empty(result.get('pending_client_tool_call')) else 'yes',
                    str(_coalesce(u.get('input_tokens'), u.get('prompt_tokens'), 'NULL')),
                    str(_coalesce(u.get('output_tokens'), u.get('completion_tokens'), 'NULL')),
                    ','.join(uRaw.keys()) if isinstance(uRaw, dict) else type(uRaw).__name__,
                )
            )

            if php_empty(result.get('pending_client_tool_call')):
                return result
            pending = _coalesce(result.get('pending_tool_calls'), [])
            if php_empty(pending) or not isinstance(pending[0], dict):
                error_log(
                    "[GraphWorkflowRunner] pending_client_tool_call set but no tool_calls payload "
                    "— aborting round-trip."
                )
                return result
            # route_to is resolved by executeAgentNode (DispatchRouting), not the browser.
            if _coalesce(pending[0].get('name'), '') == DispatchRouting.TOOL_NAME:
                return result
            if round_ == MAX_ROUNDS:
                error_log(
                    f"[GraphWorkflowRunner] client-tool round limit ({MAX_ROUNDS}) hit on node "
                    f"{node.get('id')} — returning last assistant text."
                )
                return result

            call = pending[0]
            toolCallId = SkillToolBridge.generateToolCallId()
            callForFrontend = {
                'id': toolCallId,
                'name': _coalesce(call.get('name'), 'run_skill_script'),
                'input': _coalesce(call.get('input'), {}),
            }
            assistantText = _coalesce(result.get('pending_assistant_text'), '')
            assistantReasoning = php_strval(result.get('pending_assistant_reasoning'))

            skillMeta = runContext.get('skill_metadata')
            skillMeta = skillMeta if isinstance(skillMeta, dict) else {}
            self._nodeLog(
                node, 'info', 'skill',
                NodeLogFormat.runningSkill(_coalesce(skillMeta.get('dir_name'), 'skill')),
            )
            self._emitNodeEvent('client_tool_call', node, {
                'tool_call_id': toolCallId,
                'tool_calls': [callForFrontend],
                'assistant_text': assistantText,
                'dir_name': skillMeta.get('dir_name'),
            })

            # Same cap as the parallel path: don't let a stuck browser skill
            # hang this node for the full 5-minute default.
            seqTimeoutMs = php_intval(_coalesce(self.config.get('parallel_skill_timeout_ms'), 60000))
            bridgeResult = bridge.awaitResult(toolCallId, seqTimeoutMs)
            if bridgeResult is None:
                seqTimeoutSec = round(seqTimeoutMs / 1000)
                error_log(
                    f"[GraphWorkflowRunner] bridge timed out ({seqTimeoutSec}s) waiting for "
                    f"tool_call_id={toolCallId}"
                )
                self._nodeLog(node, 'error', 'skill', NodeLogFormat.skillTimedOut(seqTimeoutSec))
                raise RuntimeError(
                    f"Skill did not return within {seqTimeoutSec}s — it may be unable to run in the "
                    "browser (e.g. heavy/blocked network fetches). Check the editor console."
                )

            outputBlock = bridgeResult.get('output') if isinstance(bridgeResult, dict) else None
            outputBlock = outputBlock if isinstance(outputBlock, dict) else {}
            stdout = outputBlock.get('stdout')
            seqStdoutBytes = len((stdout if isinstance(stdout, str) else '').encode('utf-8'))
            self._nodeLog(
                node, 'info', 'skill',
                NodeLogFormat.skillFinished(outputBlock.get('exit_code'), seqStdoutBytes),
            )

            # Phase 0: stash the skill stdout/script/argv for the execution trace.
            inputArg = callForFrontend['input']
            inputArg = inputArg if isinstance(inputArg, dict) else {}
            self.skillResultByNode[php_intval(node.get('id', 0))] = {
                'output': outputBlock,
                'script': inputArg.get('script'),
                'argv': _coalesce(inputArg.get('argv'), []),
            }

            assistantToolCall = {
                'id': toolCallId,
                'type': 'function',
                'function': {
                    'name': callForFrontend['name'],
                    'arguments': php_json_encode(_coalesce(callForFrontend['input'], {})),
                },
            }
            if call.get('thought_signature'):
                assistantToolCall['thought_signature'] = call['thought_signature']

            history.append({'role': 'user', 'content': currentTask})
            assistantMsg: dict = {'role': 'assistant'}
            if assistantReasoning != '':
                assistantMsg['reasoning_content'] = assistantReasoning
            assistantMsg['content'] = assistantText
            assistantMsg['tool_calls'] = [assistantToolCall]
            history.append(assistantMsg)
            history.append({
                'role': 'tool',
                'tool_call_id': toolCallId,
                'name': callForFrontend['name'],
                # json_encode($bridgeResult, JSON_UNESCAPED_SLASHES): unicode
                # escaped (\uXXXX), '/' literal.
                'content': json.dumps(bridgeResult, ensure_ascii=True, separators=(',', ':')),
            })

            # After the first tool round, drop any forced tool_choice.
            runContext.pop('tool_choice', None)
            currentTask = ''

        return result if result is not None else {'success': False, 'text': ''}

    # ─── Output schema / output node ─────────────────────────────────────────

    def _resolveOutputSchema(self, config: dict, userId: int) -> dict | None:
        """Resolve the output schema configured on a node (PHP 1384-1420)."""
        # Inline schema takes precedence ({name, schema} or a bare JSON Schema).
        inline = output_schema.normalize(config.get('output_schema'))
        if inline is not None:
            return inline

        schemaId = config.get('output_schema_id')
        if not php_empty(schemaId) and self.schemaRepository:
            schemaId = php_intval(schemaId)
            schema = self.schemaRepository.findById(schemaId)
            if schema and schema.getUserId() == userId:
                return output_schema.normalize(schema.toOutputSchema())
            error_log(f"[GraphWorkflowRunner] Output schema id {schemaId} not found or not owned by user {userId}")

        return None

    def _executePlaybookNode(self, node: dict, userId: int, userPrompt: str, edges: list) -> dict:
        """A playbook node, server-side and unattended (nobody can approve): resolved -> exit 'done', anything
        else -> exit 'failed' (PlaybookOutcome). With config.exits the node routes like a code node (port
        output_k -> k-th exit, CodeNodeEmit.exitTargets); without exits it behaves as before: all children run,
        a failure fails the run. A from-input node, or one with exits, ends its output with
        "Job: <first parent's JSON>" (when that is a JSON object) for the complete and hand-back nodes."""
        cfg = dict(node['config']) if isinstance(node.get('config'), dict) else {}
        nodeId = php_intval(node.get('id'))
        parents = CodeNodeStep.parents(nodeId, edges, self.graphNodes, self.nodeOutputs)
        request = '\n\n'.join(p['text'] for p in parents) if parents else userPrompt
        fromInput = PlaybookSource.isFromInput(cfg)
        parentText = php_strval(parents[0]['text']) if parents else ''
        transcript = ''
        reason = None
        if fromInput:
            src = PlaybookSource.fromInput(self.db, userId, cfg, parentText)
            if src['ok']:
                cfg['playbook'] = src['text']
            else:
                reason = src['reason']
        if reason is None:
            try:
                runner = self.playbookRunnerFactory() if self.playbookRunnerFactory is not None \
                    else PlaybookNodeRunner(self.config)
                res = runner.run(userId, cfg, request, lambda ev: None, True)
                transcript = php_strval(res['output'])
                reason = PlaybookOutcome.reason(php_strval(res['status']), res.get('gate'))
            except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Throwable $e)
                reason = PlaybookOutcome.errorReason(e)
        hasExits = isinstance(cfg.get('exits'), (list, dict)) and len(cfg['exits']) > 0
        result = PlaybookOutcome.nodeResult(reason, transcript,
                                            PlaybookSource.jobLine(parentText) if fromInput or hasExits else None)
        exit_ = result['exit']
        text = result['text']
        if not hasExits:
            if reason is not None:
                raise RuntimeError(f'playbook node failed: {reason}')
            return {'type': 'playbook', 'output': text, 'success': True}
        self._nodeLog(node, 'info' if reason is None else 'error', 'done',
                      'playbook took exit ' + exit_ + (f': {reason}' if reason is not None else ''))
        exits = list(cfg['exits'].values()) if isinstance(cfg['exits'], dict) else list(cfg['exits'])
        targets = CodeNodeEmit.exitTargets(php_strval(node.get('id')), exits, edges, list(self.graphNodes.keys()))
        chosen = [php_intval(t) for t in (targets.get(exit_) or [])]
        children = [php_intval(c) for c in self._getNextNodeIds(nodeId, edges)]
        return {'type': 'playbook', 'output': text, 'exit': exit_, 'success': True,
                'code_route': {'chosen': chosen, 'skip': [c for c in children if c not in chosen]}}

    def _executeCodeNode(self, node: dict, userId: int, userPrompt: str, edges: list) -> dict:
        """A code node, server-side: the shared harness via CodeNodeExecutor (spec 2026-10-07 §4).
        Its nodeOutputs entry always carries 'exit' and 'success' (CodeNodeStep.summarize reads them);
        a failed run is recorded there before the run fails, and an error exit is logged as an error."""
        msg = GraphWorkflowRunner.unsupportedNodeMessage('code', self.config)
        if msg:
            raise RuntimeError(msg)
        nodeId = php_intval(node.get('id'))
        parents = CodeNodeStep.harnessParents(nodeId, edges, self.graphNodes, self.nodeOutputs)
        run = self._makeCodeNodeExecutor().run(node, edges, list(self.graphNodes.keys()), str(userId), parents, userPrompt,
                                               CodeNodeExecutor.runFolder(self.runId))
        res = run['result']
        for c in res.get('tool_calls') or []:
            self._nodeLog(node, 'info', 'tool',
                          f"{php_strval(c.get('server'))}.{php_strval(c.get('tool'))} ok="
                          + ('true' if c.get('ok') else 'false') + f" ({php_strval(c.get('ms'))} ms)")
        route = CodeNodeStep.routeAfter(run['data'], res, self._getNextNodeIds(nodeId, edges))
        if not route['success']:
            self.nodeOutputs[nodeId] = {'type': 'code', 'output': route['output'], 'exit': None, 'success': False}
            err = res.get('error') if res.get('error') is not None else 'unknown'
            raise RuntimeError(f"code node '{run['data']['display']}' failed: {php_strval(err)}")
        if route['exit'] == 'error':
            self._nodeLog(node, 'error', 'done',
                          f"code node '{run['data']['display']}' took its error exit: " + CodeNodeStep.reason(route['output']))
        # What it passes on (spec call 1): the text is its output; data and files when run() passed them.
        env = res.get('envelope') if isinstance(res.get('envelope'), dict) else {}
        return {'type': 'code', 'output': route['output'], 'exit': route['exit'], 'success': True,
                'envelope': {'text': route['output'], 'data': env.get('data'), 'files': _listOf(env.get('files'))},
                'code_route': route}

    def _executeTwinPause(self, node: dict, edges: list) -> dict:
        """A twin's documentation step: a person does it. Unattended (schedule, API, robot), the run stops here. Attended,
        the editor's pause modal asks through the client-tool bridge (as a browser skill runs) and the run waits for
        Done, whose {text, data, files} the step hands on, or Cancel. A cancel or no answer in time ends the run."""
        cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
        name = php_trim(php_strval(_coalesce(cfg.get('name'), '')))
        if php_empty(name):
            name = f"node {php_strval(node.get('id'))}"
        if php_empty(self.config.get('attended')):
            raise RuntimeError(f"Step '{name}' is not automated yet")
        # One field per tag of its outgoing links (TwinStep.pauseFields); an untagged link counts as data.
        tags = []
        for e in edges:
            if php_intval(e.get('from_node_id')) == php_intval(node.get('id')):
                meta = e.get('meta')
                tag = _coalesce(meta.get('tag'), '') if isinstance(meta, dict) else ''
                tags.append(php_strval(tag if not php_empty(tag) else 'data'))
        toolCallId = SkillToolBridge.generateToolCallId()
        self._nodeLog(node, 'info', 'skill', 'waiting on a person')
        self._emitNodeEvent('client_tool_call', node, {
            'agent_name': name,
            'tool_call_id': toolCallId,
            'tool_calls': [{'id': toolCallId, 'function': {'name': 'twin_pause',
                            'arguments': {'node_id': node.get('id'), 'name': name,
                                          'doc': php_strval(_coalesce(cfg.get('doc'), '')), 'tags': tags}}}],
        })
        answer = SkillToolBridge().awaitResult(toolCallId, php_intval(_coalesce(self.config.get('twin_pause_timeout_ms'), 1800000)))
        if answer is None or (answer.get('cancelled', False) if isinstance(answer, dict) else False) is True:
            raise RuntimeError(f"Run cancelled at step '{name}'")
        got = answer.get('envelope') if isinstance(answer, dict) else None
        got = got if isinstance(got, dict) else {}
        env = {'text': php_strval(_coalesce(got.get('text'), '')), 'data': got.get('data'), 'files': _listOf(got.get('files'))}
        # The node's output, as the browser's pause shows it: the text, else the data, else the file names.
        if env['text'] != '':
            output = env['text']
        elif env['data'] is not None:
            output = dumps(env['data'])
        else:
            names = ', '.join(php_strval(_coalesce(f.get('name'), '')) if isinstance(f, dict) else '' for f in env['files'])
            output = names if not php_empty(names) else f"Step '{name}' done"
        self._nodeLog(node, 'info', 'done', 'done by a person')
        return {'type': 'twin-pause', 'output': output, 'success': True, 'agent_name': name, 'envelope': env}

    def _makeCodeNodeExecutor(self) -> CodeNodeExecutor:
        """`new CodeNodeExecutor($this->db, $this->config)` (a seam only in name: production builds the real one)."""
        return CodeNodeExecutor(self.db, self.config)

    def _executeOutputNode(self, node: dict, edges: list, executedNodes: list) -> dict:
        """Execute an output node: aggregates all incoming inputs (PHP 1426-1474)."""
        inputs = []
        inputSources = []

        for edge in edges:
            if php_intval(edge.get('to_node_id')) == php_intval(node.get('id')):
                fromNodeId = php_intval(edge.get('from_node_id'))
                # A node counts once, however many of its exits link here, and only through the exit it took.
                if fromNodeId in [i['node_id'] for i in inputs]:
                    continue
                if fromNodeId in self.routedTo and php_intval(node.get('id')) not in self.routedTo[fromNodeId]:
                    continue

                if fromNodeId in self.nodeOutputs:
                    out = self.nodeOutputs[fromNodeId]
                    output = _coalesce(out.get('output') if isinstance(out, dict) else None, '')
                    sourceName = _coalesce(
                        out.get('agent_name') if isinstance(out, dict) else None,
                        out.get('type') if isinstance(out, dict) else None,
                        f"Node {fromNodeId}",
                    )

                    inputs.append({'source': sourceName, 'output': output, 'node_id': fromNodeId})
                    inputSources.append(sourceName)

        if len(inputs) == 1:
            return {'type': 'output', 'output': inputs[0]['output']}

        combined = [f"## 📄 {i['source']}\n\n{i['output']}" for i in inputs]

        error_log(
            f"[GraphWorkflowRunner] Output node aggregating {len(inputs)} inputs from: "
            + ', '.join(inputSources)
        )

        return {
            'type': 'output',
            'inputs_count': len(inputs),
            'input_sources': inputSources,
            'output': "\n\n---\n\n".join(combined),
        }

    def _getInputForNode(self, nodeId: int, edges: list, executedNodes: list | None = None) -> str:
        """Get input for a node from its incoming edges. Uses the most
        recently executed incoming node for robustness (PHP 1480-1511)."""
        executedNodes = executedNodes if executedNodes is not None else []
        incomingOutputs: dict = {}

        for edge in edges:
            if php_intval(edge.get('to_node_id')) == nodeId:
                fromNodeId = php_intval(edge.get('from_node_id'))
                if fromNodeId in self.nodeOutputs:
                    incomingOutputs[fromNodeId] = self.nodeOutputs[fromNodeId]

        if php_empty(incomingOutputs):
            return ''

        if not php_empty(executedNodes):
            for executedNodeId in reversed(executedNodes):
                if executedNodeId in incomingOutputs:
                    out = incomingOutputs[executedNodeId]
                    return _coalesce(out.get('output') if isinstance(out, dict) else None, '')

        lastOutput = list(incomingOutputs.values())[-1]
        return _coalesce(lastOutput.get('output') if isinstance(lastOutput, dict) else None, '')

    # ─── Context building / merge strategies ─────────────────────────────────

    def _buildContextForNode(self, nodeId: int, edges: list, executedNodes: list, mergeStrategy: str = 'labeled') -> str:
        """Build context string from previous node outputs (PHP 1522-1585)."""
        inputs = []
        incomingEdgeCount = 0

        availableOutputs = list(self.nodeOutputs.keys())
        error_log(
            f"[GraphWorkflowRunner] buildContextForNode({nodeId}): Available outputs from nodes: "
            + php_json_encode(availableOutputs)
        )

        for edge in edges:
            if php_intval(edge.get('to_node_id')) == nodeId:
                incomingEdgeCount += 1
                fromNodeId = php_intval(edge.get('from_node_id'))
                toPort = _coalesce(edge.get('to_port'), 'input_1')

                error_log(f"[GraphWorkflowRunner] buildContextForNode({nodeId}): Found incoming edge from node {fromNodeId}")

                if fromNodeId in self.nodeOutputs:
                    output = self.nodeOutputs[fromNodeId]
                    agentName = _coalesce(output.get('agent_name'), output.get('type'), 'Unknown')
                    outLen = len(_coalesce(output.get('output'), ''))
                    error_log(
                        f"[GraphWorkflowRunner] buildContextForNode({nodeId}): Output from {fromNodeId} "
                        f"({agentName}) exists, length: {outLen}"
                    )

                    if not php_empty(output.get('output')):
                        content = output.get('output')
                        isStructured = not php_empty(output.get('structured'))
                        if isStructured:
                            schemaName = _coalesce(output.get('schema_name'), 'output')
                            content = f'```json schema="{schemaName}"\n{output.get("output")}\n```'

                        inputs.append({
                            'source': agentName,
                            'port': toPort,
                            'content': content,
                            'from_node_id': fromNodeId,
                            'structured': isStructured,
                        })
                    else:
                        error_log(f"[GraphWorkflowRunner] buildContextForNode({nodeId}): WARNING - Output from {fromNodeId} is empty!")
                else:
                    error_log(f"[GraphWorkflowRunner] buildContextForNode({nodeId}): WARNING - No output found for node {fromNodeId}!")

        error_log(
            f"[GraphWorkflowRunner] buildContextForNode({nodeId}): Found {incomingEdgeCount} incoming edges, "
            f"{{{len(inputs)}}} valid inputs, strategy: {mergeStrategy}"
        )

        if not inputs:
            return ''

        if len(inputs) == 1:
            error_log(f"[GraphWorkflowRunner] buildContextForNode({nodeId}): Single input, returning as-is")
            return inputs[0]['content']

        error_log(f"[GraphWorkflowRunner] buildContextForNode({nodeId}): Merging {len(inputs)} inputs with strategy: {mergeStrategy}")
        return self._applyMergeStrategy(inputs, mergeStrategy)

    def _applyMergeStrategy(self, inputs: list, strategy: str) -> str:
        """Apply merge strategy to combine multiple inputs (PHP 1594-1607)."""
        if strategy == 'concatenate':
            return "\n\n".join(i['content'] for i in inputs)
        if strategy == 'json':
            mapped = [{'source': i['source'], 'content': i['content']} for i in inputs]
            # JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE (no JSON_UNESCAPED_SLASHES) — PHP 1600.
            return dumps_pretty(mapped, unescaped=True, unescape_slashes=False)
        if strategy == 'numbered':
            return self._formatNumberedInputs(inputs)
        if strategy == 'xml':
            return self._formatXmlInputs(inputs)
        if strategy == 'labeled':
            return self._formatLabeledInputs(inputs)
        return self._formatLabeledInputs(inputs)

    def _formatNumberedInputs(self, inputs: list) -> str:
        """Format inputs with numbered sections (PHP 1612-1620)."""
        parts = []
        for i, inp in enumerate(inputs):
            parts.append(f"[Input {i + 1} - {inp['source']}]\n{inp['content']}")
        return "\n\n".join(parts)

    def _formatXmlInputs(self, inputs: list) -> str:
        """Format inputs with XML-style tags (PHP 1625-1633). PHP computes a
        `safeName` (regex-sanitized source) but never uses it in the output —
        this is dead code in PHP; elided here since it has zero effect on the
        returned string."""
        parts = []
        for i, inp in enumerate(inputs):
            parts.append(f'<input source="{inp["source"]}" index="{i + 1}">\n{inp["content"]}\n</input>')
        return "\n\n".join(parts)

    def _formatLabeledInputs(self, inputs: list) -> str:
        """Format inputs with labeled sections — the default (PHP 1638-1645)."""
        return "\n\n".join(f"[{inp['source']}]:\n{inp['content']}" for inp in inputs)

    def _collectFinalOutput(self, outputNodeId: int, edges: list) -> str:
        """Collect final output at the output node (PHP 1650-1653)."""
        out = self.nodeOutputs.get(outputNodeId)
        val = out.get('output') if isinstance(out, dict) else None
        return _coalesce(val, '')

    # ─── Execution record persistence ────────────────────────────────────────

    def _createExecution(self, workflow: Workflow, userId: int, inputVariables: dict) -> int:
        """Create workflow execution record (PHP 1658-1671). PHP's
        `json_encode($inputVariables)` encodes a possibly-empty PHP `array`
        param — an empty one must serialise as `[]`, not `{}` — so this
        wraps it in `php_array()` before encoding (PHP 1666)."""
        return self.db.insert(
            "INSERT INTO agent_workflow_executions (workflow_id, user_id, input_variables, status, started_at)\n"
            "             VALUES (?, ?, ?, 'running', NOW())",
            [workflow.getId(), userId, php_json_encode(php_array(inputVariables))],
        )

    def _completeExecution(self, executionId: int, outputs: dict, responseTime: float, error: str | None = None) -> None:
        """Complete workflow execution (PHP completeExecution). `$outputs` is a typed
        PHP `array` param — an empty one must serialise as `[]`, not `{}`.
        error: the error exits a code node took (the row keeps them), else None."""
        self._ensureDbConnection()
        self.db.execute(
            "UPDATE agent_workflow_executions\n"
            "             SET status = 'completed', output = ?, error_message = ?, response_time_ms = ?, completed_at = NOW()\n"
            "             WHERE id = ?",
            [php_json_encode(php_array(outputs)), error, php_intval(responseTime), executionId],
        )

    def _failExecution(self, executionId: int, error: str) -> None:
        """Fail workflow execution (PHP 1694-1703)."""
        self._ensureDbConnection()
        self.db.execute(
            "UPDATE agent_workflow_executions\n"
            "             SET status = 'failed', error_message = ?, completed_at = NOW()\n"
            "             WHERE id = ?",
            [error, executionId],
        )

    def _ensureDbConnection(self) -> None:
        """Ensure DB connection is alive, reconnect if needed (PHP 1708-1729).

        PHP manually pings with `SELECT 1` and, on failure, rebuilds the PDO
        handle AND recreates graphRepository/agentRepository/traceStore
        around it. Here, `Db._run()` (app/db.py, the Task 2a reconnect
        helper — see tests/unit/test_db_reconnect.py) already retries once
        on a "gone away" error by reconnecting the SAME `Db` instance in
        place; since agentRepository/graphRepository/traceStore all hold a
        reference to that same `Db` object (not a raw connection handle), a
        reconnect is visible to them without recreating anything. This is
        therefore a lightweight probe + log, not a manual rebuild."""
        try:
            self.db.fetch_one('SELECT 1')
        except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\PDOException $e)
            error_log(f"[GraphWorkflowRunner] DB connection check failed: {e}")

    def _findAgentNodesInList(self, nodeIds: list, nodes: dict, edges: list, executedNodes: list) -> list:
        """Find agent nodes from a list of node IDs — implicit-parallelism
        detection (PHP 1735-1752)."""
        agentNodes = []
        for nodeId in nodeIds:
            if nodeId in executedNodes:
                continue
            node = nodes.get(nodeId)
            # A dispatcher runs alone: only that path asks it to route and reads its choice.
            if node and node.get('node_type') == 'agent' and not self._routes(node, edges):
                agentNodes.append(node)
        return agentNodes

    def _routes(self, node: dict, edges: list) -> bool:
        """A dispatcher with a menu (without one it is a plain agent, and the agent is not looked up)."""
        if not DispatchRouting.targets(php_intval(node.get('id')), edges, self.graphNodes):
            return False
        if not php_empty(node.get('agent_id')):
            agent = self.agentRepository.findById(node['agent_id'])
            return bool(agent) and agent.getAgentType() == 'dispatcher'
        return (node.get('config') or {}).get('agent_type') == 'dispatcher'

    # ─── Parallel execution / client-tool bridge (parallel) ─────────────────

    def _finalizeParallelNode(self, nodeId: int, state: dict, results: dict) -> None:
        """Finalize one agent's parallel-round result: idempotent per node id
        (`self.parallelEmitted`), tallies usage, emits `node_complete` +
        records the execution trace (PHP 1760-1805). `results` is mutated in
        place, mirroring PHP's `array &$results`."""
        if not php_empty(self.parallelEmitted.get(nodeId)):
            return
        self.parallelEmitted[nodeId] = True

        agent = state['agent']
        rawUsage = state.get('usage')
        usage = rawUsage if isinstance(rawUsage, dict) else {}
        inputTokens = _coalesce(usage.get('input_tokens'), usage.get('prompt_tokens'), 0)
        outputTokens = _coalesce(usage.get('output_tokens'), usage.get('completion_tokens'), 0)
        self.totalInputTokens += inputTokens
        self.totalOutputTokens += outputTokens

        success = bool(_coalesce(state.get('success'), False))
        output = state.get('output')
        cost = self._computeNodeCost(agent.getProvider(), inputTokens, outputTokens)

        results[nodeId] = {
            'type': 'agent',
            'agent_id': agent.getId(),
            'agent_name': agent.getName(),
            'input': _coalesce(state.get('input'), ''),
            'output': output,
            'success': success,
            'usage': rawUsage,
        }

        if success:
            self._nodeLog(state['node'], 'info', 'done',
                          NodeLogFormat.completed(inputTokens + outputTokens, cost, self._billing().get('billing')))

        self._emitNodeEvent('node_complete', state['node'], {
            'agent_name': agent.getName(),
            'success': success,
            'output': output,
            'input_tokens': inputTokens,
            'output_tokens': outputTokens,
            'cost_usd': cost,
            **self._billing(),
        })

        self._recordExecutionTrace(
            state['node'], agent.getProvider(), agent.getModel() if hasattr(agent, 'getModel') else None,
            success, output, inputTokens, outputTokens,
        )

    def _executeAgentsInParallel(
        self, agentNodes: list, userId: int, userPrompt: str, edges: list, executedNodes: list
    ) -> dict:
        """Execute multiple agent nodes in TRUE parallel with tool support
        (PHP 1811-2157). See module docstring for the full ordering/
        interleaving rule."""
        error_log(f"[GraphWorkflowRunner] Executing {len(agentNodes)} agents in TRUE parallel with tool support")

        inputNodeIds = [n['id'] for n in agentNodes]
        error_log("[GraphWorkflowRunner] Input agent node IDs: " + ','.join(str(i) for i in inputNodeIds))

        results: dict = {}
        agentStates: dict = {}
        maxRounds = 10

        initializedNodes: list = []
        for node in agentNodes:
            if node['id'] in initializedNodes:
                error_log(f"[GraphWorkflowRunner] Skipping duplicate agent node: {node['id']}")
                continue
            initializedNodes.append(node['id'])
            nodeId = php_intval(node['id'])

            agentId = node.get('agent_id')
            config = node.get('config')
            config = config if isinstance(config, dict) else {}

            # Disabled node: debugging no-op — sentinel completion, no LLM call.
            if not php_empty(config.get('disabled')):
                label = _coalesce(config.get('agent_name'), config.get('name'), 'Disabled')
                self._emitNodeEvent('node_start', node, {'input': ''})
                self._nodeLog(node, 'info', 'done', 'disabled node — skipped')
                results[nodeId] = {
                    'type': 'agent', 'agent_id': agentId, 'agent_name': label,
                    'input': '', 'output': 'disabled node', 'success': True, 'usage': None,
                }
                self._emitNodeEvent('node_complete', node, {
                    'agent_name': label, 'success': True, 'output': 'disabled node',
                    'input_tokens': 0, 'output_tokens': 0, 'cost_usd': None,
                })
                self.parallelEmitted[nodeId] = True
                continue

            self.assertBoundSkillRunnable(config, self.clientSkills)

            # Build initial context and task BEFORE emitting node_start (with merge strategy from config)
            mergeStrategy = _coalesce(config.get('merge_strategy'), 'labeled')
            context = self._buildContextForNode(nodeId, edges, executedNodes, mergeStrategy)
            nodePrompt = self._promptFor(node, userPrompt)
            task = f"Do your job on the following input:\n\n{context}" if not php_empty(context) else nodePrompt

            self._emitNodeEvent('node_start', node, {'input': task})

            agentContext = {
                'agent_name': _coalesce(config.get('agent_name'), config.get('name'), ''),
                'node_id': node.get('id'),
                'node_name': _coalesce(config.get('name'), f"Node {node.get('id')}"),
                'user_prompt': nodePrompt,
            }

            agent = None
            if agentId:
                agentRow = self.agentRepository.findById(agentId)
                if agentRow:
                    agentContext['agent_name'] = agentRow.getName()
                    processedInstructions = self._processPromptTemplate(agentRow.getInstructions(), agentContext)
                    processedDescription = self._processPromptTemplate(agentRow.getDescription(), agentContext)
                    agent = Agent({
                        'id': agentRow.getId(), 'user_id': agentRow.getUserId(), 'name': agentRow.getName(),
                        'description': processedDescription, 'agent_type': agentRow.getAgentType(),
                        'provider': agentRow.getProvider(), 'model': agentRow.getModel(),
                        'instructions': processedInstructions, 'tools': agentRow.getTools(),
                        'settings': agentRow.getSettings(),
                    })
            elif not php_empty(config.get('agent_name')) or not php_empty(config.get('instructions')):
                agentName = _coalesce(config.get('agent_name'), config.get('name'), 'Inline Agent')
                agentContext['agent_name'] = agentName
                processedInstructions = self._processPromptTemplate(_coalesce(config.get('instructions'), ''), agentContext)
                processedDescription = self._processPromptTemplate(_coalesce(config.get('description'), ''), agentContext)
                agent = Agent({
                    'id': None, 'user_id': userId, 'name': agentName, 'description': processedDescription,
                    'agent_type': _coalesce(config.get('agent_type'), 'worker'),
                    'provider': _coalesce(config.get('agent_provider'), config.get('provider'), 'openai'),
                    'model': config.get('model'), 'instructions': processedInstructions,
                    'tools': _coalesce(config.get('tools'), []), 'settings': _coalesce(config.get('settings'), []),
                })

            if not agent:
                results[nodeId] = {
                    'type': 'agent', 'agent_id': None, 'agent_name': 'Unknown',
                    'output': 'Error: No agent configuration', 'success': False,
                }
                self._emitNodeEvent('node_complete', node, {
                    'success': False, 'output': 'Error: No agent configuration',
                    'input_tokens': 0, 'output_tokens': 0,
                })
                continue

            toolsFilter = config['tools'] if not php_empty(config.get('tools')) else _coalesce(agent.getTools(), [])
            tools = self._buildToolsForParallelAgent(agent, toolsFilter)

            forceSkillFirstRound = False
            skillScripts = self._getBoundSkillScripts(config)
            skillDirName = (self._primarySkill(config) or {}).get('dir_name')
            if not php_empty(skillScripts) and isinstance(skillDirName, str) and skillDirName != '':
                tools = tools + [self._buildRunSkillScriptTool({'dir_name': skillDirName, 'scripts': skillScripts})]
                forceSkillFirstRound = True

            toolNames = [t.get('name') for t in tools]
            error_log(
                f"[GraphWorkflowRunner] Agent {agent.getName()} setup: provider={agent.getProvider()}, "
                f"model={agent.getModel()}, tools=[{','.join(str(n) for n in toolNames)}], "
                f"toolsFilter=[{','.join(str(t) for t in (toolsFilter or []))}]"
            )

            agentStates[nodeId] = {
                'node': node,
                'agent': agent,
                'input': task,
                'messages': [
                    {'role': 'system', 'content': agent.buildSystemPrompt()},
                    {'role': 'user', 'content': task},
                ],
                'tools': tools,
                'tools_filter': toolsFilter,
                'force_skill': forceSkillFirstRound,
                'completed': False,
                'output': '',
                'start_time': time.time(),
            }

        for round_ in range(maxRounds):
            pendingAgents = {k: v for k, v in agentStates.items() if not v['completed']}
            if not pendingAgents:
                break

            error_log(f"[GraphWorkflowRunner] Parallel round {round_}: {len(pendingAgents)} agents pending")

            responses = self._getParallelExecutor().runConcurrentRound(pendingAgents)

            pendingClientAwaits: list = []
            for nodeId, response in responses.items():
                state = agentStates[nodeId]
                agent = state['agent']

                if not response.get('success'):
                    state['completed'] = True
                    state['output'] = 'Error: ' + _coalesce(response.get('error'), 'Unknown error')
                    state['success'] = False
                    self._nodeLog(state['node'], 'error', 'error', _coalesce(response.get('error'), 'Unknown error'))
                    self._finalizeParallelNode(php_intval(nodeId), state, results)
                    continue

                parsed = response['parsed']

                if not php_empty(parsed.get('tool_calls')):
                    error_log(
                        f"[GraphWorkflowRunner] Agent {agent.getName()} requested "
                        f"{len(parsed['tool_calls'])} tool calls"
                    )
                    firstTc = parsed['tool_calls'][0]
                    firstFn = firstTc.get('function') if isinstance(firstTc.get('function'), dict) else None
                    self._nodeLog(
                        state['node'], 'info', 'llm',
                        NodeLogFormat.modelRequestedTool(
                            _coalesce(firstFn.get('name') if firstFn else None, firstTc.get('name'), 'a tool')
                        ),
                    )

                    # Client-side tools get a bridge-compatible id assigned;
                    # server tools keep their provider-supplied id.
                    toolCalls = list(parsed['tool_calls'])
                    for i, tc in enumerate(toolCalls):
                        function = tc.get('function') if isinstance(tc.get('function'), dict) else None
                        fn = _coalesce(function.get('name') if function else None, tc.get('name'), '')
                        if self._isClientSideToolName(fn):
                            toolCalls[i] = {**tc, 'id': SkillToolBridge.generateToolCallId()}

                    state['messages'].append({
                        'role': 'assistant', 'content': parsed.get('text'), 'tool_calls': toolCalls,
                    })

                    # Client (skill) tools are EMITTED here but AWAITED after
                    # this loop so the browser worker pool runs every agent's
                    # skill in this round concurrently. Server tools run inline.
                    for toolCall in toolCalls:
                        function = toolCall.get('function') if isinstance(toolCall.get('function'), dict) else None
                        functionName = _coalesce(function.get('name') if function else None, toolCall.get('name'), 'function')
                        if self._isClientSideToolName(functionName):
                            if not php_empty(state.get('skill_ran')):
                                # Run-once: nudge the model to summarize instead
                                # of re-calling run_skill_script.
                                state['messages'].append({
                                    'role': 'tool', 'tool_call_id': toolCall.get('id'), 'name': functionName,
                                    'content': php_json_encode({
                                        'note': 'You have already run this skill — its output is in the previous '
                                                'tool result. Do NOT call run_skill_script again. Write your final '
                                                'analysis now using that output.',
                                    }),
                                })
                            else:
                                self._emitClientToolCallInParallel(toolCall, state['node'], _coalesce(parsed.get('text'), ''))
                                state['skill_ran'] = True
                                state['messages'].append({
                                    'role': 'tool', 'tool_call_id': toolCall.get('id'), 'name': functionName,
                                    'content': '',  # filled by the await pass below
                                })
                                pendingClientAwaits.append({
                                    'nodeId': nodeId, 'toolCall': toolCall, 'node': state['node'],
                                    'msgIndex': len(state['messages']) - 1,
                                })
                        else:
                            toolResult = self._executeToolForParallel(toolCall, state['tools_filter'])
                            state['messages'].append({
                                'role': 'tool', 'tool_call_id': toolCall.get('id'), 'name': functionName,
                                'content': toolResult if isinstance(toolResult, str) else php_json_encode(toolResult),
                            })
                    # Agent needs another round.
                else:
                    state['completed'] = True
                    state['output'] = _coalesce(parsed.get('text'), '')
                    state['success'] = True
                    state['usage'] = parsed.get('usage')
                    self._nodeLog(state['node'], 'info', 'llm', NodeLogFormat.modelRespondedText())

                    responseTime = (time.time() - state['start_time']) * 1000
                    error_log(f"[GraphWorkflowRunner] Agent {agent.getName()} completed in {responseTime}ms")
                    self._finalizeParallelNode(php_intval(nodeId), state, results)

            # Concurrent await pass: every skill in this round was already
            # emitted above; awaiting sequentially here still completes in
            # ~max(skill), not sum(skill).
            if pendingClientAwaits:
                error_log(f"[GraphWorkflowRunner] Awaiting {len(pendingClientAwaits)} parallel skill results concurrently")
                for pend in pendingClientAwaits:
                    result = self._awaitClientToolResultInParallel(pend['toolCall'], pend['node'])
                    st = agentStates.get(pend['nodeId'])
                    if st is not None and 0 <= pend['msgIndex'] < len(st['messages']):
                        st['messages'][pend['msgIndex']]['content'] = result if isinstance(result, str) else php_json_encode(result)

        error_log("[GraphWorkflowRunner] Final agentStates keys: " + ','.join(str(k) for k in agentStates.keys()))
        for nodeId, finalState in agentStates.items():
            if not php_empty(self.parallelEmitted.get(nodeId)):
                continue
            # Never completed: surface the last assistant text (or an
            # explicit message) instead of an empty result, and mark failed.
            if php_empty(finalState.get('completed')):
                lastText = ''
                for m in reversed(finalState.get('messages') or []):
                    if (_coalesce(m.get('role'), '') == 'assistant'
                            and isinstance(m.get('content'), str) and m.get('content') != ''):
                        lastText = m['content']
                        break
                finalState['output'] = (
                    lastText if lastText != ''
                    else 'Agent did not finish within the tool-round limit (likely stuck calling its skill).'
                )
                finalState['success'] = False
                self._nodeLog(finalState['node'], 'error', 'error', 'did not finish within the tool-round limit')
            self._finalizeParallelNode(php_intval(nodeId), finalState, results)

        error_log(f"[GraphWorkflowRunner] Parallel execution complete. Results for {len(results)} agents")
        return results

    def _getParallelExecutor(self):
        """Shared concurrency-capped LLM-round engine, lazily constructed and
        cached for the run's lifetime (PHP 2160-2166; `protected` in PHP so
        tests can inject a fake — tests here just set
        `runner.parallelExecutor` directly). `run()` closes it in a `finally`
        block once traversal completes."""
        if self.parallelExecutor is None:
            self.parallelExecutor = self.agentRunner.createParallelExecutor(False)
        return self.parallelExecutor

    def _isClientSideToolName(self, name: str) -> bool:
        """Whether a tool name is a client-side tool that must execute in the
        browser (Pyodide) rather than on the server (PHP 2173-2176)."""
        return name in _CLIENT_SIDE_TOOL_NAMES

    def _emitClientToolCallInParallel(self, toolCall: dict, node: dict, assistantText: str) -> None:
        """Emit a parallel client-tool call WITHOUT waiting (PHP 2196-2220) —
        see module docstring for why emit/await are split."""
        toolCallId = toolCall['id']  # already a bridge-compatible hex
        function = toolCall.get('function') if isinstance(toolCall.get('function'), dict) else None
        name = _coalesce(function.get('name') if function else None, toolCall.get('name'), 'run_skill_script')
        args = _coalesce(function.get('arguments') if function else None, toolCall.get('input'), [])
        if isinstance(args, str):
            decoded = php_json_decode(args)
            args = decoded if decoded else []
        config = node.get('config')
        config = config if isinstance(config, dict) else {}
        dirName = (self._primarySkill(config) or {}).get('dir_name')

        self._nodeLog(node, 'info', 'skill', NodeLogFormat.runningSkill(_coalesce(dirName, 'skill')), {'dir_name': dirName})
        self._emitNodeEvent('client_tool_call', node, {
            'tool_call_id': toolCallId,
            'tool_calls': [{'id': toolCallId, 'name': name, 'input': args}],
            'assistant_text': assistantText,
            'dir_name': dirName,
        })

    def _awaitClientToolResultInParallel(self, toolCall: dict, node: dict) -> str:
        """Block until a previously-emitted parallel client-tool call returns
        (or times out) (PHP 2231-2257). 120s default (vs the sequential
        bridge's 60s) — a concurrent batch means one slow skill no longer
        blocks the others, so there's more room for a worker cold start."""
        bridge = SkillToolBridge()
        toolCallId = toolCall['id']
        function = toolCall.get('function') if isinstance(toolCall.get('function'), dict) else None
        args = _coalesce(function.get('arguments') if function else None, toolCall.get('input'), [])
        if isinstance(args, str):
            decoded = php_json_decode(args)
            args = decoded if decoded else []
        args = args if isinstance(args, dict) else {}
        timeoutMs = php_intval(_coalesce(self.config.get('parallel_skill_timeout_ms'), 120000))
        bridgeResult = bridge.awaitResult(toolCallId, timeoutMs)
        if bridgeResult is None:
            timeoutSec = round(timeoutMs / 1000)
            error_log(
                f"[GraphWorkflowRunner] parallel client-tool bridge timed out ({timeoutSec}s) for "
                f"tool_call_id={toolCallId}"
            )
            self._nodeLog(node, 'error', 'skill', NodeLogFormat.skillTimedOut(timeoutSec))
            return json.dumps(
                {'error': f"Skill did not return within {timeoutSec}s — check the editor console for a worker/Pyodide error."},
                ensure_ascii=True, separators=(',', ':'),
            )
        outputBlock = bridgeResult.get('output') if isinstance(bridgeResult, dict) else None
        outputBlock = outputBlock if isinstance(outputBlock, dict) else {}
        stdout = outputBlock.get('stdout')
        stdoutBytes = len((stdout if isinstance(stdout, str) else '').encode('utf-8'))
        self._nodeLog(node, 'info', 'skill', NodeLogFormat.skillFinished(outputBlock.get('exit_code'), stdoutBytes))
        # Phase 0: stash the skill stdout/script/argv for the execution trace.
        self.skillResultByNode[php_intval(node.get('id', 0))] = {
            'output': outputBlock,
            'script': args.get('script'),
            'argv': _coalesce(args.get('argv'), []),
        }
        # json_encode($bridgeResult, JSON_UNESCAPED_SLASHES): unicode escaped
        # (\uXXXX), '/' literal -- Python's json.dumps never escapes '/' on
        # its own, so ensure_ascii=True alone reproduces this flag combo
        # (same reasoning as _runAgentWithClientToolBridge's identical call).
        return json.dumps(bridgeResult, ensure_ascii=True, separators=(',', ':'))

    def _executeToolForParallel(self, toolCall: dict, toolsFilter: list | None) -> str:
        """Execute a server-side tool call for parallel execution (PHP 2262-2277)."""
        function = toolCall.get('function') if isinstance(toolCall.get('function'), dict) else {}
        functionName = _coalesce(function.get('name'), '')
        arguments = php_json_decode(_coalesce(function.get('arguments'), '{}'))
        arguments = arguments if arguments is not None else []

        error_log(f"[GraphWorkflowRunner] Executing tool: {functionName}")

        try:
            result = self.agentRunner.getToolsManager().execute(functionName, arguments)
            return result if isinstance(result, str) else php_json_encode(result)
        except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Exception $e)
            error_log(f"[GraphWorkflowRunner] Tool execution error: {e}")
            return php_json_encode({'error': str(e)})

    def _buildToolsForParallelAgent(self, agent: Agent, toolsFilter: list | None) -> list:
        """Build tools array for parallel agent execution (PHP 2282-2293)."""
        allTools = self.agentRunner.getToolsManager().getToolDefinitions()
        if php_empty(toolsFilter):
            return allTools
        return [t for t in allTools if t.get('name') in toolsFilter]

    def _executeAgentsInParallelNoTools(
        self, agentNodes: list, userId: int, userPrompt: str, edges: list, executedNodes: list
    ) -> dict:
        """[DEPRECATED in PHP] Original curl_multi parallel execution without
        tool support (PHP 2298-2498). Confirmed dead code: `grep -n
        executeAgentsInParallelNoTools backend/src/AgentTeam/Services/GraphWorkflowRunner.php`
        shows only the definition, no caller — ported anyway per the Task 5b
        brief's explicit method list ("PHP wins over the brief"). curl_multi
        -> `ThreadPoolExecutor`: every prepared request is submitted to the
        pool up front (genuinely concurrent — proven in the unit test via
        overlapping-interval timestamps), then collected in the ORIGINAL
        `agentNodes` order, matching PHP's own `foreach ($curlHandles as
        $index => $handleInfo)` collection loop (submission order, not
        completion order) -- same rule as ParallelAgentExecutor.dispatchChunk.
        Opens and closes its own httpx.Client within this call (curl_multi_init
        / curl_multi_close's Python analogue), never touching
        `self.parallelExecutor`."""
        error_log(f"[GraphWorkflowRunner] Executing {len(agentNodes)} agents in parallel (no tools)")

        prepared: dict = {}
        for node in agentNodes:
            nodeId = php_intval(node['id'])
            agentId = node.get('agent_id')
            config = node.get('config')
            config = config if isinstance(config, dict) else {}

            mergeStrategy = _coalesce(config.get('merge_strategy'), 'labeled')
            context = self._buildContextForNode(nodeId, edges, executedNodes, mergeStrategy)
            task = (f"Do your job on the following input:\n\n{context}" if not php_empty(context)
                    else self._promptFor(node, userPrompt))

            self._emitNodeEvent('node_start', node, {'input': task})

            agent = None
            if agentId:
                agent = self.agentRepository.findById(agentId)
            elif not php_empty(config.get('agent_name')) or not php_empty(config.get('instructions')):
                agent = Agent({
                    'id': None, 'user_id': userId,
                    'name': _coalesce(config.get('agent_name'), config.get('name'), 'Inline Agent'),
                    'description': _coalesce(config.get('description'), ''),
                    'agent_type': _coalesce(config.get('agent_type'), 'worker'),
                    'provider': _coalesce(config.get('agent_provider'), config.get('provider'), 'openai'),
                    'model': config.get('model'), 'instructions': _coalesce(config.get('instructions'), ''),
                    'tools': _coalesce(config.get('tools'), []), 'settings': _coalesce(config.get('settings'), []),
                })

            if not agent:
                error_log(f"[GraphWorkflowRunner] No agent configuration for node {nodeId}")
                continue

            error_log(
                f"[GraphWorkflowRunner] Building request for {agent.getName()} - "
                f"Provider: {agent.getProvider()}, Model: {agent.getModel()}"
            )
            request = self._buildAgentLLMRequest(agent, task, config)

            if not request:
                error_log(f"[GraphWorkflowRunner] Failed to build request for agent {agent.getName()}")
                continue
            error_log(f"[GraphWorkflowRunner] Request URL: {request['url']}")

            prepared[nodeId] = {
                'request': request, 'node': node, 'agent': agent,
                'provider': request['provider'], 'task': task, 'start_time': time.time(),
            }
            error_log(f"[GraphWorkflowRunner] Prepared parallel request for agent: {agent.getName()}")

        if not prepared:
            return {}

        error_log(f"[GraphWorkflowRunner] Starting parallel execution of {len(prepared)} LLM requests")

        def _fetch(client: httpx.Client, entry: dict) -> dict:
            req = entry['request']
            try:
                resp = client.post(
                    req['url'], headers=_headers_list_to_dict(req['headers']),
                    content=json.dumps(req['payload']).encode('utf-8'),
                )
                return {'http_code': resp.status_code, 'text': resp.text, 'error': None}
            except httpx.HTTPError as e:
                return {'http_code': None, 'text': None, 'error': str(e)}

        results: dict = {}
        with httpx.Client(timeout=httpx.Timeout(600, connect=30), verify=SHARED_SSL_CONTEXT) as client:
            with ThreadPoolExecutor(max_workers=max(1, len(prepared))) as pool:
                futures = {nodeId: pool.submit(_fetch, client, entry) for nodeId, entry in prepared.items()}

                for nodeId, entry in prepared.items():
                    outcome = futures[nodeId].result()
                    node = entry['node']
                    agent = entry['agent']
                    provider = entry['provider']
                    responseTime = (time.time() - entry['start_time']) * 1000

                    if outcome['error']:
                        error_log(f"[GraphWorkflowRunner] Parallel agent error for {agent.getName()}: {outcome['error']}")
                        results[nodeId] = {
                            'type': 'agent', 'agent_id': agent.getId(), 'agent_name': agent.getName(),
                            'output': f"Error: Connection failed - {outcome['error']}", 'success': False,
                            'error': outcome['error'],
                        }
                        self._emitNodeEvent('node_complete', node, {
                            'agent_name': agent.getName(), 'success': False,
                            'output': f"Error: Connection failed - {outcome['error']}",
                            'input_tokens': 0, 'output_tokens': 0,
                        })
                        continue

                    httpCode = outcome['http_code']
                    response = outcome['text']

                    if httpCode >= 400:
                        error_log(f"[GraphWorkflowRunner] Parallel agent HTTP error for {agent.getName()}: {httpCode}")
                        error_log("[GraphWorkflowRunner] Error response body: " + response[:500])
                        results[nodeId] = {
                            'type': 'agent', 'agent_id': agent.getId(), 'agent_name': agent.getName(),
                            'output': f"Error: HTTP {httpCode}", 'success': False, 'error': f"HTTP error: {httpCode}",
                        }
                        self._emitNodeEvent('node_complete', node, {
                            'agent_name': agent.getName(), 'success': False, 'output': f"Error: HTTP {httpCode}",
                            'input_tokens': 0, 'output_tokens': 0,
                        })
                        continue

                    parsed = self._parseAgentLLMResponse(response, provider)

                    error_log(f"[GraphWorkflowRunner] Parallel agent {agent.getName()} completed in {responseTime}ms")

                    agentOutput = _coalesce(parsed.get('text'), '')
                    agentInput = entry['task']
                    rawUsage = parsed.get('usage')
                    usage = rawUsage if isinstance(rawUsage, dict) else {}
                    inputTokens = _coalesce(usage.get('input_tokens'), usage.get('prompt_tokens'), 0)
                    outputTokens = _coalesce(usage.get('output_tokens'), usage.get('completion_tokens'), 0)
                    self.totalInputTokens += inputTokens
                    self.totalOutputTokens += outputTokens

                    results[nodeId] = {
                        'type': 'agent', 'agent_id': agent.getId(), 'agent_name': agent.getName(),
                        'input': agentInput, 'output': agentOutput, 'success': True, 'usage': rawUsage,
                    }

                    self._emitNodeEvent('node_complete', node, {
                        'agent_name': agent.getName(), 'success': True, 'output': agentOutput,
                        'input_tokens': inputTokens, 'output_tokens': outputTokens,
                    })

        error_log(f"[GraphWorkflowRunner] Parallel execution complete. Results for {len(results)} agents")
        return results

    def _buildAgentLLMRequest(self, agent: Agent, task: str, nodeConfig: dict | None = None) -> dict | None:
        """[DEPRECATED in PHP, called only by `_executeAgentsInParallelNoTools`
        -- see that method's docstring] Build HTTP request for an agent's LLM
        API call (PHP 2504-2763). A separate, hand-rolled implementation from
        `ProviderRequestFactory`/`ParallelAgentExecutor` -- PHP itself never
        routes this through `ProviderRequestFactory` (no reference to that
        class anywhere in GraphWorkflowRunner.php); ported literally as its
        own thing rather than delegating to the factory."""
        provider = agent.getProvider()
        model = agent.getModel()
        settings = agent.getSettings()
        settings = settings if isinstance(settings, dict) else {}

        systemPrompt = agent.buildSystemPrompt()

        messages = [
            {'role': 'system', 'content': systemPrompt},
            {'role': 'user', 'content': task},
        ]

        # GitHub Copilot chosen: the bridge with the node's model, never a provider key.
        if CopilotAccess.isActive(self.config):
            copilotModel = CopilotAccess.modelFor(self.config, php_strval(provider).lower(), model)
            if copilotModel is None:
                error_log(f"[GraphWorkflowRunner] No model is set for provider '{provider}' (GitHub Copilot)")
                return None
            return CopilotAccess.httpRequest(self.config, copilotModel, messages, [],
                                             php_intval(_coalesce(settings.get('max_tokens'), 4096)),
                                             php_floatval(_coalesce(settings.get('temperature'), 0.7)))

        def getProviderConfig(name: str):
            """Merges DB `system_llm_settings` (model/display preferences)
            with config-file settings (has API keys) -- PHP's inline
            `$getProviderConfig` closure (PHP 2520-2560)."""
            configSettings = None
            if self.config.get(name) is not None:
                configSettings = self.config[name]
            elif isinstance(self.config.get('providers'), dict) and self.config['providers'].get(name) is not None:
                configSettings = self.config['providers'][name]

            try:
                row = self.db.fetch_one(
                    "SELECT * FROM system_llm_settings WHERE provider_key = :key AND enabled = 1 LIMIT 1",
                    {'key': name},
                )
                if row:
                    # Stored sealed (ApiKeyCrypto v2), legacy-encrypted or in the clear.
                    dbApiKey = ApiKeyCrypto.reveal(row.get('api_key'), ApiKeyCrypto.keys(self.config))
                    configApiKey = _coalesce(_pc(configSettings, 'api_key'), '')
                    return {
                        'api_key': dbApiKey if not php_empty(dbApiKey) else configApiKey,
                        'model': row['model'] if not php_empty(row.get('model')) else _coalesce(_pc(configSettings, 'model'), ''),
                        'base_url': row['base_url'] if not php_empty(row.get('base_url')) else _coalesce(_pc(configSettings, 'base_url'), ''),
                        'max_tokens': (
                            php_intval(row['max_tokens']) if not php_empty(row.get('max_tokens'))
                            else php_intval(_coalesce(_pc(configSettings, 'max_tokens'), 4096))
                        ),
                        'temperature': php_floatval(_coalesce(row.get('temperature'), _pc(configSettings, 'temperature'), 0.7)),
                        'chat_endpoint': row['chat_endpoint'] if not php_empty(row.get('chat_endpoint')) else _coalesce(_pc(configSettings, 'chat_endpoint'), ''),
                        'api_format': row['api_format'] if not php_empty(row.get('api_format')) else _coalesce(_pc(configSettings, 'api_format'), 'openai'),
                        'streaming': php_bool(_coalesce(row.get('streaming'), True)),
                        'supports_tools': php_bool(_coalesce(row.get('supports_tools'), True)),
                        'supported_models': php_json_decode(_coalesce(row.get('supported_models'), '[]')),
                    }
            except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Exception $e)
                error_log(f"[GraphWorkflowRunner] Error loading provider from DB: {e}")

            return configSettings

        # The provider's endpoint: vendor default unless system_llm_settings
        # points it at a gateway (one entry point serving several providers).
        def baseUrlOf(cfg, default: str) -> str:
            return (_pc(cfg, 'base_url') or default).rstrip('/')

        # base_url + path. gpt_admin's "API URL" field stores origin + path
        # split, so a gateway's prefix lives in chat_endpoint.
        def urlOf(cfg, defaultBase: str, defaultPath: str) -> str:
            return baseUrlOf(cfg, defaultBase) + (_pc(cfg, 'chat_endpoint') or defaultPath)

        if provider == 'openai':
            providerConfig = getProviderConfig('openai')
            apiKey = _coalesce(_pc(providerConfig, 'api_key'), os.environ.get('OPENAI_API_KEY'))
            if not apiKey:
                error_log("[GraphWorkflowRunner] No OpenAI API key configured")
                return None

            maxTokens = _coalesce(settings.get('max_tokens'), _pc(providerConfig, 'max_tokens'), 16384)

            payload = {
                'model': model if not php_empty(model) else _coalesce(_pc(providerConfig, 'model'), 'gpt-4o'),
                'messages': messages,
                'temperature': _coalesce(settings.get('temperature'), 0.7),
                'max_completion_tokens': maxTokens,
            }
            return {
                'url': urlOf(providerConfig, 'https://api.openai.com', '/v1/chat/completions'),
                'headers': ['Content-Type: application/json', f'Authorization: Bearer {apiKey}'],
                'payload': payload, 'provider': 'openai',
            }

        if provider in ('claude', 'anthropic'):
            providerConfig = _coalesce(getProviderConfig('claude'), getProviderConfig('anthropic'))
            apiKey = _coalesce(_pc(providerConfig, 'api_key'), os.environ.get('ANTHROPIC_API_KEY'))
            if not apiKey:
                error_log("[GraphWorkflowRunner] No Anthropic API key configured")
                return None

            claudeMessages = [{'role': 'user', 'content': task}]
            payload = {
                'model': model if not php_empty(model) else _coalesce(_pc(providerConfig, 'model'), 'claude-sonnet-4-20250514'),
                'max_tokens': _coalesce(settings.get('max_tokens'), 4096),
                'system': systemPrompt,
                'messages': claudeMessages,
            }
            return {
                'url': urlOf(providerConfig, 'https://api.anthropic.com', '/v1/messages'),
                'headers': ['Content-Type: application/json', f'x-api-key: {apiKey}', 'anthropic-version: 2023-06-01'],
                'payload': payload, 'provider': 'claude',
            }

        if provider in ('gemini', 'google'):
            providerConfig = _coalesce(getProviderConfig('gemini'), getProviderConfig('google'))
            apiKey = _coalesce(_pc(providerConfig, 'api_key'), os.environ.get('GEMINI_API_KEY'))
            if not apiKey:
                error_log("[GraphWorkflowRunner] No Gemini API key configured")
                return None

            geminiModel = model if not php_empty(model) else _coalesce(_pc(providerConfig, 'model'), 'gemini-3.6-flash')
            # Same rule as GeminiProvider: a base without a version gets /v1beta.
            geminiBase = baseUrlOf(providerConfig, 'https://generativelanguage.googleapis.com/v1beta')
            if '/v1beta' not in geminiBase and '/v1' not in geminiBase:
                geminiBase += '/v1beta'
            payload = {
                'contents': [{'role': 'user', 'parts': [{'text': systemPrompt + "\n\n" + task}]}],
                'generationConfig': {
                    'temperature': _coalesce(settings.get('temperature'), 0.7),
                    'maxOutputTokens': _coalesce(settings.get('max_tokens'), 4096),
                },
            }
            return {
                'url': geminiBase + f"/models/{geminiModel}:generateContent?key={apiKey}",
                'headers': ['Content-Type: application/json'],
                'payload': payload, 'provider': 'gemini',
            }

        if provider == 'deepseek':
            providerConfig = getProviderConfig('deepseek')
            apiKey = _coalesce(_pc(providerConfig, 'api_key'), os.environ.get('DEEPSEEK_API_KEY'))
            if not apiKey:
                error_log("[GraphWorkflowRunner] No DeepSeek API key configured")
                return None

            payload = {
                'model': model if not php_empty(model) else _coalesce(_pc(providerConfig, 'model'), 'deepseek-chat'),
                'messages': messages,
                'temperature': _coalesce(settings.get('temperature'), 0.7),
                'max_tokens': _coalesce(settings.get('max_tokens'), 4096),
            }
            return {
                'url': urlOf(providerConfig, 'https://api.deepseek.com', '/v1/chat/completions'),
                'headers': ['Content-Type: application/json', f'Authorization: Bearer {apiKey}'],
                'payload': payload, 'provider': 'deepseek',
            }

        if provider == 'grok':
            providerConfig = getProviderConfig('grok')
            apiKey = _coalesce(_pc(providerConfig, 'api_key'), os.environ.get('XAI_API_KEY'))
            if not apiKey:
                error_log("[GraphWorkflowRunner] No Grok API key configured")
                return None

            payload = {
                'model': model if not php_empty(model) else _coalesce(_pc(providerConfig, 'model'), 'grok-2-latest'),
                'messages': messages,
                'temperature': _coalesce(settings.get('temperature'), 0.7),
                'max_tokens': _coalesce(settings.get('max_tokens'), 4096),
            }
            return {
                'url': urlOf(providerConfig, 'https://api.x.ai', '/v1/chat/completions'),
                'headers': ['Content-Type: application/json', f'Authorization: Bearer {apiKey}'],
                'payload': payload, 'provider': 'grok',
            }

        if provider == 'kimi':
            providerConfig = getProviderConfig('kimi')
            apiKey = _coalesce(_pc(providerConfig, 'api_key'), os.environ.get('KIMI_API_KEY'))
            if not apiKey:
                error_log("[GraphWorkflowRunner] No Kimi API key configured")
                return None

            # Kimi requires temperature=1 for some models, so we don't send temperature.
            payload = {
                'model': model if not php_empty(model) else _coalesce(_pc(providerConfig, 'model'), 'moonshot-v1-auto'),
                'messages': messages,
                'max_tokens': _coalesce(settings.get('max_tokens'), 4096),
            }
            return {
                'url': urlOf(providerConfig, 'https://api.moonshot.ai', '/v1/chat/completions'),
                'headers': ['Content-Type: application/json', f'Authorization: Bearer {apiKey}'],
                'payload': payload, 'provider': 'kimi',
            }

        # default: try to find the provider in config.
        providerConfig = getProviderConfig(provider)
        if not providerConfig:
            error_log(f"[GraphWorkflowRunner] Unknown provider: {provider}")
            return None

        apiKey = _pc(providerConfig, 'api_key')
        baseUrl = _pc(providerConfig, 'base_url')
        if not apiKey or not baseUrl:
            error_log(f"[GraphWorkflowRunner] Missing config for provider: {provider}")
            return None

        payload = {
            'model': model if not php_empty(model) else _coalesce(_pc(providerConfig, 'model'), 'default'),
            'messages': messages,
            'temperature': _coalesce(settings.get('temperature'), 0.7),
            'max_tokens': _coalesce(settings.get('max_tokens'), 4096),
        }
        return {
            'url': baseUrl.rstrip('/') + _coalesce(_pc(providerConfig, 'chat_endpoint'), '/v1/chat/completions'),
            'headers': ['Content-Type: application/json', f'Authorization: Bearer {apiKey}'],
            'payload': payload, 'provider': provider,
        }

    def _parseAgentLLMResponse(self, response: str, provider: str) -> dict:
        """Parse LLM response based on provider (PHP 2768-2815)."""
        decoded = php_json_decode(response)

        if php_empty(decoded):
            error_log("[GraphWorkflowRunner] parseAgentLLMResponse: Invalid JSON response")
            return {'text': '', 'usage': None, 'error': 'Invalid JSON response'}

        if provider in ('openai', 'deepseek', 'grok', 'kimi'):
            choices = decoded.get('choices') if isinstance(decoded, dict) else None
            firstChoice = choices[0] if isinstance(choices, list) and choices else {}
            message = firstChoice.get('message') if isinstance(firstChoice, dict) else {}
            message = message if isinstance(message, dict) else {}
            text = _coalesce(message.get('content'), '')
            usage = decoded.get('usage') if isinstance(decoded, dict) else None

            if php_empty(text) and not php_empty(choices):
                error_log(
                    "[GraphWorkflowRunner] OpenAI response has empty content. Message: "
                    + php_json_encode(_coalesce(message, 'no message'))
                )

            return {'text': text, 'usage': usage}

        if provider == 'claude':
            text = ''
            for block in _coalesce(decoded.get('content') if isinstance(decoded, dict) else None, []):
                if isinstance(block, dict) and _coalesce(block.get('type'), '') == 'text':
                    text += _coalesce(block.get('text'), '')
            usage = decoded.get('usage') if isinstance(decoded, dict) else None
            return {'text': text, 'usage': usage}

        if provider == 'gemini':
            candidates = decoded.get('candidates') if isinstance(decoded, dict) else None
            firstCand = candidates[0] if isinstance(candidates, list) and candidates else {}
            content = firstCand.get('content') if isinstance(firstCand, dict) else {}
            content = content if isinstance(content, dict) else {}
            parts = content.get('parts')
            firstPart = parts[0] if isinstance(parts, list) and parts else {}
            text = _coalesce(firstPart.get('text') if isinstance(firstPart, dict) else None, '')
            usage = decoded.get('usageMetadata') if isinstance(decoded, dict) else None
            return {'text': text, 'usage': usage}

        # default: try OpenAI format as fallback.
        choices = decoded.get('choices') if isinstance(decoded, dict) else None
        firstChoice = choices[0] if isinstance(choices, list) and choices else {}
        message = firstChoice.get('message') if isinstance(firstChoice, dict) else {}
        message = message if isinstance(message, dict) else {}
        text = _coalesce(message.get('content'), decoded.get('text') if isinstance(decoded, dict) else None, '')
        return {'text': text, 'usage': decoded.get('usage') if isinstance(decoded, dict) else None}

    # ─── Documents: buildDocumentsContext ported for real (see module docstring) ──

    def _buildDocumentsContext(self, node: dict) -> str:
        """Build the `## Attached Documents` context block for a node (PHP
        2828-2860). Early-returns '' when the node has no `config.documents`
        (the case every 5a test exercises); with documents present, the
        per-document `isImageFile`/`readDocumentContent` reads defer to the
        literal Task 5b stubs below — see module docstring."""
        config = node.get('config')
        config = config if isinstance(config, dict) else {}
        documents = _coalesce(config.get('documents'), [])
        if php_empty(documents):
            return ''

        textParts = ["## Attached Documents\n"]
        imageCount = 0

        for doc in documents:
            doc = doc if isinstance(doc, dict) else {}
            if self._isImageFile(_coalesce(doc.get('mimeType'), '')):
                imageCount += 1
                continue  # Images are handled separately for multimodal

            try:
                content = self._readDocumentContent(doc)
                if not php_empty(content):
                    textParts.append(f"### {doc.get('name')}\n```\n{content}\n```\n")
            except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Exception $e)
                error_log(f"[GraphWorkflowRunner] Error reading document {doc.get('name')}: {e}")
                textParts.append(f"### {doc.get('name')}\n[Error: Could not read document]\n")

        if imageCount > 0:
            textParts.append(f"\n_Note: {imageCount} image(s) attached (processed separately if model supports vision)_\n")

        return "\n".join(textParts) if len(textParts) > 1 else ''

    # ─── Documents (leaf reads) ──────────────────────────────────────────────

    def _getDocumentImages(self, node: dict) -> list:
        """Get document images for multimodal models -- image content blocks
        for the API (PHP 2866-2901)."""
        config = node.get('config')
        config = config if isinstance(config, dict) else {}
        documents = _coalesce(config.get('documents'), [])
        images: list = []

        for doc in documents:
            doc = doc if isinstance(doc, dict) else {}
            if not self._isImageFile(_coalesce(doc.get('mimeType'), '')):
                continue

            # Skip locally stored images (cannot be accessed by backend).
            storage = _coalesce(doc.get('storage'), 'remote')
            if storage == 'local':
                error_log(f"[GraphWorkflowRunner] Skipping local image: {doc.get('name')} (stored on user's machine)")
                continue

            try:
                imageData = self._readFileRaw(doc)
                if imageData:
                    images.append({
                        'type': 'image',
                        'source': {
                            'type': 'base64',
                            'media_type': doc.get('mimeType'),
                            'data': base64.b64encode(imageData).decode('ascii'),
                        },
                    })
            except Exception as e:  # noqa: BLE001 -- mirrors PHP catch (\Exception $e)
                error_log(f"[GraphWorkflowRunner] Error reading image {doc.get('name')}: {e}")

        return images

    def _readDocumentContent(self, doc: dict) -> str:
        """Read document content as text (PHP 2906-2961)."""
        storage = _coalesce(doc.get('storage'), 'remote')
        if storage == 'local':
            docId = php_strval(_coalesce(doc.get('id'), ''))

            # Bound-skill workflow: the browser pre-stashed the file body for
            # Pyodide /scratch/<name>. Tell the agent where to find it via
            # run_skill_script instead of inlining ~14K tokens of body it
            # would just hand back to the script anyway.
            if docId != '' and docId in self.scratchFilesByDocId:
                sf = self.scratchFilesByDocId[docId]
                path = php_strval(_coalesce(sf.get('path'), ''))
                mime = php_strval(_coalesce(sf.get('mime_type'), 'application/octet-stream'))
                size = php_intval(_coalesce(sf.get('size'), 0))
                error_log(f"[GraphWorkflowRunner] Using scratch reference for {doc.get('name')} → {path} ({size} bytes)")
                return (
                    f"[Pre-loaded into the script runtime at `{path}` ({mime}, {size} bytes). "
                    f'When you call run_skill_script, reference this path in argv (e.g. `argv: ["-i", "{path}", '
                    f'"-o", "/outputs/<name>"]`). Do not paste or restate the file content — the script will read '
                    "it directly.]"
                )

            # Non-skill workflow: ship the body inline so generic agents can
            # see it. Without inline content, fall back to the legacy
            # "stored locally" message.
            error_log(
                f"[GraphWorkflowRunner] readDocumentContent local doc id={docId} name={doc.get('name')} "
                "inlineKeys=" + php_json_encode(list(self.inlineDocuments.keys()))
            )
            if docId != '' and isinstance(self.inlineDocuments.get(docId), str):
                # strlen() -- byte length, matching PHP's own (mislabeled
                # "chars") log message exactly.
                byteLen = len(self.inlineDocuments[docId].encode('utf-8'))
                error_log(f"[GraphWorkflowRunner] Using inline content for {doc.get('name')} ({byteLen} chars)")
                return self.inlineDocuments[docId]
            error_log(f"[GraphWorkflowRunner] Skipping local document: {doc.get('name')} (stored on user's machine, no inline content shipped)")
            return (
                f"[Document '{doc.get('name')}' is stored locally on user's machine and cannot be accessed "
                "during server-side execution. Please use cloud storage for scheduled workflows.]"
            )

        mimeType = _coalesce(doc.get('mimeType'), 'application/octet-stream')

        # PDF: extract text.
        if mimeType == 'application/pdf':
            return self._extractPdfText(doc)

        # Text files: read directly.
        content = self._readFileRaw(doc)
        if content is None:
            return ''

        # mb_check_encoding($content, 'UTF-8') / mb_convert_encoding(...,
        # 'auto'): decode strict UTF-8 first; on failure, fall back to
        # Latin-1 (every byte 0-255 is a valid Latin-1 codepoint, so this
        # never raises -- the same no-fail guarantee PHP's mbstring 'auto'
        # detector gives for arbitrary 8-bit text).
        try:
            return content.decode('utf-8')
        except UnicodeDecodeError:
            return content.decode('latin-1')

    def _readFileRaw(self, doc: dict) -> bytes | None:
        """Read raw file content from storage (PHP 2966-2996). Returns
        `bytes | None` (not `str`) -- PHP's `file_get_contents` returns a raw
        binary string used both as text (readDocumentContent) and as image
        bytes for base64 (getDocumentImages); `bytes` is the faithful Python
        analogue for both callers, decoded to `str` only where PHP itself
        treats the result as text."""
        storagePath = _coalesce(doc.get('path'), '')
        fullPath = _coalesce(doc.get('fullPath'), '')

        if php_empty(storagePath) and php_empty(fullPath):
            return None

        # The path comes from the workflow definition: no '.' or '..' segment
        relative = php_strval(fullPath if not php_empty(fullPath)
                              else self.ROOT_FOLDER + '/' + php_strval(storagePath)).lstrip('/')
        if '\0' in relative or _DOT_SEGMENT.search(relative):
            return None

        # Try universalFS first.
        adapter = self._getDocumentStorageAdapter()
        if adapter:
            # PHP 2976-2987 (universalFS $adapter->readStream()) — unreachable:
            # _getDocumentStorageAdapter() always returns None (Phase 3/4
            # ruling, see that method's docstring), so this branch never runs.
            pass  # pragma: no cover

        # Fallback to local storage.
        localPath = self._getDocumentLocalPath(relative)
        if localPath is not None:
            with open(localPath, 'rb') as fh:
                return fh.read()

        return None

    def _extractPdfText(self, doc: dict) -> str:
        """Extract text from a PDF file (PHP 3001-3029). Constraints.md's
        documents ruling replaces PHP's `shell_exec('pdftotext ...')` (a
        poppler-utils dependency not present in this environment) with
        pypdf, keeping PHP's own fallback structure: primary extractor first,
        `basicPdfTextExtract`'s regex scan only if that yields nothing."""
        pdfContent = self._readFileRaw(doc)
        if not pdfContent:
            return '[PDF content could not be read]'

        try:
            from pypdf import PdfReader
            reader = PdfReader(io.BytesIO(pdfContent))
            text = '\n'.join((page.extract_text() or '') for page in reader.pages).strip()
            if text != '':
                return text
        except Exception as e:  # noqa: BLE001 -- pypdf raises on malformed PDFs
            error_log(f"[GraphWorkflowRunner] pypdf extraction failed: {e}")

        # Fallback: basic text extraction from PDF.
        return self._basicPdfTextExtract(pdfContent)

    def _basicPdfTextExtract(self, pdfContent: bytes) -> str:
        """Basic PDF text extraction -- fallback when the primary extractor
        finds nothing (PHP 3034-3056). `bytes` (not the 5a-stub-era `str`
        hint) -- PHP's regex/`gzuncompress` operate on the raw binary PDF
        stream, which a `str` type would misrepresent; see `_readFileRaw`'s
        docstring for the same reasoning."""
        text = b''

        for stream in _PDF_STREAM_RE.findall(pdfContent):
            try:
                stream = zlib.decompress(stream)
            except Exception:  # noqa: BLE001 -- mirrors PHP's @gzuncompress() error suppression
                pass

            textMatches = _PDF_TEXT_PAREN_RE.findall(stream)
            if textMatches:
                text += b' '.join(textMatches) + b'\n'

        # PDF literal-string content is nominally PDFDocEncoding/WinAnsi, not
        # UTF-8; decode leniently (never raises) since this is a last-resort
        # fallback whose output only needs to be usable prompt text, not a
        # byte-exact transcript.
        decoded = text.decode('utf-8', errors='replace').strip()
        return decoded if decoded != '' else '[PDF text extraction limited - install pdftotext for better results]'

    def _isImageFile(self, mimeType: str) -> bool:
        """Check if a MIME type is an image (PHP 3061-3064)."""
        return mimeType.startswith('image/')

    def _getDocumentStorageAdapter(self, userId: int | None = None):
        """Get the universalFS adapter for document storage (PHP 3069-3122).
        universalFS (Dotenv + a PDO credential store + an AdapterFactory) is
        a PHP-only package with no Python port -- same ruling as
        `WorkflowOutputStorage.getUniversalFSClient` /
        `WorkflowController.getUniversalFSAdapter` (constraints.md: documents
        "universalFS -> local path fallback"). Always returns None, so
        `_readFileRaw` always takes the local-fallback branch; PHP's own
        "no user ID" log guard is preserved since it fires unconditionally
        before the (unported) adapter construction attempt."""
        if userId is None:
            userId = self.currentUserId
        if not userId:
            error_log("[GraphWorkflowRunner] No user ID available for document storage")
            return None
        return None

    def _getUserStorageProvider(self, userId: int) -> str:
        """Get the user's storage provider -- user setting overrides global
        config (PHP 3127-3146). Currently unreachable from
        `_getDocumentStorageAdapter` (always None, see above) but ported for
        parity per the Task 5b brief's explicit method list -- identical
        precedent/logic to `WorkflowController.getUserStorageProvider`."""
        row = self.db.fetch_one("SELECT storage_provider FROM users WHERE id = ?", [userId])
        userProvider = row.get('storage_provider') if row else None

        if not php_empty(userProvider):
            return userProvider

        storageCfg = self.config.get('storage')
        if isinstance(storageCfg, dict) and storageCfg.get('default_provider') is not None:
            return storageCfg['default_provider']
        if self.config.get('default_storage_provider') is not None:
            return self.config['default_storage_provider']
        if self.config.get('storage_provider') is not None:
            return self.config['storage_provider']
        return 'local'

    def _getDocumentLocalPath(self, relativePath: str) -> str | None:
        """Get the local storage path for a document (PHP 3151-3155). Default
        base `__DIR__ . '/../../../../storage'` from
        backend/src/AgentTeam/Services walks up 4 levels to `gpt/`, i.e.
        `PHP_BACKEND.parent / 'storage'` (verified via the same `php -r`
        walk documented in workflow_output_storage.py's module docstring --
        this constant is one directory name shorter, no `workflow_outputs`
        suffix; identical to `WorkflowController.getLocalStoragePath`'s
        default). A file under the storage root folder, symlinks resolved,
        or None (as StartDocumentStore does)."""
        basePath = self.config.get('storage_path')
        if basePath is None:
            basePath = str(PHP_BACKEND.parent / 'storage')
        root = os.path.realpath(basePath + '/' + self.ROOT_FOLDER)
        target = os.path.realpath(basePath + '/' + relativePath.lstrip('/'))
        if not os.path.isdir(root) or not target.startswith(root + os.sep) or not os.path.isfile(target):
            return None
        return target

    # ─── Archive to conversation_contexts ────────────────────────────────────

    def _archiveRunToConversationContexts(
        self, userId: int, workflowId: int, workflowName: str, userPrompt: str, finalOutput: str
    ) -> None:
        """Archive a completed workflow run into conversation_contexts so it
        appears in the chat sidebar and is searchable via session_search
        (PHP 3177-3237)."""
        if userId <= 0:
            return

        archiveOutput = self._buildArchiveOutput(finalOutput)
        if archiveOutput == '' and php_trim(userPrompt) == '':
            return  # nothing worth archiving

        contextsDb = SessionSearchService.connectFromConfig(self.config)
        try:
            messages = [
                {'role': 'user', 'content': userPrompt},
                {'role': 'assistant', 'content': archiveOutput},
            ]
            contextData = _json_encode_unescaped_unicode({'messages': messages})

            title = php_trim(userPrompt)
            if title == '':
                title = f'(no prompt) — {workflowName}'
            if len(title) > 60:
                title = mb_substr(title, 0, 60) + '…'

            provider = f'workflow:{workflowId}'
            messageCount = len(messages)

            newId = contextsDb.insert(
                "INSERT INTO conversation_contexts\n"
                "              (user_id, title, context_data, provider, message_count)\n"
                "            VALUES\n"
                "              (:user_id, :title, :context_data, :provider, :message_count)",
                {
                    'user_id': userId,
                    'title': title,
                    'context_data': contextData,
                    'provider': provider,
                    'message_count': messageCount,
                },
            )

            error_log(
                f"[GraphWorkflowRunner] Archived workflow {workflowId} ({workflowName}) to "
                f"conversation_contexts id={newId}"
            )
        finally:
            contextsDb.close()

    def _buildArchiveOutput(self, finalOutput: str) -> str:
        """Build the content written to the archive row (PHP 3250-3286)."""
        finalOutput = php_trim(finalOutput)
        if finalOutput == '':
            return self._pickMarkdownAgentOutput()

        if not self._isHtmlShaped(finalOutput):
            return finalOutput

        # No Python port of league/html-to-markdown exists in this backend.
        # PHP itself guards this with `class_exists(HtmlConverter::class)`
        # and falls back to the walk-back heuristic when the library isn't
        # installed (PHP 3279-3281) — that PHP fallback branch is the one
        # exercised here.
        error_log('[GraphWorkflowRunner] league/html-to-markdown not installed; falling back to walk-back heuristic')
        return self._pickMarkdownAgentOutput()

    def _pickMarkdownAgentOutput(self) -> str:
        """Walk nodeOutputs in reverse insertion order and return the most
        recent agent output that is plain markdown (not HTML-shaped) (PHP 3295-3319)."""
        reversedItems = list(reversed(list(self.nodeOutputs.items())))

        for _, nodeOutput in reversedItems:
            text = php_strval(nodeOutput.get('output')) if isinstance(nodeOutput, dict) else ''
            text = php_trim(text)
            if text == '' or self._isHtmlShaped(text):
                continue
            return text

        # Fallback: every output looked HTML-ish.
        for _, nodeOutput in reversedItems:
            text = php_strval(nodeOutput.get('output')) if isinstance(nodeOutput, dict) else ''
            text = php_trim(text)
            if text != '':
                return text

        return ''

    def _isHtmlShaped(self, content: str) -> bool:
        """Heuristic: does this content contain HTML that should be converted? (PHP 3328-3361)."""
        if php_trim(content) == '':
            return False

        lower = content.lower()
        if '<!doctype' in lower:
            return True
        if '<html' in lower:
            return True
        if '<body' in lower:
            return True
        if '<head>' in lower:
            return True

        tags = re.findall(r'<[a-zA-Z][^>]*>', content)
        if tags:
            tagChars = sum(len(t.encode('utf-8')) for t in tags)
            total = len(content.encode('utf-8'))
            return total > 0 and (tagChars / total) > 0.15

        return False
