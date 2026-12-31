import { CopilotAccess } from '../Services/CopilotAccess';
import { normalizeOutputSchema } from '../Services/OutputSchema';
import { randomBytes } from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { sql } from 'kysely';
import { db } from '../db/pools';
import { resolvePricing, PricingUnavailableError } from '../Services/PricingResolver';
import { Workflow } from './WorkflowRepository';
import { WorkflowGraphRepository } from './WorkflowRepository';
import { Agent, AgentRepository } from './AgentRepository';
import { AgentRunner } from './AgentRunner';
import { StreamContext } from './StreamContext';
import { PromptTemplateProcessor } from './PromptTemplateProcessor';
import { WorkflowSchemaRepository } from './WorkflowSchemaRepository';
import { SkillToolBridge } from './SkillToolBridge';
import { jsonU } from './compiler/php';
import { SkillToolChoice } from './SkillToolChoice';
import { WorkflowRunLog } from './WorkflowRunLog';
import { WorkflowOutputStorage } from './WorkflowOutputStorage';
import { ExecutionTraceStore } from './ExecutionTraceStore';
import { SessionSearchService } from './SessionSearchService';
import { WorkflowGraphAnalyzer } from './WorkflowGraphAnalyzer';
import { GraphAnalyzer } from './compiler/GraphAnalyzer';
import { DispatchRouting, DispatchTarget } from './DispatchRouting';
import { DecisionOutcome, DecisionRouter, DEFAULT_CONFIDENCE_FLOOR } from './DecisionRouter';
import { DecisionKeyResolver, ResolvedDecisionKey } from '../Services/DecisionKeyResolver';
import { DecisionRouters } from '../Services/DecisionRouters';
import { DecisionUsage } from '../Services/DecisionUsage';
import { config as envConfig } from '../config/env';
import { ApiKeyCrypto, ApiKeyKeys } from '../Services/ApiKeyCrypto';
import { CodeNodeStep } from './CodeNodeStep';
import { CodeNodeExecutor } from './CodeNodeExecutor';
import { CodeNodeEmit } from './CodeNodeEmit';
import { PlaybookNodeRunner } from './PlaybookNodeRunner';
import { PlaybookSource } from './PlaybookSource';
import { PlaybookOutcome } from './PlaybookOutcome';
import { ModelCheck, CheckedAgent } from './ModelCheck';

/**
 * Faithful port of the start/agent/output execution paths of
 * src/AgentTeam/Services/GraphWorkflowRunner.php (the run() orchestration loop, sequential AND
 * implicit-parallel flow, prompt/variable templating, execution recording, and the SSE event
 * emission). Covers essentially all real workflows.
 *
 * Provider invocation reuses the already-ported AgentRunner (run(), non-streaming). The workflow's
 * AgentRunner has NO StreamContext set, so the agent does NOT emit its own agent_start/agent_complete
 * frames inside a workflow run — matching the captured PHP wire sequence (NONE). The agent's final
 * text becomes the node output and node_trace.final_text.
 *
 * DEFERRED / STUBBED (see inline comments + report):
 *  - SkillToolBridge / folder-backed skill agents / client-tool round-trip: IMPLEMENTED. node_trace's
 *    skill_* fields are populated from skillResultByNode (stashed at the bridge await sites) for
 *    skill-bound agent nodes; non-skill agents still get PHP's default null skill_* values.
 *  - WorkflowOutputStorage: IMPLEMENTED (see WorkflowOutputStorage.ts) — saveOutput() is called after
 *    every run exactly like PHP (best-effort, errors swallowed). The universalFS provider path is a
 *    documented no-op stub (PHP's universalFS is an in-process PHP library, not network-reachable
 *    from Node — see that file's class doc); the LOCAL-FILESYSTEM fallback, which is what every known
 *    deployment actually exercises today, is fully ported.
 *  - ExecutionTraceStore DB persistence: IMPLEMENTED — recordExecutionTrace() awaits
 *    ExecutionTraceStore.insert() (fail-soft: insert() never throws, and the call is additionally
 *    wrapped so a future throw can't break the run) before emitting the node_trace SSE wire event.
 *  - archiveRunToConversationContexts: IMPLEMENTED (see SessionSearchService.ts) — inserts the
 *    finished run into `conversation_contexts` (same DB `db` already points at — see that
 *    file's recon note) via SessionSearchService.archiveRun(), reproducing buildArchiveOutput/
 *    pickMarkdownAgentOutput/isHtmlShaped exactly. One documented gap: PHP's HTML→markdown
 *    conversion (league/html-to-markdown) has no ported npm equivalent wired in, so the
 *    HTML-shaped branch takes PHP's own "class not installed" fallback (log + walk back to
 *    the most recent non-HTML agent output) — never silently drops the archive. Fail-soft:
 *    wrapped in try/catch at the call site exactly like PHP, never fails the run.
 *  - WorkflowRunLog JSONL persistence: IMPLEMENTED (see WorkflowRunLog.ts) — every node/workflow event
 *    is appended to storage/workflow-runs/{runId}.jsonl BEFORE the SSE emit, exactly like PHP's
 *    GraphWorkflowRunner::emitNodeEvent/emitWorkflowEvent (lines ~194/236). Read back via
 *    WorkflowController.runEvents / GET /api/v1/workflows/runs/{runId}/events.
 *  - Node types: start/agent/output/code as PHP (code nodes via CodeNodeExecutor, the shared python
 *    harness; dispatcher agents route via DispatchRouting, with the model or a decision model);
 *    agent-template throws the same message; playbook nodes run unattended through PlaybookNodeRunner
 *    (done/failed exits); anything else takes PHP's default branch ({type, output: null}).
 *  - Attached documents (buildDocumentsContext): IMPLEMENTED. Reads locally-stored docs from
 *    the scratch-file reference / inline_documents map (both already threaded through run()'s
 *    parameters), and remote/cloud docs from the LOCAL-FILESYSTEM fallback path (matching
 *    WorkflowOutputStorage's precedent). PHP's universalFS adapter (getDocumentStorageAdapter)
 *    is a same-process PHP library, NOT reachable from Node (see that method's TODO) — when a
 *    remote-stored doc's bytes only exist behind universalFS, this logs a warning and returns
 *    null/'' rather than silently dropping it. PDF text extraction shells out to `pdftotext`
 *    (falls back to the same regex-based basicPdfTextExtract PHP uses when the binary is
 *    unavailable).
 *  - Output-schema CONSTRAINED decoding: AgentRunner has no schema carrier, so the LLM is not actually
 *    constrained; the post-hoc JSON parse of the output is still reproduced.
 *  - True curl_multi parallelism: parallel agent nodes are dispatched concurrently via Promise.all then
 *    their completion events are emitted in node-list order (deterministic), reproducing PHP's per-node
 *    emission pattern (node_start upfront, then node_log/node_complete/node_trace).
 *  - Parallel client-side skill (run_skill_script) round-trip: IMPLEMENTED. executeAgentsInParallel now
 *    runs a bounded (10-round, ~120s) tool loop that forces run_skill_script on each skill-bound agent's
 *    FIRST round (SkillToolChoice.forProvider) and uses the emit-ALL-then-await-ALL pattern
 *    (SkillToolBridge) so every parallel agent's browser skill is dispatched before any awaitResult —
 *    the browser worker pool runs them concurrently. Mirrors PHP executeAgentsInParallel /
 *    makeParallelLLMCalls / emitClientToolCallInParallel / awaitClientToolResultInParallel. Non-skill
 *    parallel agents settle in round 0 exactly as before.
 */

/** Pure formatters mirroring NodeLogFormat.php (the node_log `message`). */
const NodeLogFormat = {
  callingProvider(provider: string, model: string | null): string {
    return model !== null && model !== '' ? `calling ${provider} (${model})` : `calling ${provider}`;
  },
  modelRespondedText(): string {
    return 'model responded with text';
  },
  modelRequestedTool(tool: string): string {
    return `model requested ${tool}`;
  },
  /** billing 'copilot_plan': the GitHub Copilot plan paid the call, no price is shown. */
  completed(tokens: number, costUsd: number | null, billing: string | null = null): string {
    if (costUsd === null && billing === 'copilot_plan') return `completed (${tokens} tok, Copilot plan)`;
    return costUsd !== null
      ? `completed (${tokens} tok, $${costUsd.toFixed(4)})`
      : `completed (${tokens} tok)`;
  },
  runningSkill(dir: string): string {
    return `running skill ${dir}`;
  },
  skillFinished(exitCode: number | null, bytes: number): string {
    return `skill finished (exit ${exitCode === null ? 'unknown' : exitCode}, ${bytes} bytes)`;
  },
  skillTimedOut(seconds: number): string {
    return `skill timed out after ${seconds}s`;
  },
};

/** PHP empty() for the value kinds the runner deals with. */
function phpEmpty(v: any): boolean {
  if (v === undefined || v === null) return true;
  if (v === false || v === 0 || v === '' || v === '0') return true;
  if (Array.isArray(v) && v.length === 0) return true;
  if (typeof v === 'object' && Object.keys(v).length === 0) return true;
  return false;
}

function phpIntval(v: any): number {
  if (typeof v === 'number') return Math.trunc(v);
  const n = parseInt(String(v), 10);
  return Number.isNaN(n) ? 0 : n;
}

/** PHP is_numeric(): a number, or a numeric string (surrounding whitespace allowed). */
function isPhpNumeric(v: any): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'string') return false;
  return /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(v);
}

function round2(ms: number): number {
  return Math.round(ms * 100) / 100;
}

/** Mirrors PHP date('Y-m-d H:i:s') using local server time (used by recordExecutionTrace's `ts`). */
function formatSqlDateTime(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

/** Mirrors PHP date('c') (ISO 8601 with local UTC offset) — used for the saveOutput() payload. */
function phpDateC(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const abs = Math.abs(offMin);
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
    `${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`
  );
}

