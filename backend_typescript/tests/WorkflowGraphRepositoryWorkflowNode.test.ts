import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installSqliteDb, queries, Sqlite } from './support/sqliteSchemaDb';
import { WorkflowGraphRepository } from '../src/AgentTeam/WorkflowRepository';

/**
 * Twin of backend/tests/Unit/WorkflowGraphRepositoryWorkflowNodeTest.php: getGraph (runners, compilers) expands a
 * Workflow node; getGraphForFrontend (the editor) does not.
 */
const SCHEMA = `
CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workspace_id INTEGER, name TEXT,
  description TEXT, steps TEXT, orchestration TEXT DEFAULT 'workflow', kind TEXT NOT NULL DEFAULT 'workflow');
CREATE TABLE workflow_nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, node_type TEXT, agent_id INTEGER, config TEXT,
  pos_x INTEGER DEFAULT 0, pos_y INTEGER DEFAULT 0, drawflow_node_id TEXT);
CREATE TABLE workflow_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, from_node_id INTEGER,
  to_node_id INTEGER, from_port TEXT DEFAULT 'output_1', to_port TEXT DEFAULT 'input_1', condition_expr TEXT, meta TEXT, created_at TEXT);
CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT NOT NULL DEFAULT 'person');
`;

let d: Sqlite;

/** A(60): Start -> W(B) -> Out;  B(50): Start -> b1 -> Out. Both owned by user 3. */
beforeEach(() => {
  d = installSqliteDb(SCHEMA);
  d.exec("INSERT INTO users (id, role) VALUES (3, 'user')");
  d.exec("INSERT INTO agent_workflows (id, user_id, name, steps) VALUES (50, 3, 'B', '[]'), (60, 3, 'A', '[]')");
  const node = d.prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
  for (const [id, wf, type, name] of [[501, 50, 'start', 'Start'], [502, 50, 'agent', 'b1'], [503, 50, 'output', 'Out'],
    [601, 60, 'start', 'Start'], [603, 60, 'output', 'Out']] as any[]) {
    node.run(id, wf, type, JSON.stringify({ type, name }));
  }
  node.run(602, 60, 'workflow', JSON.stringify({ type: 'workflow', name: 'W', workflow_id: 50 }));
  const edge = d.prepare('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id) VALUES (?, ?, ?, ?)');
  for (const e of [[5001, 50, 501, 502], [5002, 50, 502, 503], [6001, 60, 601, 602], [6002, 60, 602, 603]]) edge.run(...e);
});

test('testGetGraphExpandsAWorkflowNode', async () => {
  const gr = await new WorkflowGraphRepository().getGraph(60);
  assert.ok(!gr.nodes.map((n) => n.node_type).includes('workflow'));
  const b1 = gr.nodes.filter((n) => (n.config?.name ?? '') === 'b1');
  assert.equal(b1.length, 1);
  assert.deepEqual(b1[0].config.path, ['W']);
  assert.equal(b1[0].config.host_id, 602);
  assert.equal(gr.nodes.filter((n) => n.node_type === 'passthrough').length, 2);
});

test('testGetGraphForFrontendDoesNotExpand', async () => {
  const gr = await new WorkflowGraphRepository().getGraphForFrontend(60);
  assert.deepEqual(gr.nodes.map((n) => n.type), ['start', 'workflow', 'output']);
});

test('a missing used workflow is refused at getGraph, not at the editor graph', async () => {
  d.exec('DELETE FROM agent_workflows WHERE id = 50');
  const r = new WorkflowGraphRepository();
  await assert.rejects(r.getGraph(60), /Workflow node "W": the workflow it uses \(id 50\) no longer exists\./);
  assert.equal((await r.getGraphForFrontend(60)).nodes.length, 3);
});

