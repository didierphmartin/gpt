import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import './support/fakeDb';
import { makeRunnerHarness } from './support/runnerHarness';
import { GraphWorkflowRunner } from '../src/AgentTeam/GraphWorkflowRunner';

/**
 * Twin of backend/tests/Unit/AgentTeam/GraphRunnerFailureStopsTest.php. A failed or STOPped node stops what follows
 * it: the run fails and names that node. Graph: Start(1) -> A(2) -> B(3) -> Output(4); C(5) is a second parent of B
 * (fed by Start) when extraParent is set.
 */

test('testStopLine', () => {
  assert.equal(GraphWorkflowRunner.stopLine('done\nSTOP: index: folder not found\n'), 'STOP: index: folder not found');
  assert.equal(GraphWorkflowRunner.stopLine('  STOP: x  \n\n'), 'STOP: x');
  assert.equal(GraphWorkflowRunner.stopLine('STOP: x\nmore'), null);
  assert.equal(GraphWorkflowRunner.stopLine('all fine'), null);
  assert.equal(GraphWorkflowRunner.stopLine(''), null);
  assert.equal(GraphWorkflowRunner.stopLine(null), null);
});

/** replies: agent name => reply of the stubbed agent run ({throw} throws). */
async function run_(replies: Record<string, any>, extraParent = false): Promise<any> {
  const agent = (id: number, name: string) => ({ id, node_type: 'agent',
    config: { name, agent_name: name, instructions: `do ${name}`, provider: 'openai', model: 'x' } });
  const nodes: any[] = [{ id: 1, node_type: 'start', config: {} }, agent(2, 'A'), agent(3, 'B'), { id: 4, node_type: 'output', config: {} }];
  const edges: any[] = [
    { from_node_id: 1, to_node_id: 2, from_port: 'output_1' },
    { from_node_id: 2, to_node_id: 3, from_port: 'output_1' },
    { from_node_id: 3, to_node_id: 4, from_port: 'output_1' },
  ];
  if (extraParent) { // C is a live parent of B, fed by Start
    nodes.push(agent(5, 'C'));
    edges.push({ from_node_id: 1, to_node_id: 5, from_port: 'output_1' }, { from_node_id: 5, to_node_id: 3, from_port: 'output_1' });
  }
  const ran: string[] = [];
  const h = makeRunnerHarness({
    nodes, edges,
    agentRunner: {
      run: async (ag: any) => {
        ran.push(ag.name);
        const r = replies[ag.name] ?? { success: true, output: 'fine' };
        if (r.throw !== undefined) throw new Error(r.throw);
        return { usage: { input_tokens: 1, output_tokens: 1 }, ...r };
      },
    },
  });
  try {
    const result = await h.runner.run({ id: 44, name: 'Fail test' }, 3, { prompt: 'go' });
    return { ...result, ran };
  } finally {
    h.cleanup();
  }
}

test('testAFailedAgentSkipsTheNodesAfterIt', async () => {
  const r = await run_({ A: { success: false, error: 'model exploded', output: '' } });
  assert.deepEqual(r.ran, ['A']);
  assert.equal(r.success, false);
  assert.ok(String(r.output).startsWith('A failed:'), String(r.output));
  assert.ok(String(r.output).includes('model exploded'), String(r.output));
});

test('testAStopLineStopsTheRunAndIsNamed', async () => {
  const r = await run_({ A: { success: true, output: 'looked around\nSTOP: index: folder not found' } });
  assert.deepEqual(r.ran, ['A']);
  assert.equal(r.success, false);
  assert.equal(r.output, 'A failed: STOP: index: folder not found');
});

test('testANodeThatThrowsIsNamedAndSkipsWhatFollows', async () => {
  const r = await run_({ A: { throw: 'boom' } });
  assert.deepEqual(r.ran, ['A']);
  assert.equal(r.success, false);
  assert.equal(r.output, 'A failed: boom');
});

test('testASuccessfulRunIsUnchanged', async () => {
  const r = await run_({});
  assert.deepEqual(r.ran, ['A', 'B']);
  assert.equal(r.success, true);
});

/** The browser skips everything reachable from the failed node, even a node another live parent feeds. */
test('testEveryNodeReachableFromTheFailedNodeIsSkipped', () => {
  // 1 -> 2(fails) -> 3 -> 5 ; 1 -> 4(live) -> 5 ; 3 -> 6
  const edges = [[1, 2], [2, 3], [3, 5], [1, 4], [4, 5], [3, 6]].map(([f, t]) => ({ from_node_id: f, to_node_id: t, from_port: 'output_1' }));
  const runner: any = new GraphWorkflowRunner({ workflow_runs_dir: os.tmpdir() });
  const executed = [1, 2, 4];
  runner.skipAfterFailure(2, edges, executed);
  executed.sort((a, b) => a - b);
  assert.deepEqual(executed, [1, 2, 3, 4, 5, 6]);
});

test('stopLine splits lines as PHP \\R: a form feed or vertical tab ends a line', () => {
  assert.equal(GraphWorkflowRunner.stopLine('looked\fSTOP: x'), 'STOP: x');
  assert.equal(GraphWorkflowRunner.stopLine('looked\vSTOP: x'), 'STOP: x');
  assert.equal(GraphWorkflowRunner.stopLine('STOP: x\fmore'), null);
});

test('a STOP line after a form feed stops the run', async () => {
  const r = await run_({ A: { success: true, output: 'looked around\fSTOP: index: folder not found' } });
  assert.deepEqual(r.ran, ['A']);
  assert.equal(r.success, false);
  assert.equal(r.output, 'A failed: STOP: index: folder not found');
});
