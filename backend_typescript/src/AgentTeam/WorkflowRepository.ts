import { sql } from 'kysely';
import { db } from '../db/pools';
import { PlaybookStore } from '../Playbook/PlaybookStore';
import { CodeComponentStore } from '../CodeComponent/CodeComponentStore';
import { RobotOwnership } from '../Services/RobotOwnership';
import { config as appConfig } from '../config/env';
import { TwinStep } from './TwinStep';
import { StartOptionGraph } from './StartOptionGraph';
import { WorkflowNodeGraph, type WorkflowRow } from './WorkflowNodeGraph';

/**
 * Faithful mirror of:
 *  - src/AgentTeam/Models/Workflow.php                  (hydrate / toArray / toApiArray / detectRuntimeMode / isScheduleEnabled / validateSteps)
 *  - src/AgentTeam/Services/WorkflowRepository.php      (data access used by the ported endpoints)
 *  - src/AgentTeam/Services/WorkflowGraphRepository.php (ONLY the read/save methods the ported
 *      controller slice touches: findRealtimeWorkflowIds, getNodes, getEdges, getGraphForFrontend,
 *      saveGraph + createNode/createEdge/clearGraph). The runner/validation methods are NOT ported.)
 *  - the agent_workflow_executions DB read backing WorkflowRunner::getExecutionHistory (the runner
 *      itself — WorkflowRunner — is NOT ported; only its plain SELECT is mirrored here).
 *
 * Tables (all in the contexts DB pool): agent_workflows, workflow_nodes, workflow_edges,
 * agent_workflow_executions. Runtime DDL is NOT replicated — the schema already exists.
 *
 * The Workflow "model" is a mutable plain object (the PHP class has getters/setters the
 * controller mutates). Serialization helpers reproduce the PHP field maps exactly.
 */

export interface Workflow {
  id: number | null;
  userId: number;
  workspaceId: any; // ?int in PHP; hydrate casts, setters store raw
  name: string;
  description: string;
  steps: any; // array (or object) decoded from JSON
  triggers: any; // array (or object) decoded from JSON
  variables: any; // array (or object) decoded from JSON
  enabled: any; // bool after hydrate; setters may store raw
  createdAt: string | null;
  updatedAt: string | null;
  outputStorageEnabled: any;
  outputFolder: string | null;
  orchestration: string;
  /** 'workflow' or 'twin' (a digital twin: a workflow of documented steps). */
  kind: string;
  /** The automation that generated this workflow (null when hand-made); set by the automations API only. */
  automationId: number | null;
  graph: any | null; // {nodes, edges} when loaded, else null
}

/** Mirrors PHP (int) cast (leading-integer parse, default 0). */
export function phpIntval(v: any): number {
  if (typeof v === 'number') return Math.trunc(v);
  const n = parseInt(String(v), 10);
  return Number.isNaN(n) ? 0 : n;
}

/** Mirrors PHP empty() for the value kinds we deal with. */
export function phpEmpty(v: any): boolean {
  if (v === undefined || v === null) return true;
  if (v === false) return true;
  if (v === 0) return true;
  if (v === '') return true;
  if (v === '0') return true;
  if (Array.isArray(v) && v.length === 0) return true;
  // PHP empty() of an associative array is true only when it has no elements.
  if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0) return true;
  return false;
}

/** Mirrors PHP (bool) cast: false for false/0/0.0/''/'0'/[]/null; true otherwise. */
export function phpBool(v: any): boolean {
  if (v === undefined || v === null) return false;
  if (v === false) return false;
  if (v === 0) return false;
  if (v === '') return false;
  if (v === '0') return false;
  if (Array.isArray(v) && v.length === 0) return false;
  return true;
}

/** Mirrors PHP is_array() applied to a json_decode($input, true) body: JSON objects AND arrays both
 * become PHP arrays, so a JS plain object counts as "array" here too. */
export function phpIsArray(v: any): boolean {
  return v !== null && typeof v === 'object';
}

/** Mirrors PHP is_numeric() closely enough for agent_id validation. */
function phpIsNumeric(v: any): boolean {
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (s === '') return false;
  return /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(s);
}

/**
 * Mirrors Workflow::decodeJson() / WorkflowSchema::decodeJson(). PHP json_decode($s, true) maps
 * objects and arrays to PHP arrays; an empty object {} decodes to [] and re-encodes to [].
 */
export function decodeJson(value: any): any {
  if (typeof value === 'string') {
    if (value === '') return [];
    let decoded: any;
    try {
      decoded = JSON.parse(value);
    } catch {
      return [];
    }
    if (decoded === null || typeof decoded !== 'object') return [];
    if (!Array.isArray(decoded) && Object.keys(decoded).length === 0) return [];
    return decoded;
  }
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === 'object') return value;
  return [];
}

/** Mirrors WorkflowGraphRepository's raw `$row['config'] ? json_decode($row['config'], true) : []`. */
function decodeNodeConfig(value: any): any {
  if (!value) return []; // PHP truthiness: '', '0', null, 0 → []
  // mysql2 auto-parses MySQL `json` columns into JS objects/arrays, whereas PHP/PDO hands
  // json_decode a raw string. Use the already-parsed value directly (parsing it again would throw).
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null; // PHP json_decode returns null on invalid; callers coalesce with ?? []
  }
}

