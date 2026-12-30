import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import './support/fakeDb';
import { makeRunnerHarness } from './support/runnerHarness';
import { WorkflowNodeGraph } from '../src/AgentTeam/WorkflowNodeGraph';
import { g, wf, loader } from './support/workflowNodeFixtures';

/**
 * Twin of backend/tests/Unit/GraphWorkflowRunnerWorkflowNodeTest.php. The server runner runs an expanded Workflow
 * node (spec 2026-12-12-workflow-node-design): B between entry and exit, B's nodes seeing the node's input as their
 * user prompt, failures inside B named after B.
 */

type Call = { name: string; input: string; instructions: string };

/** An inline agent node: [id, 'agent', name, config]. */
function agent(id: number, name: string, instructions = 'Do it.', extra: Record<string, any> = {}): any[] {
  return [id, 'agent', name, { agent_name: name, instructions, agent_provider: 'openai', model: 'gpt-test', tools: [], ...extra }];
}

/** B(20): Start -> b1 -> Out, b1 with instructions. */
function b(instructions = 'Do it.') {
  return wf(20, 'B', g([[1, 'start', 'Start'], agent(2, 'b1', instructions), [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
}

/**
 * Runs A with its Workflow nodes expanded; replies: agent name => (input) => text. routeTo: the target a dispatcher
 * agent routes to (route_to), or null. Returns the run result, every agent call in order and the run's events.
 */
async function runA(a: any, wfs: any[], replies: Record<string, (input: string) => string>, routeTo: string | null = null,
  prompt = 'A-PROMPT', check: { providers?: any[] | null; agentRows?: Record<number, any> } = {}): Promise<{ out: any; calls: Call[]; events: any[] }> {
  const graph = await WorkflowNodeGraph.expand(a, { id: 1, name: 'A', user_id: 7 }, loader(wfs));
  const calls: Call[] = [];
  const h = makeRunnerHarness({
    nodes: graph.nodes,
    edges: graph.edges,
    agentRunner: {
      run: async (ag: any, input: string) => {
        calls.push({ name: ag.name, input, instructions: String(ag.instructions ?? '') });
        if (ag.agentType === 'dispatcher' && routeTo !== null) {
          return { success: true, pending_client_tool_call: true, usage: { input_tokens: 1, output_tokens: 1 },
            pending_tool_calls: [{ name: 'route_to', input: { target: routeTo, notes: '' } }] };
        }
        const reply = replies[ag.name] ?? (() => 'ok');
        return { success: true, text: reply(input), usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
    agentRepository: { findById: async (id: any) => check.agentRows?.[Number(id)] ?? null },
  });
  if ('providers' in check) {
    const providers = check.providers ?? null;
    h.runner.setProviderList(async () => providers);
  }
  try {
    const out = await h.runner.run({ id: 1, name: 'A' }, 7, { prompt });
    const events: any[] = [];
    for (const f of h.runLogs()) {
      for (const line of fs.readFileSync(path.join(h.runsDir, f), 'utf8').split('\n')) {
        if (line.trim() !== '') events.push(JSON.parse(line));
      }
    }
    return { out, calls, events };
  } finally {
    h.cleanup();
  }
}

function call(calls: Call[], name: string, nth = 0): Call {
  const hits = calls.filter((c) => c.name === name);
  assert.ok(hits[nth] !== undefined, `agent ${name} call #${nth} never happened`);
  return hits[nth];
}

test('testBRunsBetweenEntryAndExitAndAContinuesWithBsAnswer', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], agent(3, 'a3'), [4, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4]]);
  const { out, calls } = await runA(a, [b()], { b1: () => 'B-ANSWER', a3: (inp) => `A3 GOT: ${inp}` });
  assert.equal(out.success, true, String(out.error ?? ''));
  assert.ok(call(calls, 'b1').input.includes('A-PROMPT'));
  assert.ok(call(calls, 'a3').input.includes('B-ANSWER'));
  assert.ok(String(out.output).startsWith('A3 GOT:'));
});

test('testBNodesSeeTheEntryInputAsUserPrompt', async () => {
  const a = g([[1, 'start', 'Start'], agent(2, 'a1'), [3, 'workflow', 'W', { workflow_id: 20 }],
    agent(4, 'a4', 'A=[user_prompt]'), [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5]]);
  const { calls } = await runA(a, [b('Q=[user_prompt]')], { a1: () => 'FROM-A1' });
  assert.ok(call(calls, 'b1').instructions.startsWith('Q=FROM-A1'));
  assert.ok(call(calls, 'a4').instructions.startsWith('A=A-PROMPT'), "B's prompt must not stick for A's nodes");
});

test('testTheSameBTwiceSeesEachEntrysInput', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W1', { workflow_id: 20 }], [3, 'workflow', 'W2', { workflow_id: 20 }],
    [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
  let n = 0;
  const { out, calls } = await runA(a, [b('Q=[user_prompt]')], { b1: () => `PASS-${++n}` });
  assert.equal(out.success, true, String(out.error ?? ''));
  assert.ok(call(calls, 'b1', 0).instructions.startsWith('Q=A-PROMPT'));
  assert.ok(call(calls, 'b1', 1).instructions.startsWith('Q=PASS-1'));
  assert.equal(out.output, 'PASS-2');
});

test('testNodeEventsCarryHostIdAndPath', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
  const { events } = await runA(a, [b()], {});
  const b1 = events.filter((e) => e.type === 'node_start' && JSON.stringify(e.path ?? null) === JSON.stringify(['W'])
    && e.node_type === 'agent');
  assert.ok(b1.length > 0, 'b1 node_start with path [W]');
  assert.equal(b1[0].host_id, 2);
});

test('testEntryAndExitEventsCarryTheirRole', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
  const { events } = await runA(a, [b()], {});
  const roles = events.filter((e) => e.node_type === 'passthrough').map((e) => [e.type, e.role ?? null]);
  assert.ok(roles.some(([t, r]) => t === 'node_start' && r === 'entry'), JSON.stringify(roles));
  assert.ok(roles.some(([t, r]) => t === 'node_complete' && r === 'exit'), JSON.stringify(roles));
});

test('testModelsOutsideTheCopilotPlanRefuseTheRunBeforeAnyNode', async () => {
  const a = g([[1, 'start', 'Start'], agent(2, 'a2'), [3, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4]]);
  const providers = [{ name: 'copilot', available: true, supported_models: ['gpt-5.2'], model: 'gpt-5.2' }];
  const { out, calls } = await runA(a, [b()], {}, null, 'A-PROMPT', { providers });
  assert.equal(out.success, false);
  assert.equal(out.error, [
    "This workflow can't run yet:",
    '- a2: model "gpt-test" from openai is not in your GitHub Copilot plan.',
    '- W › b1: model "gpt-test" from openai is not in your GitHub Copilot plan.',
  ].join('\n'));
  assert.deepEqual(calls, [], 'no node runs');
});

test('testTheRefusalListsTheNodesInGraphOrder', async () => {
  // W (id 2) expands to ids past 500 000 000: its b1 still comes before a3 (id 3), as in PHP.
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], agent(3, 'a3'), [4, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4]]);
  const providers = [{ name: 'copilot', available: true, supported_models: ['gpt-5.2'], model: 'gpt-5.2' }];
  const { out } = await runA(a, [b()], {}, null, 'A-PROMPT', { providers });
  assert.equal(out.error, [
    "This workflow can't run yet:",
    '- W › b1: model "gpt-test" from openai is not in your GitHub Copilot plan.',
    '- a3: model "gpt-test" from openai is not in your GitHub Copilot plan.',
  ].join('\n'));
});

