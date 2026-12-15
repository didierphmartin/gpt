import { test } from 'node:test';
import assert from 'node:assert/strict';
import './support/fakeDb';
import { StartOptionGraph } from '../src/AgentTeam/StartOptionGraph';
import { WorkflowNodeGraph, type WorkflowRow } from '../src/AgentTeam/WorkflowNodeGraph';
import { WorkflowNodeError } from '../src/AgentTeam/WorkflowNodeError';

/**
 * Twin of backend/tests/Unit/WorkflowNodeGraphTest.php: a Workflow node is replaced by entry -> its workflow's nodes
 * -> exit (spec 2026-12-12-workflow-node-design). expand is async here (its loader reads the database).
 */

import { g, wf, simpleB, loader } from './support/workflowNodeFixtures';

const host = (): WorkflowRow => ({ id: 1, name: 'A', user_id: 7 });

function byName(graph: any, name: string, type: string | null = null): any[] {
  const hits = graph.nodes.filter((n: any) => n.config?.name === name && (type === null || n.node_type === type));
  assert.ok(hits.length > 0, `no node named ${name}`);
  return hits;
}
const role = (graph: any, r: string): any[] => graph.nodes.filter((n: any) => n.node_type === 'passthrough' && n.config.role === r);
const hasEdge = (graph: any, from: string, to: string): boolean =>
  graph.edges.some((e: any) => String(e.from_node_id) === from && String(e.to_node_id) === to);

test('testWorkflowNodeIsReplacedByEntryCopiedNodesAndExit', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20, description: 'uses B' }],
    [3, 'agent', 'a3'], [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
  const out = await WorkflowNodeGraph.expand(a, host(), loader([simpleB()]));

  assert.deepEqual(out.nodes.filter((n) => n.node_type === 'workflow'), []);
  assert.equal(out.nodes.filter((n) => n.node_type === 'start' || n.node_type === 'output').length, 2, "only A's Start and Output remain");
  const [entry] = role(out, 'entry');
  const [exit] = role(out, 'exit');
  const [b1] = byName(out, 'b1');
  const e = String(entry.id), x = String(exit.id), b = String(b1.id);
  assert.ok(hasEdge(out, '1', e));
  assert.ok(hasEdge(out, e, b));
  assert.ok(hasEdge(out, b, x));
  assert.ok(hasEdge(out, x, '3'));
  assert.equal(entry.config.name, 'W');
  assert.equal(entry.config.description, 'uses B');
  assert.equal(entry.config.workflow_name, 'B');
  assert.equal(b1.config.prompt_from, Number(e));
  assert.equal(b1.config.host_id, 2);
  assert.deepEqual(b1.config.path, ['W']);
  assert.equal(b1.config.workflow_name, 'B');
  assert.equal(b1.workflow_id, 1);
  assert.equal(exit.config.entry_id, Number(e));
});

test('testIdsAreDeterministicAndInTheExpandedRange', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
  const one = await WorkflowNodeGraph.expand(a, host(), loader([simpleB()]));
  const two = await WorkflowNodeGraph.expand(a, host(), loader([simpleB()]));
  assert.deepEqual(one, two);
  for (const n of one.nodes) {
    if (['1', '4'].includes(String(n.id))) continue;
    assert.ok(WorkflowNodeGraph.isExpanded(n.id));
    assert.ok(Number(n.id) < StartOptionGraph.ID_OFFSET);
    assert.ok(Number(n.id) >= WorkflowNodeGraph.ID_BASE);
  }
  assert.equal(WorkflowNodeGraph.isExpanded(4), false);
  assert.equal(WorkflowNodeGraph.isExpanded(StartOptionGraph.ID_OFFSET + 3), false);
});

test('testTheSameWorkflowUsedTwiceGetsDistinctCopies', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W1', { workflow_id: 20 }], [3, 'workflow', 'W2', { workflow_id: 20 }],
    [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
  const out = await WorkflowNodeGraph.expand(a, host(), loader([simpleB()]));
  const entries = role(out, 'entry');
  assert.equal(entries.length, 2);
  const b1s = byName(out, 'b1');
  assert.equal(b1s.length, 2);
  assert.notEqual(b1s[0].id, b1s[1].id);
  const entryIds = entries.map((e) => Number(e.id)).sort((p, q) => p - q);
  const from = b1s.map((b) => b.config.prompt_from).sort((p: number, q: number) => p - q);
  assert.deepEqual(entryIds, from);
  // W1's exit feeds W2's entry
  const w2e = byName(out, 'W2', 'passthrough').find((n) => n.config.role === 'entry');
  const w1exit = role(out, 'exit').find((n) => n.config.name === 'W1');
  assert.ok(hasEdge(out, String(w1exit.id), String(w2e.id)));
});