/** Mirrors Workflow::hydrate(). */
export function hydrateWorkflow(data: any): Workflow {
  return {
    id: data.id !== undefined && data.id !== null ? phpIntval(data.id) : null,
    userId: data.user_id !== undefined && data.user_id !== null ? phpIntval(data.user_id) : 0,
    workspaceId:
      data.workspace_id !== undefined && data.workspace_id !== null ? phpIntval(data.workspace_id) : null,
    name: data.name ?? '',
    description: data.description ?? '',
    steps: decodeJson(data.steps ?? []),
    triggers: decodeJson(data.triggers ?? []),
    variables: decodeJson(data.variables ?? []),
    enabled: phpBool(data.enabled ?? true),
    createdAt: data.created_at ?? null,
    updatedAt: data.updated_at ?? null,
    outputStorageEnabled: phpBool(data.output_storage_enabled ?? false),
    outputFolder: data.output_folder ?? null,
    // How the graph is interpreted: a DAG ('workflow') or a swarm of agents
    // handing control to one another ('swarm'). Anything else falls back —
    // an unknown value must not change how a graph runs.
    orchestration: normalizeOrchestration(data.orchestration),
    // 'workflow' or 'twin'. Unknown falls back.
    kind: normalizeKind(data.kind),
    automationId: data.automation_id !== undefined && data.automation_id !== null ? phpIntval(data.automation_id) : null,
    graph: null,
  };
}

/** Mirrors the `in_array($o, ['workflow', 'swarm'], true) ? $o : 'workflow'` validation
 * shared by Workflow::hydrate() and Workflow::setOrchestration(). */
export function normalizeOrchestration(value: any): string {
  const o = String(value ?? 'workflow');
  return o === 'workflow' || o === 'swarm' ? o : 'workflow';
}

/** Mirrors the `in_array($k, ['workflow', 'twin'], true) ? $k : 'workflow'` validation of Workflow::hydrate() and setKind(). */
export function normalizeKind(value: any): string {
  const k = String(value ?? 'workflow');
  return k === 'workflow' || k === 'twin' ? k : 'workflow';
}

/** Mirrors Workflow::detectRuntimeMode(). */
function detectRuntimeMode(w: Workflow): string {
  const nodes: any[] = (w.graph && w.graph.nodes) || [];
  for (const n of nodes) {
    const type = n?.type ?? n?.node_type ?? n?.config?.type ?? '';
    if (typeof type === 'string' && type.indexOf('realtime-') === 0) {
      return 'realtime';
    }
    if (n?.config?.runtime_mode === 'realtime') {
      return 'realtime';
    }
  }
  return 'batch';
}

/** Mirrors Workflow::isScheduleEnabled(): !empty($this->triggers['schedule']['enabled']). */
function isScheduleEnabled(w: Workflow): boolean {
  const t = w.triggers;
  const v = t && typeof t === 'object' && !Array.isArray(t) ? t.schedule?.enabled : undefined;
  return !phpEmpty(v);
}

/** Mirrors Workflow::toArray(). */
export function workflowToArray(w: Workflow): Record<string, any> {
  const data: Record<string, any> = {
    id: w.id,
    user_id: w.userId,
    workspace_id: w.workspaceId,
    name: w.name,
    description: w.description,
    steps: w.steps,
    triggers: w.triggers,
    variables: w.variables,
    enabled: w.enabled,
    created_at: w.createdAt,
    updated_at: w.updatedAt,
    output_storage_enabled: w.outputStorageEnabled,
    output_folder: w.outputFolder,
    orchestration: w.orchestration,
    kind: w.kind,
    automation_id: w.automationId,
  };
  if (w.graph !== null) {
    data.graph = w.graph;
  }
  return data;
}

/** Mirrors Workflow::toApiArray(). */
export function workflowToApiArray(w: Workflow): Record<string, any> {
  const data: Record<string, any> = {
    id: w.id,
    name: w.name,
    description: w.description,
    steps: w.steps,
    triggers: w.triggers,
    variables: w.variables,
    enabled: w.enabled,
    created_at: w.createdAt,
    output_storage_enabled: w.outputStorageEnabled,
    output_folder: w.outputFolder,
    orchestration: w.orchestration,
    kind: w.kind,
    automation_id: w.automationId,
    schedule_enabled: isScheduleEnabled(w),
    runtime_mode: detectRuntimeMode(w),
  };
  if (w.graph !== null) {
    data.graph = w.graph;
  }
  return data;
}

