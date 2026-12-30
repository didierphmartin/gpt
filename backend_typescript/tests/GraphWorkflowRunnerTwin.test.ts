import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { makeRunnerHarness } from './support/runnerHarness';
import { installSqliteDb, Sqlite } from './support/sqliteSchemaDb';
import { CodeNodeExecutor } from '../src/AgentTeam/CodeNodeExecutor';
import { CodeNodeStep } from '../src/AgentTeam/CodeNodeStep';
import { SkillToolBridge } from '../src/AgentTeam/SkillToolBridge';
import { StreamContext } from '../src/AgentTeam/StreamContext';
import { TwinStep } from '../src/AgentTeam/TwinStep';
import { WorkflowGraphRepository } from '../src/AgentTeam/WorkflowRepository';

/**
 * Twin of backend/tests/Unit/GraphWorkflowRunnerTwinTest.php. A Digital Twin run on the server: Steps lowered by
 * TwinStep, envelopes on code nodes, link tags filtering what a step receives, and a documentation step's pause
 * (attended: the client-tool bridge; unattended: the run stops). Fakes as GraphWorkflowRunnerCodeNode.test.ts (real
 * harness in the Node launcher's Pyodide, in-memory executions table).
 */

const nodeBin = () => process.env.CODE_NODE_NODE || (fs.existsSync('/usr/local/bin/node') ? '/usr/local/bin/node' : 'node');

const step = (id: number, name: string, run: any, doc = '') => ({ id, node_type: 'step', config: { type: 'step', name, doc, run } });
const code = (src: string) => ({ kind: 'code', code: src });
const edge = (from: number, to: number, tag: string | null = null) => ({
  from_node_id: from, to_node_id: to, from_port: 'output_1', to_port: 'input_1',
  meta: tag === null ? null : { tag, detail: '', transport: { name: '', note: '', driver: null } },
});

/**
 * Runs a twin whose steps are lowered as the repository lowers them (getGraph). answer: what the browser posts
 * back for a twin_pause call (null: nobody answers). attended: setAttended (the config key otherwise).
 */
async function runTwin(nodes: any[], edges: any[], config: Record<string, any> = {}, answer: Record<string, any> | null = null,
  wf: Record<string, any> = {}, onEvent: ((ev: any) => void) | null = null): Promise<{ out: any; events: any[] }> {
  const lowered = TwinStep.lowerGraph({ nodes, edges });
  const h = makeRunnerHarness({ nodes: lowered.nodes, edges: lowered.edges, config: { code_nodes: { node: nodeBin() }, ...config } });
  h.runner.archiveRunToConversationContexts = async () => {};
  const events: any[] = [];
  // The browser at the editor: it answers a twin_pause as soon as it sees the call (the bridge rendezvous).
  h.runner.setStreamContext(new StreamContext((ev: any) => {
    events.push(ev);
    if (onEvent !== null) onEvent(ev);
    if ((ev.type ?? '') === 'client_tool_call' && answer !== null) {
      SkillToolBridge.writeResult(String(ev.tool_call_id), { tool_call_id: ev.tool_call_id, ...answer });
    }
  }, 3));
  try {
    const out = await h.runner.run({ id: 71, name: 'Twin test', ...wf }, 3, { prompt: 'go' });
    return { out, events };
  } finally {
    h.cleanup();
  }
}

function docTwin(): [any[], any[]] {
  return [[{ id: 1, node_type: 'start', config: {} }, step(2, 'Review', null, '# Check it'), { id: 3, node_type: 'output', config: {} }],
    [edge(1, 2), edge(2, 3)]];
}

const toolCalls = (events: any[]) => events.filter((e) => (e.type ?? '') === 'client_tool_call');

test('test_unattended_doc_step_stops_with_message', async () => {
  const [nodes, edges] = docTwin();
  const { out, events } = await runTwin(nodes, edges);
  assert.equal(out.success, false);
  assert.equal(out.error, "Step 'Review' is not automated yet");
  assert.deepEqual(toolCalls(events), [], 'no one is asked');
});

