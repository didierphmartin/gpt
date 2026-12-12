/**
 * Port of backend/tests/Unit/CompiledLoopRefusalTest.php: targets that cannot run loops yet name the loop and
 * say what to do; LangGraph's single file and modular forms compile it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './support/fakeDb';   // the env the analyzer's database module reads
import { GraphAnalyzer as A } from '../src/AgentTeam/compiler/GraphAnalyzer';
import { CompiledA2AEmit } from '../src/AgentTeam/compiler/CompiledA2AEmit';
import { fixtureGenerator } from './support/compilerFixture';

function analyzed(): any {
  const types: Record<string, string> = { 1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent', 6: 'output' };
  const names: Record<string, string> = { 3: 'Gate', 4: 'Worker' };
  const nodes = Object.entries(types).map(([id, t]) => ({ id, node_type: t, ...(id in names ? { config: { name: names[id] } } : {}) }));
  const e = (from: number, to: number, port = 1) => ({ from: String(from), to: String(to), from_port: 'output_' + port });
  return A.analyzeGraph({ nodes, edges: [e(1, 2), e(2, 3), e(2, 4), e(3, 4, 1), e(4, 3), e(3, 5, 2), e(5, 6)] });
}

const loopMessage = (target: string): string =>
  'This workflow has a loop ("Gate" → "Worker" → back to "Gate"). ' + target
  + ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.';

for (const target of ['Google ADK', 'Microsoft Agent Framework', 'NVIDIA OO Agents', 'A2A', 'LangGraph swarm']) {
  test(`refuses with the loop named: ${target}`, () => {
    assert.throws(() => A.refuseLoops(analyzed(), target), (e: Error) => e.message === loopMessage(target));
  });
}

test('A2A emit refuses', () => {
  assert.throws(() => CompiledA2AEmit.refuse(analyzed()), /A2A programs cannot run loops yet/);
});

test('no loop, no refusal', () => {
  A.refuseLoops({ loops: [], byId: {} }, 'Google ADK');
});

// ---- through the real generator entry points (the loop_agents fixture, in-memory sqlite) ----

const ENTRY_POINTS: Record<string, [string, string, any, string, string]> = {
  ADK: ['adk', 'generate', null, 'Google ADK', 'workflow'],
  MAF: ['maf', 'generate', null, 'Microsoft Agent Framework', 'workflow'],
  NOOA: ['nooa', 'generate', null, 'NVIDIA OO Agents', 'workflow'],
  'ADK A2A': ['adk', 'generateA2A', null, 'A2A', 'workflow'],
  'MAF A2A': ['maf', 'generateA2A', null, 'A2A', 'workflow'],
  'NOOA A2A': ['nooa', 'generateA2A', null, 'A2A', 'workflow'],
  'LangGraph A2A': ['langgraph', 'generate', { a2a: true }, 'A2A', 'workflow'],
  'LangGraph swarm': ['langgraph', 'generate', { modular: true }, 'LangGraph swarm', 'swarm'],
};

for (const [name, [target, method, options, expected, orchestration]] of Object.entries(ENTRY_POINTS)) {
  test(`generator entry point refuses: ${name}`, async () => {
    const { gen, fx, cleanup } = fixtureGenerator('loop_agents', target as any);
    try {
      // the repository stub serves the fixture's workflow row; make it the orchestration under test
      const repo = gen.workflowRepo;
      const findById = repo.findById.bind(repo);
      repo.findById = async (id: number) => {
        const w: any = await findById(id);
        if (w && typeof w.getOrchestration === 'function') w.getOrchestration = () => orchestration;
        else if (w) w.orchestration = orchestration;
        return w;
      };
      const wid = Number(fx.workflow.id);
      const args: any[] = [wid, '3'];
      if (options !== null) args.push(options);
      await assert.rejects(() => gen[method](...args), (e: Error) => e.message === loopMessage(expected));
    } finally {
      cleanup();
    }
  });
}

for (const [label, options] of [['single file', {}], ['modular', { modular: true }]] as Array<[string, any]>) {
  test(`LangGraph ${label} compiles the loop`, async () => {
    const { gen, fx, cleanup } = fixtureGenerator('loop_agents');
    try {
      const res: any = await gen.generate(Number(fx.workflow.id), '3', options);
      const files: Record<string, string> = res.files ? Object.fromEntries(res.files.map((f: any) => [f.path, f.code])) : { 'workflow.py': res.code };
      assert.ok('workflow.py' in files);
      assert.match(files['workflow.py'], /^FLOW_PLAN = \{/m);
      assert.match(files['workflow.py'], /"closing": \[\s*"4>3"\s*\]/);
      assert.ok(files['workflow.py'].includes('\n  LOOP: Gate → Worker → back (max 5 passes)\n\nDATA FLOW'));
    } finally {
      cleanup();
    }
  });
}