test('testALinkedAgentIsCheckedWithItsOwnModel', async () => {
  const agentRows = { 55: { id: 55, userId: 7, name: 'Linked', agentType: 'worker', provider: 'copilot', model: 'gpt-4o',
    instructions: 'x', tools: [], settings: [] } };
  const a = g([[1, 'start', 'Start'], [2, 'agent', 'Linked', { agent_name: 'Linked', model: 'gpt-5.2' }], [3, 'output', 'Out']],
    [[1, 2], [2, 3]]);
  for (const n of a.nodes) if (Number(n.id) === 2) n.agent_id = 55;
  const providers = [{ name: 'copilot', available: true, supported_models: ['gpt-5.2'], model: 'gpt-5.2' }];
  const { out } = await runA(a, [], {}, null, 'A-PROMPT', { providers, agentRows });
  assert.equal(out.error ?? null, "This workflow can't run yet:\n- Linked: model \"gpt-4o\" from copilot is not in your GitHub Copilot plan.");
});

test('testAListThatCannotBeReadRunsAsBefore', async () => {
  const a = g([[1, 'start', 'Start'], agent(2, 'a2'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
  const { out } = await runA(a, [], { a2: () => 'fine' }, null, 'P', { providers: null });
  assert.equal(out.success, true, String(out.error ?? ''));
  assert.equal(out.output, 'fine');
});

test('testAFailedBNodeNamesTheWorkflow', async () => {
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], agent(3, 'a3'), [4, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4]]);
  const { out, calls } = await runA(a, [b()], { b1: () => 'Looked.\nSTOP: no data' });
  assert.equal(out.success, false);
  assert.equal(out.output, 'Workflow "B" failed at "b1": STOP: no data');
  assert.deepEqual(calls.filter((c) => c.name === 'a3'), [], "A's next node never runs");
});

