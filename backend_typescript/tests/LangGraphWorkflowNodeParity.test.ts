/**
 * A workflow with Workflow nodes compiles to PHP's bytes in LangGraph: the expanded graph (WorkflowNodeGraph) of an A
 * that uses B twice -- B with a dispatcher, a nested C, a code node and Start documents -- written as a compiler
 * fixture and compiled by both, as CompilerParity.test.ts compiles the committed ones. Skipped without a PHP binary.
 */
import './support/fakeDb';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FIXTURES, fileMap, maskStamps, phpCompile, phpSkipReason } from './support/phpCompiler';
import { fixtureGenerator } from './support/compilerFixture';
import { WorkflowNodeGraph } from '../src/AgentTeam/WorkflowNodeGraph';

const graph = (nodes: any[], edges: number[][], wf: number) => ({
  nodes: nodes.map(([id, type, name, extra]) => ({
    id, workflow_id: wf, node_type: type, agent_id: null, config: { type, name, ...(extra ?? {}) }, pos_x: 0, pos_y: 0, drawflow_node_id: String(id),
  })),
  edges: edges.map(([a, b], i) => ({ id: 100 + i, workflow_id: wf, from_node_id: a, to_node_id: b, from_port: 'output_1', to_port: 'input_1', condition_expr: null })),
});
const agent = (id: number, name: string, extra: any = {}) => [id, 'agent', name,
  { agent_name: name, instructions: `You are ${name}. [user_prompt]`, agent_provider: 'openai', model: 'gpt-test', tools: [], ...extra }];

async function fixture(orchestration: string, code: boolean): Promise<any> {
  const c = graph([[1, 'start', 'Start'], agent(2, 'Writer'), [3, 'output', 'Out']], [[1, 2], [2, 3]], 30);
  const nodes: any[] = [[1, 'start', 'Start', { documents: [{ name: 'guide.md', path: '/tmp/guide "ü".md', note: null }] }],
    agent(2, 'Triage', { agent_type: 'dispatcher', settings: { routing_mode: 'llm' } }), agent(3, 'Writer'),
    [4, 'workflow', 'V', { workflow_id: 30 }], [5, 'output', 'Out']];
  let edges = [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]];
  if (code) {
    nodes.push([6, 'code', 'Calc', { code: "def run(input, call_tool):\n    return {'route': 'next', 'output': input}\n", exits: ['next'], tools: [] }]);
    edges = [[1, 2], [2, 3], [2, 4], [3, 6], [6, 5], [4, 5]];
  }
  const b = graph(nodes, edges, 20);
  const a = graph([[1, 'start', 'Start'], agent(2, 'Writer'), [3, 'workflow', 'Use B', { workflow_id: 20 }],
    [4, 'workflow', 'Again', { workflow_id: 20 }], [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5]], 1);
  const workflows: any = {
    20: { id: 20, name: 'B', user_id: 3, orchestration: 'workflow', graph: b },
    30: { id: 30, name: 'C', user_id: 3, orchestration: 'workflow', graph: c },
  };
  const expanded = await WorkflowNodeGraph.expand(a, { id: 1, name: 'A', user_id: 3 }, async (id: number) => workflows[id] ?? null);
  return { workflow: { id: 1, name: 'A', user_id: '3', orchestration }, graph: expanded };
}

/** PHP and TypeScript both write README.md; its "What this workflow does" section is PHP-only so far (an older gap). */
const comparable = (p: string, text: string) => maskStamps(p.endsWith('README.md') ? text.replace(/(## What this workflow does\n[\s\S]*?)?## This folder\n\n/, '') : text);

const skip = phpSkipReason();
for (const [label, orchestration, code] of [['agents', 'workflow', false], ['code node', 'workflow', true], ['swarm refusal', 'swarm', false]] as const) {
  for (const mode of ['single', 'modular', 'a2a']) {
    test(`Workflow node compile parity: ${label}, ${mode}`, { skip: skip || false }, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfnode-'));
      const file = path.join(dir, 'nested.json');
      const options = { a2a: mode === 'a2a', modular: mode === 'modular' };
      fs.writeFileSync(file, JSON.stringify({ ...(await fixture(orchestration, code)), options }));
      const name = path.relative(FIXTURES, file);
      const php = phpCompile(name);
      const { gen, fx, cleanup } = fixtureGenerator(name);
      let ts: any;
      let tsError: string | null = null;
      try {
        ts = await gen.generate(Number(fx.workflow.id), '3', options);
      } catch (e: any) {
        tsError = e?.message ?? String(e);
      } finally {
        cleanup();
        fs.rmSync(dir, { recursive: true });
      }
      if (!php.ok) {
        assert.equal(tsError, php.error, 'both refuse with the same message');
        if (orchestration === 'swarm') assert.match(php.error!, /a Workflow node is not supported by the swarm packaging/);
        else assert.ok(code && mode === 'a2a', `unexpected refusal: ${php.error}`);
        return;
      }
      assert.equal(tsError, null, `TypeScript threw: ${tsError}`);
      const want = fileMap(php.result);
      const got = fileMap(ts);
      assert.deepEqual(Object.keys(got), Object.keys(want), 'same files, same order');
      for (const p of Object.keys(want)) assert.equal(comparable(p, got[p]), comparable(p, want[p]), `${p} differs from PHP`);
      assert.ok(Object.values(got).some((t) => String(t).includes('NestedWorkflowGraph(steps=WORKFLOW_STEPS, ')));
    });
  }
}
