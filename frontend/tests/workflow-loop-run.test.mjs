import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The browser runner runs loops (docs/superpowers/specs/2026-12-04-workflow-loops-design.md, "What the runner needs"):
// the link closing a loop is left out of readiness, the loop's nodes run again after its closing node, the code node
// heading it gets the closing node's envelope as LOOP and stops the run past its Max loop runs.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-frontmatter.js', 'agent-turn.js', 'skill-pick.js', 'node-output.js', 'node-envelope.js', 'skill-steps.js', 'decision-routing.js', 'code-node.js', 'last-run.js', 'workflow-loops.js'];
const editorSrc = read('workflow-editor.js');

function makeRunner({ chat, code }) {
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.self = ctx;
    vm.createContext(ctx);
    for (const f of LIBS) vm.runInContext(read(f), ctx);
    vm.runInContext(editorSrc, ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    const calls = [];      // [id, kind, request-or-ctx] in run order
    const lit = [];
    Object.assign(ed, {
        apiBase: '/api', nodeExecutionData: {}, currentWorkflowId: 5, currentWorkflowIsRobot: false, orchestration: 'workflow',
        getAuthHeaders: () => ({}), startNodeTimer() {}, stopNodeTimer() {}, updateModalInputOutput() {},
        highlightNode: (_n, state, id) => lit.push([String(id), state]),
        updateStartNodeIndicator() {}, updateOutputNodeIndicator() {}, _clearDispatchEdges() {},
        _wfDecisionList: { default: null, providers: [] },
        _runNodeAsChatUnit: async (node, c, opts) => { calls.push([String(node.id), 'chat', c]); return chat(node, c, opts); },
        _codeNodeExecute: async (req) => { calls.push([req.name, 'code', req]); return code(req); },
    });
    return { ed, ctx, calls, lit };
}

const conn = (...ids) => ({ connections: ids.map((id) => ({ node: String(id), output: 'input_1' })) });
const ins = (...ids) => ({ input_1: conn(...ids) });

// WF10's shape: Start -> Model -> Enumerator(item -> Process -> back to Enumerator; end -> Design) -> Output
const wf10 = (enumData = {}) => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
    2: { id: 2, name: 'agent', data: { agent_name: 'Model', provider: 'openai' }, inputs: ins(1), outputs: { output_1: conn(3) } },
    3: { id: 3, name: 'code', data: { type: 'code', name: 'Enumerator', code: 'x', exits: ['item', 'end'], ...enumData },
        inputs: ins(2, 4), outputs: { output_1: conn(4), output_2: conn(5) } },
    4: { id: 4, name: 'agent', data: { agent_name: 'Process', provider: 'openai' }, inputs: ins(3), outputs: { output_1: conn(3) } },
    5: { id: 5, name: 'agent', data: { agent_name: 'Design', provider: 'openai' }, inputs: ins(3), outputs: { output_1: conn(6) } },
    6: { id: 6, name: 'output', data: { type: 'output' }, inputs: ins(5), outputs: {} },
});

const ok = (text) => ({ success: true, output: text, envelope: { text } });
// Three items: the item number is read back from the LOOP the Process passed ("done <n>").
const enumerator = (req) => {
    const n = req.loop ? Number(String(req.loop.text).split(' ').pop()) : 0;
    return n >= 3 ? { ok: true, route: 'end', output_text: 'all done', stdout: '', tool_calls: [] }
        : { ok: true, route: 'item', output_text: `item ${n + 1}`, stdout: '', tool_calls: [] };
};
const chatFor = (overrides = {}) => {
    let k = 0;
    return (node) => {
        const id = String(node.id);
        if (id === '4') { k += 1; return overrides.process ? overrides.process(k) : ok(`done ${k}`); }
        return ok(`${node.data.agent_name} out`);
    };
};

const run = async (r, nodes) => {
    r.ed.editor = { drawflow: { drawflow: { Home: { data: nodes } } }, getNodeFromId: (id) => nodes[id] };
    return r.ed.executeWorkflowInBrowser('the prompt', { conversation: true });
};
const order = (r) => r.calls.map(([id]) => id);

test('the loop runs Process 3 times and the Enumerator 4, then Design and Output once', async () => {
    const r = makeRunner({ chat: chatFor(), code: enumerator });
    const out = await run(r, wf10());
    assert.deepEqual(order(r), ['2', 'Enumerator', '4', 'Enumerator', '4', 'Enumerator', '4', 'Enumerator', '5']);
    assert.equal(out.success, true);
    assert.equal(out.output, 'Design out');
    assert.ok(!r.lit.some(([id, s]) => id === '5' && s === 'skipped'), 'Design is not skipped by item');
    assert.equal(r.ed._wfLoopPlan, null, 'the loop plan does not outlive its run');
});