test('testNestedWorkflowKeepsOutermostHostAndGrowsThePath', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
  const b = wf(20, 'B', g([[1, 'start', 'Start'], [2, 'workflow', 'V', { workflow_id: 30 }], [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
  const c = wf(30, 'C', g([[1, 'start', 'Start'], [2, 'agent', 'c1'], [3, 'output', 'Out']], [[1, 2], [2, 3]], 30));
  const out = await WorkflowNodeGraph.expand(a, host(), loader([b, c]));
  const [c1] = byName(out, 'c1');
  assert.equal(c1.config.host_id, 2);
  assert.deepEqual(c1.config.path, ['W', 'V']);
  assert.equal(c1.config.workflow_name, 'C');
  const vEntry = role(out, 'entry').find((n) => n.config.name === 'V');
  assert.equal(c1.config.prompt_from, Number(vEntry.id));
  assert.equal(vEntry.config.host_id, 2);
  assert.deepEqual(out.nodes.filter((n) => n.node_type === 'workflow'), []);
});

test('testAnUnreachedWorkflowNodeIsLeftAloneAndNotLoaded', async () => {
  const a = g([[1, 'start', 'Start'], [3, 'agent', 'a3'], [4, 'output', 'Out'], [2, 'workflow', 'W', { workflow_id: 20 }]], [[1, 3], [3, 4]]);
  const out = await WorkflowNodeGraph.expand(a, host(), () => assert.fail('B must not be loaded'));
  assert.deepEqual(out, a);
});

test('expand leaves its input graph and the loaded rows untouched', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
  const b = simpleB();
  const before = JSON.stringify([a, b]);
  await WorkflowNodeGraph.expand(a, host(), loader([b]));
  assert.equal(JSON.stringify([a, b]), before);
});

test('testEntryCarriesBStartDocuments', async () => {
  const docs = [{ doc_id: 'd1', name: 'guide.md' }];
  const b = wf(20, 'B', g([[1, 'start', 'Start', { documents: docs }], [2, 'agent', 'b1'], [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
  const out = await WorkflowNodeGraph.expand(a, host(), loader([b]));
  assert.deepEqual(role(out, 'entry')[0].config.documents, docs);
});

const aUsing = (bId = 20) => g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: bId }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);

async function refused(wfs: WorkflowRow[], message: string, a: any = null): Promise<void> {
  await assert.rejects(WorkflowNodeGraph.expand(a ?? aUsing(), host(), loader(wfs)),
    (e: any) => e instanceof WorkflowNodeError && e instanceof Error && e.message.includes(message));
}

test('testMissingWorkflow', () => refused([], 'Workflow node "W": the workflow it uses (id 20) no longer exists.'));

test('testNoOutput', () => refused([wf(20, 'B', g([[1, 'start', 'Start'], [2, 'agent', 'b1']], [[1, 2]], 20))],
  'Workflow node "W": workflow "B" must have exactly one Output node (it has 0).'));

test('testTwoOutputs', () => refused([wf(20, 'B', g([[1, 'start', 'Start'], [2, 'agent', 'b1'], [3, 'output', 'O1'], [4, 'output', 'O2']],
  [[1, 2], [2, 3], [2, 4]], 20))], 'Workflow node "W": workflow "B" must have exactly one Output node (it has 2).'));

test('testOtherOwner', () => {
  const b = simpleB();
  b.user_id = 99;
  return refused([b], 'Workflow node "W": workflow "B" belongs to another owner than "A".');
});

test('testSwarm', () => {
  const b = simpleB();
  b.orchestration = 'swarm';
  return refused([b], 'Workflow node "W": workflow "B" is a swarm workflow and cannot be used as a step.');
});

test('testRealtime', () => refused([wf(20, 'B', g([[1, 'start', 'Start', { runtime_mode: 'realtime' }], [2, 'agent', 'b1'], [3, 'output', 'Out']],
  [[1, 2], [2, 3]], 20))], 'Workflow node "W": workflow "B" is a realtime (voice) workflow and cannot be used as a step.'));

test('testIngestion', () => refused([wf(20, 'B', g([[1, 'start', 'Start'], [2, 'loader', 'L'], [3, 'output', 'Out']],
  [[1, 2], [2, 3]], 20))], 'Workflow node "W": workflow "B" is an ingestion workflow and cannot be used as a step.'));

test('testStartOption', () => refused([wf(20, 'B', g([[1, 'start', 'Start', { start_option: 5 }], [2, 'agent', 'b1'], [3, 'output', 'Out']],
  [[1, 2], [2, 3]], 20))], 'Workflow node "W": workflow "B" starts on a Start option and cannot be used as a step.'));

test('testCycleNamesTheChain', () => {
  const b = wf(20, 'B', g([[1, 'start', 'Start'], [2, 'workflow', 'Back', { workflow_id: 1 }], [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
  const a = wf(1, 'A', aUsing());
  return refused([a, b], 'Workflow node "Back": workflow "A" leads back to a workflow already running (A → B → A).');
});

/** Workflows 20..(20+n-1), each using the next; the last is a plain B. */
function chainOf(n: number): WorkflowRow[] {
  const wfs: WorkflowRow[] = [];
  for (let i = 0; i < n; i++) {
    const id = 20 + i;
    wfs.push(i === n - 1 ? simpleB(id, `B${i}`)
      : wf(id, `B${i}`, g([[1, 'start', 'Start'], [2, 'workflow', `W${i}`, { workflow_id: id + 1 }], [3, 'output', 'Out']], [[1, 2], [2, 3]], id)));
  }
  return wfs;
}

test('testEightDeepIsAllowed', async () => {
  const out = await WorkflowNodeGraph.expand(aUsing(), host(), loader(chainOf(8)));
  assert.ok(byName(out, 'b1').length > 0);
});

test('testNineDeepIsRefused', () => refused(chainOf(9),
  'workflows are nested more than 8 deep (A → B0 → B1 → B2 → B3 → B4 → B5 → B6 → B7 → B8)'));
