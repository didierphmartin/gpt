"""Port of backend/src/AgentTeam/Services/MAFGenerator.php -- the Microsoft Agent Framework compiler.

Compiles a workflow DSL into a self-contained Microsoft Agent Framework (graph API) Python program: a single
file (generate), agents in separate files (generatePackage) or one A2A agent server per node plus an
orchestrator (generateA2A). The emitted bytes are PHP's for the same inputs
(tests/unit/test_compiled_targets_differential.py compiles fixtures with both and compares). The literal
Python PHP carries as nowdocs is imported from compiler_text/maf_generator.py (extract_nowdocs.php).
"""
from __future__ import annotations

import re

from app.agent_team.services.code_node_emit import CodeNodeEmit
from app.agent_team.services.compiled_a2a_emit import CompiledA2AEmit
from app.agent_team.services.compiled_architecture_doc import CompiledArchitectureDoc
from app.agent_team.services.compiled_package import CompiledPackage
from app.agent_team.services.compiled_runtime_emit import CompiledRuntimeEmit
from app.agent_team.services.compiler_php import json_encode, json_to_python, obj, py_literal, py_str
from app.agent_team.services.compiler_text import maf_generator as T
from app.agent_team.services.compiled_server_settings import CompiledServerSettings
from app.agent_team.services.copilot_compile import CompiledLlmAccess, CopilotCompile
from app.agent_team.services.lang_graph_package import LangGraphPackage
from app.agent_team.services.maf_workflow_node_emit import MAFWorkflowNodeEmit
from app.agent_team.services.playbook_emit import PlaybookEmit
from app.agent_team.services.python_emit_helpers import PythonEmitHelpers
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.support.logger import error_log
from app.services import output_schema
from app.support.phpcompat import php_empty, php_floatval, php_intval, php_strval

# Python reserved words: a property named after a keyword cannot be a named parameter.
_PY_KEYWORDS = frozenset([
    'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def',
    'del', 'elif', 'else', 'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is',
    'lambda', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
])

_TYPE_MAP = {'string': 'str', 'integer': 'int', 'number': 'float', 'boolean': 'bool', 'array': 'list', 'object': 'dict'}


def _first(*values):
    """`$a ?? $b ?? ...`: the first value that is not None."""
    for v in values:
        if v is not None:
            return v
    return None


def _cfg(node) -> dict:
    return node.get('config') if isinstance(node, dict) and isinstance(node.get('config'), dict) else {}


def _safe_name(name: str) -> str:
    """preg_replace('/[^a-z0-9_]+/i', '_', $name)."""
    return re.sub(r'[^a-z0-9_]+', '_', name, flags=re.IGNORECASE | re.ASCII)


def _filename(analyzed: dict) -> str:
    """The single file's name: <workflow>_maf.py."""
    return _safe_name(php_strval(analyzed['workflow']['name'])).lower() + '_maf.py'