test('the Enumerator gets Process\'s envelope as loop: null on its first call', async () => {
    const r = makeRunner({ chat: chatFor(), code: enumerator });
    await run(r, wf10());
    const reqs = r.calls.filter(([, k]) => k === 'code').map(([, , req]) => req);
    assert.equal(reqs[0].loop ?? null, null);
    assert.equal(reqs[1].loop.text, 'done 1');
    assert.equal(reqs[3].loop.text, 'done 3');
    // Process is not one of its parents: only Model is.
    assert.deepEqual([...reqs[1].parents.map((p) => p.text)], ['Model out']);
});

test('max_loop_runs = 2: the run fails with the limit error on the Enumerator', async () => {
    const r = makeRunner({ chat: chatFor(), code: enumerator });
    const out = await run(r, wf10({ max_loop_runs: 2 }));
    const msg = r.ctx.WorkflowLoops.limitError('Enumerator', 2, 'end');
    assert.equal(r.calls.filter(([, k]) => k === 'code').length, 2);
    assert.equal(r.ed.nodeExecutionData['3'].error, msg);
    assert.ok(r.lit.some(([id, s]) => id === '3' && s === 'error'));
    assert.ok(!order(r).includes('5'), 'Design never runs');
    assert.equal(out.success, false);
    assert.equal(out.output, `Enumerator failed: ${msg}`);
});

test('a STOP: line from Process on item 2 fails the run; Design never runs', async () => {
    const r = makeRunner({ chat: chatFor({ process: (k) => (k === 2 ? ok('Tried.\nSTOP: cannot read item') : ok(`done ${k}`)) }), code: enumerator });
    const out = await run(r, wf10());
    assert.deepEqual(order(r), ['2', 'Enumerator', '4', 'Enumerator', '4']);
    assert.equal(out.success, false);
    assert.match(out.output, /^Process failed: STOP: cannot read item/);
});

test('a two-agent cycle is refused before any node runs', async () => {
    const nodes = {
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
        2: { id: 2, name: 'agent', data: { agent_name: 'A' }, inputs: ins(1, 3), outputs: { output_1: conn(3) } },
        3: { id: 3, name: 'agent', data: { agent_name: 'B' }, inputs: ins(2), outputs: { output_1: conn(2, 4) } },
        4: { id: 4, name: 'output', data: { type: 'output' }, inputs: ins(3), outputs: {} },
    };
    const r = makeRunner({ chat: chatFor(), code: enumerator });
    const out = await run(r, nodes);
    assert.equal(r.calls.length, 0);
    assert.equal(out.success, false);
    assert.equal(out.output, r.ctx.WorkflowLoops.plan(nodes).error);
    assert.equal(out.nodes_executed, 0);
});

test('debug mode never reuses or keeps the Enumerator or Process', async () => {
    const r = makeRunner({ chat: chatFor(), code: enumerator });
    const loaded = [], saved = [];
    r.ed.debugMode = true;
    r.ctx.localFs = { getRootHandle: async () => ({}) };
    r.ed._wfLoadLastRun = async (id) => { loaded.push(String(id)); return null; };
    r.ctx.LastRun.save = async (_root, _wf, key) => { saved.push(key); };
    const out = await run(r, wf10());
    assert.equal(out.success, true);
    // Model looks for a kept output; Design runs because its parent ran; the loop's nodes never look.
    assert.deepEqual([...new Set(loaded)], ['2']);
    const nodes = wf10();
    const key = (id) => r.ed._wfLastRunKey(String(id), nodes);
    assert.deepEqual([...new Set(saved)].sort(), [key(2), key(5)].sort());
    // With nothing having run (no parent ran), a node inside the loop still never looks for a kept output.
    r.ed._wfRanThisRun = new Set();
    r.ed._wfLoopPlan = r.ctx.WorkflowLoops.plan(nodes);   // as during a run (the run clears it when it ends)
    for (const id of ['3', '4']) assert.equal((await r.ed._wfReuseDecision(id, nodes)).reuse, false);
    assert.ok(!loaded.includes('3') && !loaded.includes('4'));
});

test('a graph with no loop keeps its order and skips', async () => {
    // Start -> Gate(a -> X -> Output; b -> Y -> Output)
    const nodes = {
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
        2: { id: 2, name: 'code', data: { type: 'code', name: 'Gate', code: 'x', exits: ['a', 'b'] }, inputs: ins(1), outputs: { output_1: conn(3), output_2: conn(4) } },
        3: { id: 3, name: 'agent', data: { agent_name: 'X' }, inputs: ins(2), outputs: { output_1: conn(5) } },
        4: { id: 4, name: 'agent', data: { agent_name: 'Y' }, inputs: ins(2), outputs: { output_1: conn(5) } },
        5: { id: 5, name: 'output', data: { type: 'output' }, inputs: ins(3, 4), outputs: {} },
    };
    const r = makeRunner({ chat: chatFor(), code: () => ({ ok: true, route: 'a', output_text: 'go a', stdout: '', tool_calls: [] }) });
    const out = await run(r, nodes);
    assert.deepEqual(order(r), ['Gate', '3']);
    assert.deepEqual(r.lit.filter(([, s]) => s === 'skipped').map(([id]) => id), ['4']);
    assert.equal(out.success, true);
    assert.equal(out.output, 'X out');
});

