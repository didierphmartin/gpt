import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeRunnerHarness, Harness } from './support/runnerHarness';
import { config } from '../src/config/env';

/**
 * Twin of backend/tests/Unit/AgentTeam/CopilotNodeCostTest.php (review I2). A node run through GitHub Copilot is
 * paid by the Copilot plan: its cost is null (never the named provider's price, never "$0.00") with billing
 * 'copilot_plan' in node_complete and the trace, whose provider is 'copilot'. With provider keys the same node is
 * priced as before, with no billing key. The node names 'claude', and claude has a price. TS reads the choice once
 * per run (CopilotAccess.isRouted at run start).
 */

const USER = 3;
const saved = { dev: config.copilot_dev_shared_signin, edition: config.edition };
let h: Harness | null = null;

beforeEach(() => {
  (config as any).copilot_dev_shared_signin = true;   // Copilot offered: the choice is read
  (config as any).edition = '';
});

afterEach(() => {
  (config as any).copilot_dev_shared_signin = saved.dev;
  (config as any).edition = saved.edition;
  h?.cleanup();
  h = null;
});

/** Start(1) -> Writer(2, names claude) -> Output(3); chosen: whether the run's user chose Copilot. */
async function runSequential(chosen: boolean): Promise<{ complete: any; traces: any[]; choiceReads: number }> {
  let choiceReads = 0;
  h = makeRunnerHarness({
    nodes: [
      { id: 1, node_type: 'start', config: {} },
      { id: 2, node_type: 'agent', config: { agent_name: 'Writer', instructions: 'write', agent_provider: 'claude', provider: 'claude', model: 'claude-sonnet-5.5' } },
      { id: 3, node_type: 'output', config: {} },
    ],
    edges: [
      { from_node_id: 1, to_node_id: 2, from_port: 'output_1' },
      { from_node_id: 2, to_node_id: 3, from_port: 'output_1' },
    ],
    agentRunner: { run: async () => ({ success: true, output: 'done', usage: { input_tokens: 1000, output_tokens: 1000 } }) },
    extra: (sql, p) => {
      if (sql.includes('user_api_keys') && p.includes('copilot')) {
        choiceReads++;
        return chosen ? [{ one: 1 }] : [];
      }
      if (sql.includes('price_input_per_1m')) return p.includes('claude') ? [{ price_input_per_1m: 3, price_output_per_1m: 15 }] : [];
      return [];
    },
  });
  const events: any[] = [];
  h.runner.streamContext = { emit: (e: any) => events.push(e), isCancelled: () => false, setCurrentNode() {} };
  const traces: any[] = [];
  h.runner.traceStore = { insert: async (t: any) => (traces.push(t), 1) };
  await h.runner.run({ id: 44, name: 'Cost' }, USER, { prompt: 'go' });
  const complete = events.find((e) => e.type === 'node_complete' && Number(e.node_id) === 2);
  return { complete, traces, choiceReads };
}

/** One parallel node finalized (finalizeParallelNode): its node_complete, node_log and trace. */
async function finalizeParallel(chosen: boolean): Promise<{ complete: any; logs: any[]; traces: any[] }> {
  h = makeRunnerHarness({
    nodes: [], edges: [],
    extra: (sql, p) => {
      if (sql.includes('price_input_per_1m')) return p.includes('claude') ? [{ price_input_per_1m: 3, price_output_per_1m: 15 }] : [];
      return [];
    },
  });
  const runner = h.runner;
  runner.copilot = chosen;   // what run() reads at its start
  const events: any[] = [];
  runner.streamContext = { emit: (e: any) => events.push(e), isCancelled: () => false, setCurrentNode() {} };
  const traces: any[] = [];
  runner.traceStore = { insert: async (t: any) => (traces.push(t), 1) };
  runner.parallelEmitted = {};
  runner.skillResultByNode = {};
  const state = {
    agent: { id: 9, name: 'Writer', provider: 'claude', model: 'claude-sonnet-5.5' },
    node: { id: 2, node_type: 'agent', config: {} }, success: true, output: 'done',
    usage: { input_tokens: 1000, output_tokens: 1000 },
  };
  await runner.finalizeParallelNode(2, state, {});
  return { complete: events.find((e) => e.type === 'node_complete'), logs: events.filter((e) => e.type === 'node_log'), traces };
}

test('a sequential node under Copilot has no price', async () => {
  const { complete, traces, choiceReads } = await runSequential(true);
  assert.equal(complete.cost_usd, null);
  assert.equal(complete.billing, 'copilot_plan');
  assert.equal(traces.length, 1);
  assert.equal(traces[0].cost_usd, null);
  assert.equal(traces[0].provider, 'copilot');
  assert.equal(traces[0].billing, 'copilot_plan');
  assert.ok(choiceReads >= 1);
});

test('a sequential node with keys is priced as before', async () => {
  const { complete, traces } = await runSequential(false);
  assert.ok(Math.abs(complete.cost_usd - 0.018) < 1e-9);
  assert.equal('billing' in complete, false);
  assert.equal(traces[0].provider, 'claude');
  assert.equal('billing' in traces[0], false);
});

test('a parallel node under Copilot has no price', async () => {
  const { complete, logs, traces } = await finalizeParallel(true);
  assert.equal(complete.cost_usd, null);
  assert.equal(complete.billing, 'copilot_plan');
  assert.equal(logs[logs.length - 1].message, 'completed (2000 tok, Copilot plan)');
  assert.equal(traces[0].cost_usd, null);
  assert.equal(traces[0].provider, 'copilot');
});

test('a parallel node with keys is priced as before', async () => {
  const { complete, logs, traces } = await finalizeParallel(false);
  assert.ok(Math.abs(complete.cost_usd - 0.018) < 1e-9);
  assert.equal('billing' in complete, false);
  assert.equal(logs[logs.length - 1].message, 'completed (2000 tok, $0.0180)');
  assert.equal(traces[0].provider, 'claude');
});
