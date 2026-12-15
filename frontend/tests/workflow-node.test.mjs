import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// The browser twin of WorkflowNodeGraph.php (spec 2026-12-12-workflow-node-design): same ids, same messages.
const WN = createRequire(import.meta.url)('../assets/js/workflow-node.js');

// The interpreter's node shape (what the canvas gives executeWorkflowInBrowser).
const conn = (...ids) => ({ connections: ids.map((id) => ({ node: String(id), output: 'input_1' })) });
const ins = (...ids) => ({ input_1: { connections: ids.map((id) => ({ node: String(id), input: 'output_1' })) } });
const canvas = (spec) => Object.fromEntries(spec.map(([id, data, to = [], from = []]) =>
    [String(id), { id, name: data.type, class: data.type, data, inputs: from.length ? ins(...from) : {}, outputs: { output_1: conn(...to) } }]));
const W = (id, wf, name = 'Use B') => ({ type: 'workflow', name, workflow_id: wf });

// A = Start(1) -> W(2) -> Output(3)
const A = (wf = 9) => canvas([[1, { type: 'start' }, [2]], [2, W(2, wf), [3], [1]], [3, { type: 'output' }, [], [2]]]);
const host = { id: 5, name: 'A', user_id: 7 };

// A workflow row as GET /workflows/{id} gives it (graph in the frontend format), converted by toNodes.
const row = (id, name, nodes, edges, extra = {}) => ({ id, name, user_id: 7, orchestration: 'workflow', ...extra,
    nodes: WN.toNodes({ nodes: nodes.map(([nid, type, config = {}]) => ({ id: String(nid), type, agent_id: null, config: { type, ...config }, position: { x: 1, y: 2 } })),
        edges: edges.map(([eid, from, to, port = 'output_1']) => ({ id: String(eid), from: String(from), to: String(to), from_port: port, to_port: 'input_1' })) }) });
// B = Start(10) -> Agent(11) -> Output(12), edges 100, 101
const B = (extra = {}) => row(9, 'B', [[10, 'start'], [11, 'agent', { agent_name: 'Translator' }], [12, 'output']], [[100, 10, 11], [101, 11, 12]], extra);
const loader = (...rows) => async (id) => rows.find((r) => r.id === id) || null;
const outs = (n, port = 'output_1') => (n.outputs[port]?.connections || []).map((c) => String(c.node));

test('toNodes: ids are strings, exits get their ports, connections both ways', () => {
    const n = WN.toNodes({ nodes: [
        { id: '1', type: 'start', config: { type: 'start' } },
        { id: '2', type: 'code', agent_id: null, config: { type: 'code', name: 'C', exits: ['a', 'b'] } },
        { id: '3', type: 'output', config: { type: 'output' } },
        { id: '4', type: 'agent', agent_id: 12, config: { type: 'agent', name: 'X' } }],
    edges: [{ id: '7', from: '1', to: '2', from_port: 'output_1', to_port: 'input_1' }, { id: '8', from: '2', to: '3', from_port: 'output_2', to_port: 'input_1' }] });
    assert.deepEqual(Object.keys(n), ['1', '2', '3', '4']);
    assert.equal(n['2'].data.type, 'code');
    assert.deepEqual(Object.keys(n['2'].outputs), ['output_1', 'output_2']);
    assert.deepEqual(outs(n['2'], 'output_2'), ['3']);
    assert.deepEqual(n['3'].inputs.input_1.connections, [{ node: '2', input: 'output_2' }]);
    assert.equal(n['4'].data.agent_id, 12);
    assert.equal(WN.kindOf(n['2']), 'code');
});

test('no Workflow node: the same object comes back', async () => {
    const a = canvas([[1, { type: 'start' }, [2]], [2, { type: 'output' }, [], [1]]]);
    assert.equal((await WN.expand(a, host, loader())).nodes, a);
});

test('A uses B: entry, copy, exit with the server ids, links moved, data marked', async () => {
    const { nodes, error } = await WN.expand(A(), host, loader(B()));
    assert.equal(error, undefined);
    assert.deepEqual(Object.keys(nodes), ['1', '3', '500000000', '500000001', '500000002']);
    assert.deepEqual(outs(nodes['1']), ['500000000']);
    assert.deepEqual(outs(nodes['500000000']), ['500000001']);
    assert.deepEqual(outs(nodes['500000001']), ['500000002']);
    assert.deepEqual(outs(nodes['500000002']), ['3']);
    assert.deepEqual(nodes['3'].inputs.input_1.connections, [{ node: '500000002', input: 'output_1' }]);
    const entry = nodes['500000000'].data, copy = nodes['500000001'].data, exit = nodes['500000002'].data;
    assert.deepEqual([entry.type, entry.role, entry.name, entry.workflow_name, entry.host_id], ['passthrough', 'entry', 'Use B', 'B', '2']);
    assert.deepEqual([exit.role, exit.entry_id], ['exit', '500000000']);
    assert.deepEqual([copy.agent_name, copy.host_id, copy.path, copy.workflow_name, copy.prompt_from],
        ['Translator', '2', ['Use B'], 'B', '500000000']);
    assert.equal(WN.kindOf(nodes['500000000']), 'passthrough');
    assert.ok(WN.isExpanded('500000001') && !WN.isExpanded('3') && !WN.isExpanded(1000000001));
});