/** is_array($v) ? array_values($v) : [] — an envelope's file list. */
function listOf(v: any): any[] {
  if (Array.isArray(v)) return [...v];
  return v !== null && typeof v === 'object' ? Object.values(v) : [];
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface ParallelState {
  node: any;
  agent: Agent;
  input: string;
  agentId: number | null;
  output?: any;
  success?: boolean;
  usage?: any;
  // Client-skill tool-round bookkeeping (parallel path only).
  history?: any[];
  currentInput?: string;
  completed?: boolean;
  toolsFilter?: string[] | null;
  skillMetadata?: any;
  extraTools?: any[];
  forceSkill?: boolean;
  skillRan?: boolean;
}

export class GraphWorkflowRunner {
  private agentRepository = new AgentRepository();
  private agentRunner = new AgentRunner();
  private graphRepository = new WorkflowGraphRepository();
  private schemaRepository = new WorkflowSchemaRepository();

  private nodeOutputs: Record<number, any> = {};
  /** node id => the node ids on the exit it took (code nodes): its other links carry nothing. */
  private routedTo: Record<number, number[]> = {};
  /** Nodes indexed by id for the current run (DispatchRouting needs target names). */
  private graphNodes: Record<number, any> = {};
  private workflowName = '';
  private executionId: number | null = null;
  private streamContext: StreamContext | null = null;
  private currentUserId: number | null = null;

  private clientSkills: Record<string, any> = {};
  private inlineDocuments: Record<string, any> = {};
  private scratchFilesByDocId: Record<string, any> = {};
  private skillResultByNode: Record<number, any> = {};

  private totalInputTokens = 0;
  private totalOutputTokens = 0;
  private pricingCache: Record<string, [number | null, number | null]> = {};
  /**
   * Whether this run's user reaches the models through GitHub Copilot: read once at run start (one choice read
   * per run, the same for every node). PHP reads it off the config the runner was built on (CopilotAccess::isActive).
   */
  private copilot = false;

  private runId = '';
  private currentWorkflowId: number | null = null;
  private parallelEmitted: Record<number, boolean> = {};

  private templateProcessor: PromptTemplateProcessor | null = null;
  private workflowContext: Record<string, any> = {};
  private config: Record<string, any>;
  private runLog: WorkflowRunLog;
  private outputStorage: WorkflowOutputStorage;
  private traceStore: ExecutionTraceStore;

  constructor(config: Record<string, any> = {}) {
    this.config = config;
    this.runLog = new WorkflowRunLog(WorkflowRunLog.defaultDir(config));
    this.outputStorage = new WorkflowOutputStorage(config);
    this.traceStore = new ExecutionTraceStore();
  }

  /** The run user's /providers list (ProviderController.providers), null when unreadable; unset: no check. */
  private providerList: ((userId: number) => Promise<any[] | null>) | null = null;

  /**
   * Check the models before a run (spec 2026-12-15-model-preflight-design): list(userId) gives the providers the run
   * user has, null when they cannot be read. Without one, nothing is checked. Mirrors GraphWorkflowRunner::setProviderList.
   */
  setProviderList(list: ((userId: number) => Promise<any[] | null>) | null): this {
    this.providerList = list;
    return this;
  }

  /**
   * The production list for setProviderList: what GET /providers gives the run user (ProviderController.providers),
   * null when it cannot be read (the run is then not checked, as in the browser).
   */
  static providerListFor(): (userId: number) => Promise<any[] | null> {
    return async (userId: number) => {
      try {
        const { ProviderController } = await import('../Controllers/ProviderController');
        return await new ProviderController().providers(userId);
      } catch (e: any) {
        console.error('[GraphWorkflowRunner] model check skipped, providers unreadable: ' + (e?.message ?? e));
        return null;
      }
    };
  }

  /**
   * The run's agents as ModelCheck reads them, resolved as executeAgentNode resolves them: a linked agent (agent_id) by
   * its own record, an inline one by its node. A node that cannot run (blank, agent gone) is left to the run's own
   * error. A node of a used workflow is named by its path: "W › b1".
   */
  private async modelCheckAgents(nodes: any[]): Promise<CheckedAgent[]> {
    const out: CheckedAgent[] = [];
    // The graph's own order (PHP's array keeps it): a Record keyed by id would list a used workflow's nodes last.
    for (const node of nodes) {
      if ((node.node_type ?? '') !== 'agent') continue;
      const config = isPlainObject(node.config) ? node.config : {};
      const agentId = node.agent_id ?? null;
      let name: string;
      let a: Omit<CheckedAgent, 'name'>;
      if (agentId) {
        const agent = await this.agentRepository.findById(agentId);
        if (!agent) continue;
        name = String(config.agent_name ?? agent.name);
        const settings = isPlainObject(agent.settings) ? agent.settings : {};
        a = { provider: String(agent.provider ?? ''), model: agent.model ?? null, agent_type: agent.agentType ?? null,
          routing_mode: settings.routing_mode ?? null };
      } else if (!phpEmpty(config.agent_name) || !phpEmpty(config.instructions) || !phpEmpty(config.skill)
        || !phpEmpty(config.skill_content)) {
        name = String(config.agent_name ?? config.name ?? 'Inline Agent');
        const settings = isPlainObject(config.settings) ? config.settings : {};
        a = { provider: String(config.agent_provider ?? config.provider ?? 'openai'), model: config.model ?? null,
          agent_type: config.agent_type ?? 'worker', routing_mode: settings.routing_mode ?? null };
      } else {
        continue;
      }
      const p = Array.isArray(config.path) ? config.path : [];
      out.push({ name: [...p, name].join(' › '), ...a });
    }
    return out;
  }

  /**
   * Someone watches this run at the editor (its run-stream): a twin's documentation step then asks them through the
   * client-tool bridge. Off by default: a scheduled, API or robot run stops at such a step.
   */
  setAttended(attended: boolean): this {
    this.config = { ...this.config, attended };
    return this;
  }

  setStreamContext(context: StreamContext | null): this {
    this.streamContext = context;
    return this;
  }

  // ---- template processing ----

  private async initTemplateProcessor(workflow: Workflow, userId: number, userPrompt: string): Promise<void> {
    this.templateProcessor = new PromptTemplateProcessor();
    const userInfo = await this.getUserInfo(userId);

    this.workflowContext = {
      user_id: userId,
      username: userInfo.name ?? userInfo.username ?? 'User',
      user_email: userInfo.email ?? '',
      user_locale: userInfo.locale ?? 'en-US',
      workflow_id: workflow.id,
      workflow_name: workflow.name,
      user_prompt: userPrompt,
      app_name: this.config.app_name ?? 'AI Assistant',
      app_version: this.config.app_version ?? '1.0',
      custom_vars: {},
    };

    this.templateProcessor.setContext(this.workflowContext);
    if (!phpEmpty(this.config.timezone)) {
      this.templateProcessor.setTimezone(this.config.timezone);
    }
  }

  private processPromptTemplate(prompt: string, additionalContext: Record<string, any> = {}): string {
    if (!this.templateProcessor) return prompt;
    if (Object.keys(additionalContext).length > 0) {
      this.templateProcessor.setContext(additionalContext);
    }
    return this.templateProcessor.process(prompt);
  }

  private async getUserInfo(userId: number): Promise<Record<string, any>> {
    try {
      const row = (
        await sql<any>`SELECT id, username, email, name FROM users WHERE id = ${userId}`.execute(db)
      ).rows[0];
      return row ?? {};
    } catch {
      return {};
    }
  }

  // ---- event emission: persist to the per-run JSONL BEFORE the SSE emit, mirroring PHP
  // GraphWorkflowRunner::emitNodeEvent/emitWorkflowEvent (lines ~194/236). The data dict is built
  // here (not delegated to StreamContext's higher-level helpers) so the EXACT SAME object that gets
  // logged also gets emitted, and persistence still happens even with no StreamContext attached
  // (e.g. non-streaming `run`). Field construction mirrors StreamContext.emitNodeEvent/emitWorkflowEvent.

  private emitNodeEvent(type: string, node: any, extra: Record<string, any> = {}): void {
    const data: Record<string, any> = {
      type,
      node_id: node.id,
      node_type: node.node_type,
      drawflow_id: node.drawflow_node_id ?? null,
      agent_id: node.agent_id ?? null,
      agent_name: extra.agent_name ?? null,
      timestamp: Date.now() / 1000,
    };
    // A node copied from a workflow used as a step: the Workflow node it shows on, and the way there.
    const cfg = node.config ?? {};
    if (cfg.host_id !== undefined && cfg.host_id !== null) {
      data.host_id = phpIntval(cfg.host_id);
      data.path = cfg.path ?? [];
      // Its entry and exit: when the Workflow node starts and ends on A's canvas (WorkflowNode.liveEvents).
      if (cfg.role !== undefined && cfg.role !== null) data.role = String(cfg.role);
    }
    for (const k of Object.keys(extra)) data[k] = extra[k];

    // Persist first so the event survives even with no SSE / a dead run.
    if (this.runId !== '') {
      this.runLog.append(this.runId, data);
    }

    if (this.streamContext) this.streamContext.emit(data);
  }

  private nodeLog(node: any, level: string, phase: string, message: string, data: Record<string, any> = {}): void {
    this.emitNodeEvent('node_log', node, { level, phase, message, data });
  }

  private emitWorkflowEvent(type: string, workflow: Workflow, extra: Record<string, any> = {}): void {
    const data: Record<string, any> = {
      type,
      workflow_id: workflow.id,
      workflow_name: workflow.name,
      timestamp: Date.now() / 1000,
    };
    for (const k of Object.keys(extra)) data[k] = extra[k];

    if (this.runId !== '') {
      this.runLog.append(this.runId, data);
    }

    if (this.streamContext) this.streamContext.emit(data);
  }

  // ========================================================================
  // run()
  // ========================================================================

  async run(
    workflow: Workflow,
    userId: number,
    inputVariables: Record<string, any> = {},
    clientSkills: Record<string, any> = {},
    inlineDocuments: Record<string, any> = {},
    scratchFiles: any[] = []
  ): Promise<Record<string, any>> {
    this.nodeOutputs = {};
    this.routedTo = {};
    this.runId = randomBytes(16).toString('hex');
    this.currentWorkflowId = workflow.id ?? null;
    this.parallelEmitted = {};
    this.currentUserId = userId;
    this.clientSkills = clientSkills;
    this.inlineDocuments = inlineDocuments;
    this.scratchFilesByDocId = {};
    for (const sf of scratchFiles ?? []) {
      if (!sf || typeof sf !== 'object') continue;
      const id = sf.doc_id ?? null;
      if (typeof id === 'string' && id !== '') this.scratchFilesByDocId[id] = sf;
    }
    this.totalInputTokens = 0;
    this.totalOutputTokens = 0;
    this.copilot = await CopilotAccess.isRouted(userId);
    const startTime = Date.now();

    const userPrompt: string = inputVariables.prompt ?? inputVariables.input ?? '';

    await this.initTemplateProcessor(workflow, userId, userPrompt);

    this.executionId = await this.createExecution(workflow, userId, inputVariables);

    try {
      const startNode = await this.graphRepository.findStartNode(workflow.id as number);
      if (!startNode) {
        throw new Error('Workflow has no Start node');
      }

      if ((startNode.config?.runtime_mode ?? 'batch') === 'realtime') {
        throw new Error(
          'This workflow is configured for realtime audio. Use the browser-based realtime runner instead.'
        );
      }

      // Build start node output: user prompt + (deferred) attached documents.
      let startOutput = userPrompt;
      const startDocumentsContext = this.buildDocumentsContext(startNode);
      if (!phpEmpty(startDocumentsContext)) {
        startOutput = startDocumentsContext + '\n\n---\n\n' + userPrompt;
      }

      this.nodeOutputs[startNode.id] = {
        type: 'start',
        output: startOutput,
        documents: startNode.config?.documents ?? [],
      };

      // Get all nodes and edges for traversal -- only what Start reaches: an unconnected canvas
      // node is not part of the workflow, and as a parent of a reached node it would hold that
      // node's merge wait forever.
      const graph = GraphWorkflowRunner.configuredTemplatesAsAgents(
        WorkflowGraphAnalyzer.reachableGraph(await this.graphRepository.getGraph(workflow.id as number))
      );
      const nodes = this.indexNodesById(graph.nodes);
      this.graphNodes = nodes;
      this.workflowName = String(workflow.name ?? '');
      const edges = graph.edges;

      // Models checked before a run: a model or provider the run user can't reach refuses the run, naming each.
      if (this.providerList !== null) {
        const refusal = ModelCheck.refusal(ModelCheck.problems(await this.modelCheckAgents(graph.nodes), await this.providerList(userId)));
        if (refusal !== '') throw new Error(refusal);
      }

      this.emitWorkflowEvent('workflow_start', workflow, {
        run_id: this.runId,
        execution_id: this.executionId,
        total_nodes: Object.keys(nodes).length,
      });
      // The live overlay follows this workflow's latest run (LiveFeed).
      this.runLog.markCurrent(Number(workflow.id), this.runId);

      // Start node events: node_start (active glow), 300ms, node_complete.
      this.emitNodeEvent('node_start', startNode, { input: userPrompt });
      await sleep(300);
      this.emitNodeEvent('node_complete', startNode, { success: true });

      const executedNodes: number[] = [phpIntval(startNode.id)];
      let queue: number[] = this.getNextNodeIds(phpIntval(startNode.id), edges);
      let finalOutput: string | null = null;
      const outputsReached = new Map<number, string>();   // Output node id => its answer
      let runFailure: string | null = null;
      let thrownMessage: string | null = null; // the raw message of the first node that threw (callers read 'error')

      // Implicit parallelism right after Start.
      const startParallelAgents = await this.findAgentNodesInList(queue, nodes, edges, executedNodes);
      if (startParallelAgents.length > 1) {
        const parallelResults = await this.executeAgentsInParallel(
          startParallelAgents,
          userId,
          userPrompt,
          edges,
          executedNodes
        );
        // Start's other children (code, playbook, a Workflow node's entry, a dispatcher) still run, as after any
        // other node -- dropped, a node merging them waited forever.
        const startChildren = queue;
        queue = [];
        for (const nodeId of Object.keys(parallelResults).map(Number)) {
          const result = (this.nodeOutputs[nodeId] = this.answeredBy(parallelResults[nodeId]));
          executedNodes.push(nodeId);
          const f = this.failureOf(nodes[nodeId] ?? { node_type: 'agent' }, result);
          if (f !== null) {
            runFailure ??= f;
            this.skipAfterFailure(nodeId, edges, executedNodes);
            continue;
          }
          const agentNextIds = this.getNextNodeIds(nodeId, edges);
          for (const nextId of agentNextIds) {
            if (!queue.includes(nextId) && !executedNodes.includes(nextId)) queue.push(nextId);
          }
        }
        for (const id of startChildren) {
          if (!executedNodes.includes(id) && !queue.includes(id)) queue.push(id);
        }
      }

      while (queue.length > 0) {
        const currentNodeId = queue.shift() as number;

        if (executedNodes.includes(currentNodeId)) continue;

        const node = nodes[currentNodeId] ?? null;
        if (!node) continue;

        if (!this.canExecuteNode(currentNodeId, edges, executedNodes)) {
          queue.push(currentNodeId); // re-queue for later (merge node not ready)
          continue;
        }

        // Build agent input context BEFORE node_start (so node_start carries `input`).
        let nodeInput: string | null = null;
        if (node.node_type === 'agent') {
          const config = node.config ?? {};
          const mergeStrategy = config.merge_strategy ?? 'labeled';
          const context = this.buildContextForNode(node.id, edges, executedNodes, mergeStrategy);
          nodeInput = !phpEmpty(context) ? `Do your job on the following input:\n\n${context}` : this.promptFor(node, userPrompt);
        } else if (['code', 'playbook', 'output', 'passthrough', 'twin-pause'].includes(node.node_type)) {
          // what the node receives: its parents' output, as its run reads it (the form's Input tab)
          const parents = CodeNodeStep.parents(phpIntval(node.id), edges, this.graphNodes, this.nodeOutputs);
          nodeInput = parents.length ? parents.map((p) => p.text).join('\n\n') : this.promptFor(node, userPrompt);
        }

        this.emitNodeEvent('node_start', node, { input: nodeInput });

        let executed: any;
        try {
          executed = await this.executeNode(node, userId, userPrompt, edges, executedNodes);
        } catch (e: any) {
          // A node that throws is a failed node: the run names it and skips what follows.
          const msg = String(e?.message ?? e);
          console.error(`[GraphWorkflowRunner] Node ${currentNodeId} threw: ${msg}`);
          thrownMessage ??= msg;
          executed = { type: node.node_type, output: 'Error: ' + msg, success: false,
            agent_name: node.config?.agent_name ?? node.config?.name ?? null };
        }
        const output = this.answeredBy(executed);

        this.nodeOutputs[currentNodeId] = output;
        executedNodes.push(currentNodeId);

        const usage = output.usage ?? null;
        const inputTokens = usage?.input_tokens ?? usage?.prompt_tokens ?? 0;
        const outputTokens = usage?.output_tokens ?? usage?.completion_tokens ?? 0;
        if (node.node_type === 'agent') {
          this.totalInputTokens += inputTokens;
          this.totalOutputTokens += outputTokens;
        }

        const nodeSuccess = Object.prototype.hasOwnProperty.call(output, 'success')
          ? Boolean(output.success)
          : (output.type ?? '') !== 'error';

        this.emitNodeEvent('node_complete', node, {
          agent_name: output.agent_name ?? null,
          server_name: output.server_name ?? null,
          success: nodeSuccess,
          output: output.output ?? null,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cost_usd: await this.computeNodeCost(output.provider ?? null, inputTokens, outputTokens),
          // A dispatcher's choice, so a viewer of the run log (the live overlay) can fade the other links.
          route: output.route ?? null,
          ...this.billing(),
        });

        if ((output.type ?? '') === 'agent') {
          await this.recordExecutionTrace(
            node,
            output.provider ?? null,
            output.model ?? null,
            nodeSuccess,
            output.output ?? null,
            inputTokens,
            outputTokens
          );
        }

        // A failed node (threw, success false, or a STOP: reply) stops what follows it: the run fails and names
        // this node, never a later node's confusing error.
        const failure = node.node_type !== 'output' ? this.failureOf(node, output) : null;
        if (failure !== null) {
          runFailure ??= failure;
          this.skipAfterFailure(currentNodeId, edges, executedNodes);
          continue;
        }

        if (node.node_type === 'output') {
          // The answer is the first Output, by id, that ran (the editor's and every compile target's rule).
          outputsReached.set(Number(currentNodeId), this.collectFinalOutput(currentNodeId));
          finalOutput = GraphWorkflowRunner.firstOutputThatRan(outputsReached);
          continue; // don't queue nodes after output
        }

        // Code node: continue on the exit it took; the other exits' branches are skipped.
        if (output.code_route !== undefined && output.code_route !== null) {
          for (const skipId of DispatchRouting.skipSet(output.code_route.skip, edges, currentNodeId)) {
            if (!executedNodes.includes(skipId)) executedNodes.push(skipId);
          }
          this.routedTo[currentNodeId] = output.code_route.chosen.map(phpIntval);
          for (const nextId of output.code_route.chosen) {
            if (!queue.includes(nextId) && !executedNodes.includes(nextId)) queue.push(nextId);
          }
          delete this.nodeOutputs[currentNodeId].code_route;
          continue;
        }

        // Dispatcher routing: one chosen branch, siblings skipped.
        if (this.applyRoute(currentNodeId, output, edges, queue, executedNodes)) {
          continue;
        }

        // A decision model that could not classify the request: no branch runs, and the
        // "Not classified" message is the answer. (A failed dispatcher was handled above.)
        if (this.haltUnrouted(currentNodeId, output, edges, executedNodes)) {
          finalOutput = output.output ?? null;
          continue;
        }

        // Implicit parallelism: multiple outgoing edges to agent nodes.
        let nextNodeIds = this.getNextNodeIds(currentNodeId, edges);
        const parallelAgents = await this.findAgentNodesInList(nextNodeIds, nodes, edges, executedNodes);

        if (parallelAgents.length > 1) {
          const parallelResults = await this.executeAgentsInParallel(
            parallelAgents,
            userId,
            userPrompt,
            edges,
            executedNodes
          );
          for (const nodeId of Object.keys(parallelResults).map(Number)) {
            const result = (this.nodeOutputs[nodeId] = this.answeredBy(parallelResults[nodeId]));
            executedNodes.push(nodeId);
            const f = this.failureOf(nodes[nodeId] ?? { node_type: 'agent' }, result);
            if (f !== null) {
              runFailure ??= f;
              this.skipAfterFailure(nodeId, edges, executedNodes);
              continue;
            }
            const agentNextIds = this.getNextNodeIds(nodeId, edges);
            for (const nextId of agentNextIds) {
              if (!queue.includes(nextId) && !executedNodes.includes(nextId)) queue.push(nextId);
            }
          }
          // Queue the next nodes that were not part of the round (non-agents, dispatchers).
          for (const nextId of nextNodeIds) {
            if ((nodes[nextId] ?? null) && !executedNodes.includes(nextId) && !queue.includes(nextId)) queue.push(nextId);
          }
          continue;
        }

        // Normal sequential flow.
        nextNodeIds = this.getNextNodeIds(currentNodeId, edges);
        for (const nextId of nextNodeIds) {
          if (!queue.includes(nextId) && !executedNodes.includes(nextId)) queue.push(nextId);
        }
      }

      const responseTime = Date.now() - startTime;
      runFailure ??= this.unreachedExit(nodes, executedNodes);

      // A failed node ends the run as an error: the result names the node and its error line.
      if (runFailure !== null) {
        const message = thrownMessage ?? runFailure;
        this.emitWorkflowEvent('workflow_error', workflow, { execution_id: this.executionId, error: message });
        await this.failExecution(this.executionId, message);
        return {
          success: false,
          error: message,
          output: runFailure,
          execution_id: this.executionId,
          workflow: { id: workflow.id, name: workflow.name },
          partial_outputs: this.nodeOutputs,
          nodes_executed: executedNodes.length,
        };
      }

      // A poll that found nothing (a code node ran, no work node did) leaves no trace: no execution
      // row, no run log. An error exit or a failed code node is never quiet.
      const summary = CodeNodeStep.summarize(this.nodeOutputs, edges, nodes);
      if (summary.quiet) {
        await sql`DELETE FROM agent_workflow_executions WHERE id = ${this.executionId}`.execute(db);
        try {
          fs.unlinkSync(this.runLog.pathFor(this.runId));
        } catch {
          /* @unlink */
        }
        // An attached browser still needs the end of the run; it is not persisted.
        this.streamContext?.emit({
          type: 'workflow_complete', workflow_id: workflow.id, workflow_name: workflow.name, timestamp: Date.now() / 1000,
          success: true, quiet: true, execution_id: null, output: null,
        });
        return {
          success: true, quiet: true, drain: false, execution_id: null, output: null,
          node_outputs: this.nodeOutputs, nodes_executed: executedNodes.length,
        };
      }

      // Complete execution. A run in which a code node took its error exit keeps its row with the
      // error recorded, but is neither saved to output storage nor archived as a chat (it would be
      // one more chat per tick while a mailbox is down).
      const errorExits = CodeNodeStep.errorExits(this.nodeOutputs, nodes, executedNodes);
      await this.completeExecution(this.executionId, this.nodeOutputs, responseTime, errorExits.length ? errorExits.join('; ') : null);

      this.emitWorkflowEvent('workflow_complete', workflow, {
        execution_id: this.executionId,
        success: true,
        nodes_executed: executedNodes.length,
        response_time_ms: round2(responseTime),
        output: finalOutput,
        node_outputs: this.nodeOutputs,
        total_input_tokens: this.totalInputTokens,
        total_output_tokens: this.totalOutputTokens,
        total_tokens: this.totalInputTokens + this.totalOutputTokens,
      });

      // Save output to storage if enabled. WorkflowOutputStorage.saveOutput() itself re-checks
      // workflow.output_storage_enabled (via a fresh DB read), so — mirroring PHP exactly — this is
      // called for every run without an error exit and is best-effort (errors are swallowed).
      let storageSaveResult: Record<string, any> | null = null;
      if (errorExits.length === 0) {
        try {
          storageSaveResult = await this.outputStorage.saveOutput(workflow.id as number, userId, {
            execution_id: this.executionId,
            workflow_id: workflow.id,
            workflow_name: workflow.name,
            timestamp: phpDateC(new Date()),
            response_time_ms: round2(responseTime),
            nodes_executed: executedNodes.length,
            output: finalOutput,
            node_outputs: this.nodeOutputs,
            input_variables: inputVariables,
          });

          if (storageSaveResult?.success) {
            console.error('[GraphWorkflowRunner] Output saved to storage: ' + (storageSaveResult.path ?? 'unknown'));
          }
        } catch (e: any) {
          console.error('[GraphWorkflowRunner] Failed to save output to storage: ' + (e?.message ?? String(e)));
        }

        // Archive the run into conversation_contexts so it shows up in the chat sidebar and is
        // searchable via session_search. This is best-effort — a failure here never fails the workflow.
        try {
          await this.archiveRunToConversationContexts(
            userId,
            workflow.id as number,
            String(workflow.name ?? ''),
            userPrompt,
            finalOutput ?? '',
            executedNodes
          );
        } catch (e: any) {
          console.error('[GraphWorkflowRunner] Archive to conversation_contexts failed: ' + (e?.message ?? String(e)));
        }
      }

      return {
        success: true,
        quiet: false,
        drain: summary.drain,
        execution_id: this.executionId,
        workflow: { id: workflow.id, name: workflow.name },
        output: finalOutput,
        node_outputs: this.nodeOutputs,
        nodes_executed: executedNodes.length,
        response_time_ms: round2(responseTime),
        storage: storageSaveResult,
      };
    } catch (e: any) {
      const msg = e?.message ?? 'Unknown error';
      this.emitWorkflowEvent('workflow_error', workflow, {
        execution_id: this.executionId,
        error: msg,
      });

      await this.failExecution(this.executionId, msg);

      return {
        success: false,
        error: msg,
        execution_id: this.executionId,
        workflow: { id: workflow.id, name: workflow.name },
        partial_outputs: this.nodeOutputs,
      };
    }
  }

  // ========================================================================
  // graph helpers
  // ========================================================================

  /**
   * An agent-template node set up on the canvas -- linked to a saved agent, or defined in the node
   * (agent_name, instructions or a skill; a dispatcher keeps its type, provider and routing in
   * config) -- runs as an agent, as it does in the editor's browser run. One never set up
   * (isTemplate, or nothing filled in) keeps its type and stops the run in executeNode.
   * Mirrors GraphWorkflowRunner::configuredTemplatesAsAgents.
   */
  static configuredTemplatesAsAgents<G extends { nodes?: any[] }>(graph: G): G {
    const nodes = graph?.nodes;
    if (!Array.isArray(nodes)) return graph;
    let changed = false;
    const out = nodes.map((n) => {
      const c = n?.config !== null && typeof n?.config === 'object' && !Array.isArray(n.config) ? n.config : {};
      if (WorkflowGraphAnalyzer.typeOf(n) !== 'agent-template' || c.isTemplate === true) return n;
      const agentId = (!phpEmpty(n?.agent_id) ? n.agent_id : null) || (!phpEmpty(c.agent_id) ? c.agent_id : null);
      const inline =
        String(c.agent_name ?? '').trim() !== '' ||
        String(c.instructions ?? '').trim() !== '' ||
        String(c.skill_content ?? '').trim() !== '' ||
        GraphAnalyzer.skillEntries(c).length > 0;
      if (!agentId && !inline) return n;
      changed = true;
      return { ...n, node_type: 'agent', agent_id: agentId || null };
    });
    return changed ? { ...graph, nodes: out } : graph;
  }

  private indexNodesById(nodes: any[]): Record<number, any> {
    const indexed: Record<number, any> = {};
    for (const node of nodes) indexed[node.id] = node;
    return indexed;
  }

  /**
   * Dispatcher routing (see DispatchRouting): when a node's output carries a 'route', queue ONLY
   * the chosen target and mark the unchosen branches — and everything reachable solely through
   * them — as done, so a merge node downstream is not blocked waiting for a branch that never
   * runs. Returns false (and touches nothing) for ordinary outputs.
   */
  private applyRoute(nodeId: number, output: any, edges: any[], queue: number[], executedNodes: number[]): boolean {
    const route = output?.route ?? null;
    if (route === null || typeof route !== 'object' || route.id === undefined || route.id === null) return false;
    const chosen = phpIntval(route.id);
    const unchosen = this.getNextNodeIds(nodeId, edges).filter((id) => id !== chosen);
    for (const skipId of DispatchRouting.skipSet(unchosen, edges, nodeId)) {
      if (!executedNodes.includes(skipId)) executedNodes.push(skipId);
    }
    if (!queue.includes(chosen) && !executedNodes.includes(chosen)) queue.push(chosen);
    console.error(`[GraphWorkflowRunner] Dispatcher ${nodeId} routed to ${chosen} (${route.name}); skipped ${JSON.stringify(unchosen)}`);
    return true;
  }

  /**
   * Decision-model dispatcher that could not classify ('halt_branches'): mark every branch -- and
   * everything reachable solely through them -- as done without running it, so no child agent or
   * model is called. A dispatcher that failed (no route_to call, a decision error) never gets here:
   * it is a failed node (failureOf). Returns false (and touches nothing) otherwise.
   */
  private haltUnrouted(nodeId: number, output: any, edges: any[], executedNodes: number[]): boolean {
    if (phpEmpty(output?.halt_branches)) return false;
    const branches = this.getNextNodeIds(nodeId, edges);
    for (const skipId of DispatchRouting.skipSet(branches, edges, nodeId)) {
      if (!executedNodes.includes(skipId)) executedNodes.push(skipId);
    }
    console.error(`[GraphWorkflowRunner] Dispatcher ${nodeId} did not route (decision model only); skipped ${JSON.stringify(branches)}`);
    return true;
  }

  /**
   * The STOP line of a reply: its last non-empty line, trimmed, when it starts with "STOP:". Same answer as the
   * browser's NodeEnvelope.isStop.
   */
  static stopLine(text: string | null | undefined): string | null {
    if (text === null || text === undefined) return null;
    const lines = text.split(/\r\n|[\n\x0b\x0c\r]/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line === '') continue;
      return line.startsWith('STOP:') ? line : null;
    }
    return null;
  }

  /**
   * "<name> failed: <error line>" when the node failed (success false, or an agent reply ending in a STOP: line);
   * 'Workflow "<B>" failed at "<name>": <error line>' for a node of a workflow used as a step; else null.
   */
  private failureOf(node: any, output: any): string | null {
    // A request a decision model could not classify ends normally (haltUnrouted); any other halt is a failure.
    if (!phpEmpty(output?.halt_branches) && !phpEmpty(output?.success)) return null;
    const failed = Object.prototype.hasOwnProperty.call(output, 'success') ? !output.success : (output.type ?? '') === 'error';
    const text = typeof output.output === 'string' ? output.output : null;
    const stop = (node.node_type ?? '') === 'agent' ? GraphWorkflowRunner.stopLine(text) : null;
    if (!failed && stop === null) return null;
    let line = stop;
    if (line === null) {
      const source = String(text ?? '').trim() !== '' ? String(text) : String(output.error ?? '');
      line = '';
      for (const l of source.split(/\r\n|[\n\x0b\x0c\r]/)) {
        if (l.trim() !== '') {
          line = l.trim();
          break;
        }
      }
      line = line.replace(/^Error:\s*/, '');
    }
    const cfg = node.config ?? {};
    const name = String(cfg.name ?? '').trim() || String(cfg.agent_name ?? '').trim() || String(output.agent_name ?? '').trim()
      || String(node.node_type ?? 'Node');
    const wf = String(cfg.workflow_name ?? '');
    if (wf !== '') {
      // a node of a workflow used as a step
      return `Workflow "${wf}" failed at "${name}"` + (line !== '' ? `: ${line}` : '');
    }
    return line !== '' ? `${name} failed: ${line}` : `${name} failed`;
  }

  /**
   * 'Workflow "<B>" ended at "<node>" without reaching its Output' for the first workflow used as a step whose
   * entry ran but whose exit did not (a dispatcher inside it chose a branch that ends elsewhere); else null.
   */
  private unreachedExit(nodes: Record<number, any>, executedNodes: number[]): string | null {
    for (const [id, n] of Object.entries(nodes)) {
      const cfg = n?.config ?? {};
      if ((n?.node_type ?? '') !== 'passthrough' || (cfg.role ?? '') !== 'exit' || this.nodeOutputs[phpIntval(id)] !== undefined) continue;
      const entry = phpIntval(cfg.entry_id ?? 0);
      if (this.nodeOutputs[entry] === undefined) continue;
      let last = String(cfg.name ?? 'Workflow');
      for (const ran of [...executedNodes].reverse()) {
        const rc = nodes[ran]?.config ?? {};
        if (this.nodeOutputs[phpIntval(ran)] !== undefined && phpIntval(rc.prompt_from ?? 0) === entry) {
          last = String(rc.name || rc.agent_name || ran);
          break;
        }
      }
      return `Workflow "${cfg.workflow_name ?? ''}" ended at "${last}" without reaching its Output`;
    }
    return null;
  }

  /** Every node reachable from a failed node that has not run yet is skipped (marked executed, never queued). */
  private skipAfterFailure(failedId: number, edges: any[], executedNodes: number[]): void {
    const todo = this.getNextNodeIds(failedId, edges);
    while (todo.length > 0) {
      const id = phpIntval(todo.shift());
      if (executedNodes.includes(id)) continue;
      executedNodes.push(id);
      todo.push(...this.getNextNodeIds(id, edges));
    }
  }

  private getNextNodeIds(nodeId: number, edges: any[]): number[] {
    const nextIds: number[] = [];
    for (const edge of edges) {
      if (phpIntval(edge.from_node_id) === nodeId) nextIds.push(phpIntval(edge.to_node_id));
    }
    return nextIds;
  }

  private canExecuteNode(nodeId: number, edges: any[], executedNodes: number[]): boolean {
    for (const edge of edges) {
      if (phpIntval(edge.to_node_id) === nodeId) {
        if (!executedNodes.includes(phpIntval(edge.from_node_id))) return false;
      }
    }
    return true;
  }

  private async findAgentNodesInList(nodeIds: number[], nodes: Record<number, any>, edges: any[], executedNodes: number[]): Promise<any[]> {
    const agentNodes: any[] = [];
    for (const nodeId of nodeIds) {
      if (executedNodes.includes(nodeId)) continue;
      const node = nodes[nodeId] ?? null;
      // A dispatcher runs alone: only that path asks it to route and reads its choice.
      if (node && node.node_type === 'agent' && !(await this.routes(node, edges))) agentNodes.push(node);
    }
    return agentNodes;
  }

  /** A dispatcher with a menu (without one it is a plain agent, and the agent is not looked up). */
  private async routes(node: any, edges: any[]): Promise<boolean> {
    if (DispatchRouting.targets(phpIntval(node.id), edges, this.graphNodes).length === 0) return false;
    const type = !phpEmpty(node.agent_id)
      ? (await this.agentRepository.findById(node.agent_id))?.agentType
      : node.config?.agent_type;
    return type === 'dispatcher';
  }

  // ========================================================================
  // node execution
  // ========================================================================

  /** Why this runner cannot execute a node of nodeType, or null when it can. */
  static unsupportedNodeMessage(nodeType: string, config: Record<string, any> = {}): string | null {
    switch (nodeType) {
      case 'code':
        return CodeNodeExecutor.enabled(config)
          ? null
          : 'Code nodes are switched off on this server (CODE_NODES_SERVER_SIDE=0); run from the editor or a compiled workflow.';
      default:
        return null;
    }
  }

  /**
   * A code node, server-side: the shared harness via CodeNodeExecutor. Its nodeOutputs entry always
   * carries 'exit' and 'success' (CodeNodeStep.summarize reads them); a failed run is recorded there
   * before the run fails, and an error exit is logged as an error.
   */
  private async executeCodeNode(node: any, userId: number, userPrompt: string, edges: any[]): Promise<any> {
    const msg = GraphWorkflowRunner.unsupportedNodeMessage('code', this.config);
    if (msg) throw new Error(msg);
    const nodeId = phpIntval(node.id);
    const parents = CodeNodeStep.harnessParents(nodeId, edges, this.graphNodes, this.nodeOutputs);
    const run = await this.makeCodeNodeExecutor().run(node, edges, Object.keys(this.graphNodes), String(userId), parents, userPrompt,
      CodeNodeExecutor.runFolder(this.runId));
    const res = run.result;
    for (const c of res.tool_calls ?? []) {
      this.nodeLog(node, 'info', 'tool', `${c.server}.${c.tool} ok=${c.ok ? 'true' : 'false'} (${c.ms} ms)`);
    }
    const route = CodeNodeStep.routeAfter(run.data, res, this.getNextNodeIds(nodeId, edges));
    if (!route.success) {
      this.nodeOutputs[nodeId] = { type: 'code', output: route.output, exit: null, success: false };
      throw new Error(`code node '${run.data.display}' failed: ` + (res.error ?? 'unknown'));
    }
    if (route.exit === 'error') {
      this.nodeLog(node, 'error', 'done', `code node '${run.data.display}' took its error exit: ` + CodeNodeStep.reason(route.output));
    }
    // What it passes on (spec call 1): the text is its output; data and files when run() passed them.
    const env = res.envelope !== null && typeof res.envelope === 'object' && !Array.isArray(res.envelope) ? res.envelope : {};
    return { type: 'code', output: route.output, exit: route.exit, success: true,
      envelope: { text: route.output, data: env.data ?? null, files: listOf(env.files) },
      code_route: route };
  }

  /**
   * A twin's documentation step: a person does it. Unattended (schedule, API, robot), the run stops here. Attended,
   * the editor's pause modal asks through the client-tool bridge (as a browser skill runs) and the run waits for
   * Done, whose {text, data, files} the step hands on, or Cancel. A cancel or no answer in time ends the run.
   */
  private async executeTwinPause(node: any, edges: any[]): Promise<any> {
    const cfg = node.config !== null && typeof node.config === 'object' && !Array.isArray(node.config) ? node.config : {};
    const trimmed = String(cfg.name ?? '').trim();
    const name = trimmed !== '' && trimmed !== '0' ? trimmed : `node ${node.id}`;
    if (phpEmpty(this.config.attended)) {
      throw new Error(`Step '${name}' is not automated yet`);
    }
    // One field per tag of its outgoing links (TwinStep.pauseFields); an untagged link counts as data.
    const tags: string[] = [];
    for (const e of edges) {
      if (phpIntval(e.from_node_id) === phpIntval(node.id)) {
        const meta = e.meta;
        const tag = meta !== null && typeof meta === 'object' && !Array.isArray(meta) ? (meta.tag ?? '') : '';
        tags.push(phpEmpty(tag) ? 'data' : String(tag));
      }
    }
    const toolCallId = SkillToolBridge.generateToolCallId();
    this.nodeLog(node, 'info', 'skill', 'waiting on a person');
    this.emitNodeEvent('client_tool_call', node, {
      agent_name: name,
      tool_call_id: toolCallId,
      tool_calls: [{ id: toolCallId, function: { name: 'twin_pause',
        arguments: { node_id: node.id, name, doc: String(cfg.doc ?? ''), tags } } }],
    });
    const answer = await SkillToolBridge.awaitResult(toolCallId, phpIntval(this.config.twin_pause_timeout_ms ?? 1800000));
    if (answer === null || answer === undefined || (answer?.cancelled ?? false) === true) {
      throw new Error(`Run cancelled at step '${name}'`);
    }
    const got = answer.envelope !== null && typeof answer.envelope === 'object' && !Array.isArray(answer.envelope) ? answer.envelope : {};
    const env = { text: got.text === null || got.text === undefined ? '' : String(got.text), data: got.data ?? null, files: listOf(got.files) };
    // The node's output, as the browser's pause shows it: the text, else the data, else the file names.
    const output = env.text !== '' ? env.text
      : (env.data !== null ? jsonU(env.data)
        : (env.files.map((f: any) => String(f?.name ?? '')).join(', ') || `Step '${name}' done`));
    this.nodeLog(node, 'info', 'done', 'done by a person');
    return { type: 'twin-pause', output, success: true, agent_name: name, envelope: env };
  }

  /**
   * A playbook node, server-side and unattended (nobody can approve): resolved -> exit 'done', anything
   * else -> exit 'failed' (PlaybookOutcome). With config.exits the node routes like a code node (port
   * output_k -> k-th exit, CodeNodeEmit.exitTargets); without exits all children run and a failure fails
   * the run. A from-input node, or one with exits, ends its output with "Job: <first parent's JSON>"
   * (when that is a JSON object) for the complete and hand-back nodes.
   */
  private async executePlaybookNode(node: any, userId: number, userPrompt: string, edges: any[]): Promise<any> {
    const cfg: Record<string, any> = node.config !== null && typeof node.config === 'object' && !Array.isArray(node.config) ? { ...node.config } : {};
    const parents = CodeNodeStep.parents(phpIntval(node.id), edges, this.graphNodes, this.nodeOutputs);
    const request = parents.length ? parents.map((p) => p.text).join('\n\n') : userPrompt;
    const fromInput = PlaybookSource.isFromInput(cfg);
    const parentText = String(parents[0]?.text ?? '');
    let transcript = '';
    let reason: string | null = null;
    if (fromInput) {
      const src = await PlaybookSource.fromInput(userId, cfg, parentText);
      if (src.ok) cfg.playbook = src.text;
      else reason = src.reason;
    }
    if (reason === null) {
      try {
        const res = await this.makePlaybookNodeRunner().run(userId, cfg, request, () => {}, true);
        transcript = String(res.output);
        reason = PlaybookOutcome.reason(String(res.status), res.gate ?? null);
      } catch (e) {
        reason = PlaybookOutcome.errorReason(e);
      }
    }
    const exits = Array.isArray(cfg.exits) ? cfg.exits : (cfg.exits !== null && typeof cfg.exits === 'object' ? Object.values(cfg.exits) : []);
    const hasExits = exits.length > 0;
    const res = PlaybookOutcome.nodeResult(reason, transcript, fromInput || hasExits ? PlaybookSource.jobLine(parentText) : null);
    if (!hasExits) {
      if (reason !== null) throw new Error(`playbook node failed: ${reason}`);
      return { type: 'playbook', output: res.text, success: true };
    }
    this.nodeLog(node, reason === null ? 'info' : 'error', 'done', 'playbook took exit ' + res.exit + (reason !== null ? `: ${reason}` : ''));
    const targets = CodeNodeEmit.exitTargets(String(node.id), exits.map(String), edges, Object.keys(this.graphNodes));
    const chosen = (targets[res.exit] ?? []).map(phpIntval);
    const children = this.getNextNodeIds(phpIntval(node.id), edges).map(phpIntval);
    return {
      type: 'playbook', output: res.text, exit: res.exit, success: true,
      code_route: { chosen, skip: children.filter((c) => !chosen.includes(c)) },
    };
  }

  /** Test seam: the runner that runs a playbook node. */
  protected makePlaybookNodeRunner(): PlaybookNodeRunner {
    return new PlaybookNodeRunner(this.config);
  }

  /** Test seam: the executor that runs a code node. */
  protected makeCodeNodeExecutor(): CodeNodeExecutor {
    return new CodeNodeExecutor(this.config);
  }

  private async executeNode(
    node: any,
    userId: number,
    userPrompt: string,
    edges: any[],
    executedNodes: number[]
  ): Promise<any> {
    const nodeType = node.node_type;
    userPrompt = this.promptFor(node, userPrompt);

    switch (nodeType) {
      case 'agent':
        return this.executeAgentNode(node, userId, userPrompt, edges, executedNodes);
      case 'agent-template':
        throw new Error(
          'Unconfigured agent template node found. Please configure all agent nodes before running the workflow.'
        );
      case 'playbook':
        return this.executePlaybookNode(node, userId, userPrompt, edges);
      case 'code':
        return this.executeCodeNode(node, userId, userPrompt, edges);
      case 'output':
        return this.executeOutputNode(node, edges);
      case 'passthrough':
        return this.executePassthroughNode(node, edges, userPrompt);
      case 'twin-pause':
        return this.executeTwinPause(node, edges);
      case 'workflow':
        throw new Error(`Workflow node "${node.config?.name ?? node.id}" was not expanded.`);
      default:
        return { type: nodeType, output: null };
    }
  }

  /**
   * The user prompt as node sees it: a node copied from a workflow used as a step sees what its Workflow node
   * received (config.prompt_from = that copy's entry), never the outer workflow's prompt.
   */
  private promptFor(node: any, userPrompt: string): string {
    const from = node?.config?.prompt_from ?? null;
    if (from === null || this.nodeOutputs[phpIntval(from)] === undefined) return userPrompt;
    // What the entry received (its 'prompt'), not its output, which starts with the used workflow's Start documents.
    const out = this.nodeOutputs[phpIntval(from)];
    const text = out.prompt ?? out.output ?? '';
    return typeof text === 'string' ? text : JSON.stringify(text);
  }

  /**
   * The two ends of a workflow used as a step (WorkflowNodeGraph). The entry passes on what the Workflow node
   * received, after the used workflow's Start documents, as its Start would. The exit passes on what the used
   * workflow's Output produced (the Output rule).
   */
  private executePassthroughNode(node: any, edges: any[], userPrompt: string): any {
    const cfg = node.config ?? {};
    let out: Record<string, any>;
    if ((cfg.role ?? '') === 'exit') {
      out = this.executeOutputNode(node, edges);
    } else {
      const parents = CodeNodeStep.parents(phpIntval(node.id), edges, this.graphNodes, this.nodeOutputs);
      const text = parents.length ? parents.map((p) => p.text).join('\n\n') : userPrompt;
      const docs = this.buildDocumentsContext(node);
      out = { output: docs !== '' ? docs + '\n\n---\n\n' + text : text, prompt: text };
    }
    // Entry and exit pass on their lone parent's envelope (its files and data too) with their own text: the entry
    // what the Workflow node received, the exit what the used workflow's Output produced.
    let envelope: Record<string, any> = {};
    const from = [...new Set(edges.filter((e) => phpIntval(e.to_node_id) === phpIntval(node.id)).map((e) => phpIntval(e.from_node_id)))];
    const env = from.length === 1 ? (this.nodeOutputs[from[0]]?.envelope ?? null) : null;
    if (env !== null && typeof env === 'object' && !Array.isArray(env)) {
      envelope = { envelope: { text: String(out.output ?? ''), data: env.data ?? null, files: listOf(env.files) } };
    }
    return {
      type: 'passthrough', output: out.output ?? '', agent_name: String(cfg.name ?? 'Workflow'), success: true,
      ...(out.prompt !== undefined ? { prompt: out.prompt } : {}),
      ...envelope,
    };
  }

  /**
   * A node bound to a skill needs the browser that runs it: with no `client_skills` entry for its dir_name
   * (scheduled, event-triggered, robot and API runs) the run stops here instead of silently running the node
   * without its skill. Called before any LLM call.
   */
  static assertBoundSkillRunnable(config: Record<string, any>, clientSkills: Record<string, any>): void {
    // Numbered and checked skills alike: the first one the browser did not ship stops the run.
    for (const e of GraphAnalyzer.skillEntries(config ?? {})) {
      const dir: string = e.dir_name;
      const entry = clientSkills?.[dir];
      if (!(entry !== undefined && entry !== null && typeof entry === 'object')) {
        throw new Error(`Skill "${dir}" can only run from the editor or in a compiled program: this run has no browser to run it.`);
      }
    }
  }

  /** The run's answer among the Outputs reached (id => answer): the first by id with an answer, else the first reached. */
  static firstOutputThatRan(outputsReached: Map<number, string>): string | null {
    const ids = [...outputsReached.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      const answer = outputsReached.get(id);
      if (typeof answer === 'string' && answer !== '') return answer;
    }
    return ids.length ? String(outputsReached.get(ids[0]) ?? '') : null;
  }

  /** The node's first skill entry (numbered steps first), or null when it has none. */
  private static primarySkill(config: Record<string, any>): any | null {
    return GraphAnalyzer.skillEntries(config ?? {})[0] ?? null;
  }

  private async executeAgentNode(
    node: any,
    userId: number,
    userPrompt: string,
    edges: any[],
    executedNodes: number[]
  ): Promise<any> {
    const agentId = node.agent_id ?? null;
    const config = node.config ?? {};

    let agent: Agent | null = null;

    const agentContext: Record<string, any> = {
      agent_name: config.agent_name ?? config.name ?? '',
      node_id: node.id,
      node_name: config.name ?? `Node ${node.id}`,
      user_prompt: userPrompt,
    };

    // Node-level skill content. Folder-backed (skills, or the old bound_skill) resolution depends on the inline
    // clientSkills bundle the browser sends. Inline skill_content is honored.
    GraphWorkflowRunner.assertBoundSkillRunnable(config, this.clientSkills);
    let skillContent = '';
    const primarySkill = GraphWorkflowRunner.primarySkill(config);
    if (primarySkill !== null) {
      const dirName = String(primarySkill.dir_name);
      if (dirName !== '' && this.clientSkills[dirName] && typeof this.clientSkills[dirName] === 'object') {
        skillContent = String(this.clientSkills[dirName].skill_content ?? '');
      }
    }
    if (skillContent === '') {
      skillContent = String(config.skill_content ?? '').trim();
    }

    // Workflows run memory-free (conversation-only feature) — both blocks empty.
    const userMemoryBlock = '';
    const userProfileBlock = '';

    if (agentId) {
      const base = await this.agentRepository.findById(agentId);
      if (!base) throw new Error(`Agent not found: ${agentId}`);

      agentContext.agent_name = base.name;
      let processedInstructions = this.processPromptTemplate(base.instructions, agentContext);
      const processedDescription = this.processPromptTemplate(base.description, agentContext);

      if (skillContent !== '') {
        const processedSkill = this.processPromptTemplate(skillContent, agentContext);
        processedInstructions = rtrim(processedInstructions) + '\n\n## Skill\n' + processedSkill;
      }
      if (userMemoryBlock !== '') processedInstructions = rtrim(processedInstructions) + '\n\n## Memory\n' + userMemoryBlock;
      if (userProfileBlock !== '') processedInstructions = rtrim(processedInstructions) + '\n\n## User\n' + userProfileBlock;

      agent = { ...base, description: processedDescription, instructions: processedInstructions };
    } else if (!phpEmpty(config.agent_name) || !phpEmpty(config.instructions) || skillContent !== '') {
      const agentName = config.agent_name ?? config.name ?? 'Inline Agent';
      agentContext.agent_name = agentName;

      let processedInstructions = this.processPromptTemplate(config.instructions ?? '', agentContext);
      const processedDescription = this.processPromptTemplate(config.description ?? '', agentContext);

      if (skillContent !== '') {
        const processedSkill = this.processPromptTemplate(skillContent, agentContext);
        processedInstructions = rtrim(processedInstructions) + '\n\n## Skill\n' + processedSkill;
      }
      if (userMemoryBlock !== '') processedInstructions = rtrim(processedInstructions) + '\n\n## Memory\n' + userMemoryBlock;
      if (userProfileBlock !== '') processedInstructions = rtrim(processedInstructions) + '\n\n## User\n' + userProfileBlock;

      agent = this.makeInlineAgent(userId, agentName, processedDescription, processedInstructions, config);
    } else {
      throw new Error('Agent node has no agent_id and no inline configuration');
    }

    // A blank node must not inherit the user's conversation persona (the chat fallback): give it a
    // minimal role prompt instead.
    if (String(agent.instructions ?? '').trim() === '') {
      agent = {
        ...agent,
        instructions: DispatchRouting.defaultInstructions(agent.name, String(agent.description ?? ''), this.workflowName),
      };
    }
    // The node a dispatcher routed to is told so (and not to re-route).
    const routedBy = DispatchRouting.routedBy(phpIntval(node.id), edges, this.nodeOutputs);
    if (routedBy !== null) {
      agent = {
        ...agent,
        instructions:
          rtrim(String(agent.instructions ?? '')) + '\n\n' + DispatchRouting.routedPrompt(agent.name, routedBy.from, routedBy.notes),
      };
    }

    // Dispatcher agents: outgoing edges are a MENU of branches the model picks from by name, never
    // a parallel fan-out (batch twin of the voice runner's handoff_to). Append the routing rules to
    // the instructions; the route_to tool is declared with the extra tools.
    let dispatchTargets: DispatchTarget[] = [];
    if (agent.agentType === 'dispatcher') {
      dispatchTargets = DispatchRouting.targets(phpIntval(node.id), edges, this.graphNodes);
      if (dispatchTargets.length > 0) {
        agent = { ...agent, instructions: rtrim(String(agent.instructions ?? '')) + '\n\n' + DispatchRouting.promptBlock(dispatchTargets) };
      } else {
        console.error(`[GraphWorkflowRunner] Dispatcher node ${node.id} has no downstream agent — running as a plain agent.`);
      }
    }

    const mergeStrategy = config.merge_strategy ?? 'labeled';
    let context = this.buildContextForNode(node.id, edges, executedNodes, mergeStrategy);

    const documentsContext = this.buildDocumentsContext(node);
    if (!phpEmpty(documentsContext)) {
      context = documentsContext + '\n\n' + context;
    }

    const task = !phpEmpty(context) ? `Do your job on the following input:\n\n${context}` : userPrompt;

    // The node's tool selection is an exact allow-list; [] = no tools.
    let toolsFilter: string[] | null = null;
    if (Array.isArray(config.tools)) {
      toolsFilter = config.tools;
    }

    // A dispatcher's answer is its route: its schema is never applied (editor and compiled programs alike).
    const outputSchema = agent.agentType === 'dispatcher' ? null : await this.resolveOutputSchema(config, userId);

    // If the node is bound to a folder-backed skill that has executable scripts (and the browser
    // shipped them inline at run start), declare run_skill_script so the LLM can invoke them. The
    // actual execution lives in the user's browser via Pyodide; the runner bridges results back over
    // SSE + /workflows/tool-result. Mirrors GraphWorkflowRunner.php ~lines 856-900.
    const skillScripts = this.getBoundSkillScripts(config);
    const skillDirName = GraphWorkflowRunner.primarySkill(config)?.dir_name ?? null;
    let skillMetadata: any = null;
    const extraTools: any[] = [];
    if (skillScripts.length && typeof skillDirName === 'string' && skillDirName !== '') {
      skillMetadata = { dir_name: skillDirName, scripts: skillScripts };
      extraTools.push(this.buildRunSkillScriptTool(skillMetadata));
    }

    const runContext: Record<string, any> = {
      workflow_execution_id: this.executionId,
      node_id: node.id,
      tools_filter: toolsFilter,
      output_schema: outputSchema,
      extra_tools: extraTools,
      skill_metadata: skillMetadata,
    };

    // Force run_skill_script on the FIRST agent turn when the node has a bound folder-backed skill
    // with executable scripts. The bridge loop in runAgentWithClientToolBridge clears this on
    // subsequent rounds so the model can summarize freely after the tool result. OpenAI-form shape;
    // ClaudeProvider translates it, OpenAI/Grok/Kimi consume natively, Gemini ignores tool_choice
    // (uses its own function_calling_config) — the prompt instructions are the soft fallback there.
    if (skillScripts.length && typeof skillDirName === 'string' && skillDirName !== '') {
      runContext.tool_choice = { type: 'function', function: { name: 'run_skill_script' } };
    }

    // Dispatcher routing mode (settings.routing_mode) -- always exactly one:
    //   'llm'  -> the model only; no decision provider is consulted.
    //   a key  -> that decision provider only (a saved 'jev' is the jev row's key); the model is
    //             never called. When it cannot decide (unclear, below the minimum confidence,
    //             unknown provider, not in the plan, no key, error, timeout) the run stops with
    //             "did not route" and none of the branches run.
    //   unset  -> (absent on dispatchers saved before the setting existed) resolved here: the
    //             first decision provider the user's plan allows, else the model. There is no
    //             hybrid state and no fallback to another provider or to the model.
    // It decides ONLY when it is sure: 'unclear' and 'low_confidence' are not routes, and with a
    // decision model they stop the run (or go to the unclear branch) rather than route on a guess.
    if (dispatchTargets.length > 0) {
      const decided = await this.routeWithDecisionModel(node, agent, agentId, userId, task, dispatchTargets);
      if (decided !== null) return decided;
    }

    // Dispatcher: declare route_to and force the call so the model cannot answer in prose and skip
    // the routing. Grok/DeepSeek ignore the specific-function form, so they get bare 'required'.
    if (dispatchTargets.length > 0) {
      runContext.extra_tools.push(DispatchRouting.toolDefinition(dispatchTargets));
      runContext.tool_choice = ['grok', 'deepseek'].includes(String(agent.provider ?? '').toLowerCase())
        ? 'required'
        : { type: 'function', function: { name: DispatchRouting.TOOL_NAME } };
    }

    this.nodeLog(node, 'info', 'llm', NodeLogFormat.callingProvider(agent.provider, agent.model));
    const result = await this.runAgentWithClientToolBridge(agent, task, [], userId, runContext, node);

    // Dispatcher: the provider short-circuited on route_to (a client-side tool name); resolve the
    // choice here. The chosen agent receives the dispatcher's ORIGINAL input plus the notes — not
    // the dispatcher's prose — the batch analog of transferring the caller.
    if (dispatchTargets.length > 0) {
      if (result.success === false) {
        // The LLM call itself failed — say so, not "did not route".
        const err = String(result.error ?? 'agent execution failed');
        this.nodeLog(node, 'error', 'llm', err);
        return {
          type: 'agent', agent_id: agentId, agent_name: agent.name, input: task,
          output: `Error: ${err}`, success: false, usage: result.usage ?? null, provider: agent.provider,
        };
      }
      const route = DispatchRouting.resolve(result.pending_tool_calls ?? [], dispatchTargets);
      if (route === null) {
        const names = dispatchTargets.map((t) => t.name).join(', ');
        this.nodeLog(node, 'error', 'routing', `dispatcher did not call route_to with one of: ${names}`);
        return {
          type: 'agent', agent_id: agentId, agent_name: agent.name, input: task,
          output: `Error: dispatcher "${agent.name}" did not route the request. Expected a route_to call with target in [${names}].`,
          success: false, usage: result.usage ?? null, provider: agent.provider,
        };
      }
      this.nodeLog(node, 'info', 'routing', `routed to ${route.name}` + (route.notes !== '' ? ` — ${route.notes}` : ''));
      return {
        type: 'agent', agent_id: agentId, agent_name: agent.name, input: task,
        output: task + (route.notes !== '' ? `\n\n## Dispatcher notes\n${route.notes}` : ''),
        route, success: true, usage: result.usage ?? null, provider: agent.provider,
      };
    }

    const rawOutput = result.text ?? result.output ?? '';
    this.nodeLog(node, 'info', 'analysis', 'generating final output');

    let structured: any = null;
    if (outputSchema !== null && typeof rawOutput === 'string' && rawOutput !== '') {
      try {
        const decoded = JSON.parse(rawOutput);
        if (decoded !== null && typeof decoded === 'object') structured = decoded;
      } catch {
        /* not valid JSON — leave structured null, matching PHP */
      }
    }

    return {
      type: 'agent',
      agent_id: agentId,
      agent_name: agent.name,
      input: task,
      output: rawOutput,
      structured,
      schema_name: outputSchema?.name ?? null,
      success: result.success ?? true,
      error: result.error !== undefined && result.error !== null ? String(result.error) : null,
      usage: result.usage ?? null,
      provider: agent.provider,
    };
  }

  /**
   * The decision-model half of executeAgentNode (PHP keeps it inline there): null when the
   * dispatcher routes with the model ('llm', or unset with no decision provider in the plan), else
   * the node's result -- routed, sent to the unclear branch, or stopped ('halt_branches').
   */
  private async routeWithDecisionModel(
    node: any,
    agent: Agent,
    agentId: any,
    userId: number,
    task: string,
    dispatchTargets: DispatchTarget[]
  ): Promise<Record<string, any> | null> {
    const routingSettings: Record<string, any> =
      agent.settings !== null && typeof agent.settings === 'object' && !Array.isArray(agent.settings) ? agent.settings : {};
    const saved = String(routingSettings.routing_mode ?? '').trim();
    // GitHub Copilot chosen (the run's user): always the model, through Copilot; no decision provider
    // is consulted and the stored setting is kept, so switching back to provider keys restores it.
    if (await CopilotAccess.isRouted(userId)) return null;
    // 'llm' = the model; any other value names a decision provider (a saved 'jev' is the jev
    // row's key); unset = the first decision provider the plan allows, else the model.
    const routingMode = saved !== '' ? saved : (await DecisionKeyResolver.defaultProvider(userId)) ?? 'llm';
    if (routingMode === 'llm') return null;

    // Same clamp as DispatchController (browser path): [0,1], else the default.
    const floorSetting = routingSettings.min_confidence ?? routingSettings.jev_min_confidence ?? null;
    const floor = isPhpNumeric(floorSetting)
      ? Math.max(0, Math.min(1, Number(String(floorSetting).trim())))
      : DEFAULT_CONFIDENCE_FLOOR;
    // The key the plan allows (user row, package key, global row); none = "did not route", with
    // the reason saying why.
    const resolved = await DecisionKeyResolver.resolve(userId, routingMode, this.decisionSecret());
    const router = resolved.key !== '' ? this.makeDecisionRouter(resolved, floor) : null;
    const out: DecisionOutcome =
      router !== null
        ? await router.route(task, dispatchTargets,
            DispatchRouting.defaultInstructions(agent.name, String(agent.description ?? ''), this.workflowName))
        : DecisionRouters.unavailable(resolved, routingMode);
    // The only place a decision call is written as usage (answered calls only).
    await this.recordDecisionUsage(userId, routingMode, String(resolved.row?.model ?? ''), out);
    const conf = out.confidence !== null ? out.confidence.toFixed(2) : '?';
    const usage = {
      input_tokens: Math.trunc(Number(out.usage?.input_tokens ?? 0)) || 0,
      output_tokens: Math.trunc(Number(out.usage?.output_tokens ?? 0)) || 0,
    };
    if (out.outcome === 'routed' && out.target) {
      const target = out.target;
      // Same shape the LLM path returns, minus notes: a decision model writes no prose, so the
      // child gets the task alone.
      this.nodeLog(node, 'info', 'routing', `${routingMode} routed to ${target.name} (confidence ${conf}, ${out.ms}ms, no LLM turn)`);
      return {
        type: 'agent', agent_id: agentId, agent_name: agent.name, input: task,
        output: task,
        route: { id: target.id, name: target.name, notes: '' },
        success: true,
        usage,
        provider: routingMode,
      };
    }
    const why = `${out.outcome}: ${out.reason}`;
    // The log lines add the confidence, which a low-confidence reason already states.
    const whyLog = why + (out.outcome === 'low_confidence' ? '' : `, confidence ${conf}`);
    // Not classified (unclear / low confidence) goes to the branch the form names for it, when
    // there is one: a normal route, not a fallback model.
    const unclear = DispatchRouting.unclearBranch(routingSettings, dispatchTargets, String(out.outcome));
    if (unclear !== null) {
      this.nodeLog(node, 'info', 'routing', `${routingMode} did not classify (${whyLog}) — sent to the unclear branch ${unclear.name}`);
      return {
        type: 'agent', agent_id: agentId, agent_name: agent.name, input: task,
        output: task,
        route: { id: unclear.id, name: unclear.name, notes: '' },
        success: true,
        usage,
        provider: routingMode,
      };
    }
    // No model fallback, no other provider: the run stops here and says why. A request no branch
    // fits is a normal ending; anything else is an error.
    const notClassified = DispatchRouting.NOT_CLASSIFIED.includes(out.outcome);
    this.nodeLog(node, notClassified ? 'info' : 'error', 'routing',
      `${routingMode} did not route (${whyLog}) — decision-model dispatcher, no model fallback`);
    return {
      type: 'agent', agent_id: agentId, agent_name: agent.name, input: task,
      output: `${notClassified ? 'Not classified' : 'Error'}: dispatcher "${agent.name}" did not route the request (${routingMode}: ${why}).`,
      success: notClassified,
      usage,
      provider: routingMode,
      // The run loop reads this: no branch may run (see haltUnrouted).
      halt_branches: true,
    };
  }

  /** The stored-key secrets (PHP ApiKeyCrypto::keys: auth.api_keys_secret, auth.jwt_secret). */
  private decisionSecret(): ApiKeyKeys {
    return ApiKeyCrypto.keys({
      auth: {
        jwtSecret: String(this.config?.auth?.jwt_secret ?? envConfig.auth.jwtSecret),
        apiKeysSecret: String(this.config?.auth?.api_keys_secret ?? envConfig.auth.apiKeysSecret ?? ''),
      },
    });
  }

  /** The decision router for one dispatcher decision. A seam so tests can replace the HTTP transport. */
  protected makeDecisionRouter(resolved: ResolvedDecisionKey, floor: number): DecisionRouter | null {
    return DecisionRouters.make(resolved, floor);
  }

  /** Test seam: where an answered decision call is written as usage. */
  protected async recordDecisionUsage(userId: number, providerKey: string, model: string, out: DecisionOutcome): Promise<void> {
    await DecisionUsage.record(null, userId, providerKey, model, out);
  }

  /**
   * Faithful port of GraphWorkflowRunner.php::runAgentWithClientToolBridge. Runs the agent; when it
   * returns a pending client-side tool call (run_skill_script), emits a `client_tool_call` SSE event
   * with a bridge-correlatable tool_call_id, blocks on SkillToolBridge.awaitResult until the browser
   * POSTs the result to /api/v1/workflows/tool-result, then rebuilds the continuation history and
   * resumes the agent. Bounded to MAX_ROUNDS tool rounds.
   */
  private async runAgentWithClientToolBridge(
    agent: Agent,
    task: string,
    conversationHistory: any[],
    userId: number,
    runContext: Record<string, any>,
    node: any
  ): Promise<Record<string, any>> {
    const MAX_ROUNDS = 3;
    let history = [...conversationHistory];
    let currentTask = task;
    let result: Record<string, any> | undefined;

    for (let round = 0; round < MAX_ROUNDS + 1; round++) {
      result = await this.agentRunner.run(agent, currentTask, history, userId, runContext);

      if (!result.pending_client_tool_call) {
        return result;
      }

      const pending = result.pending_tool_calls ?? [];
      if (!pending.length || typeof pending[0] !== 'object') {
        // pending_client_tool_call set but no usable tool_calls payload — abort round-trip.
        return result;
      }
      // route_to is resolved by executeAgentNode (DispatchRouting), not the browser.
      if ((pending[0]?.name ?? '') === DispatchRouting.TOOL_NAME) {
        return result;
      }
      if (round === MAX_ROUNDS) {
        // client-tool round limit hit — return last assistant text.
        return result;
      }

      // Stamp the pending call with a bridge-correlatable hex id (the provider may have generated its
      // own; we replace it so the result endpoint's regex accepts it). The frontend dispatcher gets
      // this id and posts the result back keyed on it.
      const call: any = pending[0];
      const toolCallId = SkillToolBridge.generateToolCallId();
      const callForFrontend = {
        id: toolCallId,
        name: call.name ?? 'run_skill_script',
        input: call.input ?? {},
      };
      const assistantText = result.pending_assistant_text ?? '';

      this.nodeLog(
        node,
        'info',
        'skill',
        NodeLogFormat.runningSkill(runContext?.skill_metadata?.dir_name ?? 'skill')
      );
      this.emitNodeEvent('client_tool_call', node, {
        tool_call_id: toolCallId,
        tool_calls: [callForFrontend],
        assistant_text: assistantText,
        dir_name: runContext?.skill_metadata?.dir_name ?? null,
      });

      // Same cap as the parallel path: don't let a stuck browser skill hang this node for the full
      // 5-minute default.
      const seqTimeoutMs = Number(this.config?.parallel_skill_timeout_ms ?? 60000);
      const bridgeResult = await SkillToolBridge.awaitResult(toolCallId, seqTimeoutMs);
      if (bridgeResult === null) {
        const secs = Math.round(seqTimeoutMs / 1000);
        this.nodeLog(node, 'error', 'skill', NodeLogFormat.skillTimedOut(secs));
        throw new Error(
          `Skill did not return within ${secs}s — it may be unable to run in the browser (e.g. heavy/blocked network fetches). Check the editor console.`
        );
      }

      // PHP uses strlen (BYTE length) on the stdout string.
      const stdoutBytes =
        typeof bridgeResult?.output?.stdout === 'string'
          ? Buffer.byteLength(bridgeResult.output.stdout, 'utf8')
          : 0;
      this.nodeLog(
        node,
        'info',
        'skill',
        NodeLogFormat.skillFinished(bridgeResult?.output?.exit_code ?? null, stdoutBytes)
      );

      // Phase 0: stash the skill stdout/script/argv for the execution trace.
      this.skillResultByNode[phpIntval(node.id ?? 0)] = {
        output: bridgeResult?.output && typeof bridgeResult.output === 'object' ? bridgeResult.output : {},
        script: callForFrontend.input?.script ?? null,
        argv: callForFrontend.input?.argv ?? [],
      };

      // Build the continuation: assistant turn that called the tool, followed by the tool result.
      // Providers' buildMessages convert these to native shape.
      const assistantToolCall: any = {
        id: toolCallId,
        type: 'function',
        function: {
          name: callForFrontend.name,
          arguments: JSON.stringify(callForFrontend.input ?? {}),
        },
      };
      // Gemini 2.5+/3 require the thoughtSignature from the original functionCall to be echoed back on
      // the continuation turn, or the follow-up request 400s. Carry it through; no-op for providers
      // that don't set it.
      if (call.thought_signature) {
        assistantToolCall.thought_signature = call.thought_signature;
      }
      history.push({ role: 'user', content: currentTask });
      // DeepSeek thinking mode needs the turn's reasoning_content replayed (no-op for others).
      const assistantReasoning = String(result.pending_assistant_reasoning ?? '');
      history.push({
        role: 'assistant',
        ...(assistantReasoning !== '' ? { reasoning_content: assistantReasoning } : {}),
        content: assistantText,
        tool_calls: [assistantToolCall],
      });
      history.push({
        role: 'tool',
        tool_call_id: toolCallId,
        name: callForFrontend.name,
        content: JSON.stringify(bridgeResult),
      });

      // After the first tool round, drop any forced tool_choice so the model can summarize freely on
      // the continuation turn.
      delete runContext.tool_choice;
      // Empty next-turn input: the tool_result tail is what the model needs to keep going.
      currentTask = '';
    }

    return result ?? { success: false, text: '' };
  }

  private makeInlineAgent(
    userId: number,
    name: string,
    description: string,
    instructions: string,
    config: any
  ): Agent {
    return {
      id: null,
      userId,
      teamId: null,
      category: null,
      name,
      description,
      agentType: config.agent_type ?? 'worker',
      parentAgentId: null,
      canDelegateTo: [],
      displayOrder: 0,
      provider: config.agent_provider ?? config.provider ?? 'openai',
      model: config.model ?? null,
      instructions,
      playbookId: null,
      tools: config.tools ?? [],
      visibility: 'personal',
      enabled: true,
      settings: config.settings ?? [],
      createdAt: null,
      updatedAt: null,
    };
  }

  private executeOutputNode(node: any, edges: any[]): any {
    const inputs: { source: any; output: any; node_id: number }[] = [];
    const inputSources: any[] = [];

    for (const edge of edges) {
      if (phpIntval(edge.to_node_id) === phpIntval(node.id)) {
        const fromNodeId = phpIntval(edge.from_node_id);
        // A node counts once, however many of its exits link here, and only through the exit it took.
        if (inputs.some((i) => i.node_id === fromNodeId)) continue;
        const routed = this.routedTo[fromNodeId];
        if (routed !== undefined && !routed.includes(phpIntval(node.id))) continue;
        if (this.nodeOutputs[fromNodeId] !== undefined) {
          const output = this.nodeOutputs[fromNodeId].output ?? '';
          const sourceName =
            this.nodeOutputs[fromNodeId].agent_name ??
            this.nodeOutputs[fromNodeId].type ??
            `Node ${fromNodeId}`;
          inputs.push({ source: sourceName, output, node_id: fromNodeId });
          inputSources.push(sourceName);
        }
      }
    }

    if (inputs.length === 1) {
      return { type: 'output', output: inputs[0].output };
    }

    const combined = inputs.map((input) => `## 📄 ${input.source}\n\n${input.output}`);

    return {
      type: 'output',
      inputs_count: inputs.length,
      input_sources: inputSources,
      output: combined.join('\n\n---\n\n'),
    };
  }

  private buildContextForNode(nodeId: number, edges: any[], _executedNodes: number[], mergeStrategy = 'labeled'): string {
    const inputs: { source: any; port: any; content: string; from_node_id: number; structured: boolean }[] = [];

    for (const edge of edges) {
      if (phpIntval(edge.to_node_id) === nodeId) {
        const fromNodeId = phpIntval(edge.from_node_id);
        const toPort = edge.to_port ?? 'input_1';

        if (this.nodeOutputs[fromNodeId] !== undefined) {
          const output = this.nodeOutputs[fromNodeId];
          const agentName = output.agent_name ?? output.type ?? 'Unknown';

          if (!phpEmpty(output.output)) {
            let content = output.output;
            const isStructured = !phpEmpty(output.structured);
            if (isStructured) {
              const schemaName = output.schema_name ?? 'output';
              content = '```json schema="' + schemaName + '"\n' + output.output + '\n```';
            }
            inputs.push({
              source: agentName,
              port: toPort,
              content,
              from_node_id: fromNodeId,
              structured: isStructured,
            });
          }
        }
      }
    }

    if (inputs.length === 0) return '';
    if (inputs.length === 1) return inputs[0].content;
    return this.applyMergeStrategy(inputs, mergeStrategy);
  }

  private applyMergeStrategy(inputs: { source: any; content: string }[], strategy: string): string {
    switch (strategy) {
      case 'concatenate':
        return inputs.map((i) => i.content).join('\n\n');
      case 'json':
        return JSON.stringify(
          inputs.map((i) => ({ source: i.source, content: i.content })),
          null,
          4
        );
      case 'numbered':
        return inputs.map((i, idx) => `[Input ${idx + 1} - ${i.source}]\n${i.content}`).join('\n\n');
      case 'xml':
        return inputs
          .map((i, idx) => `<input source="${i.source}" index="${idx + 1}">\n${i.content}\n</input>`)
          .join('\n\n');
      case 'labeled':
      default:
        return inputs.map((i) => `[${i.source}]:\n${i.content}`).join('\n\n');
    }
  }

  private collectFinalOutput(outputNodeId: number): string {
    return this.nodeOutputs[outputNodeId]?.output ?? '';
  }

  /**
   * Build document context string from attached documents.
   * Port of GraphWorkflowRunner.php::buildDocumentsContext (line ~2943).
   */
  private buildDocumentsContext(node: any): string {
    const documents = node.config?.documents ?? [];
    if (phpEmpty(documents)) return '';

    const textParts: string[] = ['## Attached Documents\n'];
    let imageCount = 0;

    for (const doc of documents) {
      if (this.isImageFile(doc?.mimeType ?? '')) {
        imageCount++;
        continue; // Images are handled separately for multimodal (PHP's getDocumentImages is
        // dead code — never called anywhere in GraphWorkflowRunner.php — so it is not ported).
      }

      try {
        const content = this.readDocumentContent(doc);
        if (!phpEmpty(content)) {
          textParts.push(`### ${doc?.name}\n\`\`\`\n${content}\n\`\`\`\n`);
        }
      } catch (e: any) {
        console.error(`[GraphWorkflowRunner] Error reading document ${doc?.name}: ${e?.message ?? String(e)}`);
        textParts.push(`### ${doc?.name}\n[Error: Could not read document]\n`);
      }
    }

    if (imageCount > 0) {
      textParts.push(`\n_Note: ${imageCount} image(s) attached (processed separately if model supports vision)_\n`);
    }

    return textParts.length > 1 ? textParts.join('\n') : '';
  }

  /** Port of GraphWorkflowRunner.php::isImageFile. */
  private isImageFile(mimeType: string): boolean {
    return mimeType.startsWith('image/');
  }

  /**
   * Read document content as text. Port of GraphWorkflowRunner.php::readDocumentContent
   * (line ~3021).
   */
  private readDocumentContent(doc: any): string {
    const storage = doc?.storage ?? 'remote';
    if (storage === 'local') {
      const docId = String(doc?.id ?? '');

      // Bound-skill workflow: the browser pre-stashed the file body for Pyodide /scratch/<name>.
      // Tell the agent where to find it via run_skill_script instead of inlining the body.
      if (docId !== '' && this.scratchFilesByDocId[docId]) {
        const sf = this.scratchFilesByDocId[docId];
        const p = String(sf?.path ?? '');
        const mime = String(sf?.mime_type ?? 'application/octet-stream');
        const size = Number(sf?.size ?? 0);
        console.error(`[GraphWorkflowRunner] Using scratch reference for ${doc?.name} → ${p} (${size} bytes)`);
        return (
          `[Pre-loaded into the script runtime at \`${p}\` (${mime}, ${size} bytes). ` +
          `When you call run_skill_script, reference this path in argv (e.g. \`argv: ["-i", "${p}", "-o", "/outputs/<name>"]\`). ` +
          `Do not paste or restate the file content — the script will read it directly.]`
        );
      }

      // Non-skill workflow: ship the body inline so generic agents can see it. Without inline
      // content, fall back to the legacy "stored locally" message.
      console.error(
        `[GraphWorkflowRunner] readDocumentContent local doc id=${docId} name=${doc?.name} inlineKeys=${JSON.stringify(
          Object.keys(this.inlineDocuments)
        )}`
      );
      if (docId !== '' && typeof this.inlineDocuments[docId] === 'string') {
        console.error(
          `[GraphWorkflowRunner] Using inline content for ${doc?.name} (${this.inlineDocuments[docId].length} chars)`
        );
        return this.inlineDocuments[docId];
      }
      console.error(`[GraphWorkflowRunner] Skipping local document: ${doc?.name} (stored on user's machine, no inline content shipped)`);
      return `[Document '${doc?.name}' is stored locally on user's machine and cannot be accessed during server-side execution. Please use cloud storage for scheduled workflows.]`;
    }

    const mimeType = doc?.mimeType ?? 'application/octet-stream';

    // PDF: extract text
    if (mimeType === 'application/pdf') {
      return this.extractPdfText(doc);
    }

    // Text files: read directly
    const content = this.readFileRaw(doc);
    if (content === null) return '';

    // PHP validates UTF-8 and mb_convert_encoding('UTF-8','auto') as a fallback; Node's
    // Buffer#toString('utf8') already replaces invalid byte sequences with U+FFFD rather than
    // throwing, which is an adequate faithful approximation of that fallback.
    return content.toString('utf8');
  }

  /**
   * TODO (unreachable from Node): PHP's getDocumentStorageAdapter() connects to universalFS, a
   * same-process PHP library at /Applications/XAMPP/xamppfiles/htdocs/universalfs — not an HTTP
   * service, so there is nothing for this Node process to call. See WorkflowOutputStorage.ts's
   * class doc for the identical situation and porting decision (local-fallback fully ported,
   * universalFS documented as an always-null stub). readFileRaw() below goes straight to the
   * local-storage fallback and logs when a remote-stored document isn't found there, so
   * documents that only exist behind universalFS are never silently dropped.
   */
  private getDocumentStorageAdapter(): null {
    return null;
  }

  private static readonly ROOT_FOLDER = 'synergyaichatroot';

  /**
   * Port of GraphWorkflowRunner.php::getDocumentLocalPath: a file under the storage root folder,
   * symlinks resolved, or null (as StartDocumentStore does).
   */
  private getDocumentLocalPath(relativePath: string): string | null {
    const basePath = this.config.storage_path ?? path.resolve(__dirname, '../../storage');
    let root: string;
    let target: string;
    try {
      root = fs.realpathSync(`${basePath}/${GraphWorkflowRunner.ROOT_FOLDER}`);
      target = fs.realpathSync(`${basePath}/${relativePath.replace(/^\/+/, '')}`);
    } catch {
      return null;
    }
    if (!target.startsWith(root + path.sep) || !fs.statSync(target).isFile()) return null;
    return target;
  }

  /**
   * Read raw file content from storage. Port of GraphWorkflowRunner.php::readFileRaw
   * (line ~3081). universalFS is unreachable (see getDocumentStorageAdapter TODO), so this
   * goes straight to the local-storage fallback PHP itself falls through to whenever the
   * adapter throws or is unavailable.
   */
  private readFileRaw(doc: any): Buffer | null {
    const storagePath = doc?.path ?? '';
    const fullPath = doc?.fullPath ?? '';

    if (phpEmpty(storagePath) && phpEmpty(fullPath)) return null;

    // The path comes from the workflow definition: no '.' or '..' segment
    const relative = String(!phpEmpty(fullPath) ? fullPath : `${GraphWorkflowRunner.ROOT_FOLDER}/${storagePath}`).replace(/^\/+/, '');
    if (relative.includes('\0') || /(^|[/\\])\.\.?([/\\]|$)/.test(relative)) return null;

    // universalFS first in PHP; always null here (see getDocumentStorageAdapter TODO above), so
    // straight to local storage, exactly like PHP whenever the adapter is unavailable or throws.
    this.getDocumentStorageAdapter();

    const localPath = this.getDocumentLocalPath(relative);
    if (localPath !== null) {
      return fs.readFileSync(localPath);
    }

    console.warn(
      `[GraphWorkflowRunner] readFileRaw: document not found under the storage root via local fallback (universalFS unreachable from Node): ${relative}`
    );
    return null;
  }

  /** Port of GraphWorkflowRunner.php::extractPdfText (line ~3116). */
  private extractPdfText(doc: any): string {
    const pdfContent = this.readFileRaw(doc);
    if (!pdfContent) return '[PDF content could not be read]';

    const tmpFile = path.join(os.tmpdir(), `pdf_${randomBytes(8).toString('hex')}`);
    fs.writeFileSync(tmpFile, pdfContent);

    try {
      try {
        const output = execFileSync('pdftotext', ['-layout', tmpFile, '-'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        });
        if (output && output.trim() !== '') return output.trim();
      } catch {
        // pdftotext missing/failed — fall through, matching PHP's shell_exec() returning
        // null/empty on failure.
      }
      return this.basicPdfTextExtract(pdfContent);
    } finally {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    }
  }

  /** Port of GraphWorkflowRunner.php::basicPdfTextExtract (line ~3149). */
  private basicPdfTextExtract(pdfContent: Buffer): string {
    let text = '';
    const raw = pdfContent.toString('latin1'); // byte-preserving, mirrors PHP's binary string ops

    const streamRe = /stream\s*([\s\S]*?)\s*endstream/g;
    let m: RegExpExecArray | null;
    while ((m = streamRe.exec(raw)) !== null) {
      let streamData = m[1];
      try {
        streamData = zlib.inflateSync(Buffer.from(streamData, 'latin1')).toString('latin1');
      } catch {
        // Not compressed / inflate failed — use the stream as-is, matching PHP's
        // @gzuncompress() silently keeping the original stream on failure.
      }

      const parts: string[] = [];
      const textRe = /\(([^)]*)\)/g;
      let tm: RegExpExecArray | null;
      while ((tm = textRe.exec(streamData)) !== null) parts.push(tm[1]);
      if (parts.length > 0) text += parts.join(' ') + '\n';
    }

    const trimmed = text.trim();
    return trimmed !== '' ? trimmed : '[PDF text extraction limited - install pdftotext for better results]';
  }

  // ========================================================================
  // conversation_contexts archival (chat sidebar / session search)
  // ========================================================================

  /**
   * Archive a completed workflow run into conversation_contexts so it appears in the chat
   * sidebar and is searchable via session_search. Port of
   * GraphWorkflowRunner.php::archiveRunToConversationContexts (line ~3292).
   *
   * `executedNodeOrder` reproduces PHP's array-insertion order for $this->nodeOutputs (needed
   * because this.nodeOutputs is keyed by numeric node id, and JS objects always iterate
   * non-negative-integer keys in ascending numeric order rather than insertion order) — it is
   * the exact list `run()` appends node ids to at the same moments it sets this.nodeOutputs[id].
   */
  private async archiveRunToConversationContexts(
    userId: number,
    workflowId: number,
    workflowName: string,
    userPrompt: string,
    finalOutput: string,
    executedNodeOrder: number[]
  ): Promise<void> {
    if (userId <= 0) return;

    const archiveOutput = this.buildArchiveOutput(finalOutput, executedNodeOrder);
    if (archiveOutput === '' && userPrompt.trim() === '') return; // nothing worth archiving

    const messages = [
      { role: 'user', content: userPrompt },
      { role: 'assistant', content: archiveOutput },
    ];
    const contextData = JSON.stringify({ messages });

    let title = userPrompt.trim();
    if (title === '') title = `(no prompt) — ${workflowName}`;
    const titleCodePoints = Array.from(title);
    if (titleCodePoints.length > 60) title = titleCodePoints.slice(0, 60).join('') + '…';

    const provider = `workflow:${workflowId}`;
    const messageCount = messages.length;

    const insertId = await SessionSearchService.archiveRun({
      userId,
      title,
      contextData,
      provider,
      messageCount,
    });

    console.error(
      `[GraphWorkflowRunner] Archived workflow ${workflowId} (${workflowName}) to conversation_contexts id=${insertId}`
    );
  }

  /**
   * Build the content written to the archive row. Port of
   * GraphWorkflowRunner.php::buildArchiveOutput (line ~3365).
   *
   * One documented gap: PHP converts HTML-shaped output to markdown via
   * league/html-to-markdown. No npm equivalent (e.g. `turndown`) is wired into this backend
   * yet, so this reproduces PHP's OWN fallback for when that class isn't installed — log and
   * fall back to the walk-back heuristic below — rather than silently dropping the archive.
   */
  private buildArchiveOutput(finalOutput: string, executedNodeOrder: number[]): string {
    finalOutput = finalOutput.trim();
    if (finalOutput === '') return this.pickMarkdownAgentOutput(executedNodeOrder);

    if (!this.isHtmlShaped(finalOutput)) return finalOutput;

    console.error(
      '[GraphWorkflowRunner] HTML output detected but no HTML→markdown converter is wired in ' +
        '(TODO: port league/html-to-markdown, e.g. via the `turndown` npm package); falling back to walk-back heuristic'
    );
    return this.pickMarkdownAgentOutput(executedNodeOrder);
  }

  /**
   * Walk executedNodeOrder in reverse and return the most recent agent output that is plain
   * markdown (not HTML-shaped). Port of GraphWorkflowRunner.php::pickMarkdownAgentOutput
   * (line ~3410).
   */
  private pickMarkdownAgentOutput(executedNodeOrder: number[]): string {
    const reversed = [...executedNodeOrder].reverse();

    for (const nodeId of reversed) {
      const nodeOutput = this.nodeOutputs[nodeId];
      const text = String(nodeOutput?.output ?? '').trim();
      if (text === '' || this.isHtmlShaped(text)) continue;
      return text;
    }

    // Fallback: every output looked HTML-ish. Return the most recent non-empty one so we still
    // archive something meaningful.
    for (const nodeId of reversed) {
      const nodeOutput = this.nodeOutputs[nodeId];
      const text = String(nodeOutput?.output ?? '').trim();
      if (text !== '') return text;
    }

    return '';
  }

  /**
   * Heuristic: does this content contain HTML that should be converted? Port of
   * GraphWorkflowRunner.php::isHtmlShaped (line ~3443).
   */
  private isHtmlShaped(content: string): boolean {
    if (content.trim() === '') return false;

    if (/<!DOCTYPE/i.test(content)) return true;
    if (/<html/i.test(content)) return true;
    if (/<body/i.test(content)) return true;
    if (/<head>/i.test(content)) return true;

    const matches = content.match(/<[a-z][^>]*>/gi);
    if (matches) {
      const tagChars = matches.reduce((sum, tag) => sum + tag.length, 0);
      const total = content.length;
      return total > 0 && tagChars / total > 0.15;
    }

    return false;
  }

  // ========================================================================
  // parallel execution (Promise.all dispatch; emission order = node-list order)
  // ========================================================================

  private async executeAgentsInParallel(
    agentNodes: any[],
    userId: number,
    userPrompt: string,
    edges: any[],
    executedNodes: number[]
  ): Promise<Record<number, any>> {
    const results: Record<number, any> = {};
    const states: ParallelState[] = [];
    const initializedNodes: number[] = [];

    for (const node of agentNodes) {
      if (initializedNodes.includes(node.id)) continue;
      initializedNodes.push(node.id);
      const nodeId = phpIntval(node.id);

      const agentId = node.agent_id ?? null;
      const config = node.config ?? {};

      GraphWorkflowRunner.assertBoundSkillRunnable(config, this.clientSkills);

      const mergeStrategy = config.merge_strategy ?? 'labeled';
      const context = this.buildContextForNode(nodeId, edges, executedNodes, mergeStrategy);
      const nodePrompt = this.promptFor(node, userPrompt);
      const task = !phpEmpty(context) ? `Do your job on the following input:\n\n${context}` : nodePrompt;

      this.emitNodeEvent('node_start', node, { input: task });

      const agentContext: Record<string, any> = {
        agent_name: config.agent_name ?? config.name ?? '',
        node_id: node.id,
        node_name: config.name ?? `Node ${node.id}`,
        user_prompt: nodePrompt,
      };

      let agent: Agent | null = null;
      if (agentId) {
        const base = await this.agentRepository.findById(agentId);
        if (base) {
          agentContext.agent_name = base.name;
          const processedInstructions = this.processPromptTemplate(base.instructions, agentContext);
          const processedDescription = this.processPromptTemplate(base.description, agentContext);
          agent = { ...base, description: processedDescription, instructions: processedInstructions };
        }
      } else if (!phpEmpty(config.agent_name) || !phpEmpty(config.instructions)) {
        const agentName = config.agent_name ?? config.name ?? 'Inline Agent';
        agentContext.agent_name = agentName;
        const processedInstructions = this.processPromptTemplate(config.instructions ?? '', agentContext);
        const processedDescription = this.processPromptTemplate(config.description ?? '', agentContext);
        agent = this.makeInlineAgent(userId, agentName, processedDescription, processedInstructions, config);
      }

      if (!agent) {
        results[nodeId] = {
          type: 'agent',
          agent_id: null,
          agent_name: 'Unknown',
          output: 'Error: No agent configuration',
          success: false,
        };
        this.emitNodeEvent('node_complete', node, {
          success: false,
          output: 'Error: No agent configuration',
          input_tokens: 0,
          output_tokens: 0,
        });
        this.parallelEmitted[nodeId] = true;
        continue;
      }

      states.push({ node, agent, input: task, agentId });
    }

    // Per-agent tools filter (config.tools overrides the agent's own tools list).
    const toolsFilterFor = (state: ParallelState): string[] | null => {
      const config = state.node.config ?? {};
      if (Array.isArray(config.tools)) return config.tools; // exact allow-list; [] = none
      const at = state.agent.tools;
      return Array.isArray(at) && at.length > 0 ? at : null;
    };

    // Initialize per-agent round-loop bookkeeping (mirrors PHP $agentStates init: messages/tools/
    // force_skill). A node bound to a folder-backed skill gets run_skill_script declared + forced on
    // its first round (see makeParallelLLMCalls ~2074). Non-skill agents leave forceSkill=false and
    // therefore finish in round 0 exactly as before.
    for (const state of states) {
      const config = state.node.config ?? {};
      state.history = [];
      state.currentInput = state.input;
      state.completed = false;
      state.skillRan = false;
      state.toolsFilter = toolsFilterFor(state);

      const skillScripts = this.getBoundSkillScripts(config);
      const skillDirName = GraphWorkflowRunner.primarySkill(config)?.dir_name ?? null;
      if (skillScripts.length && typeof skillDirName === 'string' && skillDirName !== '') {
        state.skillMetadata = { dir_name: skillDirName, scripts: skillScripts };
        state.extraTools = [this.buildRunSkillScriptTool(state.skillMetadata)];
        state.forceSkill = true;
      } else {
        state.skillMetadata = null;
        state.extraTools = [];
        state.forceSkill = false;
      }
    }

    // Round loop with the client-skill tool round-trip. Semantic port of PHP
    // executeAgentsInParallel: dispatch every still-active agent concurrently, then EMIT every
    // agent's client_tool_call FIRST and AWAIT them all afterwards so the browser worker pool runs
    // the parallel skills concurrently (~max(skill) not sum). Bounded to MAX_ROUNDS and an overall
    // ~120s wall-clock cap; each per-skill bridge wait is capped at parallel_skill_timeout_ms
    // (default 120s, matching PHP awaitClientToolResultInParallel ~line 2296), itself clamped by
    // whatever remains of the overall deadline.
    const MAX_ROUNDS = 10;
    const OVERALL_CAP_MS = 120_000;
    const perSkillTimeoutMs = Number(this.config?.parallel_skill_timeout_ms ?? 120000);
    const overallDeadline = Date.now() + OVERALL_CAP_MS;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const active = states.filter((s) => !s.completed && !this.parallelEmitted[phpIntval(s.node.id)]);
      if (active.length === 0) break;
      if (Date.now() >= overallDeadline) break; // overall cap hit — leftovers swept below.

      // (1) Dispatch each active agent's next round concurrently (curl_multi analog). Attach the
      // rejection handler IMMEDIATELY so a branch that rejects before we read it can't become an
      // unhandled rejection (which would crash the single Node process, unlike PHP's per-request
      // isolation). Each branch settles to a tagged result.
      const settledList = await Promise.all(
        active.map((state) => {
          const runContext: Record<string, any> = {
            workflow_execution_id: this.executionId,
            node_id: state.node.id,
            tools_filter: state.toolsFilter ?? null,
            extra_tools: state.extraTools ?? [],
            skill_metadata: state.skillMetadata ?? null,
          };
          // Force run_skill_script until it has run once (PHP forces via SkillToolChoice::forProvider;
          // null for Gemini/unknown, which fall back to the prompt instruction).
          if (state.forceSkill && !state.skillRan) {
            const tc = SkillToolChoice.forProvider(state.agent.provider);
            if (tc) runContext.tool_choice = tc;
          }
          return this.agentRunner
            .run(state.agent, state.currentInput ?? '', state.history ?? [], userId, runContext)
            .then(
              (value: Record<string, any>) => ({ ok: true as const, value }),
              (error: any) => ({ ok: false as const, error })
            );
        })
      );

      // (2) Process responses. EMIT every pending skill's client_tool_call here (do NOT await yet),
      // and collect them so the whole batch can be awaited concurrently afterwards.
      const pendingAwaits: Array<{
        state: ParallelState;
        toolCallId: string;
        callForFrontend: { id: string; name: string; input: any };
      }> = [];

      for (let j = 0; j < active.length; j++) {
        const state = active[j];
        const nodeId = phpIntval(state.node.id);
        const settled = settledList[j];
        const result: Record<string, any> = settled.ok
          ? settled.value
          : { success: false, error: settled.error?.message ?? 'Unknown error' };

        if (result.success === false) {
          state.completed = true;
          state.success = false;
          state.output = 'Error: ' + (result.error ?? 'Unknown error');
          state.usage = null;
          this.nodeLog(state.node, 'error', 'error', result.error ?? 'Unknown error');
          await this.finalizeParallelNode(nodeId, state, results);
          continue;
        }

        if (result.pending_client_tool_call) {
          const pending = result.pending_tool_calls ?? [];
          if (!pending.length || typeof pending[0] !== 'object') {
            // pending flagged but no usable tool_calls payload — treat the assistant text as final.
            state.completed = true;
            state.success = true;
            state.output = result.text ?? '';
            state.usage = result.usage ?? null;
            this.nodeLog(state.node, 'info', 'llm', NodeLogFormat.modelRespondedText());
            await this.finalizeParallelNode(nodeId, state, results);
            continue;
          }

          const call: any = pending[0];
          const fnName = call.name ?? 'run_skill_script';
          const assistantText = result.pending_assistant_text ?? '';
          this.nodeLog(state.node, 'info', 'llm', NodeLogFormat.modelRequestedTool(fnName));

          const toolCallId = SkillToolBridge.generateToolCallId();
          const assistantToolCall: any = {
            id: toolCallId,
            type: 'function',
            function: { name: fnName, arguments: JSON.stringify(call.input ?? {}) },
          };
          // Gemini 2.5+/3 require the original functionCall's thoughtSignature echoed back on the
          // continuation turn (no-op for other providers).
          if (call.thought_signature) assistantToolCall.thought_signature = call.thought_signature;

          if (state.skillRan) {
            // Run-once (PHP $state['skill_ran']): the model already executed this node's skill. Feed
            // a nudge tool result instead of re-emitting run_skill_script, so it summarizes next round.
            state.history!.push({ role: 'user', content: state.currentInput ?? '' });
            state.history!.push({ role: 'assistant', content: assistantText, tool_calls: [assistantToolCall] });
            state.history!.push({
              role: 'tool',
              tool_call_id: toolCallId,
              name: fnName,
              content: JSON.stringify({
                note: 'You have already run this skill — its output is in the previous tool result. Do NOT call run_skill_script again. Write your final analysis now using that output.',
              }),
            });
            state.currentInput = '';
            continue;
          }

          // First skill run: EMIT the client_tool_call now; the tool result is filled in during the
          // concurrent await pass below (emit-all then await-all).
          const callForFrontend = { id: toolCallId, name: fnName, input: call.input ?? {} };
          this.nodeLog(state.node, 'info', 'skill', NodeLogFormat.runningSkill(state.skillMetadata?.dir_name ?? 'skill'));
          this.emitNodeEvent('client_tool_call', state.node, {
            tool_call_id: toolCallId,
            tool_calls: [callForFrontend],
            assistant_text: assistantText,
            dir_name: state.skillMetadata?.dir_name ?? null,
          });
          state.skillRan = true;
          state.history!.push({ role: 'user', content: state.currentInput ?? '' });
          state.history!.push({ role: 'assistant', content: assistantText, tool_calls: [assistantToolCall] });
          pendingAwaits.push({ state, toolCallId, callForFrontend });
          continue;
        }

        // No tool call — the agent produced its final answer.
        state.completed = true;
        state.success = true;
        state.output = result.text ?? '';
        state.usage = result.usage ?? null;
        this.nodeLog(state.node, 'info', 'llm', NodeLogFormat.modelRespondedText());
        await this.finalizeParallelNode(nodeId, state, results);
      }

      // (3) AWAIT-ALL: every skill in this round was already emitted, so the browser pool ran them
      // concurrently; awaiting them together costs ~max(skill) not sum. Per-skill cap is clamped by
      // the remaining overall deadline.
      if (pendingAwaits.length) {
        const remaining = Math.max(0, overallDeadline - Date.now());
        // Clamp to remaining budget (never the full per-skill timeout when the budget is spent —
        // that would overshoot the overall cap by up to one per-skill wait).
        const skillTimeout = Math.max(0, Math.min(perSkillTimeoutMs, remaining));
        const bridgeResults = await Promise.all(
          pendingAwaits.map((p) => SkillToolBridge.awaitResult(p.toolCallId, skillTimeout))
        );
        for (let k = 0; k < pendingAwaits.length; k++) {
          const p = pendingAwaits[k];
          const state = p.state;
          const bridgeResult = bridgeResults[k];
          let toolContent: string;
          if (bridgeResult === null) {
            const secs = Math.round(skillTimeout / 1000);
            this.nodeLog(state.node, 'error', 'skill', NodeLogFormat.skillTimedOut(secs));
            // Unlike the sequential bridge (which throws), the parallel path feeds an error tool
            // result back and continues, so one stuck skill can't fail its siblings. Mirrors PHP
            // awaitClientToolResultInParallel.
            toolContent = JSON.stringify({
              error: `Skill did not return within ${secs}s — check the editor console for a worker/Pyodide error.`,
            });
          } else {
            const stdoutBytes =
              typeof bridgeResult?.output?.stdout === 'string'
                ? Buffer.byteLength(bridgeResult.output.stdout, 'utf8')
                : 0;
            this.nodeLog(
              state.node,
              'info',
              'skill',
              NodeLogFormat.skillFinished(bridgeResult?.output?.exit_code ?? null, stdoutBytes)
            );
            // Phase 0: stash the skill stdout/script/argv for the execution trace.
            this.skillResultByNode[phpIntval(state.node.id ?? 0)] = {
              output: bridgeResult?.output && typeof bridgeResult.output === 'object' ? bridgeResult.output : {},
              script: p.callForFrontend.input?.script ?? null,
              argv: p.callForFrontend.input?.argv ?? [],
            };
            toolContent = JSON.stringify(bridgeResult);
          }
          state.history!.push({
            role: 'tool',
            tool_call_id: p.toolCallId,
            name: p.callForFrontend.name,
            content: toolContent,
          });
          state.currentInput = '';
        }
      }
    }

    // Final sweep: any node not finalized inside the loop (still pending at the round/overall cap)
    // still reports an outcome. Surface the last assistant text (or an explicit message), mark failed.
    for (const state of states) {
      const nodeId = phpIntval(state.node.id);
      if (this.parallelEmitted[nodeId]) continue;
      if (!state.completed) {
        let lastText = '';
        const hist = state.history ?? [];
        for (let m = hist.length - 1; m >= 0; m--) {
          const msg = hist[m];
          if (msg?.role === 'assistant' && typeof msg.content === 'string' && msg.content !== '') {
            lastText = msg.content;
            break;
          }
        }
        state.output =
          lastText !== ''
            ? lastText
            : 'Agent did not finish within the tool-round limit (likely stuck calling its skill).';
        state.success = false;
        this.nodeLog(state.node, 'error', 'error', 'did not finish within the tool-round limit');
      }
      await this.finalizeParallelNode(nodeId, state, results);
    }

    return results;
  }

  private async finalizeParallelNode(nodeId: number, state: ParallelState, results: Record<number, any>): Promise<void> {
    if (this.parallelEmitted[nodeId]) return;
    this.parallelEmitted[nodeId] = true;

    const agent = state.agent;
    const usage = state.usage ?? null;
    const inputTokens = usage?.input_tokens ?? usage?.prompt_tokens ?? 0;
    const outputTokens = usage?.output_tokens ?? usage?.completion_tokens ?? 0;
    this.totalInputTokens += inputTokens;
    this.totalOutputTokens += outputTokens;

    const success = Boolean(state.success ?? false);
    const output = state.output ?? null;

    const cost = await this.computeNodeCost(agent.provider, inputTokens, outputTokens);

    results[nodeId] = {
      type: 'agent',
      agent_id: agent.id,
      agent_name: agent.name,
      input: state.input ?? '',
      output,
      success,
      usage,
    };

    if (success) {
      this.nodeLog(state.node, 'info', 'done', NodeLogFormat.completed(inputTokens + outputTokens, cost, this.billing().billing ?? null));
    }

    this.emitNodeEvent('node_complete', state.node, {
      agent_name: agent.name,
      success,
      output,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cost_usd: cost,
      ...this.billing(),
    });

    // Phase 0: record an execution trace for this parallel agent node (mirrors PHP finalizeParallelNode).
    await this.recordExecutionTrace(state.node, agent.provider, agent.model, success, output, inputTokens, outputTokens);
  }

  // ========================================================================
  // pricing / cost / trace
  // ========================================================================

  private async getProviderPricing(provider: string): Promise<[number | null, number | null]> {
    const lc = String(provider).toLowerCase();
    const aliases: Record<string, string> = { anthropic: 'claude', google: 'gemini' };
    const key = aliases[lc] ?? lc;

    if (this.pricingCache[key]) return this.pricingCache[key];

    let pair: [number | null, number | null] = [null, null];
    try {
      pair = await resolvePricing(key);
    } catch (e) {
      if (!(e instanceof PricingUnavailableError)) throw e;
      pair = [null, null];
    }
    this.pricingCache[key] = pair;
    return pair;
  }

  /** A node output with the provider that answered: GitHub Copilot when it is chosen, whatever the node stores. */
  private answeredBy<T extends Record<string, any>>(output: T): T {
    if (output && output.provider != null && this.copilot) return { ...output, provider: CopilotAccess.PROVIDER };
    return output;
  }

  /** { billing: 'copilot_plan' } when the Copilot plan pays this run's calls, else nothing (keys runs unchanged). */
  private billing(): { billing?: string } {
    return this.copilot ? { billing: 'copilot_plan' } : {};
  }

  private async computeNodeCost(provider: string | null, inputTokens: number, outputTokens: number): Promise<number | null> {
    // The Copilot plan pays: no price is shown, never one of the named provider's (null, not 0 = "$0.00").
    if (this.copilot) return null;
    if (!provider) return null;
    const [priceIn, priceOut] = await this.getProviderPricing(provider);
    if (priceIn === null && priceOut === null) return null;
    return (inputTokens * (priceIn ?? 0) + outputTokens * (priceOut ?? 0)) / 1_000_000;
  }

  // ========================================================================
  // bound-skill run_skill_script wiring (mirrors GraphWorkflowRunner.php)
  // ========================================================================

  /**
   * Pull the executable script list for a node's bound folder-backed skill out of the inline
   * `client_skills` bundle the browser sent. Returns [] when the skill is DB-backed, missing from the
   * bundle, or has no scripts. Server-side resolution of folder-backed scripts isn't possible — they
   * live on the user's local FS. Mirrors GraphWorkflowRunner.php::getBoundSkillScripts.
   */
  private getBoundSkillScripts(config: Record<string, any>): string[] {
    const bs = GraphWorkflowRunner.primarySkill(config);
    if (bs === null || (bs.source ?? '') !== 'local') return [];
    const dir = bs.dir_name;
    if (typeof dir !== 'string' || dir === '') return [];
    const entry = this.clientSkills[dir];
    if (!entry || typeof entry !== 'object') return [];
    const scripts = entry.scripts;
    if (!Array.isArray(scripts)) return [];
    const out: string[] = [];
    for (const s of scripts) {
      if (typeof s !== 'string') continue;
      const t = s.trim();
      if (t === '' || t.startsWith('/') || t.includes('..')) continue;
      out.push(t);
    }
    return [...new Set(out)]; // array_values(array_unique(...)) — first occurrence, order preserved
  }

  /**
   * Build the run_skill_script tool definition for a node. Copied VERBATIM from
   * GraphWorkflowRunner.php::buildRunSkillScriptTool (the runner's own version — which has a SHORTER
   * description/schema than ChatController::buildRunSkillScriptTool; copied here to avoid divergence
   * and any circular import on ChatController).
   */
  private buildRunSkillScriptTool(metadata: any): any {
    const dirName = metadata.dir_name;
    const scripts: string[] = metadata.scripts;

    const description =
      `Execute one of the Python scripts bundled with the active skill "${dirName}". ` +
      'This tool IS available to you and you should call it whenever the workflow input ' +
      'maps to one of the skill\'s scripts — do not attempt the transformation manually if a ' +
      'script can do it. Available scripts: ' + scripts.join(', ') + '. ' +
      'OUTPUT: files MUST be written to absolute paths under /outputs/ ' +
      '(e.g. -o /outputs/foo.html in argv) AND listed in read_outputs.';

    return {
      name: 'run_skill_script',
      description,
      input_schema: {
        type: 'object',
        properties: {
          script: {
            type: 'string',
            description: 'Path to the script within the skill folder. Must be one of the listed scripts.',
            enum: scripts,
          },
          argv: {
            type: 'array',
            description:
              'Command-line arguments passed to the script (sys.argv[1:]). Output paths (e.g. -o, --output) MUST start with /outputs/.',
            items: { type: 'string' },
          },
          input_files: {
            type: 'object',
            description:
              'OPTIONAL — small synthesized files to write before running the script. Keys are absolute paths, values are file contents.',
            additionalProperties: { type: 'string' },
          },
          read_outputs: {
            type: 'array',
            description:
              'Paths whose contents should be returned to you after the script finishes. Use absolute /outputs/<filename> paths.',
            items: { type: 'string' },
          },
        },
        required: ['script'],
      },
    };
  }

  /**
   * Emit the node_trace wire event (mirrors the second half of PHP's recordExecutionTrace, which
   * mirrors the DB trace's skill stdout/logs into the per-run event log so the node form can show
   * them after the fact — the DB trace itself isn't read back by the frontend). For non-skill agents
   * `skill` is omitted/null and the skill_* fields take PHP's default values: all null.
   */
  private emitNodeTraceEvent(
    node: any,
    _provider: string | null,
    success: boolean,
    outputText: any,
    skill: { exit_code: any; stdout: any; log_messages: any } | null = null
  ): void {
    const config = node.config ?? {};
    this.emitNodeEvent('node_trace', node, {
      skill_dir: GraphWorkflowRunner.primarySkill(config)?.dir_name ?? null,
      skill_exit_code: skill?.exit_code ?? null,
      skill_stdout: skill?.stdout ?? null,
      skill_log_messages: skill?.log_messages ?? null,
      final_text: outputText,
      success,
      error_text: success ? null : outputText,
    });
  }

  /**
   * Phase 0: assemble + persist one execution trace for a workflow agent node. Pulls the skill
   * stdout/script/argv stashed during the client-tool round-trip (skillResultByNode). Never lets a
   * tracing failure break the run — ExecutionTraceStore.insert() already swallows its own errors, and
   * the surrounding try/catch here is defense in depth against any future throw, mirroring the PHP
   * doc comment "Never throws (insert() swallows errors) — tracing must not break a workflow run."
   * Spec: docs/specs/2026-06-13-phase0-trace-store.md
   */
  private async recordExecutionTrace(
    node: any,
    provider: string | null,
    model: string | null,
    success: boolean,
    outputText: any,
    inTok: number,
    outTok: number
  ): Promise<void> {
    const nodeId = phpIntval(node.id ?? 0);
    const config = node.config ?? {};
    const sr = this.skillResultByNode[nodeId] ?? {};
    const out = sr.output && typeof sr.output === 'object' ? sr.output : {};
    const outputFiles = out.outputs && typeof out.outputs === 'object' ? Object.keys(out.outputs) : [];

    try {
      await this.traceStore.insert({
        run_id: this.runId,
        ts: formatSqlDateTime(new Date()),
        env: 'workflow',
        invocation_mode: 'workflow_node',
        workflow_id: this.currentWorkflowId,
        node_id: nodeId,
        // Through GitHub Copilot the call went to the bridge, whatever provider the node names.
        provider: this.copilot ? CopilotAccess.PROVIDER : provider,
        model,
        skill_dir: GraphWorkflowRunner.primarySkill(config)?.dir_name ?? null,
        script: sr.script ?? null,
        argv: sr.argv ?? [],
        skill_exit_code: out.exit_code ?? null,
        skill_stdout: out.stdout ?? null,
        skill_log_messages: out.log_messages ?? null,
        output_files: outputFiles,
        final_text: outputText,
        success,
        error_text: success ? null : outputText,
        tokens_in: inTok,
        tokens_out: outTok,
        cost_usd: await this.computeNodeCost(provider, inTok, outTok),
        ...this.billing(),
      });
    } catch (e: any) {
      console.error('[GraphWorkflowRunner] recordExecutionTrace insert failed: ' + (e?.message ?? e));
    }

    // Mirror the skill stdout/logs into the per-run event log so the node form can show them after
    // the fact (the DB trace isn't read back by the frontend). emitNodeEvent persists + streams.
    this.emitNodeTraceEvent(node, provider, success, outputText, {
      exit_code: out.exit_code ?? null,
      stdout: out.stdout ?? null,
      log_messages: out.log_messages ?? null,
    });
  }

  // ========================================================================
  // output schema
  // ========================================================================

  private async resolveOutputSchema(config: any, userId: number): Promise<Record<string, any> | null> {
    // Inline schema takes precedence ({ name, schema } or a bare JSON Schema).
    const inline = normalizeOutputSchema(config.output_schema);
    if (inline) return inline;

    if (!phpEmpty(config.output_schema_id)) {
      const schemaId = phpIntval(config.output_schema_id);
      const schema = await this.schemaRepository.findById(schemaId);
      if (schema && schema.userId === userId) {
        return {
          name: schema.name,
          description: schema.description,
          strict: schema.strict,
          schema: schema.schemaJson,
        };
      }
    }

    return null;
  }

  // ========================================================================
  // execution records (agent_workflow_executions)
  // ========================================================================

  private async createExecution(workflow: Workflow, userId: number, inputVariables: Record<string, any>): Promise<number> {
    const res = await sql`
      INSERT INTO agent_workflow_executions (workflow_id, user_id, input_variables, status, started_at)
      VALUES (${workflow.id}, ${userId}, ${JSON.stringify(inputVariables)}, 'running', NOW())
    `.execute(db);
    return Number((res as any).insertId ?? 0);
  }

  private async completeExecution(
    executionId: number | null,
    outputs: Record<number, any>,
    responseTime: number,
    error: string | null = null
  ): Promise<void> {
    await sql`
      UPDATE agent_workflow_executions
      SET status = 'completed', output = ${JSON.stringify(outputs)}, error_message = ${error}, response_time_ms = ${Math.trunc(responseTime)}, completed_at = NOW()
      WHERE id = ${executionId}
    `.execute(db);
  }

  private async failExecution(executionId: number | null, error: string): Promise<void> {
    await sql`
      UPDATE agent_workflow_executions
      SET status = 'failed', error_message = ${error}, completed_at = NOW()
      WHERE id = ${executionId}
    `.execute(db);
  }
}

function rtrim(s: string): string {
  return s.replace(/\s+$/, '');
}

function isPlainObject(v: any): v is Record<string, any> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
