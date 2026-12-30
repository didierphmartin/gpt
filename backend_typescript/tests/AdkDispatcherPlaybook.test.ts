/**
 * Port of backend/tests/Unit/AdkDispatcherPlaybookTest.php: dispatchers and playbook exits on ADK. Each compiled
 * script runs on google-adk with a fake model (the runner venv, backend/tests/fixtures/adk_fake_llm_run.py) and is
 * compared with PHP's ADKGenerator::emitAdk() of the same analysis.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import * as path from 'node:path';
import { ADKGenerator } from '../src/AgentTeam/ADKGenerator';
import { CodeNodeEmit } from '../src/AgentTeam/CodeNodeEmit';
import { PlaybookEmit } from '../src/AgentTeam/compiler/PlaybookEmit';
import { oarr } from '../src/AgentTeam/compiler/php';
import { asPhpArg } from './support/phpCmp';
import { maskStamps, phpCall, phpSkipReason } from './support/phpCompiler';
import { agentRecord, analyzedOf, assertSameAsPhp } from './support/adkAnalyses';

const DRIVER = path.resolve(__dirname, '../../backend/tests/fixtures/adk_fake_llm_run.py');
const PY = path.join(homedir(), 'Documents/synergyAI/python/.venv/bin/python');
const RUN_SKIP = existsSync(PY) && spawnSync(PY, ['-c', 'import google.adk']).status === 0 ? undefined : 'no runner venv with google-adk';

/** nodes: [id, 'start' | 'output' | 'agent' | 'dispatcher' | 'playbook' | 'playbook-exits']; edges [from, to, port]. */
function analyzed(nodes: Array<[string, string]>, edges: number[][]): any {
  const graph: any = { nodes: [], edges: [] };
  for (const [id, kind] of nodes) {
    const cfg: any = kind === 'start' ? { type: 'start', prompt: 'GO' }
      : kind === 'output' ? { type: 'output' }
        : kind === 'agent' ? { type: 'agent', agent_name: `Agent${id}` }
          : kind === 'dispatcher' ? { type: 'agent', agent_name: `Disp${id}`, agent_type: 'dispatcher' }
            : {
              type: 'playbook', name: `PB${id}`, playbook: 'Title: Reset\nInstructions: Say hello.\n', provider: 'claude', model: 'm',
              ...(kind === 'playbook-exits' ? { exits: ['done', 'failed'] } : {}),
            };
    graph.nodes.push({ id, type: cfg.type, config: cfg });
  }
  for (const e of edges) graph.edges.push({ from: String(e[0]), to: String(e[1]), from_port: `output_${e[2] ?? 1}` });
  const a = analyzedOf(graph, {
    workflow: { id: 9, name: 'disp' }, generated_at: '2026-01-01 00:00:00 UTC',
    usedCatalog: [], usedServers: [], startPrompt: 'GO', startDocuments: [], agents: [], playbooks: [],
  });
  const agents = oarr(), playbooks = oarr(), exits = oarr();
  const g = asPhpArg(graph);
  for (const [i, n] of graph.nodes.entries()) {
    if (n.type === 'agent') {
      agents[n.id] = agentRecord(n.config.agent_name, `You are ${n.config.agent_name}`, 'claude', 'm');
    } else if (n.type === 'playbook') {
      playbooks[n.id] = PlaybookEmit.nodeData(asPhpArg(n), [], [], '3');
      if (n.config.exits) exits[n.id] = CodeNodeEmit.exitTargets(n.id, n.config.exits, g.edges);
    }
    void i;
  }
  a['agents'] = agents;
  a['playbooks'] = playbooks;
  if (Object.keys(exits).length > 0) a['playbookExits'] = exits;
  return a;
}

/** Runs the compiled program: replies by node id, playbooks "resolved" | "failed". */
function run(a: any, replies: Record<string, string> = {}, playbooks = 'resolved'): any {
  const dir = mkdtempSync(path.join(tmpdir(), 'adkdp_'));
  writeFileSync(path.join(dir, 'main.py'), ADKGenerator.emitAdk(a));
  return runFile(dir, 'main.py', replies, playbooks);
}