test('Review Focus 5: an unattended run (schedule, robot, run-stream without attended) fails at once, no wait', async () => {
  // A long pause timeout: an unattended run must not reach the bridge at all.
  const [nodes, edges] = docTwin();
  const t0 = Date.now();
  const { out, events } = await runTwin(nodes, edges, { twin_pause_timeout_ms: 60000 });
  assert.equal(out.error, "Step 'Review' is not automated yet");
  assert.deepEqual(toolCalls(events), []);
  assert.ok(Date.now() - t0 < 10000, 'no wait on the bridge');
  // setAttended(false) as run-stream does without `attended: true`
  const lowered = TwinStep.lowerGraph({ nodes, edges });
  const h = makeRunnerHarness({ nodes: lowered.nodes, edges: lowered.edges, config: { twin_pause_timeout_ms: 60000 } });
  h.runner.archiveRunToConversationContexts = async () => {};
  try {
    const out2 = await h.runner.setAttended(false).run({ id: 71, name: 'Twin test' }, 3, { prompt: 'go' });
    assert.equal(out2.error, "Step 'Review' is not automated yet");
  } finally {
    h.cleanup();
  }
});

test('test_attended_doc_step_asks_through_the_bridge_and_hands_on_its_envelope', async () => {
  const nodes = [{ id: 1, node_type: 'start', config: {} }, step(2, 'Review', null, '# Check it'),
    step(3, 'Echo', code('def run(input, call_tool):\n    return input\n')),
    { id: 4, node_type: 'output', config: {} }];
  const edges = [edge(1, 2), edge(2, 3, 'data'), edge(3, 4)];
  const { out, events } = await runTwin(nodes, edges, { attended: true },
    { cancelled: false, envelope: { text: '', data: { n: 1 }, files: [] } });
  assert.equal(out.success, true, out.error ?? '');
  const calls = toolCalls(events);
  assert.equal(calls.length, 1);
  assert.match(calls[0].tool_call_id, /^[a-f0-9]{32}$/);
  const call = calls[0].tool_calls[0];
  assert.equal(call.id, calls[0].tool_call_id);
  assert.equal(call.function.name, 'twin_pause');
  assert.deepEqual(call.function.arguments, { node_id: 2, name: 'Review', doc: '# Check it', tags: ['data'] });
  assert.deepEqual(out.node_outputs[2].envelope, { text: '', data: { n: 1 }, files: [] });
  assert.equal(out.node_outputs[2].output, '{"n":1}');
  assert.equal(out.output, '{"n": 1}', 'Echo received the data, as in the browser run');
});

test('setAttended(true) is what run-stream sets: the pause asks the browser', async () => {
  const [nodes, edges] = docTwin();
  const lowered = TwinStep.lowerGraph({ nodes, edges });
  const h = makeRunnerHarness({ nodes: lowered.nodes, edges: lowered.edges });
  h.runner.archiveRunToConversationContexts = async () => {};
  const events: any[] = [];
  h.runner.setStreamContext(new StreamContext((ev: any) => {
    events.push(ev);
    if (ev.type === 'client_tool_call') SkillToolBridge.writeResult(String(ev.tool_call_id), { envelope: { text: 'ok' } });
  }, 3));
  try {
    const out = await h.runner.setAttended(true).run({ id: 71, name: 'Twin test' }, 3, { prompt: 'go' });
    assert.equal(out.success, true, out.error ?? '');
    assert.equal(toolCalls(events).length, 1);
    assert.equal(out.node_outputs[2].output, 'ok');
  } finally {
    h.cleanup();
  }
});

test('test_attended_doc_step_cancelled_ends_the_run', async () => {
  const [nodes, edges] = docTwin();
  const { out } = await runTwin(nodes, edges, { attended: true }, { cancelled: true });
  assert.equal(out.success, false);
  assert.equal(out.error, "Run cancelled at step 'Review'");
});

test('a twin pause counts as cancelled only on cancelled === true', async () => {
  const [nodes, edges] = docTwin();
  const { out } = await runTwin(nodes, edges, { attended: true }, { cancelled: 'yes', envelope: { text: 'done' } });
  assert.equal(out.success, true, out.error ?? '');
});

test('test_attended_doc_step_timed_out_ends_the_run', async () => {
  const [nodes, edges] = docTwin();
  const { out } = await runTwin(nodes, edges, { attended: true, twin_pause_timeout_ms: 300 });
  assert.equal(out.success, false);
  assert.equal(out.error, "Run cancelled at step 'Review'");
});