/** Mirrors Workflow::validateSteps(). Returns array of error strings (empty = valid). */
export function validateSteps(steps: any): string[] {
  const errors: string[] = [];

  if (phpEmpty(steps)) {
    errors.push('Workflow must have at least one step');
    return errors;
  }

  // PHP foreach over the steps array; for a list the key is the numeric index.
  const entries: [any, any][] = Array.isArray(steps)
    ? steps.map((s, i) => [i, s] as [any, any])
    : Object.entries(steps);

  for (const [index, step] of entries) {
    if (phpEmpty(step?.id)) {
      errors.push(`Step ${index}: missing 'id'`);
    }
    if (phpEmpty(step?.type)) {
      errors.push(`Step ${index}: missing 'type'`);
    }
    if (!['agent', 'condition', 'transform'].includes(step?.type ?? '')) {
      errors.push(`Step ${index}: invalid type '${step?.type ?? ''}'`);
    }
  }

  return errors;
}

// =========================================================================
// Graph repository (read + save methods used by the ported controller slice)
// =========================================================================

/** Mirrors isTransientLockError(): detect MySQL deadlock and lock-wait errors.
 * SQLSTATE 40001 = serialization failure (deadlock); 1213 = deadlock; 1205 = lock-wait timeout. */
function isTransientLockError(err: Error): boolean {
  const msg = err.message ?? '';
  const code = (err as any).code ?? '';
  const errno = (err as any).errno ?? '';
  return (
    code === '40001' ||
    errno === 40001 ||
    msg.toLowerCase().includes('deadlock') ||
    msg.toLowerCase().includes('lock wait timeout') ||
    msg.includes('1213') ||
    msg.includes('1205')
  );
}

/**
 * createNode/updateNode: a linked code node stores only the link (its body and the missing flag are derived on
 * read); a Start on a Start option stores only the option (its exits, label and missing flag are derived on read).
 */
function stripDerivedLinkFields(nodeType: string, config: any): void {
  // A linked playbook node stores only the link; the text and the missing flag are derived on read.
  if (config.playbook_id !== undefined && config.playbook_id !== null) {
    delete config.playbook;
    delete config.playbook_missing;
  }
  if (nodeType === 'code' && config.code_component_id !== undefined && config.code_component_id !== null) {
    for (const k of ['code', 'exits', 'mcp_servers', 'timeout_s', 'arg_decls', 'provides', 'code_component_missing']) delete config[k];
  }
  if (nodeType === 'start') {
    for (const k of ['exits', 'start_option_label', 'start_option_missing']) delete config[k];
  }
}

export class WorkflowGraphRepository {
  /** Mirrors findRealtimeWorkflowIds(): which of these workflows have a realtime-* node. */
  async findRealtimeWorkflowIds(workflowIds: number[]): Promise<number[]> {
    if (!workflowIds || workflowIds.length === 0) return [];
    const ids = workflowIds.map((v) => phpIntval(v)).filter((v) => v !== 0);
    if (ids.length === 0) return [];
    const rows = (
      await sql<{ workflow_id: any }>`
        SELECT DISTINCT workflow_id FROM workflow_nodes
        WHERE workflow_id IN (${sql.join(ids)})
          AND node_type LIKE 'realtime-%'`.execute(db)
    ).rows;
    return rows.map((r) => phpIntval(r.workflow_id));
  }

  /** Mirrors getNodes(): raw rows with `config` json-decoded. */
  async getNodes(workflowId: number): Promise<any[]> {
    return this.nodesIn(workflowId, this.linkScope(workflowId));
  }

  /**
   * getNodes, with the links resolved in scope (linkScope). lower (the run path only, never the editor): a twin's Step
   * rows are lowered first (TwinStep.lower), so a component step's component is resolved as a linked code node's is.
   */
  private async nodesIn(workflowId: number, scope: () => Promise<[number, number | null]>, lower = false): Promise<any[]> {
    const rows = (
      await sql<any>`SELECT * FROM workflow_nodes WHERE workflow_id = ${workflowId} ORDER BY id`.execute(db)
    ).rows;
    for (let i = 0; i < rows.length; i++) {
      rows[i].config = decodeNodeConfig(rows[i].config);
      if (lower) rows[i] = TwinStep.lower(rows[i]);
    }

    // Linked nodes are filled for the workflow's owner, so every reader (runners, compilers, docs) keeps
    // receiving the node's own fields: playbook text, and a code component's body.
    // links resolve against the owner's rows or the robot's (a personal workflow may link robot rows)
    const store = new PlaybookStore();
    for (const row of rows) {
      const cfg = row.config;
      if ((row.node_type ?? '') !== 'playbook' || cfg === null || typeof cfg !== 'object' || Array.isArray(cfg)
        || cfg.playbook_id === undefined || cfg.playbook_id === null) {
        continue;
      }
      const [owner, robot] = await scope();
      const pb = await store.get(owner, phpIntval(cfg.playbook_id), robot);
      if (pb === null) {
        delete cfg.playbook;
        cfg.playbook_missing = true;
      } else {
        delete cfg.playbook_missing;
        cfg.playbook = pb.text;
      }
    }

    const codeStore = new CodeComponentStore();
    for (const row of rows) {
      const cfg = row.config;
      if (!CodeComponentStore.isCodeNode(row.node_type ?? null, cfg) || cfg === null || typeof cfg !== 'object'
        || phpEmpty(cfg.code_component_id)) {
        continue;
      }
      const [owner, robot] = await scope();
      const c = await codeStore.get(owner, phpIntval(cfg.code_component_id), robot);
      for (const k of ['code', 'exits', 'mcp_servers', 'timeout_s', 'arg_decls', 'provides', 'code_component_missing']) delete cfg[k];
      if (c === null) {
        cfg.code_component_missing = true;
      } else {
        Object.assign(cfg, { code: c.code, exits: c.exits, mcp_servers: c.mcp_servers, timeout_s: c.timeout_s,
          arg_decls: c.args, provides: c.provides });
      }
      // A lowered component step: a Step has one output port, so one exit (the browser's _wfTwinComponents).
      if (cfg.run?.kind === 'component') cfg.exits = ['done'];
    }

    // A Start on a Start option shows the option's exits as its ports: read like a linked code node's.
    for (const row of rows) {
      const cid = StartOptionGraph.optionId(row);
      if (cid === null) {
        continue;
      }
      const cfg = row.config;
      for (const k of ['exits', 'start_option_label', 'start_option_missing']) delete cfg[k];
      const [owner, robot] = await scope();
      const c = await codeStore.get(owner, cid, robot);
      if (c === null || c.start_trigger === null) {
        cfg.start_option_missing = true;
      } else {
        Object.assign(cfg, { exits: c.exits, start_option_label: c.start_trigger.label });
      }
    }

    return rows;
  }

