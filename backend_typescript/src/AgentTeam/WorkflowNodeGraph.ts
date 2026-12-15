import { StartOptionGraph } from './StartOptionGraph';
import { WorkflowGraphAnalyzer } from './WorkflowGraphAnalyzer';
import { WorkflowNodeError } from './WorkflowNodeError';

/**
 * A Workflow node (node_type 'workflow', config.workflow_id = B) IS workflow B used as one step (spec
 * 2026-12-12-workflow-node-design). Runners and compilers know no such node, so the graph they read
 * (WorkflowGraphRepository.getGraph) has it replaced by: entry -> a copy of B's nodes -> exit. The entry takes B's
 * Start's place and the node's incoming links; the exit takes B's Output's place and the node's outgoing links. Both
 * are 'passthrough' nodes. The editor never sees the expansion.
 * Mirrors backend/src/AgentTeam/Services/WorkflowNodeGraph.php; expand is async because the loader reads the database.
 */
type Graph = { nodes: any[]; edges: any[] };
export type WorkflowRow = { id: number; name: string; user_id: number; orchestration?: string; graph?: Graph };
type Load = (id: number) => Promise<WorkflowRow | null> | WorkflowRow | null;
type Ctx = { host: WorkflowRow; load: Load; chain: Array<{ id: number; name: string }>; path: string[]; host_id: number | null };

const intval = (v: any): number => {
  const n = parseInt(String(v ?? ''), 10);
  return Number.isNaN(n) ? 0 : n;
};
const obj = (v: any): Record<string, any> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : {});
const byId = (a: any, b: any): number => intval(a.id) - intval(b.id);

export class WorkflowNodeGraph {
  /** Expanded ids start here, below StartOptionGraph.ID_OFFSET, so every "< ID_OFFSET" check sees a real node. */
  static readonly ID_BASE = 500_000_000;
  static readonly MAX_DEPTH = 8;

  static isExpanded(id: number | string): boolean {
    const n = intval(id);
    return n >= WorkflowNodeGraph.ID_BASE && n < StartOptionGraph.ID_OFFSET;
  }

  /**
   * graph: {nodes, edges} rows as getGraph() reads them (after StartOptionGraph.expand).
   * host: workflow A, {id, name, user_id}.
   * load(id): {id, name, user_id, orchestration, graph: {nodes, edges}} (B's unexpanded rows) or null.
   * Only Workflow nodes reached from Start are expanded; without one, graph is returned as it is.
   */
  static async expand(graph: Graph, host: WorkflowRow, load: Load): Promise<Graph> {
    if (WorkflowNodeGraph.reachedWorkflowNodes(graph).length === 0) return graph;
    const next = { n: WorkflowNodeGraph.ID_BASE };
    const ctx: Ctx = { host, load, chain: [{ id: intval(host.id), name: String(host.name) }], path: [], host_id: null };
    return WorkflowNodeGraph.splice(graph, ctx, next);
  }

  /** The Workflow nodes Start reaches, in id order. */
  private static reachedWorkflowNodes(graph: Graph): any[] {
    const reached = WorkflowGraphAnalyzer.reachableGraph(graph)?.nodes ?? [];
    return reached.filter((n: any) => (n?.node_type ?? '') === 'workflow').sort(byId);
  }

  /** Replaces every reached Workflow node of graph by its workflow, depth first. */
  private static async splice(graph: Graph, ctx: Ctx, next: { n: number }): Promise<Graph> {
    for (const w of WorkflowNodeGraph.reachedWorkflowNodes(graph)) {
      graph = await WorkflowNodeGraph.replace(graph, w, ctx, next);
    }
    return graph;
  }