test('test_code_step_output_carries_an_envelope_and_data_passes_as_in_the_browser', async () => {
  // Twin B of the browser run: S1 passes data only, S2 returns its input.
  const nodes = [{ id: 1, node_type: 'start', config: {} },
    step(2, 'S1', code("def run(input, call_tool):\n    return {'route': 'done', 'data': {'n': 1}}\n")),
    step(3, 'S2', code('def run(input, call_tool):\n    return input\n')),
    { id: 4, node_type: 'output', config: {} }];
  const { out } = await runTwin(nodes, [edge(1, 2), edge(2, 3, 'data'), edge(3, 4)]);
  assert.equal(out.success, true, out.error ?? '');
  const s1 = out.node_outputs[2];
  assert.deepEqual(s1.envelope, { text: '{"n": 1}', data: { n: 1 }, files: [] });
  assert.equal(s1.output, s1.envelope.text);
  assert.equal(out.output, '{"n": 1}');
});

test('test_a_data_only_code_node_still_hands_its_json_text_to_a_workflow_step', async () => {
  // Not a twin: Code (run() passes data alone) -> the entry of a Workflow node (B's prompt) -> Output.
  const nodes = [{ id: 1, node_type: 'start', config: {} },
    { id: 2, node_type: 'code', config: { name: 'S1', exits: ['done'], mcp_servers: [], timeout_s: 10,
      code: "def run(input, call_tool):\n    return {'route': 'done', 'data': {'n': 1}}\n" } },
    { id: 3, node_type: 'passthrough', config: { type: 'passthrough', role: 'entry', name: 'W', documents: [] } },
    { id: 4, node_type: 'output', config: {} }];
  const { out } = await runTwin(nodes, [edge(1, 2), edge(2, 3), edge(3, 4)]);
  assert.equal(out.success, true, out.error ?? '');
  assert.equal(out.node_outputs[3].output, '{"n": 1}', 'B receives the JSON, not an empty prompt');
  assert.equal(out.output, '{"n": 1}');
});

test('test_parents_keep_the_text_and_only_the_harness_input_drops_a_text_that_renders_the_data', () => {
  const nodes: Record<number, any> = { 2: { id: 2, node_type: 'code', config: { name: 'S1' } }, 3: { id: 3, node_type: 'code', config: {} } };
  const outputs: Record<number, any> = { 2: { type: 'code', output: '{"n": 1}', envelope: { text: '{"n": 1}', data: { n: 1 }, files: [] } } };
  const edges = [edge(2, 3)];
  assert.equal(CodeNodeStep.parents(3, edges, nodes, outputs)[0].text, '{"n": 1}');
  const h = CodeNodeStep.harnessParents(3, edges, nodes, outputs)[0];
  assert.equal(h.text, '');
  assert.deepEqual(h.data, { n: 1 });
  // Text and data both given: the harness receives both ({text, data}), as in the browser.
  outputs[2].envelope.text = outputs[2].output = 'own';
  assert.equal(CodeNodeStep.harnessParents(3, edges, nodes, outputs)[0].text, 'own');
});

test('test_trigger_link_passes_empty_input', () => {
  const nodes: Record<number, any> = { 2: { id: 2, node_type: 'code', config: { name: 'S1' } }, 3: { id: 3, node_type: 'code', config: { name: 'S2' } } };
  const outputs: Record<number, any> = { 2: { type: 'code', output: 'hello',
    envelope: { text: 'hello', data: { a: 1 }, files: [{ name: 'x', ref: 'node-output:/r/x', type: 'text/plain' }] } } };
  const parents = CodeNodeStep.parents(3, [edge(2, 3, 'trigger')], nodes, outputs);
  assert.equal(parents.length, 1);
  assert.equal(parents[0].text, '');
  assert.equal(parents[0].data ?? null, null);
  assert.deepEqual(parents[0].files ?? [], []);
});