  /**
   * Whose rows a workflow's links resolve against, computed once on first use: [owner id, robot id or null]. The
   * robot's id when the workflow's owner may use the robot (or is the robot), else null, so a guessed robot id in a
   * node never reveals the robot's code.
   */
  private linkScope(workflowId: number): () => Promise<[number, number | null]> {
    let scope: [number, number | null] | null = null;
    return async () => {
      if (scope === null) {
        const r = (await sql<any>`SELECT user_id FROM agent_workflows WHERE id = ${workflowId}`.execute(db)).rows[0];
        const owner = phpIntval(r?.user_id ?? 0);
        scope = [owner, await new RobotOwnership(appConfig).linkRobotFor(owner)];
      }
      return scope;
    };
  }

  /** Mirrors getNode(): a single node by id with `config` decoded (or [] when empty), else null. */
  async getNode(nodeId: number): Promise<any | null> {
    const row = (await sql<any>`SELECT * FROM workflow_nodes WHERE id = ${nodeId}`.execute(db)).rows[0];
    if (!row) return null;
    // mysql2 returns the json `config` column already parsed; PHP json_decodes it. `?: []` on empty.
    row.config = row.config ? decodeNodeConfig(row.config) : [];
    return row;
  }

  /** Mirrors updateNode(): rewrites node_type/agent_id/config/pos. Returns true on success. */
  async updateNode(nodeId: number, nodeData: any): Promise<boolean> {
    const nodeType = nodeData.node_type ?? nodeData.type ?? nodeData.config?.type ?? 'agent';
    if (nodeType === 'condition' || nodeType === 'switch') {
      throw new Error(`Node type '${nodeType}' is no longer supported. Use an agent with branching logic instead.`);
    }
    // Ensure type is stored in config too (redundancy), matching PHP.
    const config: any = nodeData.config ?? nodeData.data ?? {};
    if (config.type === undefined || config.type === null) config.type = nodeType;
    stripDerivedLinkFields(nodeType, config);
    // agent_id must be null or a valid integer (FK); non-numeric strings like "node_3" → null.
    let agentId: any = nodeData.agent_id ?? null;
    if (agentId !== null && !phpIsNumeric(agentId)) agentId = null;
    agentId = agentId !== null ? phpIntval(agentId) : null;
    const res = await sql`
      UPDATE workflow_nodes SET node_type = ${nodeType}, agent_id = ${agentId}, config = ${JSON.stringify(config)},
             pos_x = ${phpIntval(nodeData.pos_x ?? nodeData.position?.x ?? 0)},
             pos_y = ${phpIntval(nodeData.pos_y ?? nodeData.position?.y ?? 0)}
      WHERE id = ${nodeId}`.execute(db);
    return Number(res.numAffectedRows ?? 0) >= 0;
  }

  /** Mirrors findStartNode(): the workflow's single start node (config decoded), or null. */
  async findStartNode(workflowId: number): Promise<any | null> {
    const row = (
      await sql<any>`SELECT * FROM workflow_nodes WHERE workflow_id = ${workflowId} AND node_type = 'start' LIMIT 1`.execute(
        db
      )
    ).rows[0];
    if (!row) return null;
    row.config = decodeNodeConfig(row.config);
    return row;
  }

