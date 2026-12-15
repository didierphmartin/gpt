import type { WorkflowRow } from '../../src/AgentTeam/WorkflowNodeGraph';

/** Graph builders shared by the Workflow node tests (twins of WorkflowNodeGraphTest's static helpers). */
/** Rows as getGraph() reads them. nodes: [id, type, name, extra config]; edges: [from, to]. */
export function g(nodes: any[][], edges: number[][], wf = 1): { nodes: any[]; edges: any[] } {
  const rows = nodes.map((n) => {
    const [id, type, name] = n;
    return { id, workflow_id: wf, node_type: type, agent_id: null, config: { type, name, ...(n[3] ?? {}) },
      pos_x: 0, pos_y: 0, drawflow_node_id: String(id) };
  });
  const es = edges.map(([from, to], i) => ({ id: 100 + i, workflow_id: wf, from_node_id: from, to_node_id: to,
    from_port: 'output_1', to_port: 'input_1', condition_expr: null }));
  return { nodes: rows, edges: es };
}

export function wf(id: number, name: string, graph: any, owner = 7, orch = 'workflow'): WorkflowRow {
  return { id, name, user_id: owner, orchestration: orch, graph };
}

/** B(20): Start(1) -> b1(2) -> Out(3) */
export function simpleB(id = 20, name = 'B'): WorkflowRow {
  return wf(id, name, g([[1, 'start', 'Start'], [2, 'agent', 'b1'], [3, 'output', 'Out']], [[1, 2], [2, 3]], id));
}

export function loader(wfs: WorkflowRow[]): (id: number) => WorkflowRow | null {
  const by = new Map(wfs.map((w) => [w.id, w]));
  return (id) => by.get(id) ?? null;
}