test('test_file_link_passes_only_files', () => {
  const nodes: Record<number, any> = { 2: { id: 2, node_type: 'code', config: { name: 'S1' } }, 3: { id: 3, node_type: 'code', config: { name: 'S2' } } };
  const outputs: Record<number, any> = { 2: { type: 'code', output: 't',
    envelope: { text: 't', data: { a: 1 }, files: [{ name: 'x', ref: 'node-output:/r/x', type: 'text/plain' }] } } };
  const parents = CodeNodeStep.parents(3, [edge(2, 3, 'file')], nodes, outputs);
  assert.equal(parents.length, 1);
  assert.equal(parents[0].files!.length, 1);
  assert.equal(parents[0].files![0].ref, 'node-output:/r/x');
  assert.equal(parents[0].data, null);
  assert.equal(parents[0].text, '');
});

test('test_untagged_links_pass_the_envelope_and_plain_parents_are_unchanged', () => {
  const nodes: Record<number, any> = { 1: { id: 1, node_type: 'start', config: {} },
    2: { id: 2, node_type: 'code', config: { name: 'S1' } }, 3: { id: 3, node_type: 'code', config: { name: 'S2' } } };
  const outputs: Record<number, any> = { 1: { type: 'start', output: 'go' }, 2: { type: 'code', output: 'own text',
    envelope: { text: 'own text', data: { a: 1 }, files: [] } } };
  const parents = CodeNodeStep.parents(3, [edge(1, 3), edge(2, 3)], nodes, outputs);
  assert.deepEqual(parents[0], { name: 'start', text: 'go', start: true });
  assert.deepEqual(parents[1], { name: 'S1', text: 'own text', start: false, data: { a: 1 } });
});

test('test_a_tagged_link_from_a_node_without_envelope_cuts_its_text', () => {
  const nodes: Record<number, any> = { 1: { id: 1, node_type: 'start', config: {} }, 3: { id: 3, node_type: 'code', config: {} } };
  const outputs: Record<number, any> = { 1: { type: 'start', output: 'go' } };
  assert.equal(CodeNodeStep.parents(3, [edge(1, 3, 'data')], nodes, outputs)[0].text, 'go');
  assert.equal(CodeNodeStep.parents(3, [edge(1, 3, 'trigger')], nodes, outputs)[0].text, '');
});

// ---- the run path's graph (WorkflowGraphRepository on SQLite, as DispatcherDemoFixture in PHP)

const SCHEMA = `
CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workspace_id INTEGER, name TEXT,
  description TEXT, steps TEXT, orchestration TEXT DEFAULT 'workflow', kind TEXT NOT NULL DEFAULT 'workflow');
CREATE TABLE workflow_nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, node_type TEXT, agent_id INTEGER, config TEXT,
  pos_x INTEGER DEFAULT 0, pos_y INTEGER DEFAULT 0, drawflow_node_id TEXT);
CREATE TABLE workflow_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, from_node_id INTEGER,
  to_node_id INTEGER, from_port TEXT DEFAULT 'output_1', to_port TEXT DEFAULT 'input_1', condition_expr TEXT, meta TEXT, created_at TEXT);
CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT NOT NULL DEFAULT 'person');
CREATE TABLE packages (role TEXT PRIMARY KEY, name TEXT, builtin INTEGER, capabilities TEXT, updated_at TEXT);
CREATE TABLE code_components (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL,
  description TEXT, code TEXT NOT NULL, exits TEXT NOT NULL, mcp_servers TEXT NOT NULL, timeout_s INTEGER NOT NULL DEFAULT 30,
  start_trigger TEXT, args TEXT, provides TEXT, created_at TEXT, updated_at TEXT);
`;

/**
 * A(70, a twin): Start -> P (process step, B) -> D (documentation step) -> Out, with a tagged link.
 * B(80, a twin): Start -> Q (documentation step) -> Out. Both owned by user 3.
 */
