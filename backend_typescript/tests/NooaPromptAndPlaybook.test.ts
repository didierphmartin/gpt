/**
 * Port of backend/tests/Unit/NooaPromptAndPlaybookTest.php: a node's prompt reaches the model as written; a failed
 * playbook runs nothing after it; several Outputs.
 */
import './support/fakeDb';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { FIXTURES, fileMap } from './support/phpCompiler';
import { NOOAGenerator } from '../src/AgentTeam/NOOAGenerator';

const CHECKS = path.join(FIXTURES, '../../../../backend/tests/fixtures/compiler/nooa_checks.py');
const PY_SKIP = spawnSync('python3', ['--version']).status === 0 ? undefined : 'python3 not on PATH';
const PROMPT = '  Reply as {"a": 1}.\n    Indented {1+1}, {{x}}, a lone { and\n    a lone } \\ """q"""\n\ttab\n';

function agent(name: string, prompt: string): any {
  return { name, systemPrompt: prompt, provider: 'claude', model: 'm', temperature: null, max_tokens: null,
    tools: [], skill_content: '', skills: [], documents: [] };
}

/** start -> A -> output. */
function promptAnalyzed(prompt: string): any {
  return {
    workflow: { id: 7, name: 'Prompts' },
    byId: { '1': { id: '1', type: 'start', config: [] }, '2': { id: '2', type: 'agent', config: [] },
      '3': { id: '3', type: 'output', config: [] } },
    layers: [['1'], ['2'], ['3']], parents: { '2': ['1'], '3': ['2'] }, startNodeId: '1',
    agents: { '2': agent('A', prompt) },
    usedCatalog: [], usedServers: [], startPrompt: 'go', startDocuments: [],
    outputStorageEnabled: false, outputFolder: null,
  };
}

/** start -> PB (only "done" wired) -> B -> output. */
function playbookAnalyzed(): any {
  const a = promptAnalyzed('p');
  a.byId = { '1': { id: '1', type: 'start', config: [] },
    '2': { id: '2', type: 'playbook', config: { exits: ['done', 'failed'] } },
    '3': { id: '3', type: 'agent', config: [] }, '4': { id: '4', type: 'output', config: [] } };
  a.layers = [['1'], ['2'], ['3'], ['4']];
  a.order = ['1', '2', '3', '4'];
  a.edges = [{ from: '1', to: '2' }, { from: '2', to: '3' }, { from: '3', to: '4' }];
  a.parents = { '2': ['1'], '3': ['2'], '4': ['3'] };
  a.agents = { '3': agent('B', 'B') };
  a.playbooks = { '2': { display: 'PB', title: 'PB', instructions: 'do', actions: [], approvers: [], policy: [],
    writes_enabled: false, provider: 'claude', model: 'm', temperature: 0.7, max_tokens: 100, thinking: null } };
  return a;
}

