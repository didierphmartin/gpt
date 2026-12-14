import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The editor runs a Workflow node (plan 2026-12-14-workflow-node-2-editor, Task 3): the run walks A with B expanded,
// B's nodes see the node's input as their prompt, and everything they do shows on the Workflow node.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-frontmatter.js', 'agent-turn.js', 'skill-pick.js', 'node-output.js', 'node-envelope.js', 'skill-steps.js',
    'decision-routing.js', 'code-node.js', 'last-run.js', 'workflow-loops.js', 'workflow-node.js'];
const editorSrc = read('workflow-editor.js');

function makeRunner({ chat, code = () => ({ ok: true, route: 'next', output_text: '', stdout: '', tool_calls: [] }), bRows }) {
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.self = ctx;
    vm.createContext(ctx);
    for (const f of LIBS) vm.runInContext(read(f), ctx);
    vm.runInContext(editorSrc, ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    const calls = [], lit = [], timers = [];
    Object.assign(ed, {
        apiBase: '/api', nodeExecutionData: {}, currentWorkflowId: 5, currentWorkflowName: 'A', currentWorkflowUserId: 7,
        currentWorkflowIsRobot: false, orchestration: 'workflow',
        getAuthHeaders: () => ({}), updateModalInputOutput() {},
        startNodeTimer: (id) => timers.push(['start', String(id)]), stopNodeTimer: (id) => timers.push(['stop', String(id)]),
        highlightNode: (_n, state, id) => lit.push([String(id), state]),
        updateStartNodeIndicator() {}, updateOutputNodeIndicator() {}, _clearDispatchEdges() {},
        _wfDecisionList: { default: null, providers: [] },
        _wfNodeB: async (id) => (bRows || []).find((b) => b.id === Number(id)) || null,
        _runNodeAsChatUnit: async (node, c, opts) => { calls.push([String(node.id), 'chat', c]); return chat(node, c, opts); },
        _codeNodeExecute: async (req) => { calls.push([req.name, 'code', req]); return code(req); },
    });
    return { ed, ctx, calls, lit, timers };
}

const conn = (...ids) => ({ connections: ids.map((id) => ({ node: String(id), output: 'input_1' })) });
const ins = (...ids) => ({ input_1: { connections: ids.map((id) => ({ node: String(id), input: 'output_1' })) } });
// A = Start(1) -> Writer(2) -> Use B(3) -> Output(4)
const A = () => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
    2: { id: 2, name: 'agent', data: { agent_name: 'Writer', provider: 'openai' }, inputs: ins(1), outputs: { output_1: conn(3) } },
    3: { id: 3, name: 'workflow', data: { type: 'workflow', name: 'Use B', workflow_id: 9 }, inputs: ins(2), outputs: { output_1: conn(4) } },
    4: { id: 4, name: 'output', data: { type: 'output' }, inputs: ins(3), outputs: {} },
});
const bRow = (WN, middle) => ({ id: 9, name: 'B', user_id: 7, orchestration: 'workflow', nodes: WN.toNodes({
    nodes: [{ id: '10', type: 'start', config: { type: 'start' } }, { id: '11', ...middle }, { id: '12', type: 'output', config: { type: 'output' } }],
    edges: [{ id: '1', from: '10', to: '11', from_port: 'output_1', to_port: 'input_1' }, { id: '2', from: '11', to: '12', from_port: 'output_1', to_port: 'input_1' }] }) });
const translator = { type: 'agent', config: { type: 'agent', agent_name: 'Translator', provider: 'openai' } };
const ok = (text) => ({ success: true, output: text, envelope: { text } });
const chat = (over = {}) => (node, c) => {
    const name = node.data.agent_name;
    if (over[name]) return over[name](c);
    return name === 'Writer' ? ok('hello') : ok(`FR:${c}`);
};

async function run(opts, setup = () => {}) {
    const WN = (await import('node:module')).createRequire(import.meta.url)('../assets/js/workflow-node.js');
    const r = makeRunner({ ...opts, bRows: opts.bRows ? opts.bRows(WN) : [bRow(WN, translator)] });
    const nodes = opts.a ? opts.a() : A();
    // Drawflow's getNodeFromId throws for an id that is not on the canvas (as 0.0.60 does).
    r.ed.editor = { drawflow: { drawflow: { Home: { data: nodes } } }, getNodeFromId: (id) => {
        if (!nodes[id]) throw new TypeError("Cannot read properties of undefined (reading 'data')");
        return nodes[id];
    } };
    setup(r.ed);
    r.res = await r.ed.executeWorkflowInBrowser('the prompt', { conversation: true });
    return r;
}