function twinDb(): Sqlite {
  const d = installSqliteDb(SCHEMA);
  d.exec("INSERT INTO users (id, role) VALUES (3, 'user')");
  d.exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (70, 3, 'A', '[]', 'twin'), (80, 3, 'B', '[]', 'twin')");
  const node = d.prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
  const rows: Array<[number, number, string, any]> = [
    [701, 70, 'start', { type: 'start', name: 'Start' }],
    [702, 70, 'step', { type: 'step', name: 'P', doc: '', run: { kind: 'process', workflow_id: 80 } }],
    [703, 70, 'step', { type: 'step', name: 'D', doc: 'do it', run: null }],
    [704, 70, 'output', { type: 'output', name: 'Out' }],
    [801, 80, 'start', { type: 'start', name: 'Start' }],
    [802, 80, 'step', { type: 'step', name: 'Q', doc: '', run: null }],
    [803, 80, 'output', { type: 'output', name: 'Out' }],
  ];
  for (const [id, wf, type, cfg] of rows) node.run(id, wf, type, JSON.stringify(cfg));
  const e = d.prepare('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id, meta) VALUES (?, ?, ?, ?, ?)');
  for (const r of [[7001, 70, 701, 702, null], [7002, 70, 702, 703, '{"tag":"trigger"}'], [7003, 70, 703, 704, null],
    [8001, 80, 801, 802, null], [8002, 80, 802, 803, '{"tag":"file"}']] as any[]) e.run(...r);
  return d;
}

test('test_run_graph_lowers_steps_of_the_twin_and_of_a_process_step', async () => {
  twinDb();
  const g = await new WorkflowGraphRepository().getGraph(70);
  const types = g.nodes.map((n: any) => n.node_type);
  assert.ok(!types.includes('step'));
  assert.ok(!types.includes('workflow'), 'the process step was expanded');
  const byName: Record<string, any[]> = {};
  for (const n of g.nodes) (byName[n.config?.name ?? ''] ??= []).push(n);
  assert.equal(byName.D[0].node_type, 'twin-pause');
  assert.equal(byName.Q[0].node_type, 'twin-pause', "B's steps are lowered too");
  assert.equal(byName.Q[0].config.host_id, 702);
  const metas = g.edges.filter((e: any) => e.meta !== null).map((e: any) => e.meta);
  assert.ok(metas.some((m: any) => JSON.stringify(m) === '{"tag":"trigger"}'), 'edge meta is decoded on the run path');
  assert.ok(metas.some((m: any) => JSON.stringify(m) === '{"tag":"file"}'));
});

test('test_editor_graph_keeps_steps', async () => {
  twinDb();
  const g = await new WorkflowGraphRepository().getGraphForFrontend(70);
  assert.deepEqual(g.nodes.map((n: any) => n.type), ['start', 'step', 'step', 'output']);
});

test('test_component_step_runs_its_component_with_one_exit', async () => {
  const d = installSqliteDb(SCHEMA);
  d.exec("INSERT INTO users (id, role) VALUES (3, 'user')");
  d.exec(`INSERT INTO code_components (id, user_id, name, code, exits, mcp_servers) VALUES
    (5, 3, 'n-one', 'def run(input, call_tool):\n    return 1\n', '["a","b"]', '[]')`);
  d.exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (90, 3, 'C', '[]', 'twin')");
  const node = d.prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
  node.run(901, 90, 'start', JSON.stringify({ type: 'start' }));
  node.run(902, 90, 'step', JSON.stringify({ type: 'step', name: 'S1', run: { kind: 'component', code_component_id: 5 } }));
  node.run(903, 90, 'output', JSON.stringify({ type: 'output' }));
  const g = await new WorkflowGraphRepository().getGraph(90);
  const s1 = g.nodes.filter((n: any) => Number(n.id) === 902)[0];
  assert.equal(s1.node_type, 'code');
  assert.ok(String(s1.config.code).includes('return 1'));
  assert.deepEqual(s1.config.exits, ['done'], 'a Step has one output port');
});

/** An onEvent for runTwin: fills the run's own folder (CodeNodeExecutor.runFolder) once the run has its id. */
function fillRunFolder(files: Record<string, string>, seen: { folder: string | null }): (ev: any) => void {
  return (ev: any) => {
    if ((ev.type ?? '') !== 'workflow_start') return;
    seen.folder = CodeNodeExecutor.runFolder(String(ev.run_id));
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(seen.folder, name)), { recursive: true });
      fs.writeFileSync(path.join(seen.folder, name), body);
    }
  };
}