function runFile(dir: string, script: string, replies: Record<string, string>, playbooks: string): any {
  const r = spawnSync(PY, [DRIVER, script, JSON.stringify({ replies, playbooks })], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return JSON.parse(r.stdout.split('\n').filter((l) => l.startsWith('RESULT ')).pop()!.slice(7));
}

async function runA2A(a: any, replies: Record<string, string> = {}): Promise<string> {
  const pkg = await ADKGenerator.a2aPackage(a);
  const dir = mkdtempSync(path.join(tmpdir(), 'adkdpa_'));
  for (const f of Object.values<any>(pkg.files)) {
    mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
    writeFileSync(path.join(dir, f.path), f.code);
  }
  return runFile(dir, 'orchestrator.py', replies, 'resolved').final;
}

const called = (r: any): string[] => r.calls.map((c: any) => String(c.node));
const callOf = (r: any, node: string): any => r.calls.find((c: any) => String(c.node) === node);

const plain = () => analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'agent'], ['4', 'agent'], ['9', 'output']],
  [[1, 2], [2, 3], [2, 4], [3, 9], [4, 9]]);
const nested = () => analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'dispatcher'], ['4', 'agent'], ['5', 'agent'], ['6', 'agent'], ['9', 'output']],
  [[1, 2], [2, 3], [2, 4], [3, 5], [3, 6], [4, 9], [5, 9], [6, 9]]);
const shared = () => analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'dispatcher'], ['4', 'agent'], ['5', 'agent'], ['6', 'agent'], ['9', 'output']],
  [[1, 2], [1, 3], [2, 4], [2, 5], [3, 5], [3, 6], [4, 9], [5, 9], [6, 9]]);
const onlyPlaybooks = () => analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'playbook'], ['4', 'playbook']], [[1, 2], [2, 3], [2, 4]]);
const mixed = () => analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'agent'], ['4', 'playbook'], ['9', 'output']],
  [[1, 2], [2, 3], [2, 4], [3, 9], [4, 9]]);
const pbDone = () => analyzed([['1', 'start'], ['3', 'playbook-exits'], ['4', 'agent'], ['9', 'output']], [[1, 3], [3, 4, 1], [4, 9]]);
const pbOutput = () => analyzed([['1', 'start'], ['3', 'playbook-exits'], ['9', 'output']], [[1, 3], [3, 9, 1]]);

const alternativeOutputs = () => analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'agent'], ['4', 'agent'], ['8', 'output'], ['9', 'output']],
  [[1, 2], [2, 3], [2, 4], [3, 8], [4, 9]]);
const bothOutputs = () => analyzed([['1', 'start'], ['2', 'agent'], ['3', 'agent'], ['10', 'output'], ['9', 'output']],
  [[1, 2], [1, 3], [2, 10], [3, 9]]);
const outputOnTheDispatcher = () => analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'agent'], ['7', 'output'], ['8', 'output']],
  [[1, 2], [2, 7], [2, 3], [3, 8]]);

test('testTwoOutputsOnAlternativeBranches', { skip: RUN_SKIP }, () => {
  assert.equal(run(alternativeOutputs(), { 2: 'Agent4' }).final, 'answer of 4');
  assert.equal(run(alternativeOutputs(), { 2: 'Agent3' }).final, 'answer of 3');
  assert.ok(run(alternativeOutputs(), { 2: 'nobody' }).final.includes('did not route'));
});

test('testTwoOutputsBothReachedAnswerTheFirstByIdThatAnswered', { skip: RUN_SKIP }, () => {
  assert.equal(run(bothOutputs()).final, 'answer of 3');
  assert.equal(run(bothOutputs(), { 3: '' }).final, 'answer of 2');
  assert.equal(run(bothOutputs(), { 2: '', 3: '' }).final, '');
});

test('testAnOutputOnADispatchersLinkDoesNotCountOnceARouteIsTaken', { skip: RUN_SKIP }, () => {
  assert.equal(run(outputOnTheDispatcher(), { 2: 'Agent3' }).final, 'answer of 3');
});

test('testA2AAnswerFollowsTheSameRule', { skip: RUN_SKIP }, async () => {
  assert.equal(await runA2A(alternativeOutputs(), { 2: '4' }), 'answer of 4');
  assert.equal(await runA2A(alternativeOutputs(), { 2: '3' }), 'answer of 3');
  assert.equal(await runA2A(alternativeOutputs(), { 2: '' }), 'not routed');
  assert.equal(await runA2A(bothOutputs()), 'answer of 3');
  assert.equal(await runA2A(bothOutputs(), { 3: '' }), 'answer of 2');
  assert.equal(await runA2A(outputOnTheDispatcher(), { 2: '3' }), 'answer of 3');
});

test("the answer's scripts and packages are PHP's", async () => {
  for (const a of [alternativeOutputs(), bothOutputs(), outputOnTheDispatcher()]) {
    assertSameAsPhp(a);
    if (!phpSkipReason()) {
      const orch = (pkg: any) => Object.values<any>(pkg.files).find((f) => f.path === 'orchestrator.py').code;
      assert.equal(maskStamps(orch(await ADKGenerator.a2aPackage(a))), maskStamps(orch(phpCall('ADKGenerator', 'a2aPackage', [a]))));
    }
  }
});