test('A runs B in place of the node: B gets the node input, A gets B\'s answer', async () => {
    const r = await run({ chat: chat() });
    assert.deepEqual(r.calls.map(([id, k]) => [id, k]), [['2', 'chat'], ['500000001', 'chat']]);
    assert.equal(r.calls[1][2], 'hello');
    assert.equal(r.res.output, 'FR:hello');
    assert.equal(r.res.success, true);
    assert.equal(r.ed.editor.drawflow.drawflow.Home.data['3'].data.type, 'workflow');   // the canvas is untouched
});

test('the Workflow node shows B\'s run: lit, timed, one Activity line per B node, B\'s answer as its output', async () => {
    const r = await run({ chat: chat() });
    const host = r.lit.filter(([id]) => id === '3').map(([, s]) => s);
    assert.deepEqual(host.slice(-2), ['active', 'completed']);
    assert.deepEqual(r.timers.filter(([, id]) => id === '3').map(([k]) => k), ['start', 'stop']);
    const nd = r.ed.nodeExecutionData['3'];
    assert.equal(nd.input, 'hello');
    assert.equal(nd.output, 'FR:hello');
    assert.ok(nd.activity.some((a) => a.message.startsWith('Use B › Translator: done')), JSON.stringify(nd.activity));
});

test('a code node in B gets the node input as its user prompt, not A\'s', async () => {
    const r = await run({
        chat: chat(),
        code: (req) => ({ ok: true, route: 'next', output_text: `code saw ${req.user_prompt}`, stdout: '', tool_calls: [] }),
        bRows: (WN) => [bRow(WN, { type: 'code', config: { type: 'code', name: 'Shout', code: 'x', exits: ['next'] } })],
    });
    const req = r.calls.find(([, k]) => k === 'code')[2];
    assert.equal(req.user_prompt, 'hello');
    assert.equal(r.res.output, 'code saw hello');
});

test('a failure inside B fails the run with the server message and marks the node', async () => {
    const r = await run({ chat: chat({ Translator: () => ({ success: false, output: 'Error: boom' }) }) });
    assert.equal(r.res.success, false);
    assert.match(r.res.output, /Workflow "B" failed at "Translator": boom/);
    assert.ok(r.lit.some(([id, s]) => id === '3' && s === 'error'));
    assert.ok(r.ed.nodeExecutionData['3'].activity.some((a) => a.message.startsWith('Use B › Translator: failed: ')));
});

test('B gone: the run is refused with the server message before any node runs', async () => {
    const r = await run({ chat: chat(), bRows: () => [] });
    assert.equal(r.calls.length, 0);
    assert.equal(r.res.success, false);
    assert.equal(r.res.output, 'Workflow node "Use B": the workflow it uses (id 9) no longer exists.');
});

test('debug mode never reuses a node of B', async () => {
    const loaded = [];
    const r = await run({ chat: chat() }, (ed) => {
        ed.debugMode = true;
        ed._wfLoadLastRun = async (id) => { loaded.push(String(id)); return { output: 'kept' }; };
        ed._wfKeepLastRun = async () => {};
    });
    assert.ok(r.calls.some(([id]) => id === '500000001'));
    assert.ok(!loaded.includes('500000001'));
});

test('a workflow never saved (owner unknown) still runs B', async () => {
    const r = await run({ chat: chat() }, (ed) => { ed.currentWorkflowUserId = null; ed.currentWorkflowId = null; });
    assert.equal(r.res.output, 'FR:hello');
});

test('B ends on an unwired exit without reaching its Output: the run fails with the server message', async () => {
    const r = await run({
        chat: chat(),
        code: () => ({ ok: true, route: 'other', output_text: 'went elsewhere', stdout: '', tool_calls: [] }),
        bRows: (WN) => [bRow(WN, { type: 'code', config: { type: 'code', name: 'Shout', code: 'x', exits: ['next', 'other'] } })],
    });
    assert.equal(r.res.success, false);
    assert.equal(r.res.output, 'Workflow "B" ended at "Shout" without reaching its Output');
});