  private static async replace(graph: Graph, w: any, ctx: Ctx, next: { n: number }): Promise<Graph> {
    const cfg = obj(w.config);
    const wName = String(cfg.name ?? 'Workflow');
    const b = await WorkflowNodeGraph.loadChecked(w, wName, ctx);
    const bGraph = WorkflowGraphAnalyzer.reachableGraph(b.graph as Graph);
    const start = WorkflowNodeGraph.onlyOfType(bGraph, 'start');
    const output = WorkflowNodeGraph.onlyOfType(bGraph, 'output');

    const hostId = ctx.host_id ?? intval(w.id);
    const path = [...ctx.path, wName];
    const hostWf = intval(ctx.host.id);
    const entryId = next.n++;

    // B's own Workflow nodes first (depth first): their nodes get ids before B's nodes do.
    const inner = await WorkflowNodeGraph.splice(bGraph, {
      ...ctx, chain: [...ctx.chain, { id: intval(b.id), name: String(b.name) }], path, host_id: hostId,
    }, next);

    const map = new Map<string, number>([[String(start.id), entryId]]);
    const own = inner.nodes.filter((n: any) => !WorkflowNodeGraph.isExpanded(n.id)).sort(byId);
    const nodes: any[] = [];
    for (const src of own) {
      if (String(src.id) === String(start.id) || String(src.id) === String(output.id)) continue;
      const id = next.n++;
      map.set(String(src.id), id);
      nodes.push({
        ...src, id, workflow_id: hostWf, drawflow_node_id: null,
        config: { ...obj(src.config), host_id: hostId, path, workflow_name: String(b.name), prompt_from: entryId },
      });
    }
    const exitId = next.n++;
    map.set(String(output.id), exitId);
    for (const src of inner.nodes) {
      if (!WorkflowNodeGraph.isExpanded(src.id)) continue; // already renamed by the inner splice
      // An inner entry or exit has no prompt of its own: it falls back to what this workflow's entry received.
      const n = { ...src, config: { ...obj(src.config) } };
      if (n.config.prompt_from === undefined || n.config.prompt_from === null) n.config.prompt_from = entryId;
      nodes.push(n);
    }

    const pass = (id: number, role: string, extra: Record<string, any>): any => ({
      id, workflow_id: hostWf, node_type: 'passthrough', agent_id: null,
      config: { type: 'passthrough', role, name: wName, workflow_name: String(b.name), host_id: hostId, path, ...extra },
      pos_x: intval(w.pos_x ?? 0), pos_y: intval(w.pos_y ?? 0), drawflow_node_id: null,
    });
    const startCfg = obj(start.config);
    const entry = pass(entryId, 'entry', {
      description: String(cfg.description ?? ''),
      documents: Array.isArray(startCfg.documents) ? startCfg.documents : [],
    });
    const exit = pass(exitId, 'exit', { entry_id: entryId });

    const edges: any[] = [...inner.edges].sort(byId).map((src: any) => {
      const e = { ...src };
      e.id = next.n++;
      e.workflow_id = hostWf;
      e.from_node_id = map.get(String(e.from_node_id)) ?? e.from_node_id;
      e.to_node_id = map.get(String(e.to_node_id)) ?? e.to_node_id;
      return e;
    });

    const wid = String(w.id);
    const outNodes: any[] = [];
    for (const n of graph.nodes) {
      if (String(n.id) === wid) outNodes.push(entry, ...nodes, exit);
      else outNodes.push(n);
    }
    const outEdges = graph.edges.map((src: any) => {
      const e = { ...src };
      if (String(e.to_node_id) === wid) e.to_node_id = entryId;
      if (String(e.from_node_id) === wid) e.from_node_id = exitId;
      return e;
    });
    return { nodes: outNodes, edges: [...outEdges, ...edges] };
  }

  /** B's row, checked: it may be used as a step here. */
  private static async loadChecked(w: any, wName: string, ctx: Ctx): Promise<WorkflowRow & { graph: Graph }> {
    const bId = intval(obj(w.config).workflow_id ?? 0);
    const say = `Workflow node "${wName}": `;
    const b = bId > 0 ? await ctx.load(bId) : null;
    if (b === null || b === undefined) {
      throw new WorkflowNodeError(`${say}the workflow it uses (id ${bId}) no longer exists.`);
    }
    const bName = String(b.name);
    const names = ctx.chain.map((c) => c.name);
    if (ctx.chain.some((c) => c.id === intval(b.id))) {
      throw new WorkflowNodeError(`${say}workflow "${bName}" leads back to a workflow already running (${[...names, bName].join(' → ')}).`);
    }
    if (ctx.chain.length > WorkflowNodeGraph.MAX_DEPTH) {
      throw new WorkflowNodeError(`${say}workflows are nested more than ${WorkflowNodeGraph.MAX_DEPTH} deep (${[...names, bName].join(' → ')}).`);
    }
    const host = ctx.host;
    if (intval(b.user_id) !== intval(host.user_id)) {
      throw new WorkflowNodeError(`${say}workflow "${bName}" belongs to another owner than "${host.name}".`);
    }
    const reached: any[] = WorkflowGraphAnalyzer.reachableGraph(b.graph as Graph)?.nodes ?? [];
    const types = reached.map((n) => String(n?.node_type ?? ''));
    const start = reached.find((n) => (n?.node_type ?? '') === 'start') ?? null;
    let kind: string | null = null;
    if ((b.orchestration ?? 'workflow') === 'swarm') kind = 'a swarm';
    else if ((obj(start?.config).runtime_mode ?? 'batch') === 'realtime' || types.some((t) => t.startsWith('realtime-'))) kind = 'a realtime (voice)';
    else if (types.some((t) => ['loader', 'splitter', 'vectorstore'].includes(t))) kind = 'an ingestion';
    if (kind !== null) {
      throw new WorkflowNodeError(`${say}workflow "${bName}" is ${kind} workflow and cannot be used as a step.`);
    }
    if (start !== null && StartOptionGraph.optionId(start) !== null) {
      throw new WorkflowNodeError(`${say}workflow "${bName}" starts on a Start option and cannot be used as a step.`);
    }
    const outputs = types.filter((t) => t === 'output').length;
    if (start === null || outputs !== 1) {
      throw new WorkflowNodeError(`${say}workflow "${bName}" must have exactly one Output node (it has ${outputs}).`);
    }
    return b as WorkflowRow & { graph: Graph };
  }

  /** The node of type in B's reached graph (the checks guarantee there is exactly one). */
  private static onlyOfType(graph: Graph, type: string): any {
    for (const n of graph.nodes) {
      if ((n?.node_type ?? '') === type) return n;
    }
    throw new Error(`Workflow has no ${type} node.`);
  }
}