test("the scripts are PHP's", () => {
  for (const a of [plain(), nested(), shared(), onlyPlaybooks(), mixed(), pbDone(), pbOutput()]) assertSameAsPhp(a);
});

test('testChosenChildGetsTheRequestNotTheDispatchersReply', { skip: RUN_SKIP }, () => {
  const r = run(plain(), { 2: 'Agent4\nbe brief' });
  assert.deepEqual(called(r), ['2', '4']);
  const child = callOf(r, '4');
  assert.ok(child.instruction.includes('THE REQUEST\n\n## Dispatcher notes\nbe brief'), child.instruction);
  assert.ok(child.contents.includes('THE REQUEST'));
  assert.ok(child.instruction.includes('The dispatcher "Disp2" reviewed this request and routed it to you, "Agent4"'));
  assert.ok(child.instruction.includes('Notes from the dispatcher: be brief'));
});

test('testNestedDispatcher', { skip: RUN_SKIP }, () => {
  const code = ADKGenerator.emitAdk(nested());
  assert.ok(code.includes('sub_agents=[node_2, node_3__dispatch, node_4]'));
  assert.ok(code.indexOf('node_3__dispatch = ') < code.indexOf('node_2__dispatch = '));
  const r = run(nested(), { 2: 'Disp3', 3: 'Agent6' });
  assert.deepEqual(called(r), ['2', '3', '6']);
  assert.ok(callOf(r, '6').instruction.includes('THE REQUEST'));
  assert.equal(r.final, 'answer of 6');
  assert.deepEqual(called(run(nested(), { 2: 'Agent4' })), ['2', '4']);
});

test('testBranchSharedByTwoDispatchers', { skip: RUN_SKIP }, () => {
  const r = run(shared(), { 2: 'Agent5', 3: 'Agent6' });
  assert.deepEqual(called(r).sort(), ['2', '3', '5', '6']);
  assert.ok(callOf(r, '5').instruction.includes('routed it to you, "Agent5"'));
  assert.deepEqual(called(run(shared(), { 2: 'Agent4', 3: 'Agent6' })).sort(), ['2', '3', '4', '6']);
});

test('testDispatcherWithOnlyPlaybookBranches', { skip: RUN_SKIP }, () => {
  const code = ADKGenerator.emitAdk(onlyPlaybooks());
  assert.ok(!code.includes('__dispatch'));
  assert.ok(!code.includes('You are a DISPATCHER'));
  const r = run(onlyPlaybooks());
  assert.deepEqual(called(r), ['2']);
  assert.deepEqual(r.playbooks.map((p: any) => p.name).sort(), ['PB3', 'PB4']);
});

test('testPlaybookBesideAgentBranchesIsSkippedOnceARouteIsTaken', { skip: RUN_SKIP }, () => {
  const r = run(mixed(), { 2: 'Agent3' });
  assert.deepEqual(called(r), ['2', '3']);
  assert.deepEqual(r.playbooks, []);
});

test('testFailedPlaybookDoesNotRunItsDoneChildren', { skip: RUN_SKIP }, () => {
  const failed = run(pbDone(), {}, 'failed');
  assert.equal(failed.playbooks.length, 1);
  assert.deepEqual(called(failed), []);
  assert.equal(failed.final, '');
  const done = run(pbDone());
  assert.deepEqual(called(done), ['4']);
  assert.ok(callOf(done, '4').instruction.includes('# Playbook: PB3 (resolved)'));
});

test('testFailedPlaybookDoesNotReachAnOutputOnItsDoneExit', { skip: RUN_SKIP }, () => {
  assert.equal(run(pbOutput(), {}, 'failed').final, '');
  assert.ok(run(pbOutput()).final.includes('# Playbook: PB3'));
});

test('testA2ARefusesNodesAfterPlaybookExitsAndKeepsPlaybooksOffMenus', async () => {
  await assert.rejects(ADKGenerator.a2aPackage(analyzed([['1', 'start'], ['3', 'playbook-exits'], ['4', 'agent']], [[1, 3], [3, 4, 1]])),
    /Playbook node "PB3": nodes after its exits are not supported/);
  const pkg = await ADKGenerator.a2aPackage(analyzed([['1', 'start'], ['2', 'dispatcher'], ['3', 'playbook']], [[1, 2], [2, 3]]));
  const server = Object.values<any>(pkg.files).find((f) => f.path === 'servers/2_disp2.py').code;
  assert.ok(server.includes('"kind": "agent"'));
});