test('a loop inside B runs in the editor, bounded by B\'s own Max loop runs', async () => {
    const r = await run({
        chat: chat({ Proc: () => ok('again') }),
        code: () => ({ ok: true, route: 'item', output_text: 'one more', stdout: '', tool_calls: [] }),
        bRows: (WN) => [{ id: 9, name: 'B', user_id: 7, orchestration: 'workflow', nodes: WN.toNodes({
            nodes: [{ id: '10', type: 'start', config: { type: 'start' } },
                { id: '11', type: 'code', config: { type: 'code', name: 'Enum', code: 'x', exits: ['item', 'end'], max_loop_runs: 2 } },
                { id: '12', type: 'agent', config: { type: 'agent', agent_name: 'Proc', provider: 'openai' } },
                { id: '13', type: 'output', config: { type: 'output' } }],
            edges: [{ id: '1', from: '10', to: '11' }, { id: '2', from: '11', to: '12', from_port: 'output_1' },
                { id: '3', from: '12', to: '11' }, { id: '4', from: '11', to: '13', from_port: 'output_2' }] }) }],
    });
    assert.equal(r.calls.filter(([, k, c]) => k === 'chat' && c !== 'the prompt' && r.calls).filter(([id]) => id !== '2').length, 2);
    assert.equal(r.res.success, false);
    assert.match(r.res.output, /Workflow "B" failed at "Enum"/);
});

// A = Start(1) -> Router(2, dispatcher) -> {X(5), Use B(3)}; Use B -> Output(4), X -> Output(4)
const routed = () => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
    2: { id: 2, name: 'agent', data: { agent_name: 'Router', agent_type: 'dispatcher', provider: 'openai' }, inputs: ins(1), outputs: { output_1: conn(5, 3) } },
    5: { id: 5, name: 'agent', data: { agent_name: 'X', provider: 'openai' }, inputs: ins(2), outputs: { output_1: conn(4) } },
    3: { id: 3, name: 'workflow', data: { type: 'workflow', name: 'Use B', workflow_id: 9 }, inputs: ins(2), outputs: { output_1: conn(4) } },
    4: { id: 4, name: 'output', data: { type: 'output' }, inputs: ins(5, 3), outputs: {} },
});

test('a dispatcher in A can choose the Workflow node (as on the server)', async () => {
    let offered = null;
    const r = await run({ a: routed, chat: (node, c, opts) => {
        if (node.data.agent_name === 'Router') {
            offered = Array.from(opts.dispatchTargets || [], (t) => ({ id: String(t.id), name: t.name }));
            return { success: true, output: 'to B', route: { id: '500000000', notes: '' } };
        }
        return chat()(node, c);
    } });
    assert.deepEqual(offered, [{ id: '5', name: 'X' }, { id: '500000000', name: 'Use B' }]);
    assert.ok(!r.calls.some(([id]) => id === '5'));
    assert.ok(r.calls.some(([id]) => id === '500000001'));
});

// A = Start(1) -> Use B(3) -> C(6) -> Output(4)
const withC = () => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(3) } },
    3: { id: 3, name: 'workflow', data: { type: 'workflow', name: 'Use B', workflow_id: 9 }, inputs: ins(1), outputs: { output_1: conn(6) } },
    6: { id: 6, name: 'agent', data: { agent_name: 'C', provider: 'openai' }, inputs: ins(3), outputs: { output_1: conn(4) } },
    4: { id: 4, name: 'output', data: { type: 'output' }, inputs: ins(6), outputs: {} },
});

test('debug mode: the node after a Workflow node runs again, since B always runs', async () => {
    const r = await run({ a: withC, chat: chat() }, (ed) => {
        ed.debugMode = true;
        ed._wfLoadLastRun = async () => ({ output: 'kept', config_hash: 'same' });
        ed._wfKeptSettingsStale = () => null;   // C's settings did not change: only B did
        ed._wfKeepLastRun = async () => {};
    });
    assert.ok(r.calls.some(([id]) => id === '6'), 'C ran');
});