class MAFGenerator(CompiledLlmAccess, CompiledServerSettings):   # keys or GitHub Copilot (CopilotCompile)
    """The package's framework requirements (CompiledPackage adds the MCP client, .env and the run server)."""
    FRAMEWORK = ['agent-framework']
    # The compile target, as CompiledPackage reads it.
    TARGET = {'key': 'maf', 'title': 'Microsoft Agent Framework', 'framework': FRAMEWORK}

    def __init__(self, db, workflowRepo, graphRepo, agentRepo, skillsRoot: str | None = None, startDocuments=None):
        self.db = db
        self.workflowRepo = workflowRepo
        self.graphRepo = graphRepo
        self.agentRepo = agentRepo
        self.skillsRoot = skillsRoot              # the package copies the used skills from here
        self.startDocuments = startDocuments      # the package copies the Start's documents from here

    def generate(self, workflowId: int, userId: str | None = None) -> dict:
        analyzed, nestedFiles = MAFWorkflowNodeEmit.documents(self._analyzeWorkflow(workflowId, userId), self.startDocuments)
        filename = _filename(analyzed)
        single = CompiledPackage.singleFiles(analyzed, MAFWorkflowNodeEmit.target(self.TARGET, analyzed), filename)
        result = CompiledArchitectureDoc.attach({
            'filename': filename,
            'code': self.emitMaf(analyzed),
            'package_files': list(single) + nestedFiles,
        }, analyzed, 'maf', 'single')
        result['package_files'] = MAFWorkflowNodeEmit.readme(result['package_files'], analyzed)
        return result

    def _analyzeWorkflow(self, workflowId: int, userId: str | None, loopTarget: str = 'Microsoft Agent Framework') -> dict:
        """Everything emitMaf() needs, read from the database at compile time (the program itself never reads it)."""
        # A swarm is a different architecture, not a packaging choice (see the PHP note).
        wfForArch = self.workflowRepo.findById(workflowId)
        if wfForArch and wfForArch.getOrchestration() == 'swarm':
            raise RuntimeError(
                'This workflow is set to swarm orchestration, which MAF cannot compile. '
                'Compile it with LangGraph, or switch the workflow to "workflow" orchestration.'
            )
        WorkflowGraphAnalyzer.refuseWorkflowNodes(self.graphRepo.getGraph(workflowId), loopTarget, True)
        analyzer = WorkflowGraphAnalyzer(self.db, self.workflowRepo, self.graphRepo, self.agentRepo)
        analyzed = analyzer.analyze(workflowId, userId)
        WorkflowGraphAnalyzer.refuseLoops(analyzed, loopTarget)
        # The README's first section and its MCP server settings (PackageDocs.head's about).
        analyzed['workflow']['description'] = wfForArch.getDescription() if wfForArch else ''
        analyzed['serverSettings'] = self._serverSettings

        # Platform default model per provider (system_llm_settings): an empty form model means the default.
        defaults: dict = {}
        try:
            rows = self.db.fetch_all('SELECT provider_key, model FROM system_llm_settings WHERE enabled = 1')
            for row in rows:
                if not php_empty(row['model']):
                    defaults[php_strval(row['provider_key']).lower()] = php_strval(row['model'])
        except Exception as e:  # noqa: BLE001 -- PHP catches \Throwable
            error_log('[MAFGenerator] could not load provider default models: ' + str(e))
        analyzed['providerDefaultModels'] = defaults

        # Playbook nodes: resolved once (the #Action bindings need the MCP catalog).
        analyzed['playbooks'] = {}
        for pid, pnode in dict(analyzed.get('byId') or {}).items():
            if WorkflowGraphAnalyzer.typeOf(pnode) != 'playbook':
                continue
            PlaybookEmit.refuseLangGraphOnly(pnode, self.graphRepo.getGraph(workflowId).get('edges') or [])
            analyzed['playbooks'][str(pid)] = PlaybookEmit.nodeData(
                pnode, analyzer.availableToolsById(userId), defaults, userId)
            # done / failed exits: the children each one leads to (only those on the exit taken run).
            exits = _cfg(pnode).get('exits')
            if isinstance(exits, (list, dict)) and exits:
                analyzed['playbooks'][str(pid)]['exit_targets'] = CodeNodeEmit.exitTargets(
                    str(pid), [php_strval(e) for e in (exits.values() if isinstance(exits, dict) else exits)],
                    self.graphRepo.getGraph(workflowId).get('edges') or [], [php_strval(k) for k in analyzed.get('byId') or {}])

        # Code nodes, MCP server slugs (headers), decision routing, the Start's mode: CompiledRuntimeEmit's rules.
        return self._withLlmAccessApplied(CompiledRuntimeEmit.analyzeRuntime(analyzed, analyzer, self.db, self.agentRepo,
                                                  self.graphRepo.getGraph(workflowId), workflowId, userId))

    def generateA2A(self, workflowId: int, userId: str | None = None) -> dict:
        """A2A: one A2A agent server per node plus an orchestrator (CompiledA2AEmit)."""
        analyzed = self._analyzeWorkflow(workflowId, userId, 'A2A')
        CompiledA2AEmit.refuse(analyzed)
        docs = LangGraphPackage.startDocuments(analyzed.get('startDocuments') or [], self.startDocuments)
        analyzed['startDocuments'] = docs['docs']
        analyzed, nestedFiles = MAFWorkflowNodeEmit.documents(analyzed, self.startDocuments)
        return self.a2aPackage(analyzed, list(docs['files']) + nestedFiles,
                               self.skillsRoot if self.skillsRoot is not None else LangGraphPackage.defaultSkillsRoot())

    @classmethod
    def a2aPackage(cls, analyzed: dict, documentFiles: list | None = None, skillsRoot: str | None = None) -> dict:
        """The A2A package of an analysis (no database): servers/, orchestrator.py, api.py, the runtime, the package files."""
        CompiledA2AEmit.refuse(analyzed)
        analyzed = dict(analyzed)
        nested = MAFWorkflowNodeEmit.facts(analyzed)['nested']
        analyzed['package'] = True
        schemaNodes = cls._schemaNodes(analyzed)
        runNodes = {k: cls._withOutputSchemaA2A(T._class__A2A_RUN_NODE) if php_strval(k) in schemaNodes
                    else T._class__A2A_RUN_NODE for k in CompiledA2AEmit.layout(analyzed)}
        runNodes = {k: MAFWorkflowNodeEmit.a2aRunNode(v) if php_strval(k) in nested else v for k, v in runNodes.items()}
        files = CompiledPackage.files(analyzed, skillsRoot if skillsRoot is not None else LangGraphPackage.defaultSkillsRoot(),
                                      documentFiles or [], MAFWorkflowNodeEmit.target(cls.TARGET, analyzed), 'a2a')
        root = _safe_name(php_strval(analyzed['workflow']['name']).lower()) + '_maf_a2a'
        pkg = CompiledA2AEmit.package(analyzed, cls.packageFiles(analyzed), runNodes, files, root, 'Microsoft Agent Framework')
        if CopilotCompile.isCopilot(analyzed):
            # The launcher (orchestrator.py; api.py imports it) starts the bridge once. AgentSupervisor spawns the
            # agent servers with this process's environment, COPILOT_BASE_URL included, so their common.py skips
            # its own start (kept as the fallback for a server started alone).
            pkg['files'] = [{'code': cls._withCopilotBridgeStart(f['code'], 'the A2A orchestrator'),
                             **{k: v for k, v in f.items() if k != 'code'}}
                            if f['path'] == 'orchestrator.py' else f for f in pkg['files']]
        if MAFWorkflowNodeEmit.has(analyzed):
            pkg['files'] = [{**f, 'code': MAFWorkflowNodeEmit.orchestrator(f['code'], analyzed)}
                            if f['path'] == 'orchestrator.py' else f for f in pkg['files']]
        elif len(cls._outputIds(analyzed)) > 1:
            pkg['files'] = [{**f, 'code': cls._withSeveralOutputsA2A(f['code'], analyzed)}
                            if f['path'] == 'orchestrator.py' else f for f in pkg['files']]
        result = CompiledArchitectureDoc.attach(pkg, analyzed, 'maf', 'a2a')
        result['files'] = MAFWorkflowNodeEmit.readme(result['files'], analyzed)
        return result

    @staticmethod
    def _outputIds(analyzed: dict) -> list:
        """The Output nodes' ids, in canvas order."""
        return [php_strval(i) for i, node in dict(analyzed['byId']).items() if WorkflowGraphAnalyzer.typeOf(node) == 'output']

    @classmethod
    def _withSeveralOutputsA2A(cls, code: str, analyzed: dict) -> str:
        """The A2A orchestrator (shared by three targets) merges one Output: with several, MAF's copy gets every
        Output's parents and the editor's rule for the run's answer."""
        startId = php_strval(_first(analyzed.get('startNodeId'), ''))
        layout = CompiledA2AEmit.layout(analyzed)
        allParents = {php_strval(k): v for k, v in dict(analyzed.get('parents') or {}).items()}
        outputs = {}
        for id_ in cls._outputIds(analyzed):
            parents = [php_strval(p) for p in allParents.get(id_) or []]
            parents = [p for p in parents if p == startId or p in layout]
            outputs[id_] = parents or [startId]
        graphLine = "   # the canvas: layers, each node's kind and parents\n"
        frm = code.find('    if GRAPH["output"]:\n')
        last = '    return merged or unrouted\n'
        to = code.find(last)
        if frm == -1 or to == -1 or code.count(graphLine) != 1:
            raise RuntimeError('MAF: the A2A orchestrator no longer matches its Output merge')
        code = code[:frm] + T.severalOutputsPick__ret + '\n' + code[to + len(last):]
        return code.replace(graphLine, graphLine + 'OUTPUTS = ' + json_to_python(obj(outputs))
                            + '   # every Output node -> its parents\n')

    @staticmethod
    def _schemaNodes(analyzed: dict) -> dict:
        """The nodes whose final answer follows an output schema, by node id: { name, description, strict, schema }.
        A dispatcher is never one: its answer is its route (the editor's routing turn carries no schema either)."""
        menus = WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']
        out = {}
        for id_, ag in dict(analyzed.get('agents') or {}).items():
            schema = ag.get('output_schema') if isinstance(ag, dict) else None
            if isinstance(schema, dict) and php_strval(id_) not in menus:
                out[php_strval(id_)] = schema
        return out

    @classmethod
    def _refuseUnappliedSchemas(cls, analyzed: dict) -> None:
        """A compile refuses a node whose output schema this program cannot apply: a provider that cannot force one
        (GitHub Copilot mode is refused earlier, in CopilotCompile.apply)."""
        agents = {php_strval(k): v for k, v in dict(analyzed.get('agents') or {}).items()}
        for id_, schema in cls._schemaNodes(analyzed).items():
            ag = agents[id_]
            name = php_strval(_first(ag.get('name'), f'agent_{id_}'))
            provider = php_strval(_first(ag.get('provider'), 'claude'))
            output_schema.refuse_unsupported(schema, provider, name)

    @staticmethod
    def _editedOnce(code: str, edits: list, where: str) -> str:
        """code with each anchor replaced exactly once (edits: [(anchor, replacement)]); where names the block."""
        for anchor, with_ in edits:
            if code.count(anchor) != 1:
                raise RuntimeError(f'MAF: {where} no longer matches: ' + anchor.split('\n', 1)[0].strip())
            code = code.replace(anchor, with_)
        return code

    @classmethod
    def _withOutputSchemaExecutor(cls, block: str) -> str:
        """Output schemas: AgentNodeExecutor's agent turn forces the node's schema (a node without skills), else the
        last skill step does (SkillRuntime.run_step's output_schema)."""
        return cls._editedOnce(block, [
            (T.withOutputSchemaExecutor__ret, T.withOutputSchemaExecutor__ret_2),
            (T.withOutputSchemaExecutor__ret_3, T.withOutputSchemaExecutor__ret_4),
        ], 'the agent executor')

    @classmethod
    def _withOutputSchemaSkillStep(cls, block: str) -> str:
        """Output schemas: SkillRuntime.run_step forces the node's schema on its (inline) step when it is the last one."""
        return cls._editedOnce(block, [
            ("    async def run_step(cls, skill, prior, user_prompt, provider, model, max_tokens, temperature, thinking=None):\n",
             "    async def run_step(cls, skill, prior, user_prompt, provider, model, max_tokens, temperature, thinking=None,\n"
             "                       output_schema=None, node_name=\"\"):\n"),
            ("        \"skill skipped\", never to a stub replacing the node's real output.\n",
             "        \"skill skipped\", never to a stub replacing the node's real output.\n"
             "        `output_schema` (the node's, on its last step only) rides on this step's turn, as in the editor:\n"
             "        an inline step's answer is that JSON; a script skill runs its full process in ONE turn forced to\n"
             "        the schema, and a file its script declares (read_outputs) stays the output, else the JSON answer.\n"
             "        A step that cannot give that JSON fails the node instead of keeping `prior`.\n"),
            (T.withOutputSchemaSkillStep__ret, T.withOutputSchemaSkillStep__ret_2),
            # A script skill with the schema: no tool-less authoring turn (its answer must be the JSON, the
            # NEED-SCRIPTS reply cannot be), straight to the full process with the skill's tools.
            (T.withOutputSchemaSkillStep__ret_3, T.withOutputSchemaSkillStep__ret_4),
            (T.withOutputSchemaSkillStep__ret_5, T.withOutputSchemaSkillStep__ret_6),
            (T.withOutputSchemaSkillStep__ret_7, T.withOutputSchemaSkillStep__ret_8),
        ], 'the skill step')

    @classmethod
    def _withOutputSchemaA2A(cls, runNode: str) -> str:
        """Output schemas: an A2A server's run_node for a node with a schema (its agent turn or its last skill step)."""
        return cls._editedOnce(runNode, [
            ("async def _maf_agent_text(ad: dict, instructions: str, text: str, tools: list) -> str:\n"
             "    \"\"\"One MAF Agent turn with this node's provider, model, sampling and tools (as AgentNodeExecutor runs it).\"\"\"\n",
             "async def _maf_agent_text(ad: dict, instructions: str, text: str, tools: list, schema: dict | None = None) -> str:\n"
             "    \"\"\"One MAF Agent turn with this node's provider, model, sampling and tools (as AgentNodeExecutor runs it);\n"
             "    with `schema` (the node's output schema), its answer is that JSON.\"\"\"\n"),
            ("    return (await agent.run(text)).text or \"\"\n",
             "    if schema:\n"
             "        return OutputSchemas.answer(ad[\"name\"], await agent.run(text, options=OutputSchemas.run_options(schema)))\n"
             "    return (await agent.run(text)).text or \"\"\n"),
            (T.withOutputSchemaA2A__ret, T.withOutputSchemaA2A__ret_2),
        ], 'the A2A run_node')

    @staticmethod
    def _withCopilotPlaybookArm(support: str) -> str:
        """Copilot mode: the playbook interpreter's model factory (_make_llm, in MAF's copy of PlaybookEmit's support
        block) with its `copilot` arm -- a ChatOpenAI on the bridge -- in its docstring and its error text too."""
        edits = [
            ("      glm        → ChatOpenAI on https://api.z.ai/api/paas/v4\n",
             "      glm        → ChatOpenAI on https://api.z.ai/api/paas/v4\n"
             "      copilot    → ChatOpenAI on the program's copilot_bridge.py (COPILOT_BASE_URL)\n"),
            ("        case _:\n            raise RuntimeError(\n                f\"Unknown provider {provider!r}. Supported:",
             getattr(T, 'withCopilotPlaybookArm__________case____n____________raise_RuntimeError__n________________f__Unknown_provider__provider_r___Supported_')),
            ("Supported: claude, openai, gemini, grok, deepseek, kimi, glm.\"",
             "Supported: claude, openai, gemini, grok, deepseek, kimi, glm, copilot.\""),
        ]
        for anchor, with_ in edits:
            if support.count(anchor) != 1:
                raise RuntimeError('MAF: the playbook model factory no longer matches: ' + anchor.strip())
            support = support.replace(anchor, with_)
        return support

    @staticmethod
    def _withCopilotBridgeStart(code: str, where: str) -> str:
        """Copilot mode: code with the lines that give COPILOT_BASE_URL a value inserted right after its .env is
        read (COPILOT_GITHUB_TOKEN), before any model client is built: copilot_bridge.py, in the program folder,
        read by path and started on a free local port -- unless the environment already names one (an A2A agent
        server spawned by its launcher inherits the launcher's). Every name it binds is deleted again: the
        common.py exports its _ names too (`from common import *`)."""
        anchor = 'load_dotenv(os.path.join(_HERE, ".env"))   # this program folder only, never the runner python/.env\n'
        if code.count(anchor) != 1:
            raise RuntimeError(f"MAF: the load_dotenv line of {where} no longer matches")
        return code.replace(anchor, anchor + T.withCopilotBridgeStart__ret)

    @staticmethod
    def _withCopilotClient(block: str) -> str:
        """Copilot mode: ProviderClients.make() with a dedicated `copilot` branch ahead of OPENAI_COMPATIBLE: the
        client on COPILOT_BASE_URL with the key "copilot" (the bridge needs none, the OpenAI client requires one). An
        empty COPILOT_BASE_URL stops the run before any client is built: without a base the client would call
        OpenAI's own endpoint, and a Copilot program never reaches a provider directly."""
        anchor = '        if p in cls.OPENAI_COMPATIBLE:\n'
        if block.count(anchor) != 1:
            raise RuntimeError('MAF: the client factory no longer matches: ' + anchor.strip())
        return block.replace(anchor, (
            '        if p == "copilot":\n'
            "            # GitHub Copilot: the program's copilot_bridge.py, at COPILOT_BASE_URL (set at program start).\n"
            '            if not os.environ.get("COPILOT_BASE_URL"):\n'
            "                # Without a base the client would call OpenAI's own endpoint: a Copilot program never does.\n"
            '                raise RuntimeError(\n'
            '                    "GitHub Copilot: COPILOT_BASE_URL is empty, so no model can be reached. The program sets it "\n'
            '                    "when it starts copilot_bridge.py (in its folder); no provider is ever called directly.")\n'
            '            # The bridge takes no key; the OpenAI client requires one.\n'
            '            return ReasoningRoundTripClient(model=model, api_key="copilot", base_url=os.environ["COPILOT_BASE_URL"])\n'
        ) + anchor)

    def generatePackage(self, workflowId: int, userId: str | None = None) -> dict:
        """The compiled package: the same script, plus the run server that makes it conversational."""
        from app.agent_team.services.run_server_emitter import RunServerEmitter
        wf = self.workflowRepo.findById(workflowId)
        name = wf.getName() if wf else 'workflow'

        analyzed = self._analyzeWorkflow(workflowId, userId)
        analyzed['package'] = True
        docs = LangGraphPackage.startDocuments(analyzed.get('startDocuments') or [], self.startDocuments)
        analyzed['startDocuments'] = docs['docs']
        analyzed, nestedFiles = MAFWorkflowNodeEmit.documents(analyzed, self.startDocuments)
        workflowPy, commonPy, nodeFiles = self.packageFiles(analyzed)
        pkg = RunServerEmitter.package(
            {'code': workflowPy},
            name,
            'maf',
            'MAF run server (Python) -- serves the run protocol the SynergyAI frontend speaks',
            commonPy,
            True,   # api.py also runs the Start's cron / watch loop: POST /listen, GET /live
        )
        pkg['files'] = list(pkg['files']) + list(nodeFiles) + CompiledPackage.files(
            analyzed, self.skillsRoot if self.skillsRoot is not None else LangGraphPackage.defaultSkillsRoot(),
            list(docs['files']) + nestedFiles, MAFWorkflowNodeEmit.target(self.TARGET, analyzed))
        result = CompiledArchitectureDoc.attach(pkg, analyzed, 'maf', 'modular')
        result['files'] = MAFWorkflowNodeEmit.readme(result['files'], analyzed)
        return result

    @classmethod
    def emitMaf(cls, analyzed: dict) -> str:
        common, workflow = cls._mafParts(analyzed)
        return '\n\n'.join(common + workflow) + '\n'

    @classmethod
    def _mafParts(cls, analyzed: dict) -> list:
        """The script as [runtime parts, assembly parts]: the package's common.py and workflow.py, in the single file's order."""
        b = cls._banner
        cls._refuseUnappliedSchemas(analyzed)
        schemas = cls._schemaNodes(analyzed) != {}   # a node's output schema: OutputSchemas, and the turns that force it
        parts = []
        copilot = CopilotCompile.isCopilot(analyzed)
        parts.append(cls._withCopilotBridgeStart(cls._headerBlock(analyzed), 'the program header') if copilot
                     else cls._headerBlock(analyzed))
        parts.append(b('PROVIDER CLIENT FACTORY',
                       'Builds the MAF chat client + per-call ChatOptions for each agent',
                       'node. Every provider-specific detail lives here: endpoints,',
                       'credential env vars, and the hard API constraints (kimi/anthropic/',
                       'deepseek sampling rules). The node form Thinking attribute is',
                       'honored here. To support a new provider: add it to',
                       'ProviderClients.OPENAI_COMPATIBLE (or a dedicated branch in make).'))
        parts.append(cls._withCopilotClient(T.clientFactoryBlock__ret) if copilot else T.clientFactoryBlock__ret)
        if schemas:
            parts.append(b('OUTPUT SCHEMAS',
                           'A node with an output schema ends with that JSON: its run forces',
                           'it through MAF\'s response_format (AGENTS[...]["output_schema"]),',
                           'and its output is the answer as JSON text.'))
            parts.append(T.outputSchemaBlock__ret)
        if not php_empty(analyzed.get('usedCatalog')):
            parts.append(b('MCP SERVER REGISTRY',
                           'Baked at generation time from the workflow editor config.',
                           'Maps server URL -> metadata. If a server moves, update the URL here.'))
            parts.append('MCP_SERVERS = ' + json_to_python(analyzed['usedServers'], True))
            parts.append(b('TOOL CATALOG',
                           'Each entry maps a tool name to its MCP server URL and JSON Schema.',
                           'Only tools actually used by agents in this workflow are included.',
                           'To add a tool: add an entry here AND reference it in the node',
                           'metadata (AGENTS dict) below.'))
            parts.append('TOOL_CATALOG = ' + json_to_python(analyzed['usedCatalog'], True))
            parts.append(b('MCP CLIENT + TOOL WRAPPERS',
                           'HTTP JSON-RPC client for the MCP servers, one typed _tool_*',
                           'function per catalog entry, and _reported_mcp_call — the',
                           'progress wrapper that prints [tool] lines attributed to the',
                           'calling agent node (contextvar).'))
            parts.append(CompiledRuntimeEmit.mcpClientBlock(analyzed))
            parts.append(cls._mcpToolBuilderBlock(analyzed))
            parts.append('catalog = build_tools_from_catalog()')
        else:
            if not php_empty(analyzed.get('code')) or not php_empty(analyzed.get('playbooks')) \
                    or not php_empty(analyzed.get('package')):
                # No agent tools, but code nodes and playbook #Actions call MCP servers too.
                parts.append(b('MCP CLIENT',
                               'HTTP JSON-RPC client for the MCP servers the code nodes and',
                               "playbook #Actions call, with each server's headers (.env)."))
                parts.append(CompiledRuntimeEmit.mcpClientBlock(analyzed))
            parts.append('catalog = {}')
        parts.append(b('DOCUMENT CONVERTER',
                       'Turns a start-node attachment into markdown for the prompt.'))
        parts.append(PythonEmitHelpers.documentConverterBlock())
        needsSkills = any(not php_empty(ag.get('skills')) for ag in dict(analyzed['agents'] or {}).values())
        if needsSkills:
            parts.append(b('SKILL RUNTIME',
                           'Runs folder-backed skills (SKILL.md + scripts) as mandatory',
                           'post-agent steps. SkillRuntime implements the two-phase design:',
                           'phase A authors the deliverable as plain text, the runtime',
                           'stages it deterministically, phase B runs the skill script',
                           'with path-only arguments (or a full SKILL.md-driven process',
                           'for script-first skills). A failed step degrades to "skill',
                           'skipped" — it can never destroy the node output.'))
            parts.append(PythonEmitHelpers.skillDepsBlock())   # SKILLS_DIR + _ensure_skill_deps
            if analyzed.get('package'):
                parts.append('SKILLS_DIR = os.environ.get("SYNERGYAI_SKILLS_DIR") or os.path.join(PACKAGE_DIR, "skills")   # the package\'s own skills/')
            parts.append(cls._withOutputSchemaSkillStep(cls._skillRunnerBlock()) if schemas else cls._skillRunnerBlock())
        if not php_empty(analyzed.get('playbooks')):
            parts.append(b('PLAYBOOK NODES',
                           'A playbook node is an interpreter, not an agent: the model',
                           're-decides each round from the running transcript, with the',
                           'native verbs, the human gates, one tool per bound #Action and',
                           'a stub per unbound one. The node output is that transcript.'))
            support = PlaybookEmit.supportBlock(False)   # _call_mcp_tool: the MCP client above
            parts.append(cls._withCopilotPlaybookArm(support) if copilot else support)
            parts.append(PlaybookEmit.runtimeBlock())
            parts.append(T.playbookOutcomeBlock__ret)
            parts.append('PLAYBOOKS = {}   # node id -> playbook, filled by workflow.py from agents/'
                         if not php_empty(analyzed.get('split')) else PlaybookEmit.metadataBlock(analyzed['playbooks']))
        if not php_empty(analyzed.get('code')):
            parts.append(b('CODE NODES',
                           'A code node runs its own Python run(input, call_tool) through the',
                           'harness the workflow editor runs (CODE_HARNESS, a copy): no model.',
                           "CODE_NODES: each node's exits, MCP servers, timeout and code."))
            parts.append(CompiledRuntimeEmit.codeHarnessBlock(not php_empty(analyzed.get('package'))))
            parts.append(CompiledRuntimeEmit.codeNodesLiteral(analyzed))
        if not php_empty(WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']):
            parts.append(b('DECISION-MODEL ROUTING',
                           'A dispatcher whose routing names a decision model (Jev...) asks it',
                           'and runs the child it names: no LLM turn. The adapters are the',
                           "LangGraph target's, copied. DECISIONS: each dispatcher's settings."))
            parts.append(CompiledRuntimeEmit.decisionBlock(analyzed))
        parts.append(b('RUN EVENTS',
                       "Each node's start and completion (a code node's exit, a",
                       "dispatcher's route) go to GRAPH_RECORDER when the package's",
                       "listener set one: runs/ and GET /live, the editor's live canvas."))
        parts.append(CompiledRuntimeEmit.recordingBlock(analyzed) + '\n\n\n' + CompiledRuntimeEmit.idRecordingHelpers())
        parts.append(b('FROZEN NODE METADATA + EXECUTORS',
                       'AGENTS: per-node settings verbatim from the editor forms.',
                       'ProgressReporter: console liveness (banner, node lines, heartbeat,',
                       'RUN SUMMARY). StartExecutor / AgentNodeExecutor / OutputNodeExecutor:',
                       'the graph node implementations (fan-in barrier -> agent -> skills).',
                       "To change a node's provider/model/tools: edit the workflow in the",
                       'editor and re-generate — do not hand-edit AGENTS.'))
        executors = cls._withOutputSchemaExecutor(cls._agentsBlock(analyzed)) if schemas else cls._agentsBlock(analyzed)
        nested = MAFWorkflowNodeEmit.has(analyzed)   # Workflow nodes (expanded): their entries, exits and nodes
        parts.append(MAFWorkflowNodeEmit.executors(executors) if nested else executors)
        if nested:
            parts.append(b('WORKFLOW NODES',
                           'A workflow used as a step: an entry, a copy of its nodes and an',
                           'exit. Inside it the "original request" is what the entry received,',
                           'a failure names the workflow and the node, and ending without',
                           'reaching the exit fails the run.'))
            parts.append(MAFWorkflowNodeEmit.block(analyzed))
        # globalsBlock MUST precede orchestrationBlock (DEFAULT_PROMPT is a default parameter value).
        parts.append(b('WORKFLOW GLOBALS',
                       'Identity + the Start node prompt baked as DEFAULT_PROMPT',
                       '(CLI args override it) + output storage settings.'))
        parts.append(cls._globalsBlock(analyzed))
        workflowFrom = len(parts)   # from here on: the assembly (workflow.py in the package)
        parts.append(b('GRAPH ASSEMBLY',
                       'create_workflow() reconstructs the editor canvas 1:1 on the MAF',
                       'graph API: one executor per node, one add_edge per drawn',
                       'connection. MAF schedules execution from this topology.'))
        parts.append(cls._orchestrationBlock(analyzed))
        parts.append(b('RUN WORKFLOW',
                       'The run-server contract: build the graph, run it once, return the',
                       'terminal output unmodified. The CLI entry below is the only',
                       'caller inside this file; api.py (the compiled package) is the',
                       'other.'))
        parts.append(MAFWorkflowNodeEmit.runWorkflow(T.runWorkflowBlock__ret) if nested else T.runWorkflowBlock__ret)
        parts.append(cls._packageCli(analyzed, T.mafParts__ret)
                     if not php_empty(analyzed.get('package')) else T.entryBlock__ret)
        return [parts[:workflowFrom], parts[workflowFrom:]]

    @classmethod
    def _packageCli(cls, analyzed: dict, cliHooks: str) -> str:
        """The package's listener and CLI; with a dispatcher, its failure ends a one-off run like the single file's."""
        cli = CompiledRuntimeEmit.packageListenBlock(cliHooks)
        if php_empty(WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']):
            return cli
        anchor = "        except ErrorExitTaken as e:\n"
        return cls._editedOnce(cli, [(anchor, "        except RuntimeError as e:   # a dispatcher that failed (in a workflow step too): no traceback\n"
                                      "            if not (isinstance(e, DispatcherFailed) or isinstance(e.__cause__, DispatcherFailed)):\n"
                                      "                raise\n"
                                      "            sys.exit(1 if a.quiet else \"\\n=== WORKFLOW STOPPED ===\\n\" + str(e))\n" + anchor)],
                               "the package CLI's error handling")

    @classmethod
    def packageFiles(cls, analyzed: dict) -> list:
        """Agents in separate files: [workflow.py, common.py, agents/ files] (CompiledRuntimeEmit.tablePackage)."""
        analyzed = dict(analyzed)
        analyzed['split'] = True
        common, assembly = cls._mafParts(analyzed)
        return CompiledRuntimeEmit.tablePackage(analyzed, common, assembly, {
            'NODE': ['AGENTS', cls.agentLiterals(analyzed)],
            'CODE_NODE': ['CODE_NODES', CompiledRuntimeEmit.codeNodeLiterals(analyzed)],
            'DECISION': ['DECISIONS', {str(k): json_to_python(d) for k, d in dict(analyzed.get('decisions') or {}).items()}],
            'PLAYBOOK': ['PLAYBOOKS', {str(k): json_to_python(pd, True) for k, pd in dict(analyzed.get('playbooks') or {}).items()}],
        }, {}, 'Microsoft Agent Framework', 'its settings for the MAF executors', 'the executor classes')

    @classmethod
    def skillRunnerBlockForTest(cls) -> str:
        """Expose skillRunnerBlock for test/inspection (test seam)."""
        return cls._skillRunnerBlock()

    @staticmethod
    def _banner(title: str, *lines: str) -> str:
        """A boxed section-banner comment naming the section and what it is for."""
        bar = '# ' + '=' * 62
        return '\n'.join([bar, '# ' + title] + ['# ' + ln for ln in lines] + [bar])

    @staticmethod
    def _mcpToolBuilderBlock(analyzed: dict) -> str:
        """Concrete _tool_* functions + build_tools_from_catalog(); catalog entries map to the plain function."""
        functions = []
        catalogEntries = []
        for toolName, spec in dict(analyzed['usedCatalog']).items():
            toolName = php_strval(toolName)
            description = php_strval(_first(spec.get('description'), toolName))
            inputSchema = spec.get('input_schema') if isinstance(spec.get('input_schema'), dict) else {}
            properties = dict(inputSchema['properties']) if isinstance(inputSchema.get('properties'), dict) \
                else ({str(i): v for i, v in enumerate(inputSchema['properties'])}
                      if isinstance(inputSchema.get('properties'), list) else {})
            required = inputSchema['required'] if isinstance(inputSchema.get('required'), (list, dict)) else []
            if isinstance(required, dict):
                required = list(required.values())
            serverUrl = php_strval(_first(spec.get('server_url'), ''))

            safeName = re.sub(r'[^A-Za-z0-9_]', '_', toolName)
            if re.match(r'[0-9]', safeName):
                safeName = '_' + safeName
            fnName = '_tool_' + safeName

            requiredSet = {php_strval(r) for r in required}
            ident = re.compile(r'[A-Za-z_][A-Za-z0-9_]*\Z')

            validRequired: dict = {}
            validOptional: dict = {}
            hasExtra = False
            for pname in required:
                pname = php_strval(pname)
                if pname not in properties:
                    continue
                if ident.match(pname) and pname not in _PY_KEYWORDS:
                    validRequired[pname] = properties[pname] if isinstance(properties[pname], dict) else {}
                else:
                    hasExtra = True
            for pname, pspec in properties.items():
                pname = php_strval(pname)
                if pname in requiredSet:
                    continue
                if ident.match(pname) and pname not in _PY_KEYWORDS:
                    validOptional[pname] = pspec if isinstance(pspec, dict) else {}
                else:
                    hasExtra = True

            def _type(pspec):
                """$typeMap[$pspec['type'] ?? ''] ?? 'str' -- an array "type" (["string", "null"]) is an illegal offset."""
                t = pspec.get('type')
                if isinstance(t, (list, dict)):
                    raise TypeError('Illegal offset type')
                return _TYPE_MAP.get(t, 'str') if isinstance(t, str) else 'str'

            params = [f'{p}: {_type(s)}' for p, s in validRequired.items()]
            params += [f'{p}: {_type(s)} = None' for p, s in validOptional.items()]
            if hasExtra:
                params.append('**extra')
            paramStr = ', '.join(params)
            allValidProps = {**validRequired, **validOptional}

            safeDesc = description.replace('"""', '\\"\\"\\"')
            doc = f'    """{safeDesc}'
            if allValidProps:
                doc += '\n\n    Args:'
                for pname, pspec in allValidProps.items():
                    pDesc = php_strval(_first(pspec.get('description'), ''))
                    doc += f'\n        {pname}: {pDesc}'
            doc += '\n    """'

            pyUrl = py_str(serverUrl)
            pyName = py_str(toolName)
            if allValidProps or hasExtra:
                argPairs = [f'"{p}": {p}' for p in allValidProps]
                if hasExtra:
                    argDict = '{**' + '{' + ', '.join(argPairs) + '}' + ', **extra}'
                else:
                    argDict = '{' + ', '.join(argPairs) + '}'
                body = f'    _args = {{k: v for k, v in {argDict}.items() if v is not None}}\n'
                body += f'    return _reported_mcp_call({pyUrl}, {pyName}, _args)'
            else:
                body = f'    return _reported_mcp_call({pyUrl}, {pyName}, {{}})'

            functions.append(f'def {fnName}({paramStr}) -> str:\n{doc}\n{body}')
            catalogEntries.append(f'        {py_str(toolName)}: {fnName}')

        out = T.mcpToolBuilderBlock__out
        if functions:
            out += '\n\n'.join(functions) + '\n\n'
        if catalogEntries:
            out += 'def build_tools_from_catalog() -> dict:\n'
            out += '    return {\n'
            out += ',\n'.join(catalogEntries) + ',\n'
            out += '    }'
        else:
            out += 'def build_tools_from_catalog() -> dict:\n'
            out += '    return {}'
        return out

    @staticmethod
    def _headerBlock(analyzed: dict) -> str:
        def esc(s: str) -> str:
            return s.replace('"""', "'''").replace('\\', '\\\\')
        name = esc(php_strval(analyzed['workflow']['name']))
        docBody = esc(PythonEmitHelpers.workflowDocBlock({
            'target': 'Microsoft Agent Framework (Python) -- WorkflowBuilder graph, one Executor per node',
            'dispatch_supported': True,
            'workflow': analyzed['workflow'],
            'nodes': MAFWorkflowNodeEmit.docNodes(PlaybookEmit.docNodes(analyzed), analyzed),
            'edges': [[e['from'], e['to']] for e in list((analyzed.get('edges') or {}).values()
                                                       if isinstance(analyzed.get('edges'), dict)
                                                       else (analyzed.get('edges') or []))],
            'layers': _first(analyzed.get('layers'), []),
            'data_flow': T.dataFlowDoc__ret,
            'run': {
                'deps': [CompiledPackage.PIP_REQUIREMENTS] if not php_empty(analyzed.get('package'))
                else [CompiledPackage.pipInstall(analyzed, MAFGenerator.TARGET)],
                'usage': 'python ' + ('workflow.py' if not php_empty(analyzed.get('package')) else _filename(analyzed)) + ' "your prompt here"',
            },
            'storage': {'enabled': not php_empty(analyzed.get('outputStorageEnabled')),
                        'folder': analyzed.get('outputFolder')},
        }))
        return (f'"""Standalone Microsoft Agent Framework workflow: {name}\n'
                '\n'
                f'{docBody}\n'
                '"""\n' + _HEADER_IMPORTS)

    @staticmethod
    def _skillRunnerBlock() -> str:
        """skillFsSyncBlock() (the shared sync skill FS) + the MAF-specific SkillRuntime class."""
        return PythonEmitHelpers.skillFsSyncBlock() + T.skillRunnerBlock__mafSpecific

    @classmethod
    def agentLiterals(cls, analyzed: dict) -> dict:
        """Each agent node's AGENTS entry as a Python dict literal, by node id (agents in separate files)."""
        a = dict(analyzed)
        a.setdefault('literalsOut', True)
        return cls._agentsBlock(a)

    @staticmethod
    def _agentsBlock(analyzed: dict):
        entries = []
        literals: dict = {}
        defaultModels = dict(analyzed.get('providerDefaultModels') or {})
        schemaNodes = MAFGenerator._schemaNodes(analyzed)
        docById = {}
        for dn in PlaybookEmit.docNodes(analyzed):
            docById[str(dn['id'])] = dn
        for id_, ag in dict(analyzed['agents'] or {}).items():
            sid = php_strval(id_)
            if sid in docById:
                entries.append(PythonEmitHelpers.nodeCommentBlock(docById[sid], '    '))
            instr = php_strval(_first(ag.get('systemPrompt'), ''))
            # Node forms store tool names with the runtime 'mcp_' prefix; the catalog is keyed unprefixed.
            tools = []
            for t in list(_first(ag.get('tools'), []) or []):
                t = php_strval(t)
                if t.startswith('mcp_'):
                    t = t[4:]
                tools.append('catalog.get(' + py_str(t) + ')')
            toolsPy = '[' + ', '.join(tools) + ']'
            skillsPy = json_to_python(_first(ag.get('skills'), []))
            prov = php_strval(_first(ag.get('provider'), 'claude')).lower()
            canon = {'anthropic': 'claude', 'google': 'gemini'}.get(prov, prov)
            model = php_strval(_first(ag.get('model'), ''))
            if model == '':
                model = php_strval(_first(defaultModels.get(canon), defaultModels.get(prov), ''))
            thinking = ag.get('thinking')
            literals[sid] = ('{'
                             + '"name": ' + py_str(php_strval(_first(ag.get('name'), 'node ' + sid))) + ', '
                             + '"provider": ' + py_str(php_strval(_first(ag.get('provider'), 'claude'))) + ', '
                             + '"model": ' + py_str(model) + ', '
                             + '"instructions": ' + py_str(instr) + ', '
                             + '"tools": ' + toolsPy + ', '
                             + '"skills": ' + skillsPy + ', '
                             + '"max_tokens": ' + str(php_intval(_first(ag.get('max_tokens'), 4096))) + ', '
                             + '"temperature": ' + json_encode(php_floatval(_first(ag.get('temperature'), 0.7))) + ', '
                             + '"thinking": ' + (py_str(thinking) if thinking in ('on', 'off') else 'None')
                             # The node's output schema ({ name, description, strict, schema }): only on a node that has one.
                             + (', "output_schema": ' + py_literal(schemaNodes[sid]) if sid in schemaNodes else '')
                             + '}')
            entries.append('    ' + py_str(sid) + ': ' + literals[sid] + ',')
        agents = ('AGENTS = {}   # node id -> settings, filled by workflow.py from agents/'
                  if not php_empty(analyzed.get('split')) else 'AGENTS = {\n' + '\n'.join(entries) + '\n}')
        if not php_empty(analyzed.get('literalsOut')):
            return literals

        runner = T.agentsBlock__runner
        if php_empty(analyzed.get('code')):
            # No code node: no CodeNodeExecutor (it reads CODE_NODES and CODE_HARNESS).
            frm = runner.find('class CodeNodeExecutor(Executor):')
            runner = runner[:frm] + runner[runner.find('class OutputNodeExecutor(Executor):'):]
        agentsDoc = ('# Frozen per-node metadata from the visual editor (one entry per agent\n'
                     '# node): display name, provider/model, system instructions, MCP tool\n'
                     "# selection, bound skills, and the node form's sampling settings.\n"
                     '# AgentNodeExecutor reads this by node_id; Start/Output have no entry.')
        return agentsDoc + '\n' + agents + '\n\n\n' + runner

    @staticmethod
    def _globalsBlock(analyzed: dict) -> str:
        """DEFAULT_PROMPT + workflow/storage globals (before orchestrationBlock)."""
        sp = py_str(php_strval(analyzed['startPrompt']))
        wfName = py_str(php_strval(analyzed['workflow']['name']))
        wfId = php_intval(analyzed['workflow']['id'])
        enabled = 'True' if not php_empty(analyzed.get('outputStorageEnabled')) else 'False'
        folderV = analyzed.get('outputFolder')
        folder = py_str(php_strval(folderV)) if not php_empty(folderV) else 'None'
        watch = analyzed.get('defaultWatch')
        cron = analyzed.get('defaultCron')
        return (f'DEFAULT_PROMPT = {sp}\n'
                f'WORKFLOW_NAME = {wfName}\n'
                f'WORKFLOW_ID = {wfId}\n'
                f'OUTPUT_STORAGE_ENABLED = {enabled}\n'
                f'OUTPUT_FOLDER = {folder}\n'
                'START_MODE = ' + py_str(php_strval(_first(analyzed.get('startMode'), 'prompt'))) + '\n'
                'DEFAULT_CRON = ' + ('None' if cron is None else py_str(php_strval(cron))) + '\n'
                'DEFAULT_WATCH = ' + ('None' if watch is None
                                      else json_to_python({'server': watch['server'], 'tool': watch['tool'],
                                                           'args': obj(watch['args'])})))

    @staticmethod
    def _orchestrationBlock(analyzed: dict) -> str:
        """create_workflow(): the editor canvas reconstructed 1:1 on MAF's graph API."""
        menus = WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']
        startId = php_strval(_first(analyzed.get('startNodeId'), ''))
        # Every Output node is a fan-in sink; the first keeps the plain name.
        outIds = MAFGenerator._outputIds(analyzed)
        outId = outIds[0] if outIds else ''
        if outId == '':
            # As the editor, which does not run such a workflow.
            raise RuntimeError('Workflow must have an Output node: add one, connect the last step to it '
                               'and compile again.')

        vars_ = {startId: 'start_node'}
        vars_[outId] = 'output_node'
        used = {'start_node': True, 'output_node': True}
        displayName = {startId: 'Start'}
        displayName[outId] = 'Output'
        for id_ in outIds[1:]:
            vars_[id_] = 'output_node_' + id_
            used[vars_[id_]] = True
            displayName[id_] = 'Output ' + id_
        pbLabels: dict = {}
        for pid, pd in dict(analyzed.get('playbooks') or {}).items():
            pbLabels[str(pid)] = {'name': php_strval(_first(pd.get('display'), 'playbook ' + str(pid)))}
        for cid, cd in dict(analyzed.get('code') or {}).items():
            pbLabels[str(cid)] = {'name': php_strval(cd['display'])}
        # A workflow used as a step: its entry and exit are executors too.
        nested = MAFWorkflowNodeEmit.facts(analyzed)
        exitNames = {e[0]: e[3] for e in nested['exits']}
        for wid, w in nested['entries'].items():
            pbLabels[wid] = {'name': php_strval(w['name'])}
        for wid, name in exitNames.items():
            pbLabels[wid] = {'name': php_strval(name)}
        union = {str(k): v for k, v in dict(analyzed['agents'] or {}).items()}
        for k, v in pbLabels.items():
            if k not in union:
                union[k] = v
        for id_, ag in union.items():
            label = php_strval(_first(ag.get('name'), 'node ' + id_))
            displayName[id_] = label
            v = re.sub(r'[^a-z0-9]+', '_', label, flags=re.IGNORECASE | re.ASCII).strip('_').lower()
            if v == '' or re.match(r'[0-9]', v):
                v = 'node_' + id_
            if v in used:
                v += '_' + id_
            used[v] = True
            vars_[id_] = v

        parents = analyzed['parents']
        code = analyzed.get('code') or {}
        playbooks = analyzed.get('playbooks') or {}

        def parents_of(key, nid):
            got = _first(parents.get(key), parents.get(nid) if not isinstance(nid, str) else None, [])
            return list(got.values()) if isinstance(got, dict) else list(got)

        layers = analyzed['layers']
        layers = list(layers.values()) if isinstance(layers, dict) else list(layers)
        inst = ['    # -- nodes (one executor per canvas node) --------------------------------',
                '    start_node = StartExecutor(node_id=' + py_str(startId) + ')']
        edges = []
        for layer in layers:
            for nid in (list(layer.values()) if isinstance(layer, dict) else list(layer)):
                key = php_strval(nid)
                if key == startId or key not in vars_:
                    continue
                pKept = [p for p in parents_of(key, nid) if php_strval(p) == startId or php_strval(p) in vars_]
                pPy = '[' + ', '.join(py_str(php_strval(p)) for p in pKept) + ']'
                dn = displayName[key].replace('"', "'")
                if key in outIds:
                    inst.append('    ' + vars_[key] + ' = OutputNodeExecutor(parents=' + pPy + ', node_id=' + py_str(key)
                                + ('' if key == outId else ', id=' + py_str(vars_[key])) + ')')
                elif key in nested['entries'] or key in exitNames:
                    entry = key in nested['entries']
                    wf = nested['nested'][key]['workflow'].replace('"', "'").replace('\n', ' ')
                    inst.append('    ' + vars_[key] + (' = WorkflowEntryExecutor(node_id=' if entry else ' = WorkflowExitExecutor(node_id=')
                                + py_str(key) + ', parents=' + pPy + ', id=' + py_str(vars_[key])
                                + ('' if entry else ', name=' + py_str(php_strval(exitNames[key]))) + ')'
                                + '  # workflow "' + wf + '" -- ' + ('ENTRY' if entry else 'EXIT'))
                elif key in code:
                    inst.append('    ' + vars_[key] + ' = CodeNodeExecutor(node_id=' + py_str(key)
                                + ', parents=' + pPy + ', id=' + py_str(vars_[key]) + ')' + '  # "' + dn + '" -- CODE')
                elif key in playbooks:
                    inst.append('    ' + vars_[key] + ' = PlaybookNodeExecutor(node_id=' + py_str(key)
                                + ', parents=' + pPy + ', id=' + py_str(vars_[key]) + ')' + '  # "' + dn + '" -- PLAYBOOK')
                elif key in menus:
                    menuPy = '[' + ', '.join('(' + py_str(php_strval(t['id'])) + ', ' + py_str(php_strval(t['name'])) + ')'
                                             for t in menus[key]) + ']'
                    inst.append('    ' + vars_[key] + ' = DispatcherNodeExecutor(node_id=' + py_str(key)
                                + ', parents=' + pPy + ', id=' + py_str(vars_[key]) + ', menu=' + menuPy + ')'
                                + '  # "' + dn + '" -- DISPATCHER')
                else:
                    inst.append('    ' + vars_[key] + ' = AgentNodeExecutor(node_id=' + py_str(key)
                                + ', parents=' + pPy + ', id=' + py_str(vars_[key]) + ')' + '  # "' + dn + '"')
                if key in nested['nested']:   # a node inside a workflow: its failure names both
                    inst[-1] = re.sub(r'= (Agent|Dispatcher|Code|Playbook)NodeExecutor\(', r'= Nested\1NodeExecutor(', inst[-1])
        edges.append('    # -- edges (one add_edge per drawn connection) ---------------------------')
        for layer in layers:
            for nid in (list(layer.values()) if isinstance(layer, dict) else list(layer)):
                key = php_strval(nid)
                if key == startId or key not in vars_:
                    continue
                for p in parents_of(key, nid):
                    pKey = php_strval(p)
                    if pKey not in vars_:
                        continue
                    edges.append('    builder.add_edge(' + vars_[pKey] + ', ' + vars_[key] + ')'
                                 + '  # ' + displayName.get(pKey, pKey).replace('"', "'")
                                 + ' -> ' + displayName.get(key, key).replace('"', "'"))

        sinks = ', '.join(vars_[i] for i in outIds)
        body = ('\n'.join(inst)
                + "\n\n    # -- graph assembly: Start is the entry executor; the Output executor is"
                + "\n    # -- explicitly declared as the workflow's output source (output_from)."
                + '\n    builder = WorkflowBuilder(start_executor=start_node, output_from=[' + sinks + '])\n'
                + '\n'.join(edges))
        return ('def create_workflow():\n'
                '    """Reconstruct the visual editor canvas on MAF\'s graph API, 1:1.\n'
                '\n'
                '    Reading this function IS reading the canvas: every executor below is\n'
                '    one node (variable named after it), every add_edge is one drawn\n'
                '    connection. MAF\'s engine schedules execution from this topology --\n'
                '    nodes whose parents are all done run concurrently -- and the Output\n'
                '    executor\'s yield becomes the workflow result.\n'
                '    """\n'
                f'{body}\n'
                '\n'
                '    return builder.build()')


# MAFGenerator.php headerBlock(): the interpolating heredoc's text after the module docstring.
_HEADER_IMPORTS = '''import asyncio
import json
import os
import subprocess
import sys
import threading
import time
import traceback
import urllib.request
from dataclasses import dataclass
try:
    from typing import Never  # Python 3.11+
except ImportError:          # pragma: no cover
    from typing_extensions import Never

import httpx
from dotenv import load_dotenv
from agent_framework import (
    Agent,
    ChatOptions,
    Executor,
    FunctionTool,
    ToolMode,
    WorkflowBuilder,
    WorkflowContext,
    handler,
)
from agent_framework.anthropic import AnthropicClient
from agent_framework.openai import OpenAIChatCompletionClient

# MAF does not auto-load .env. Provider keys and MCP headers come only from the .env in this program's
# folder, never from the runner's python/.env. load_dotenv never overrides a variable already set.
_HERE = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(_HERE, ".env"))   # this program folder only, never the runner python/.env
PACKAGE_DIR = _HERE   # this program's folder: code/, skills/, start_documents/ and outputs/ are relative to it'''
