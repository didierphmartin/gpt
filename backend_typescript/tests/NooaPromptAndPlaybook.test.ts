/**
 * Port of backend/tests/Unit/NooaPromptAndPlaybookTest.php: a node's prompt reaches the model as written; a failed
 * playbook runs nothing after it.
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