function check(mode: string, code: string, ...args: string[]): any {
  const dir = mkdtempSync(path.join(tmpdir(), 'nooa_chk_'));
  const file = path.join(dir, 'program.py');
  writeFileSync(file, code);
  const r = spawnSync('python3', [CHECKS, mode, file, ...args], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n').pop() as string);
}

test('testPromptReachesTheModelAsWritten', { skip: PY_SKIP }, () => {
  for (const prompt of [PROMPT, 'only a closing } brace', '  plain\n    indented\n']) {
    assert.deepEqual(check('prompts', NOOAGenerator.emitNooa(promptAnalyzed(prompt))), { A: prompt });
  }
});

test('testFailedPlaybookRunsNothingAfterIt', { skip: PY_SKIP }, () => {
  const code = NOOAGenerator.emitNooa(playbookAnalyzed());
  for (const status of ['failed', 'running']) {
    const res = check('run', code, status);
    assert.deepEqual(res.ran, ['2']);
    assert.deepEqual(res.exits, { '2': 'failed' });
    assert.ok(res.answer.startsWith("Playbook 'PB' failed, so the nodes after it did not run."));
  }
  const res = check('run', code, 'resolved');
  assert.deepEqual(res.ran, ['2', '3']);
  assert.equal(res.answer, 'answer of 3');
});

test('testFailedPlaybookRunsNothingAfterItInA2A', { skip: PY_SKIP }, async () => {
  const pkg: any = await NOOAGenerator.a2aPackage({ ...playbookAnalyzed(), mlflowTracing: false }, [], '/nonexistent');
  const orchestrator = fileMap(pkg)['orchestrator.py'];
  const res = check('run', orchestrator, 'failed');
  assert.deepEqual(res.ran, ['2']);
  assert.ok(res.answer.startsWith("Playbook 'PB' failed"));
  assert.deepEqual(check('run', orchestrator, 'resolved').ran, ['2', '3']);
});

/**
 * start -> A (3) -> Output 10, start -> B (4) -> Output 9; with dispatch, a dispatcher (2) picks A or B.
 * The Output first by number (9) is not the first as text.
 */
function twoOutputs(dispatch: boolean): any {
  const a = promptAnalyzed('p');
  const node = (id: string, type: string, config: any = []) => ({ id, type, config });
  a.byId = { '1': node('1', 'start'), '3': node('3', 'agent'), '4': node('4', 'agent'),
    '10': node('10', 'output'), '9': node('9', 'output') };
  a.agents = { '3': agent('A', 'A'), '4': agent('B', 'B') };
  let from = '1';
  a.edges = [];
  a.parents = { '10': ['3'], '9': ['4'] };
  if (dispatch) {
    a.byId['2'] = node('2', 'agent', { agent_type: 'dispatcher' });
    a.agents['2'] = agent('D', 'D');
    a.parents['2'] = ['1'];
    a.edges.push({ from: '1', to: '2' });
    from = '2';
  }
  for (const [f, t] of [[from, '3'], [from, '4'], ['3', '10'], ['4', '9']]) a.edges.push({ from: f, to: t });
  a.parents['3'] = [from];
  a.parents['4'] = [from];
  a.layers = dispatch ? [['1'], ['2'], ['3', '4'], ['10', '9']] : [['1'], ['3', '4'], ['10', '9']];
  a.order = a.layers.flat();
  return a;
}

/** The single file and the A2A orchestrator of an analysis. */
async function programs(an: any): Promise<Array<[string, string]>> {
  const single = NOOAGenerator.emitNooa(an);
  const pkg: any = await NOOAGenerator.a2aPackage({ ...an, mlflowTracing: false }, [], '/nonexistent');
  return [['single', single], ['a2a', fileMap(pkg)['orchestrator.py']]];
}

const answer = (code: string, options: any): string => check('run', code, 'resolved', JSON.stringify(options)).answer;

test('testTwoOutputsBothReached', { skip: PY_SKIP }, async () => {
  for (const [layout, code] of await programs(twoOutputs(false))) {
    assert.equal(answer(code, {}), 'answer of 4', layout);
    assert.equal(answer(code, { texts: { '4': '' } }), 'answer of 3', layout);
    assert.equal(answer(code, { texts: { '3': '', '4': '' } }), '', layout);
  }
});

test('testTwoOutputsOnAlternativeBranches', { skip: PY_SKIP }, async () => {
  for (const [layout, code] of await programs(twoOutputs(true))) {
    assert.equal(answer(code, { route: '3' }), 'answer of 3', layout);
    assert.equal(answer(code, { route: '4' }), 'answer of 4', layout);
    assert.equal(answer(code, { route: '3', texts: { '3': '' } }), '', layout);
    assert.equal(answer(code, {}), 'Error: not routed', layout);
  }
});

/** start -> PB (2) -> Output pb, start -> B (3) -> Output b; with join, B and PB both feed Output pb only. */
function playbookAndAgent(pb: string, b: string, join = false): any {
  const a = playbookAnalyzed();
  a.byId = { '1': a.byId['1'], '2': a.byId['2'], '3': a.byId['3'], [pb]: { id: pb, type: 'output', config: [] } };
  a.parents = { '2': ['1'], '3': ['1'], [pb]: join ? ['2', '3'] : ['2'] };
  if (!join) {
    a.byId[b] = { id: b, type: 'output', config: [] };
    a.parents[b] = ['3'];
  }
  a.edges = [{ from: '1', to: '2' }, { from: '1', to: '3' }];
  const outs = join ? [pb] : [pb, b];
  for (const to of outs) for (const from of a.parents[to]) a.edges.push({ from, to });
  a.layers = [['1'], ['2', '3'], outs];
  a.order = a.layers.flat();
  return a;
}

test('testAnOutputCutOffByAFailureAnswersWithIt', { skip: PY_SKIP }, async () => {
  const failure = "Playbook 'PB' failed, so the nodes after it did not run.";
  const cases: Array<[string, any, boolean]> = [['cut off first', playbookAndAgent('9', '10'), true],
    ['cut off second', playbookAndAgent('10', '9'), false], ['join', playbookAndAgent('9', '10', true), true]];
  for (const [name, an, fails] of cases) {
    for (const [layout, code] of await programs(an)) {
      const got = check('run', code, 'failed').answer;
      if (fails) assert.ok(got.startsWith(failure), `${name} ${layout}`);
      else assert.equal(got, 'answer of 3', `${name} ${layout}`);
    }
  }
  for (const [layout, code] of await programs(playbookAndAgent('10', '9'))) {
    const res = check('run', code, 'failed', JSON.stringify({ texts: { '3': '' } }));
    assert.ok(res.answer.startsWith(failure), layout);
  }
});