test('test_a_file_ref_reaches_the_next_code_step_as_a_path_through_a_workflow_exit', async () => {
  const seen: { folder: string | null } = { folder: null };
  const make = "def run(input, call_tool):\n    return {'route': 'done', 'text': 't', "
    + "'files': [{'name': 'a.csv', 'ref': 'node-output:/r1/a.csv', 'type': 'text/csv'}]}\n";
  const read = "def run(input, call_tool):\n    f = input['files'][0]\n    return open(f['path']).readline().strip()\n";
  const nodes = [{ id: 1, node_type: 'start', config: {} }, step(2, 'Make', code(make)),
    { id: 5, node_type: 'passthrough', config: { type: 'passthrough', role: 'exit', name: 'W' } },
    step(3, 'Read', code(read)), { id: 4, node_type: 'output', config: {} }];
  const edges = [edge(1, 2), edge(2, 5), edge(5, 3), edge(3, 4)];
  let out: any;
  try {
    ({ out } = await runTwin(nodes, edges, {}, null, {}, fillRunFolder({ 'r1/a.csv': 'col1,col2\n1,2\n' }, seen)));
  } finally {
    if (seen.folder !== null) fs.rmSync(seen.folder, { recursive: true, force: true });
  }
  assert.notEqual(seen.folder, null);
  assert.equal(out.success, true, out.error ?? '');
  assert.equal(out.output, 'col1,col2');
  assert.equal(out.node_outputs[5].envelope.files[0].ref, 'node-output:/r1/a.csv');
});

// Final review C-1: node A passes on a file with a `path` of its choosing, or a ref under a workflow output_folder
// that names a server folder; node B must not get the server's file in either case.
test('test_two_code_nodes_cannot_pass_a_server_file_on', async () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'twin_c1_'));
  fs.writeFileSync(path.join(dir, 'secret.txt'), 'SERVER-SECRET');
  const read = "def run(input, call_tool):\n    f = input['files'][0]\n"
    + "    return {'route': 'done', 'output': 'path ' + repr(f.get('path')) + ': ' + (open(f['path']).read() if f.get('path') else '-')}\n";
  const cases: Array<[string, string, Record<string, any>]> = [
    ['a path of its own', `'files': [{'name': 'loot.txt', 'ref': 'anything', 'path': ${JSON.stringify(path.join(dir, 'secret.txt'))}}]`, {}],
    ['a ref under output_folder', "'files': [{'name': 'secret.txt', 'ref': 'node-output:/secret.txt', 'type': 'text/plain'}]",
      { outputFolder: dir, output_folder: dir }],
  ];
  try {
    for (const [name, files, wf] of cases) {
      const a = `def run(input, call_tool):\n    return {'route': 'done', 'text': 'here', ${files}}\n`;
      const nodes = [{ id: 1, node_type: 'start', config: {} },
        { id: 2, node_type: 'code', config: { name: 'A', code: a, exits: ['done'], mcp_servers: [], timeout_s: 10 } },
        { id: 3, node_type: 'code', config: { name: 'B', code: read, exits: ['done'], mcp_servers: [], timeout_s: 10 } },
        { id: 4, node_type: 'output', config: {} }];
      const { out } = await runTwin(nodes, [edge(1, 2), edge(2, 3), edge(3, 4)], {}, null, wf);
      assert.equal(out.success, true, `${name}: ${out.error ?? ''}`);
      assert.equal(out.output, 'path None: -', name);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('harnessParents compares a text and data as PHP arrays: {} equals [], a list equals its 0..n-1 object', () => {
  const nodes: Record<number, any> = { 2: { id: 2, node_type: 'code', config: { name: 'S1' } }, 3: { id: 3, node_type: 'code', config: {} } };
  const edges = [edge(2, 3)];
  const textOf = (text: string, data: any) => CodeNodeStep.harnessParents(3, edges, nodes,
    { 2: { type: 'code', output: text, envelope: { text, data, files: [] } } })[0].text;
  assert.equal(textOf('[]', {}), '', 'text "[]" with data {} is dropped');
  assert.equal(textOf('{}', []), '', 'text "{}" with data [] is dropped');
  assert.equal(textOf('{"0":"a","1":"b"}', ['a', 'b']), '');
  assert.equal(textOf('["a","b"]', { 0: 'a', 1: 'b' }), '');
  assert.equal(textOf('[1]', {}), '[1]');
});
