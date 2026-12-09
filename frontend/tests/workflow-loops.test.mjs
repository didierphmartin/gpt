import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const L = require('../assets/js/workflow-loops.js');

// A Drawflow graph: {id: {data, outputs: {output_k: {connections: [{node, output: 'input_1'}]}}}}.
function graph(types, edges) {
    const nodes = {};
    for (const [id, type] of Object.entries(types)) nodes[id] = { id: Number(id), data: { type }, inputs: {}, outputs: {} };
    for (const [from, to, port = 1] of edges) {
        const out = (nodes[from].outputs[`output_${port}`] ||= { connections: [] });
        out.connections.push({ node: String(to), output: 'input_1' });
        const inp = (nodes[to].inputs.input_1 ||= { connections: [] });
        inp.connections.push({ node: String(from), input: `output_${port}` });
    }
    return nodes;
}

// wf10: Start 1 → Model 2 → Enumerator 3 (code; item=1, end=2) ⇄ Process 4; 2 → 4; 3 end → Design 5 → Output 6.
const WF10 = graph({ 1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent', 6: 'output' },
    [[1, 2], [2, 3], [2, 4], [3, 4, 1], [4, 3], [3, 5, 2], [5, 6]]);

test('the edge that closes the loop is the one back to the enumerator, and the loop can run', () => {
    const loops = L.loops(WF10);
    assert.equal(loops.length, 1);
    const [l] = loops;
    assert.deepEqual([l.from, l.to, l.output, l.input], ['4', '3', 'output_1', 'input_1']);
    assert.deepEqual(l.members.sort(), ['3', '4']);
    assert.equal(l.error, null);
});

test('the closing link is the one back into the code node, whatever order the links were drawn in', () => {
    const g = graph({ 1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent' },
        [[1, 2], [2, 4], [2, 3], [3, 4, 1], [4, 3], [3, 5, 2]]);      // Model's link to Process drawn first
    const [l] = L.loops(g);
    assert.deepEqual([l.from, l.to], ['4', '3']);
});

test('a graph without a cycle has no loop, even when a link points backwards on the canvas', () => {
    assert.deepEqual(L.loops(graph({ 1: 'start', 2: 'agent', 3: 'agent' }, [[1, 2], [2, 3]])), []);
});

test('a cycle without a code node, or whose code node has no exit out of it, cannot run', () => {
    const agents = L.loops(graph({ 1: 'start', 2: 'agent', 3: 'agent' }, [[1, 2], [2, 3], [3, 2]]));
    assert.equal(agents.length, 1);
    assert.match(agents[0].error, /code node with an exit out of it/);
    const noWayOut = L.loops(graph({ 1: 'start', 2: 'code', 3: 'agent' }, [[1, 2], [2, 3], [3, 2]]));
    assert.match(noWayOut[0].error, /code node with an exit out of it/);
});

test('a node no Start reaches does not make a loop', () => {
    assert.deepEqual(L.loops(graph({ 1: 'start', 2: 'agent', 3: 'code', 4: 'agent' }, [[1, 2], [3, 4], [4, 3]])), []);
});

test('the U leaves the output to the right, runs under both nodes and enters the input from the left', () => {
    const d = L.uPath(400, 100, 100, 60, 200);
    assert.ok(d.startsWith('M 400 100'), d);
    assert.ok(d.endsWith('L 100 60'), d);
    const ys = [...d.matchAll(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g)].map(m => Number(m[2]));
    assert.equal(Math.max(...ys), 200);
});

test('the first two and last two numbers of a Drawflow path are its ends', () => {
    assert.deepEqual(L.pathEnds(' M 10 20 C 30 20 40 50 60  50'), { sx: 10, sy: 20, ex: 60, ey: 50 });
    assert.equal(L.pathEnds('garbage'), null);
});

test('plan names the closing links, the nodes in loops and each loop head', () => {
    const p = L.plan(WF10);
    assert.deepEqual([...p.closing], ['4>3']);
    assert.deepEqual([...p.inLoop].sort(), ['3', '4']);
    assert.equal(p.error, null);
    assert.deepEqual([...p.heads.keys()], ['3']);
    assert.ok(L.isLoopLink(p, '4', '3'));
    assert.ok(!L.isLoopLink(p, '2', '3'));
});

test('a loop of two agents is a plan error naming its members', () => {
    const g = graph({ 1: 'start', 2: 'agent', 3: 'agent' }, [[1, 2], [2, 3], [3, 2]]);
    g[2].data.agent_name = 'Writer';
    const p = L.plan(g);
    assert.ok(p.error.startsWith(L.LOOP_NEEDS), p.error);
    assert.match(p.error, /Writer/);
    assert.match(p.error, /node 3/);
});

test('rearm returns the loop members when the closing link leaves the finished node', () => {
    const p = L.plan(WF10);
    assert.deepEqual(L.rearm(p, '4').sort(), ['3', '4']);
    assert.deepEqual(L.rearm(p, '3'), []);
});

test('skipsNothing: the head chose only nodes of its own loop', () => {
    const p = L.plan(WF10);
    assert.equal(L.skipsNothing(p, '3', ['4']), true);
    assert.equal(L.skipsNothing(p, '3', ['5']), false);
    assert.equal(L.skipsNothing(p, '2', ['4']), false);
});

test('exitOut is the head exit whose targets leave the loop', () => {
    const g = graph({ 1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent', 6: 'output' },
        [[1, 2], [2, 3], [2, 4], [3, 4, 1], [4, 3], [3, 5, 2], [5, 6]]);
    g[3].data.exits = ['item', 'end'];
    assert.equal(L.exitOut(g, L.plan(g), '3'), 'end');
    assert.equal(L.exitOut(g, L.plan(g), '2'), '');
});

test('limitError and guardLimit', () => {
    assert.equal(L.limitError('2 · Enumerator', 200, 'end'),
        'Loop stopped: "2 · Enumerator" ran 200 times, its Max loop runs. A loop ends when its code node takes the exit out of it (here end), or, for a node that loops on itself, on the first pass with no output. Check why it did not end (the last pass\'s input and output are in the node\'s window), or raise Max loop runs in the node\'s Settings if the work really needs more passes.');
    assert.equal(L.guardLimit(L.plan(WF10), () => 200), 500);
});