test('the workflow row is read only when the graph has a Workflow node', async () => {
  const rowReads = (since: number) => queries.slice(since).filter((q) => /SELECT id, name, user_id, orchestration FROM agent_workflows/.test(q.sql)).length;
  let mark = queries.length;
  await new WorkflowGraphRepository().getGraph(50);
  assert.equal(rowReads(mark), 0);
  mark = queries.length;
  await new WorkflowGraphRepository().getGraph(60);
  assert.equal(rowReads(mark), 2);   // A's row, then B's
});

// ---- twin lowering (PHP 06f94ccd): the run path lowers Steps and decodes edge meta; the editor graph is untouched.

test('a twin getGraph lowers its steps and decodes edge meta; getGraphForFrontend keeps step nodes', async () => {
  d.exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (70, 3, 'T', '[]', 'twin')");
  const node = d.prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
  node.run(701, 70, 'start', JSON.stringify({ type: 'start', name: 'Start' }));
  node.run(702, 70, 'step', JSON.stringify({ name: 'Doc', doc: 'x', run: null }));
  node.run(703, 70, 'step', JSON.stringify({ name: 'Tool', run: { kind: 'tool', server: 'SQL Server', tool: 'call_proc', args: { p: 1 } } }));
  node.run(704, 70, 'step', JSON.stringify({ name: 'Code', run: { kind: 'code', code: 'x', exits: ['a', 'b'] } }));
  const edge = d.prepare('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id, meta) VALUES (?, ?, ?, ?, ?)');
  edge.run(7001, 70, 701, 702, null);
  edge.run(7002, 70, 702, 703, '{"tag":"file"}');
  edge.run(7003, 70, 703, 704, 'not json');
  const r = new WorkflowGraphRepository();
  const gr = await r.getGraph(70);
  assert.deepEqual(gr.nodes.map((n) => n.node_type), ['start', 'twin-pause', 'code', 'code']);
  assert.equal(gr.nodes[2].config.mcp_servers[0], 'SQL Server');
  assert.deepEqual(gr.nodes[3].config.exits, ['done']);
  assert.deepEqual(gr.edges.map((e) => e.meta), [null, { tag: 'file' }, null]);
  const fe = await r.getGraphForFrontend(70);
  assert.deepEqual(fe.nodes.map((n) => n.type), ['start', 'step', 'step', 'step']);
  assert.deepEqual(fe.edges.map((e) => e.meta), [null, { tag: 'file' }, null]);
});

test('a process step expands the twin it uses, whose own steps are lowered too', async () => {
  d.exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (80, 3, 'Inner', '[]', 'twin')");
  const node = d.prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
  node.run(801, 80, 'start', JSON.stringify({ type: 'start', name: 'Start' }));
  node.run(802, 80, 'step', JSON.stringify({ name: 'Inner doc', run: null }));
  node.run(803, 80, 'output', JSON.stringify({ type: 'output', name: 'Out' }));
  node.run(901, 90, 'start', JSON.stringify({ type: 'start', name: 'Start' }));
  d.exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (90, 3, 'Outer', '[]', 'twin')");
  node.run(902, 90, 'step', JSON.stringify({ name: 'P', run: { kind: 'process', workflow_id: 80 } }));
  node.run(903, 90, 'output', JSON.stringify({ type: 'output', name: 'Out' }));
  const edge = d.prepare('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id, meta) VALUES (?, ?, ?, ?, ?)');
  edge.run(8001, 80, 801, 802, '{"tag":"data"}');
  edge.run(8002, 80, 802, 803, null);
  edge.run(9001, 90, 901, 902, null);
  edge.run(9002, 90, 902, 903, null);
  const gr = await new WorkflowGraphRepository().getGraph(90);
  const types = gr.nodes.map((n) => n.node_type);
  assert.ok(!types.includes('step') && !types.includes('workflow'));
  assert.ok(types.includes('twin-pause'));
  assert.equal(gr.nodes.filter((n) => n.node_type === 'passthrough').length, 2);
  assert.ok(gr.edges.some((e) => e.meta && e.meta.tag === 'data'));
});