  /**
   * Mirrors validateGraph(): structural validation run before a graph workflow executes.
   * Returns an array of error strings (empty = valid). The error-message wording matches PHP.
   */
  async validateGraph(workflowId: number): Promise<string[]> {
    const errors: string[] = [];
    const nodes = await this.getNodes(workflowId);
    const edges = await this.getEdges(workflowId);

    // Start node count
    const startNodes = nodes.filter((n) => n.node_type === 'start');
    if (startNodes.length === 0) {
      errors.push('Workflow must have a Start node');
    } else if (startNodes.length > 1) {
      errors.push('Workflow can only have one Start node');
    }

    // Output node presence
    const outputNodes = nodes.filter((n) => n.node_type === 'output');
    if (outputNodes.length === 0) {
      errors.push('Workflow must have at least one Output node');
    }

    // Disconnected-node checks. PHP uses loose `==` on from/to ids — replicate with phpIntval.
    const connectedNodes: Record<string, boolean> = {};
    for (const edge of edges) {
      connectedNodes[String(edge.from_node_id)] = true;
      connectedNodes[String(edge.to_node_id)] = true;
    }

    for (const node of nodes) {
      const nid = phpIntval(node.id);

      if (node.node_type === 'start') {
        const hasOutgoing = edges.some((e) => phpIntval(e.from_node_id) === nid);
        if (connectedNodes[String(node.id)] === undefined || !hasOutgoing) {
          errors.push('Start node must be connected to at least one other node');
        }
        continue;
      }

      if (node.node_type === 'output') {
        const hasIncoming = edges.some((e) => phpIntval(e.to_node_id) === nid);
        if (connectedNodes[String(node.id)] === undefined || !hasIncoming) {
          errors.push('Output node must have at least one incoming connection');
        }
        continue;
      }

      if (connectedNodes[String(node.id)] === undefined) {
        errors.push(`Node '${node.node_type}' (ID: ${node.id}) is not connected`);
      }
    }

    return errors;
  }

  /** Mirrors getEdges(): raw rows. */
  async getEdges(workflowId: number): Promise<any[]> {
    return (
      await sql<any>`SELECT * FROM workflow_edges WHERE workflow_id = ${workflowId} ORDER BY id`.execute(db)
    ).rows;
  }

  /**
   * Mirrors getGraph(): nodes (config decoded, linked nodes filled) + raw edges, as runners and compilers read
   * them: a Start on a Start option is expanded into Start -> the option's code node (StartOptionGraph).
   */
  async getGraph(workflowId: number): Promise<{ nodes: any[]; edges: any[] }> {
    const scope = this.linkScope(workflowId); // one owner and robot lookup for the nodes and the expansion
    const graph = await this.withStartOptions({
      nodes: await this.nodesIn(workflowId, scope, true),
      edges: await this.runEdges(workflowId),
    }, scope);
    // Workflow nodes are replaced by the workflow they use (WorkflowNodeGraph), for runners and compilers only.
    // No Workflow node, no extra query (the CONTEXTS database is remote).
    if (!graph.nodes.some((n) => n.node_type === 'workflow')) return graph;
    const row = await this.workflowRow(workflowId);
    if (row === null) return graph;
    return WorkflowNodeGraph.expand(graph, row, async (id) => {
      const b = await this.workflowRow(id);
      if (b === null) return null;
      const bScope = this.linkScope(id);
      b.graph = await this.withStartOptions({ nodes: await this.nodesIn(id, bScope, true), edges: await this.runEdges(id) }, bScope);
      return b;
    });
  }

  /** getEdges, with each edge's meta (JSON column) decoded to an object or null, as the runner reads it. */
  private async runEdges(workflowId: number): Promise<any[]> {
    return (await this.getEdges(workflowId)).map((e) => {
      let m = e.meta ?? null;
      if (typeof m === 'string') {
        try { m = JSON.parse(m); } catch { m = null; }
      }
      return { ...e, meta: m !== null && typeof m === 'object' && !Array.isArray(m) ? m : null };
    });
  }

  private async withStartOptions(graph: { nodes: any[]; edges: any[] }, scope: () => Promise<[number, number | null]>): Promise<{ nodes: any[]; edges: any[] }> {
    const codeStore = new CodeComponentStore();
    return StartOptionGraph.expand(graph, async (id) => {
      const [owner, robot] = await scope();
      return codeStore.get(owner, id, robot);
    });
  }

  /** ['id', 'name', 'user_id', 'orchestration'] of a workflow, or null. */
  private async workflowRow(workflowId: number): Promise<WorkflowRow | null> {
    const r = (await sql<any>`SELECT id, name, user_id, orchestration FROM agent_workflows WHERE id = ${workflowId}`.execute(db)).rows[0];
    return r ? { id: phpIntval(r.id), name: String(r.name ?? ''), user_id: phpIntval(r.user_id), orchestration: String(r.orchestration ?? 'workflow') } : null;
  }

  /** Mirrors edgeForFrontend(): one workflow_edges row as the editor reads it; meta (JSON column, an object or a string by driver) is an object or null. */
  static edgeForFrontend(edge: any): any {
    let meta = edge.meta ?? null;
    if (typeof meta === 'string') {
      try { meta = JSON.parse(meta); } catch { meta = null; }
    }
    return {
      id: String(edge.id),
      from: String(edge.from_node_id),
      to: String(edge.to_node_id),
      from_port: edge.from_port,
      to_port: edge.to_port,
      condition: edge.condition_expr,
      meta: meta !== null && typeof meta === 'object' ? meta : null,
    };
  }