test('a Workflow node Start does not reach is left alone', async () => {
    const a = canvas([[1, { type: 'start' }, [3]], [2, W(2, 9), [3]], [3, { type: 'output' }, [], [1, 2]]]);
    const r = await WN.expand(a, host, loader());
    assert.equal(r.nodes, a);
});

test('B used twice: the second copy starts after the first one and its edges', async () => {
    const a = canvas([[1, { type: 'start' }, [2]], [2, W(2, 9), [4], [1]], [4, W(4, 9, 'Again'), [3], [2]], [3, { type: 'output' }, [], [4]]]);
    const { nodes } = await WN.expand(a, host, loader(B()));
    // first: entry 500000000, copy ...01, exit ...02, edges ...03-...04; second: entry ...05
    assert.deepEqual(outs(nodes['500000002']), ['500000005']);
    assert.equal(nodes['500000006'].data.host_id, '4');
    assert.deepEqual(outs(nodes['500000007']), ['3']);
});

test('nested: B uses C; the outer host and the whole path, inner entry prompts from the outer entry', async () => {
    const b = row(9, 'B', [[10, 'start'], [11, 'workflow', { name: 'Use C', workflow_id: 8 }], [12, 'output']], [[100, 10, 11], [101, 11, 12]]);
    const c = row(8, 'C', [[20, 'start'], [21, 'agent', { agent_name: 'Deep' }], [22, 'output']], [[200, 20, 21], [201, 21, 22]]);
    const { nodes, error } = await WN.expand(A(), host, loader(b, c));
    assert.equal(error, undefined);
    // outer entry 500000000; inner: entry ...01, Deep ...02, exit ...03, edges ...04-...05; outer exit ...06
    const deep = nodes['500000002'].data;
    assert.deepEqual([deep.agent_name, deep.host_id, deep.path, deep.workflow_name, deep.prompt_from],
        ['Deep', '2', ['Use B', 'Use C'], 'C', '500000001']);
    assert.equal(nodes['500000001'].data.prompt_from, '500000000');
    assert.deepEqual(outs(nodes['500000000']), ['500000001']);
    assert.deepEqual(outs(nodes['500000003']), ['500000006']);
    assert.deepEqual(outs(nodes['500000006']), ['3']);
});

const err = async (rows, a = A()) => (await WN.expand(a, host, loader(...rows))).error;

test('the server messages, verbatim', async () => {
    assert.equal(await err([], A(0)), 'Workflow node "Use B": the workflow it uses (id 0) no longer exists.');
    assert.equal(await err([]), 'Workflow node "Use B": the workflow it uses (id 9) no longer exists.');
    const back = row(9, 'B', [[10, 'start'], [11, 'workflow', { name: 'Back', workflow_id: 5 }], [12, 'output']], [[100, 10, 11], [101, 11, 12]]);
    const a5 = row(5, 'A', [[30, 'start'], [31, 'workflow', { name: 'Use B', workflow_id: 9 }], [32, 'output']], [[300, 30, 31], [301, 31, 32]]);
    assert.equal(await err([back, a5]), 'Workflow node "Back": workflow "A" leads back to a workflow already running (A → B → A).');
    const chain = Array.from({ length: 10 }, (_, i) => row(100 + i, `W${i}`, [[10, 'start'], [11, 'workflow', { name: `N${i}`, workflow_id: 101 + i }], [12, 'output']], [[100, 10, 11], [101, 11, 12]]));
    assert.equal(await err(chain, A(100)), 'Workflow node "N7": workflows are nested more than 8 deep (A → W0 → W1 → W2 → W3 → W4 → W5 → W6 → W7 → W8).');
    assert.equal(await err([B({ user_id: 8 })]), 'Workflow node "Use B": workflow "B" belongs to another owner than "A".');
    assert.equal((await WN.expand(A(), { ...host, user_id: null }, loader(B({ user_id: 8 })))).error, undefined);
    assert.equal(await err([B({ orchestration: 'swarm' })]), 'Workflow node "Use B": workflow "B" is a swarm workflow and cannot be used as a step.');
    const rt = row(9, 'B', [[10, 'start', { runtime_mode: 'realtime' }], [12, 'output']], [[100, 10, 12]]);
    assert.equal(await err([rt]), 'Workflow node "Use B": workflow "B" is a realtime (voice) workflow and cannot be used as a step.');
    const ing = row(9, 'B', [[10, 'start'], [11, 'loader'], [12, 'output']], [[100, 10, 11], [101, 11, 12]]);
    assert.equal(await err([ing]), 'Workflow node "Use B": workflow "B" is an ingestion workflow and cannot be used as a step.');
    const opt = row(9, 'B', [[10, 'start', { start_option: 4 }], [12, 'output']], [[100, 10, 12]]);
    assert.equal(await err([opt]), 'Workflow node "Use B": workflow "B" starts on a Start option and cannot be used as a step.');
    const two = row(9, 'B', [[10, 'start'], [11, 'output'], [12, 'output']], [[100, 10, 11], [101, 10, 12]]);
    assert.equal(await err([two]), 'Workflow node "Use B": workflow "B" must have exactly one Output node (it has 2).');
    const none = row(9, 'B', [[10, 'start'], [11, 'agent']], [[100, 10, 11]]);
    assert.equal(await err([none]), 'Workflow node "Use B": workflow "B" must have exactly one Output node (it has 0).');
});