test('testADispatcherInBThatSkipsTheOutputFailsTheRun', async () => {
  // B: Start -> d (dispatcher) -> {b_out -> Out, b_side (leaf)}; d routes to b_side.
  const bw = wf(20, 'B', g([[1, 'start', 'Start'],
    agent(2, 'd', 'Route it.', { agent_type: 'dispatcher', settings: { routing_mode: 'llm' } }),
    agent(3, 'b_out'), agent(4, 'b_side'), [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5]], 20));
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], agent(3, 'a3'), [4, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4]]);
  const { out, calls } = await runA(a, [bw], {}, 'b_side');
  assert.equal(out.success, false);
  assert.equal(out.output, 'Workflow "B" ended at "b_side" without reaching its Output');
  assert.deepEqual(calls.filter((c) => c.name === 'a3'), []);
});

/** Review fix: an A dispatcher sees the Workflow node by its name and can choose it. */
test('testADispatcherInACanChooseTheWorkflowNode', async () => {
  const a = g([[1, 'start', 'Start'],
    agent(2, 'd', 'Route it.', { agent_type: 'dispatcher', settings: { routing_mode: 'llm' } }),
    agent(3, 'x'), [4, 'workflow', 'W', { workflow_id: 20 }], [5, 'output', 'Out']],
  [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]]);
  const { out, calls } = await runA(a, [b()], { b1: () => 'B-ANSWER' }, 'W');
  assert.equal(out.success, true, String(out.error ?? ''));
  assert.ok(call(calls, 'd').instructions.includes('W'), 'W is on the menu');
  assert.deepEqual(calls.filter((c) => c.name === 'x'), []);
  assert.equal(out.output, 'B-ANSWER');
});

/** Review fix: a Workflow node beside two agents right after Start runs (it used to be dropped, the Output waited forever). */
test('testAWorkflowNodeBesideParallelAgentsAfterStartRuns', { timeout: 20_000 }, async () => {
  const a = g([[1, 'start', 'Start'], agent(2, 'p1'), agent(3, 'p2'), [4, 'workflow', 'W', { workflow_id: 20 }],
    [5, 'output', 'Out']], [[1, 2], [1, 3], [1, 4], [2, 5], [3, 5], [4, 5]]);
  const { out } = await runA(a, [b()], { b1: () => 'B-ANSWER' });
  assert.equal(out.success, true, String(out.error ?? ''));
  assert.ok(String(out.output).includes('B-ANSWER'));
});