  /** Mirrors getGraphForFrontend(): Drawflow-compatible nodes/edges. */
  async getGraphForFrontend(workflowId: number): Promise<{ nodes: any[]; edges: any[] }> {
    const nodes = await this.getNodes(workflowId);
    const edges = await this.getEdges(workflowId);

    const frontendNodes: any[] = [];
    for (const node of nodes) {
      const nodeType = node.node_type ?? node.config?.type ?? 'agent';

      let config: any = node.config ?? [];
      if (config === null || typeof config !== 'object') config = [];
      if (config.type === undefined || config.type === null) {
        config.type = nodeType;
      }

      frontendNodes.push({
        id: String(node.id),
        type: nodeType,
        agent_id: node.agent_id,
        config,
        position: {
          x: phpIntval(node.pos_x),
          y: phpIntval(node.pos_y),
        },
      });
    }

    const frontendEdges: any[] = [];
    for (const edge of edges) {
      frontendEdges.push(WorkflowGraphRepository.edgeForFrontend(edge));
    }

    return { nodes: frontendNodes, edges: frontendEdges };
  }

  /** Mirrors createNode(). Returns the new node ID. Throws on condition/switch types. */
  private async createNode(trx: any, workflowId: number, nodeData: any): Promise<number> {
    const drawflowNodeId = nodeData.id ?? nodeData.drawflow_node_id ?? null;

    const nodeType = nodeData.node_type ?? nodeData.type ?? nodeData.config?.type ?? 'agent';
    if (nodeType === 'condition' || nodeType === 'switch') {
      throw new Error(
        `Node type '${nodeType}' is no longer supported. Use an agent with branching logic instead.`
      );
    }

    let config: any = nodeData.config ?? nodeData.data ?? {};
    if (config === null || typeof config !== 'object') config = {};
    if (config.type === undefined || config.type === null) {
      config.type = nodeType;
    }
    stripDerivedLinkFields(nodeType, config);

    let agentId: any = nodeData.agent_id ?? null;
    if (agentId !== null && !phpIsNumeric(agentId)) {
      agentId = null;
    }
    agentId = agentId !== null ? phpIntval(agentId) : null;

    const posX = phpIntval(nodeData.pos_x ?? nodeData.position?.x ?? 0);
    const posY = phpIntval(nodeData.pos_y ?? nodeData.position?.y ?? 0);

    const res = await sql`
      INSERT INTO workflow_nodes
        (workflow_id, node_type, agent_id, config, pos_x, pos_y, drawflow_node_id)
      VALUES
        (${workflowId}, ${nodeType}, ${agentId}, ${JSON.stringify(config)}, ${posX}, ${posY}, ${drawflowNodeId})
    `.execute(trx);

    return Number(res.insertId);
  }

  /** Mirrors createEdge(). */
  private async createEdge(trx: any, workflowId: number, edgeData: any): Promise<void> {
    await sql`
      INSERT INTO workflow_edges
        (workflow_id, from_node_id, to_node_id, from_port, to_port, condition_expr, meta)
      VALUES
        (${workflowId}, ${phpIntval(edgeData.from_node_id)}, ${phpIntval(edgeData.to_node_id)},
         ${edgeData.from_port ?? 'output_1'}, ${edgeData.to_port ?? 'input_1'}, ${edgeData.condition_expr ?? null},
         ${edgeData.meta !== null && typeof edgeData.meta === 'object' ? JSON.stringify(edgeData.meta) : null})
    `.execute(trx);
  }

  /** Mirrors saveGraph(): replace all nodes/edges in a transaction.
   * Retries on transient InnoDB lock errors (deadlock / lock-wait) with backoff. */
  async saveGraph(workflowId: number, nodes: any[], edges: any[]): Promise<Record<string, number>> {
    let lastError: Error | undefined;
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        return await db.transaction().execute(async (trx) => {
          // clearGraph: edges then nodes
          await sql`DELETE FROM workflow_edges WHERE workflow_id = ${workflowId}`.execute(trx);
          await sql`DELETE FROM workflow_nodes WHERE workflow_id = ${workflowId}`.execute(trx);

          const nodeIdMap: Record<string, number> = {};

          for (const node of nodes ?? []) {
            const tempId = node?.id ?? null;
            const dbId = await this.createNode(trx, workflowId, node);
            if (tempId !== null) {
              nodeIdMap[String(tempId)] = dbId;
            }
          }

          for (const edge of edges ?? []) {
            const fromTempId = String(edge?.from ?? edge?.from_node_id);
            const toTempId = String(edge?.to ?? edge?.to_node_id);

            const fromDbId = nodeIdMap[fromTempId] ?? null;
            const toDbId = nodeIdMap[toTempId] ?? null;

            if (fromDbId && toDbId) {
              await this.createEdge(trx, workflowId, {
                from_node_id: fromDbId,
                to_node_id: toDbId,
                from_port: edge?.from_port ?? 'output_1',
                to_port: edge?.to_port ?? 'input_1',
                condition_expr: edge?.condition_expr ?? edge?.condition ?? null,
                meta: edge?.meta ?? null,
              });
            }
          }

          return nodeIdMap;
        });
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < 5 && isTransientLockError(lastError)) {
          // Backoff: 50ms, 100ms, 150ms, 200ms (matching PHP usleep(50000 * $attempt))
          await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
          continue;
        }
        throw lastError;
      }
    }
    throw lastError || new Error('saveGraph: exhausted retry attempts');
  }
}

