/**
 * Port of backend/tests/Unit/WorkflowGraphAnalyzerLoopsTest.php: the loops/plan cases of
 * frontend/tests/workflow-loops.test.mjs on the analyzer's {nodes, edges}.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './support/fakeDb';   // the env the analyzer's database module reads; nothing here opens a connection
import { GraphAnalyzer as A } from '../src/AgentTeam/compiler/GraphAnalyzer';

/** types: id => type; edges: [from, to, port = 1]. */
function graph(types: Record<string, string>, edges: Array<[number, number, number?]>, names: Record<string, string> = {}): any {
  const nodes = Object.entries(types).map(([id, t]) => {
    const n: any = { id: String(id), node_type: t };
    if (id in names) n.config = { name: names[id] };
    return n;
  });
  const es = edges.map((e) => ({ from: String(e[0]), to: String(e[1]), from_port: 'output_' + String(e[2] ?? 1) }));
  return { nodes, edges: es };
}

const wf10 = (): any =>
  graph({ 1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent', 6: 'output' },
    [[1, 2], [2, 3], [2, 4], [3, 4, 1], [4, 3], [3, 5, 2], [5, 6]]);

test('the closing edge is the one back to the code node', () => {
  const loops = A.loops(wf10());
  assert.equal(loops.length, 1);
  const l = loops[0];
  assert.deepEqual([l.from, l.to, l.output], ['4', '3', 'output_1']);
  assert.deepEqual([...l.members].sort(), ['3', '4']);
  assert.equal(l.error, null);
});

test('the closing link ignores drawing order', () => {
  const g = graph({ 1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent' }, [[1, 2], [2, 4], [2, 3], [3, 4, 1], [4, 3], [3, 5, 2]]);
  const l = A.loops(g)[0];
  assert.deepEqual([l.from, l.to], ['4', '3']);
});

test('no cycle, no loop', () => {
  assert.deepEqual(A.loops(graph({ 1: 'start', 2: 'agent', 3: 'agent' }, [[1, 2], [2, 3]])), []);
});

test('cycles that cannot run', () => {
  const a = A.loops(graph({ 1: 'start', 2: 'agent', 3: 'agent' }, [[1, 2], [2, 3], [3, 2]]));
  assert.equal(a.length, 1);
  assert.equal(a[0].error, A.LOOP_NEEDS);
  const b = A.loops(graph({ 1: 'start', 2: 'code', 3: 'agent' }, [[1, 2], [2, 3], [3, 2]]));
  assert.equal(b[0].error, A.LOOP_NEEDS);
});

test('a node no Start reaches makes no loop', () => {
  assert.deepEqual(A.loops(graph({ 1: 'start', 2: 'agent', 3: 'code', 4: 'agent' }, [[1, 2], [3, 4], [4, 3]])), []);
});

test('analyzeGraph reports closing, heads and keeps the topological order', () => {
  const r = A.analyzeGraph(wf10());
  assert.deepEqual(Object.keys(r.closing), ['4>3']);
  assert.equal(r.closing['4>3'], true);
  assert.deepEqual(Object.keys(r.loopHeads), ['3']);
  assert.equal(r.loopHeads['3'].from, '4');
  assert.equal(r.loops.length, 1);
  assert.equal(r.order.length, 6);
  assert.ok(r.order.indexOf('2') < r.order.indexOf('3'));
});

test('a two-agent cycle throws, naming its members', () => {
  const g = graph({ 1: 'start', 2: 'agent', 3: 'agent' }, [[1, 2], [2, 3], [3, 2]], { 2: 'Writer' });
  assert.throws(() => A.analyzeGraph(g), (e: Error) =>
    e.message.startsWith('a loop needs a code node with an exit out of it: ') && e.message.includes('Writer') && e.message.includes('node 3'));
});

test('maxLoopRuns', () => {
  assert.equal(A.maxLoopRuns({}), 200);
  assert.equal(A.maxLoopRuns({ config: { max_loop_runs: 0 } }), 200);
  assert.equal(A.maxLoopRuns({ config: { max_loop_runs: 'x' } }), 200);
  assert.equal(A.maxLoopRuns({ config: { max_loop_runs: '7.9' } }), 7);
  assert.equal(A.maxLoopRuns({ config: { max_loop_runs: 3 } }), 3);
});

test('the real wf10 shape', () => {
  const g = graph({ 1483: 'start', 1484: 'agent', 1485: 'agent', 1486: 'agent', 1487: 'agent', 1488: 'output', 1489: 'code', 1490: 'agent', 1491: 'agent-template', 1492: 'output' },
    [[1483, 1484], [1484, 1489], [1484, 1485], [1484, 1491], [1485, 1487], [1485, 1489], [1486, 1488], [1487, 1488], [1489, 1490, 1], [1489, 1486, 2], [1490, 1489], [1491, 1492]]);
  const loops = A.loops(g);
  assert.equal(loops.length, 1);
  assert.deepEqual([loops[0].from, loops[0].to], ['1490', '1489']);
  assert.deepEqual([...loops[0].members].sort(), ['1489', '1490']);
  assert.equal(loops[0].error, null);

  const r = A.analyzeGraph(g);
  assert.equal(r.order.length, 10);
  assert.ok(r.order.indexOf('1489') > r.order.indexOf('1485'));
  const flat: Record<string, number> = {};
  (r.layers as string[][]).forEach((ids, i) => ids.forEach((id) => (flat[id] = i)));
  assert.ok(flat['1490'] > flat['1489']);
});
