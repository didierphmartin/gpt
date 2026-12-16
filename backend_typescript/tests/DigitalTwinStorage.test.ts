import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installSqliteDb, Sqlite } from './support/sqliteSchemaDb';
import { hydrateWorkflow, workflowToArray, workflowToApiArray, WorkflowGraphRepository, WorkflowRepository } from '../src/AgentTeam/WorkflowRepository';
import { WorkflowController } from '../src/Controllers/WorkflowController';

/**
 * Twin of backend/tests/Unit/DigitalTwinStorageTest.php (kind on workflows, meta on edges), plus the storage round
 * trip on SQLite: kind must reach the INSERT/UPDATE column lists, the list filter and duplicate; edge meta is
 * saved, read back as an object whatever the driver returns, and copied by duplicate.
 */

let d: Sqlite;

const SCHEMA = `
CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workspace_id INTEGER, name TEXT,
  description TEXT, steps TEXT, triggers TEXT, variables TEXT, enabled INTEGER DEFAULT 1, output_storage_enabled INTEGER DEFAULT 0,
  output_folder TEXT, orchestration TEXT DEFAULT 'workflow', kind TEXT NOT NULL DEFAULT 'workflow', automation_id INTEGER,
  created_at TEXT, updated_at TEXT);
CREATE TABLE workflow_nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, node_type TEXT, agent_id INTEGER, config TEXT,
  pos_x INTEGER, pos_y INTEGER, drawflow_node_id TEXT);
CREATE TABLE workflow_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, from_node_id INTEGER,
  to_node_id INTEGER, from_port TEXT DEFAULT 'output_1', to_port TEXT DEFAULT 'input_1', condition_expr TEXT, meta TEXT, created_at TEXT);
CREATE TABLE scheduled_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workflow_id INTEGER,
  input_prompt TEXT, scheduled_time TEXT, status TEXT DEFAULT 'pending', repeat_type TEXT DEFAULT 'none',
  repeat_interval INTEGER DEFAULT 1, cron TEXT, event_trigger TEXT, trigger_component_id INTEGER,
  last_run TEXT, next_run TEXT, running_since TEXT, created_at TEXT, error_message TEXT);
CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT NOT NULL DEFAULT 'person');
CREATE TABLE packages (role TEXT PRIMARY KEY, name TEXT, builtin INTEGER, capabilities TEXT, updated_at TEXT);
INSERT INTO users (id, role) VALUES (3, 'user');
INSERT INTO packages (role, name, builtin, capabilities) VALUES ('user', 'User', 1, '{}');
`;

beforeEach(() => {
  d = installSqliteDb(SCHEMA);
});

const ctx = (body: any, id?: number, query: any = {}): any => ({ body, user_id: 3, params: id ? { id: String(id) } : {}, query, headers: {} });
const META = { tag: 'file', detail: 'a.csv', transport: { name: 'MFT', note: '', driver: null } };

test('kind defaults to workflow and accepts twin', () => {
  assert.equal(hydrateWorkflow({ kind: 'twin' }).kind, 'twin');
  assert.equal(hydrateWorkflow({}).kind, 'workflow');
  assert.equal(hydrateWorkflow({ kind: 'bogus' }).kind, 'workflow');
  assert.equal(workflowToArray(hydrateWorkflow({ kind: 'twin' })).kind, 'twin');
  assert.equal(workflowToApiArray(hydrateWorkflow({ kind: 'twin' })).kind, 'twin');
});

test('edge meta round trips: a JSON string and an object read the same, null and absent read null', () => {
  const row: any = { id: 7, from_node_id: 1, to_node_id: 2, from_port: 'output_1', to_port: 'input_1', condition_expr: null, meta: JSON.stringify(META) };
  const e = WorkflowGraphRepository.edgeForFrontend(row);
  assert.equal(e.meta.tag, 'file');
  assert.equal(e.meta.transport.name, 'MFT');
  assert.deepEqual(WorkflowGraphRepository.edgeForFrontend({ ...row, meta: META }).meta, e.meta);
  row.meta = null;
  assert.equal(WorkflowGraphRepository.edgeForFrontend(row).meta, null);
  delete row.meta;
  assert.equal(WorkflowGraphRepository.edgeForFrontend(row).meta, null);
});

const twinBody = (extra: any = {}) => ({
  name: 'Payroll twin', kind: 'twin',
  graph: { nodes: [{ id: 'a', node_type: 'agent', config: {} }, { id: 'b', node_type: 'agent', config: {} }],
    edges: [{ from: 'a', to: 'b', meta: META }, { from: 'b', to: 'a' }] },
  ...extra,
});

test('create a twin: kind and edge meta survive create, read, update, read', async () => {
  const c = new WorkflowController();
  const res = await c.create(ctx(twinBody()));
  assert.equal(res.status_code, 201, JSON.stringify(res));
  assert.equal(res.data.kind, 'twin');
  const id = res.data.id;
  assert.equal((d.prepare('SELECT kind FROM agent_workflows WHERE id = ?').get(id) as any).kind, 'twin');

  const repo = new WorkflowRepository();
  const w = await repo.findById(id, true);
  assert.equal(w!.kind, 'twin');
  assert.deepEqual(w!.graph.edges.map((e: any) => e.meta), [META, null]);

  // an editor save that omits kind keeps it; a payload naming one changes it
  const keep = await c.update(ctx({ description: 'x' }, id));
  assert.equal(keep.status_code, 200, JSON.stringify(keep));
  assert.equal((await repo.findById(id))!.kind, 'twin');
  const back = await c.update(ctx({ kind: 'workflow' }, id));
  assert.equal(back.data.kind, 'workflow');
  assert.equal((d.prepare('SELECT kind FROM agent_workflows WHERE id = ?').get(id) as any).kind, 'workflow');
});

test('create without kind makes a plain workflow', async () => {
  const res = await new WorkflowController().create(ctx({ name: 'Plain' }));
  assert.equal(res.data.kind, 'workflow');
  assert.equal((d.prepare('SELECT kind FROM agent_workflows').get() as any).kind, 'workflow');
});

test('GET /workflows lists workflows by default, twins for kind=twin, workflows for an unknown kind', async () => {
  const c = new WorkflowController();
  await c.create(ctx({ name: 'W1' }));
  await c.create(ctx({ name: 'T1', kind: 'twin' }));
  const names = async (q: any) => (await c.index(ctx({}, undefined, q))).data.map((w: any) => w.name);
  assert.deepEqual(await names({}), ['W1']);
  assert.deepEqual(await names({ kind: 'twin' }), ['T1']);
  assert.deepEqual(await names({ kind: 'all' }), ['W1']);
  assert.deepEqual(await names({ kind: 'bogus' }), ['W1']);
});

test('duplicate copies kind and every edge meta', async () => {
  const res = await new WorkflowController().create(ctx(twinBody()));
  const repo = new WorkflowRepository();
  const copy = await repo.duplicate(res.data.id, 3);
  assert.equal(copy!.kind, 'twin');
  const g = await repo.graphRepository.getGraphForFrontend(copy!.id as number);
  assert.deepEqual(g.edges.map((e: any) => e.meta), [META, null]);
});