// =========================================================================
// Workflow repository
// =========================================================================

export class WorkflowRepository {
  readonly graphRepository = new WorkflowGraphRepository();

  /** Find a workflow by ID, optionally loading graph data. */
  async findById(id: number, includeGraph = false): Promise<Workflow | null> {
    const row = (await sql<any>`SELECT * FROM agent_workflows WHERE id = ${id}`.execute(db)).rows[0];
    if (!row) return null;

    const workflow = hydrateWorkflow(row);
    if (includeGraph) {
      workflow.graph = await this.graphRepository.getGraphForFrontend(id);
    }
    return workflow;
  }

  /** Find all workflows for a user (and the robot's, when robotId is given), optionally loading graph data per workflow. */
  async findByUser(userId: number, includeGraph = false, robotId: number | null = null, kind: string | null = 'workflow'): Promise<Workflow[]> {
    const owner = robotId === null ? sql`user_id = ${userId}` : sql`(user_id = ${userId} OR user_id = ${robotId})`;
    const kindFilter = kind === null ? sql`` : sql` AND kind = ${kind}`;
    const rows = (await sql<any>`SELECT * FROM agent_workflows WHERE ${owner}${kindFilter} ORDER BY name ASC`.execute(db)).rows;

    const result: Workflow[] = [];
    for (const row of rows) {
      const workflow = hydrateWorkflow(row);
      if (includeGraph) {
        workflow.graph = await this.graphRepository.getGraphForFrontend(workflow.id as number);
      }
      result.push(workflow);
    }
    return result;
  }

  /** Create a new workflow (metadata only). */
  async create(workflow: Workflow): Promise<Workflow> {
    const data = workflowToArray(workflow);
    const res = await sql`
      INSERT INTO agent_workflows
        (user_id, workspace_id, name, description, steps, triggers, variables, enabled, output_storage_enabled, output_folder, orchestration, kind)
      VALUES
        (${data.user_id}, ${data.workspace_id}, ${data.name}, ${data.description},
         ${JSON.stringify(data.steps)}, ${JSON.stringify(data.triggers)}, ${JSON.stringify(data.variables)},
         ${data.enabled ? 1 : 0}, ${data.output_storage_enabled ? 1 : 0}, ${data.output_folder}, ${data.orchestration ?? 'workflow'}, ${data.kind ?? 'workflow'})
    `.execute(db);

    const id = Number(res.insertId);
    return (await this.findById(id))!;
  }

  /** Update an existing workflow (metadata only). */
  async update(workflow: Workflow): Promise<Workflow> {
    const data = workflowToArray(workflow);
    await sql`
      UPDATE agent_workflows SET
        name = ${data.name},
        description = ${data.description},
        steps = ${JSON.stringify(data.steps)},
        triggers = ${JSON.stringify(data.triggers)},
        variables = ${JSON.stringify(data.variables)},
        enabled = ${data.enabled ? 1 : 0},
        workspace_id = ${data.workspace_id},
        output_storage_enabled = ${data.output_storage_enabled ? 1 : 0},
        output_folder = ${data.output_folder},
        orchestration = ${data.orchestration ?? 'workflow'},
        kind = ${data.kind ?? 'workflow'}
      WHERE id = ${data.id}
    `.execute(db);

    return (await this.findById(workflow.id as number))!;
  }

  /** Delete a workflow. */
  async delete(id: number): Promise<void> {
    await sql`DELETE FROM agent_workflows WHERE id = ${id}`.execute(db);
  }

  /** Whether a user can access a workflow (the owner, or a robot-permitted caller for a robot workflow). */
  async canUserAccess(userId: number, workflowId: number, robotId: number | null = null): Promise<boolean> {
    const workflow = await this.findById(workflowId);
    if (!workflow) return false;
    return workflow.userId === userId || (robotId !== null && workflow.userId === robotId);
  }

  /** Whether a user owns a workflow (a robot workflow counts for a robot-permitted caller). */
  async isOwner(userId: number, workflowId: number, robotId: number | null = null): Promise<boolean> {
    const workflow = await this.findById(workflowId);
    return !!workflow && (workflow.userId === userId || (robotId !== null && workflow.userId === robotId));
  }

  /** Toggle the enabled flag. */
  async toggleEnabled(id: number): Promise<void> {
    await sql`UPDATE agent_workflows SET enabled = NOT enabled WHERE id = ${id}`.execute(db);
  }