test('a loop behind an exit not taken never runs: the loop and Design are skipped', async () => {
    // Start -> Gate(a -> Model -> WF10 loop -> Design; b -> Other) -> Output (fed by Design and Other)
    const nodes = wf10();
    nodes[1].outputs = { output_1: conn(7) };
    nodes[7] = { id: 7, name: 'code', data: { type: 'code', name: 'Gate', code: 'x', exits: ['a', 'b'] }, inputs: ins(1), outputs: { output_1: conn(2), output_2: conn(8) } };
    nodes[8] = { id: 8, name: 'agent', data: { agent_name: 'Other' }, inputs: ins(7), outputs: { output_1: conn(6) } };
    nodes[2].inputs = ins(7);
    nodes[6].inputs = ins(5, 8);
    const r = makeRunner({ chat: chatFor(), code: (req) => (req.name === 'Gate'
        ? { ok: true, route: 'b', output_text: 'go b', stdout: '', tool_calls: [] } : enumerator(req)) });
    const out = await run(r, nodes);
    assert.deepEqual(order(r), ['Gate', '8']);
    assert.equal(out.success, true);
    assert.equal(out.output, 'Other out');
});

test('outside a run (a server run drawn live) the skip set still leaves out the loop link', async () => {
    // The graph above: Gate takes b, so the loop (Enumerator, Process) and Design are skipped, not the Output.
    const nodes = wf10();
    nodes[1].outputs = { output_1: conn(7) };
    nodes[7] = { id: 7, name: 'code', data: { type: 'code', name: 'Gate', code: 'x', exits: ['a', 'b'] }, inputs: ins(1), outputs: { output_1: conn(2), output_2: conn(8) } };
    nodes[8] = { id: 8, name: 'agent', data: { agent_name: 'Other' }, inputs: ins(7), outputs: { output_1: conn(6) } };
    nodes[2].inputs = ins(7);
    nodes[6].inputs = ins(5, 8);
    const r = makeRunner({ chat: chatFor(), code: enumerator });
    assert.equal(r.ed._wfLoopPlan ?? null, null);
    assert.deepEqual([...r.ed._wfSkipSet(['2'], nodes, '7')].sort(), ['2', '3', '4', '5']);
});

test('a broken loop Start does not reach does not refuse the run', async () => {
    const nodes = wf10();
    nodes[7] = { id: 7, name: 'agent', data: { agent_name: 'A' }, inputs: ins(8), outputs: { output_1: conn(8) } };
    nodes[8] = { id: 8, name: 'agent', data: { agent_name: 'B' }, inputs: ins(7), outputs: { output_1: conn(7) } };
    const r = makeRunner({ chat: chatFor(), code: enumerator });
    const out = await run(r, nodes);
    assert.equal(out.success, true);
    assert.equal(out.output, 'Design out');
    assert.ok(!order(r).includes('7') && !order(r).includes('8'));
});

const loopEvents = async (code) => {
    const r = makeRunner({ chat: chatFor(), code });
    const nodes = wf10();
    r.ed.editor = { drawflow: { drawflow: { Home: { data: nodes } } }, getNodeFromId: (id) => nodes[id] };
    const seen = [];
    const out = await r.ed.executeWorkflowInBrowser('the prompt', { conversation: true, onProgress: (ev) => seen.push(ev) });
    assert.equal(out.success, true);
    return seen.filter((e) => e.type === 'loop').map((e) => [e.agent_name, e.pass, e.position, e.count, e.label]);
};

test('each pass into the loop reports the position, count and label its code node gave', async () => {
    const seen = await loopEvents((req) => {
        const r = enumerator(req);
        const n = req.loop ? Number(String(req.loop.text).split(' ').pop()) : 0;
        return r.route === 'item' ? { ...r, envelope: { data: { position: n, count: 3, label: `REC-${n + 1}` } } } : r;
    });
    assert.deepEqual(seen, [1, 2, 3].map((n) => ['Enumerator', n, n, 3, `REC-${n}`]));
});

test('a loop whose code node gives no count reports its pass number', async () => {
    assert.deepEqual(await loopEvents(enumerator), [1, 2, 3].map((n) => ['Enumerator', n, null, null, '']));
});