test('warning: what the node shows about B', () => {
    const rt = row(9, 'B', [[10, 'start', { runtime_mode: 'realtime' }], [12, 'output']], [[100, 10, 12]]);
    const two = row(9, 'B', [[10, 'start'], [11, 'output'], [12, 'output']], [[100, 10, 11], [101, 10, 12]]);
    assert.equal(WN.warning(B(), host), null);
    assert.deepEqual(WN.warning(null, host), { key: 'missing', vars: {} });
    assert.deepEqual(WN.warning(B({ user_id: 8 }), host), { key: 'owner', vars: {} });
    assert.equal(WN.warning(B({ user_id: 8 }), { ...host, user_id: null }), null);   // A never saved: owner unknown
    assert.deepEqual(WN.warning(B({ orchestration: 'swarm' }), host), { key: 'kind', vars: { kind: 'swarm' } });
    assert.deepEqual(WN.warning(rt, host), { key: 'kind', vars: { kind: 'realtime' } });
    assert.deepEqual(WN.warning(two, host), { key: 'outputs', vars: { n: 2 } });
    assert.deepEqual(WN.warning(row(9, 'B', [[10, 'start', { start_option: 3 }], [12, 'output']], [[100, 10, 12]]), host), { key: 'startOption', vars: {} });
});

test('failure and unreached-exit messages', () => {
    assert.equal(WN.failureSummary({ workflow_name: 'B' }, 'Translator', 'Error: boom\nmore'), 'Workflow "B" failed at "Translator": boom');
    assert.equal(WN.failureSummary({ workflow_name: 'B' }, 'Translator', ''), 'Workflow "B" failed at "Translator"');
    assert.equal(WN.unreachedExit('B', 'Router'), 'Workflow "B" ended at "Router" without reaching its Output');
});

test('liveEvents: a server run of B shows on its Workflow node', () => {
    const plain = { type: 'node_start', node_id: 7, drawflow_id: '3' };
    assert.deepEqual(WN.liveEvents(plain), [plain]);
    const at = { host_id: 2, path: ['Use B'], drawflow_id: null };
    assert.deepEqual(WN.liveEvents({ type: 'node_start', node_id: 500000000, node_type: 'passthrough', role: 'entry', input: 'hi', ...at }),
        [{ type: 'node_start', node_id: 2, drawflow_id: null, input: 'hi' }]);
    assert.deepEqual(WN.liveEvents({ type: 'node_start', node_id: 500000001, node_type: 'agent', agent_name: 'T', ...at }), []);
    assert.deepEqual(WN.liveEvents({ type: 'node_complete', node_id: 500000001, node_type: 'agent', agent_name: 'T', success: true, output: 'x', ...at }),
        [{ type: 'node_log', node_id: 2, drawflow_id: null, level: 'info', phase: 'done', message: 'Use B › T: done' }]);
    assert.deepEqual(WN.liveEvents({ type: 'node_complete', node_id: 500000001, node_type: 'agent', agent_name: 'T', success: false, error: 'Error: boom\nx', ...at }), [
        { type: 'node_log', node_id: 2, drawflow_id: null, level: 'error', phase: 'error', message: 'Use B › T: failed: boom' },
        { type: 'node_complete', node_id: 2, drawflow_id: null, success: false, error: 'boom' }]);
    assert.deepEqual(WN.liveEvents({ type: 'node_complete', node_id: 500000002, node_type: 'passthrough', role: 'exit', success: true, output: 'FR', ...at }),
        [{ type: 'node_complete', node_id: 2, drawflow_id: null, success: true, output: 'FR', agent_name: 'Use B' }]);
    // a nested workflow's entry and exit stay inside the outer node
    assert.deepEqual(WN.liveEvents({ type: 'node_start', node_id: 500000003, node_type: 'passthrough', role: 'entry', host_id: 2, path: ['Use B', 'Use C'] }), []);
    assert.deepEqual(WN.liveEvents({ type: 'node_log', node_id: 500000001, message: 'calling tool', level: 'info', phase: 'tool', ...at }),
        [{ type: 'node_log', node_id: 2, drawflow_id: null, level: 'info', phase: 'tool', message: 'Use B › calling tool' }]);
});