  /**
   * Copy a workflow for newUserId: the row, every node and edge (raw rows, ids remapped, so component and
   * playbook links stay as they are) and its schedules, paused. No active_workflows row: a copy starts inactive.
   * Name: "<name> (Copy)", then "(Copy 2)", "(Copy 3)"... until free for that owner.
   */
  async duplicate(workflowId: number, newUserId: number, newName: string | null = null): Promise<Workflow | null> {
    const original = await this.findById(workflowId);
    if (!original) return null;

    const copy = hydrateWorkflow(workflowToArray(original));
    copy.userId = newUserId;
    copy.name = newName ?? (await this.freeCopyName(original.name, newUserId));

    const created = await db.transaction().execute(async (trx) => {
      const data = workflowToArray(copy);
      const res = await sql`
        INSERT INTO agent_workflows
          (user_id, workspace_id, name, description, steps, triggers, variables, enabled, output_storage_enabled, output_folder, orchestration, kind)
        VALUES
          (${data.user_id}, ${data.workspace_id}, ${data.name}, ${data.description},
           ${JSON.stringify(data.steps)}, ${JSON.stringify(data.triggers)}, ${JSON.stringify(data.variables)},
           ${data.enabled ? 1 : 0}, ${data.output_storage_enabled ? 1 : 0}, ${data.output_folder}, ${data.orchestration ?? 'workflow'}, ${data.kind ?? 'workflow'})
      `.execute(trx);
      const newId = Number(res.insertId);
      const nodeMap = new Map<number, number>();
      const nodes = (await sql<any>`SELECT * FROM workflow_nodes WHERE workflow_id = ${workflowId} ORDER BY id`.execute(trx)).rows;
      for (const n of nodes) {
        const config = jsonText(n.config);
        const r = await sql`INSERT INTO workflow_nodes (workflow_id, node_type, agent_id, config, pos_x, pos_y, drawflow_node_id)
          VALUES (${newId}, ${n.node_type}, ${n.agent_id}, ${config}, ${n.pos_x}, ${n.pos_y}, ${n.drawflow_node_id})`.execute(trx);
        nodeMap.set(Number(n.id), Number(r.insertId));
      }
      const edges = (await sql<any>`SELECT * FROM workflow_edges WHERE workflow_id = ${workflowId} ORDER BY id`.execute(trx)).rows;
      for (const e of edges) {
        const from = nodeMap.get(Number(e.from_node_id));
        const to = nodeMap.get(Number(e.to_node_id));
        if (from === undefined || to === undefined) continue;
        await sql`INSERT INTO workflow_edges (workflow_id, from_node_id, to_node_id, from_port, to_port, condition_expr, meta)
          VALUES (${newId}, ${from}, ${to}, ${e.from_port}, ${e.to_port}, ${e.condition_expr}, ${jsonText(e.meta ?? null)})`.execute(trx);
      }
      return newId;
    });

    await this.copySchedules(workflowId, created, newUserId);
    return (await this.findById(created))!;
  }

  private async freeCopyName(name: string, userId: number): Promise<string> {
    for (let n = 1; ; n++) {
      const candidate = name + (n === 1 ? ' (Copy)' : ` (Copy ${n})`);
      const taken = (await sql<any>`SELECT 1 AS one FROM agent_workflows WHERE user_id = ${userId} AND name = ${candidate}`.execute(db)).rows.length > 0;
      if (!taken) return candidate;
    }
  }

  /** The source's schedules, as the copier's and paused (a copy never fires on its own). */
  private async copySchedules(fromWorkflowId: number, toWorkflowId: number, userId: number): Promise<void> {
    const rows = (await sql<any>`SELECT * FROM scheduled_workflows WHERE workflow_id = ${fromWorkflowId} ORDER BY id`.execute(db)).rows;
    for (const r of rows) {
      await sql`INSERT INTO scheduled_workflows (user_id, workflow_id, input_prompt, scheduled_time, status, repeat_type,
          repeat_interval, cron, event_trigger, trigger_component_id, next_run)
        VALUES (${userId}, ${toWorkflowId}, ${r.input_prompt}, ${r.scheduled_time}, 'paused', ${r.repeat_type},
          ${r.repeat_interval}, ${r.cron}, ${jsonText(r.event_trigger)}, ${r.trigger_component_id}, ${r.next_run})`.execute(db);
    }
  }

  /**
   * Mirrors WorkflowRunner::getExecutionHistory() — the plain SELECT only. The runner is NOT ported.
   * Reads raw rows from agent_workflow_executions.
   */
  async getExecutionHistory(workflowId: number, limit = 50, offset = 0): Promise<any[]> {
    // input_variables/output are MySQL `json` columns; mysql2 would auto-parse them into objects,
    // but PHP/PDO returns the raw JSON string here (the runner does not json_decode them). CAST the
    // two to CHAR so they come back as the original JSON text, byte-identical to PHP.
    return (
      await sql<any>`
        SELECT id, workflow_id, user_id,
               CAST(input_variables AS CHAR) AS input_variables,
               CAST(output AS CHAR) AS output,
               status, error_message, response_time_ms, started_at, completed_at
        FROM agent_workflow_executions
        WHERE workflow_id = ${workflowId}
        ORDER BY started_at DESC
        LIMIT ${sql.lit(phpIntval(limit))} OFFSET ${sql.lit(phpIntval(offset))}`.execute(db)
    ).rows;
  }
}

/** A raw row value written back as is; a JSON column mysql2 decoded is encoded again. */
function jsonText(v: any): any {
  return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
}