/** Review fix: [user_prompt] inside B is what W received, without B's Start documents. */
test('testBStartDocumentsDoNotEnterUserPrompt', async () => {
  const bw = wf(20, 'B', g([[1, 'start', 'Start', { documents: [{ storage: 'local', id: 'd1', name: 'guide.md' }] }],
    agent(2, 'b1', 'Q=[user_prompt]'), [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
  const a = g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
  const { calls } = await runA(a, [bw], {});
  const c = call(calls, 'b1');
  assert.ok(c.instructions.startsWith('Q=A-PROMPT'));
  assert.ok(!c.instructions.includes('guide.md'));
  assert.ok(c.input.includes('guide.md'), "the documents still reach B's first node");
});

/** Review fix: a nested workflow falls back to its enclosing workflow's input, not A's prompt. */
test('testANestedEntryFallsBackToTheEnclosingInput', async () => {
  const c = wf(30, 'C', g([[1, 'start', 'Start'], agent(2, 'c1', 'Q=[user_prompt]'), [3, 'output', 'Out']], [[1, 2], [2, 3]], 30));
  const bw = wf(20, 'B', g([[1, 'start', 'Start'], agent(2, 'b0'), [3, 'workflow', 'V', { workflow_id: 30 }], [4, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4]], 20));
  const a = g([[1, 'start', 'Start'], agent(2, 'a1'), [3, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4]]);
  const { calls } = await runA(a, [bw, c], { a1: () => 'FROM-A1', b0: () => '' });
  assert.ok(call(calls, 'c1').instructions.startsWith('Q=FROM-A1'));
});

/** Review coverage: B's first nodes run in parallel; each sees W's input, and A's later node sees A's prompt again. */
test('testParallelNodesInBSeeTheEntryInputAndAGetsItsPromptBack', async () => {
  const bw = wf(20, 'B', g([[1, 'start', 'Start'], agent(2, 'b1', 'Q=[user_prompt]'), agent(3, 'b2', 'Q=[user_prompt]'),
    [4, 'output', 'Out']], [[1, 2], [1, 3], [2, 4], [3, 4]], 20));
  const a = g([[1, 'start', 'Start'], agent(2, 'a1'), [3, 'workflow', 'W', { workflow_id: 20 }],
    agent(4, 'a4', 'A=[user_prompt]'), [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5]]);
  const { out, calls } = await runA(a, [bw], { a1: () => 'FROM-A1' });
  assert.equal(out.success, true, String(out.error ?? ''));
  assert.ok(call(calls, 'b1').instructions.includes('Q=FROM-A1'));
  assert.ok(call(calls, 'b2').instructions.includes('Q=FROM-A1'));
  assert.ok(call(calls, 'a4').instructions.startsWith('A=A-PROMPT'));
});

test('the entry passes on its lone sender\u2019s data and files', () => {
  // Spec "The node passes on" / entry: what the Workflow node received, data and files too, not only its text.
  const { runner } = makeRunnerHarness({ nodes: [], edges: [] }) as any;
  const entry = { id: 500000001, node_type: 'passthrough', config: { role: 'entry', name: 'W' } };
  const files = [{ name: 'a.pdf', ref: 'node-output:/r/a.pdf', type: 'application/pdf' }];
  runner.graphNodes = { 5: { id: 5, node_type: 'code', config: { name: 'Pick' } }, 500000001: entry };
  runner.nodeOutputs = { 5: { output: 'picked', agent_name: 'Pick', envelope: { text: 'picked', data: { k: 1 }, files } } };
  const out = runner.executePassthroughNode(entry, [{ from_node_id: 5, to_node_id: 500000001 }], 'A-PROMPT');
  assert.equal(out.output, 'picked');
  assert.deepEqual(out.envelope, { text: 'picked', data: { k: 1 }, files });
});

