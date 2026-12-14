/**
 * Port of backend/tests/Unit/CopilotCompileTest.php: a workflow compiled while its user chose GitHub Copilot --
 * the models through the package's own bridge copy (CopilotCompile), its pin, its sign-in variable, its README.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { CopilotCompile } from '../src/AgentTeam/compiler/CopilotCompile';
import { CompiledPackage } from '../src/AgentTeam/compiler/CompiledPackage';
import { LangGraphPackage } from '../src/AgentTeam/compiler/LangGraphPackage';
import { CopilotAccess, CopilotRefusedError } from '../src/Services/CopilotAccess';
import { ADKGenerator } from '../src/AgentTeam/ADKGenerator';
import { MAFGenerator } from '../src/AgentTeam/MAFGenerator';
import { NOOAGenerator } from '../src/AgentTeam/NOOAGenerator';
import { LangGraphGenerator } from '../src/AgentTeam/LangGraphGenerator';
import { installCopilotDb } from './support/copilotDb';
import { dispatcherDemo, compile, memoryGenerator, filesOf } from './support/memoryFixture';
import { BRIDGE_PATH } from './support/copilotCompile';
import { maskStamps } from './support/phpCompiler';

const BRIDGE = readFileSync(BRIDGE_PATH, 'utf8');
const TARGET = { key: 'adk', title: 'Google ADK', framework: ['google-adk'] };

/** An ADK/MAF/NOOA analysis: two agents on two providers, a playbook, a dispatcher routing with Jev. */
function analyzed(): any {
  return {
    workflow: { name: 'Copilot demo', description: 'Routes a request.' },
    byId: {
      1: { id: '1', node_type: 'start', config: { type: 'start' } },
      2: { id: '2', node_type: 'agent', config: { type: 'agent', name: 'Router' } },
      3: { id: '3', node_type: 'agent', config: { type: 'agent', name: 'Writer' } },
    },
    agents: {
      2: { name: 'Router', provider: 'claude', model: 'claude-sonnet-4-5' },
      3: { name: 'Writer', provider: 'openai', model: 'gpt-5' },
    },
    playbooks: { 4: { display: 'Triage', provider: 'gemini', model: 'gemini-2.5-pro' } },
    decisions: { 2: { decision_question: 'q', routing_mode: 'jev', unclear_branch: '', min_confidence: 0.5,
      decision: [{ provider: 'jev', protocol: 'typesafe', url: 'https://jev', model: 'j', key_env: 'JEV_API_KEY', url_env: 'JEV_BASE_URL' }] } },
    serverSlugs: [],
    code: [],
    startDocuments: [],
  };
}

/** path => code */
async function packageFiles(a: any): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const f of await CompiledPackage.files(a, path.join(tmpdir(), 'no-skills-here'), [], TARGET)) out[f.path] = f.code;
  return out;
}

test('agents become copilot, keeping their models', () => {
  const a = CopilotCompile.apply(analyzed());
  assert.equal(a.llm_access, 'copilot');
  assert.deepEqual([a.agents['2'].provider, a.agents['2'].model], ['copilot', 'claude-sonnet-4-5']);
  assert.deepEqual([a.agents['3'].provider, a.agents['3'].model], ['copilot', 'gpt-5']);
  assert.deepEqual([a.playbooks['4'].provider, a.playbooks['4'].model], ['copilot', 'gemini-2.5-pro']);
});

test('the caller\'s analysis is left as it was (PHP arrays are values)', () => {
  const before = analyzed();
  CopilotCompile.apply(before);
  assert.deepEqual(before, analyzed());
});

test('LangGraph facts become copilot too', () => {
  const facts = { agentData: { 2: { provider: 'claude', model: 'm1', dispatch: ['3'], routing_mode: 'jev',
    decision: [{ key_env: 'JEV_API_KEY', url_env: 'JEV_BASE_URL' }] } },
  playbookData: { 4: { provider: 'openai', model: 'm2' } }, byId: [] };
  const f = CopilotCompile.apply(facts);
  assert.deepEqual([f.agentData['2'].provider, f.agentData['2'].model, f.agentData['2'].routing_mode, f.agentData['2'].decision],
    ['copilot', 'm1', 'llm', []]);
  assert.equal(f.playbookData['4'].provider, 'copilot');
  const env = LangGraphPackage.envVariables(f);
  assert.deepEqual([env.keys.size, env.decision.size], [0, 0]);
});

test('a dispatcher routes with its own model', () => {
  const a = CopilotCompile.apply(analyzed());
  assert.equal(a.decisions['2'].routing_mode, 'llm');
  assert.deepEqual(a.decisions['2'].decision, []);
});

test('the package carries the bridge, byte-identical', async () => {
  const files = await packageFiles(CopilotCompile.apply(analyzed()));
  assert.equal(files['copilot_bridge.py'], BRIDGE);
  const single: Record<string, string> = {};
  for (const f of CompiledPackage.singleFiles(CopilotCompile.apply(analyzed()), TARGET, 'copilot_demo_adk.py')) single[f.path] = f.code;
  assert.equal(single['copilot_bridge.py'], BRIDGE);
});

test('a keys package has no bridge', async () => {
  const files = await packageFiles(analyzed());
  assert.equal(files['copilot_bridge.py'], undefined);
  assert.ok(!files['requirements.txt'].includes('copilot'));
  assert.ok(files['.env.example'].includes('ANTHROPIC_API_KEY'));
});

test('requirements pin the SDK', async () => {
  const req = (await packageFiles(CopilotCompile.apply(analyzed())))['requirements.txt'];
  assert.ok(req.includes('microsoft-copilot-sdk==2.0.12\n'));
  for (const line of ['fastapi>=', 'uvicorn>=', 'certifi\n']) assert.ok(req.includes(line), line);
});

test('.env.example has COPILOT_GITHUB_TOKEN and no provider key', async () => {
  const env = (await packageFiles(CopilotCompile.apply(analyzed())))['.env.example'];
  assert.ok(env.includes('# COPILOT_GITHUB_TOKEN='));
  for (const key of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'JEV_API_KEY', 'JEV_BASE_URL']) assert.ok(!env.includes(key), key);
});

test('the README never contains a token', async () => {
  const prev = process.env.COPILOT_GITHUB_TOKEN;
  process.env.COPILOT_GITHUB_TOKEN = 'github_pat_SECRETVALUE123';
  let readme: string;
  try {
    readme = (await packageFiles(CopilotCompile.apply(analyzed())))['README.md'];
  } finally {
    if (prev === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
    else process.env.COPILOT_GITHUB_TOKEN = prev;
  }
  assert.ok(!readme.includes('github_pat_SECRETVALUE123'));
  assert.ok(!readme.includes('ANTHROPIC_API_KEY'));
  // Essential setup first: the section right after the title.
  assert.ok(readme.startsWith('# Copilot demo\n\n## Reaching the models\n'));
  assert.ok(readme.includes('`COPILOT_GITHUB_TOKEN`'));
  assert.ok(readme.includes('gh auth login'));
  // One Python minimum (the bridge's), and no promise that the editor wrote the token.
  assert.equal(readme.split('Python 3.11 or newer').length - 1, 1);
  assert.ok(!readme.includes('3.10'));
  assert.ok(!readme.includes('editor writes'));
  // Review M4: the bridge's state (session transcripts) stays out of a shared folder; Thinking is not passed on.
  assert.ok(readme.includes('add `.copilot/` to `.gitignore`'));
  assert.ok(readme.includes("A node's Thinking setting has no effect through GitHub Copilot: the bridge does not pass it to the model."));
});

test('a node that needs embeddings is refused', () => {
  const a = analyzed();
  a.byId['5'] = { id: '5', node_type: 'vectorstore', config: { type: 'vectorstore', name: 'Store chunks' } };
  assert.throws(() => CopilotCompile.apply(a), (e: any) => {
    assert.ok(e instanceof CopilotRefusedError);
    assert.ok(e.message.includes('"Store chunks"'));
    assert.ok(e.message.includes(CopilotAccess.NO_EMBEDDINGS));
    return true;
  });
});

/** users 7 (a person) and 9 (the robot); workflow 1 is the person's, 2 the robot's; chosen: who chose Copilot. */
function modeDb(chosen: number[]): void {
  installCopilotDb(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, kind TEXT);
    INSERT INTO users VALUES (7, 'person'), (9, 'service');
    CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY, user_id INTEGER);
    INSERT INTO agent_workflows VALUES (1, 7), (2, 9);
    CREATE TABLE user_api_keys (user_id INTEGER, provider TEXT, api_key TEXT, enabled INTEGER);
    ${chosen.map((u) => `INSERT INTO user_api_keys VALUES (${u}, 'copilot', '', 1);`).join('\n')}
  `);
}

test('the mode follows the caller for their own workflow', async () => {
  const cfg = { edition: 'individual' };
  modeDb([7]);
  assert.equal(await CopilotCompile.mode(1, 7, cfg), 'copilot');
  modeDb([9]);
  assert.equal(await CopilotCompile.mode(1, 7, cfg), 'keys');
});

test('the mode follows the robot for a robot workflow', async () => {
  // Individual edition: the robot has no choice of its own, it follows the person (CopilotAccess.isChosen).
  const cfg = { edition: 'individual' };
  modeDb([7]);
  assert.equal(await CopilotCompile.mode(2, 7, cfg), 'copilot');
  modeDb([]);
  assert.equal(await CopilotCompile.mode(2, 7, cfg), 'keys');
  modeDb([9]);
  assert.equal(await CopilotCompile.mode(2, 7, cfg), 'keys');
  // Elsewhere (developer opt-in) the robot's own row decides.
  const dev = { edition: 'corporate', copilot_dev_shared_signin: true };
  modeDb([9]);
  assert.equal(await CopilotCompile.mode(2, 7, dev), 'copilot');
  modeDb([7]);
  assert.equal(await CopilotCompile.mode(2, 7, dev), 'keys');
});

test('the mode is keys where Copilot is not offered', async () => {
  const prev = process.env.COPILOT_DEV_SHARED_SIGNIN;
  delete process.env.COPILOT_DEV_SHARED_SIGNIN;
  try {
    modeDb([7]);
    assert.equal(await CopilotCompile.mode(1, 7, { edition: 'corporate' }), 'keys');
  } finally {
    if (prev !== undefined) process.env.COPILOT_DEV_SHARED_SIGNIN = prev;
  }
});

// ---- through the real generator entry points (in-memory sqlite fixture) ----

for (const [name, Gen] of [['adk', ADKGenerator], ['maf', MAFGenerator], ['nooa', NOOAGenerator]] as const) {
  test(`${name}: generator package in Copilot mode`, async () => {
    const r = await compile(dispatcherDemo(), Gen, 'modular', CopilotCompile.MODE);
    assert.ok(r.ok, r.error);
    const files = filesOf(r.result);
    assert.equal(files['copilot_bridge.py'], BRIDGE);
    assert.ok(files['requirements.txt'].includes('microsoft-copilot-sdk==2.0.12\n'));
    assert.ok(!files['.env.example'].includes('DEEPSEEK_API_KEY'));
  });

  test(`${name}: generator package in keys mode unchanged`, async () => {
    const plain = await compile(dispatcherDemo(), Gen, 'modular');
    const keys = await compile(dispatcherDemo(), Gen, 'modular', 'keys');
    assert.equal(maskStamps(JSON.stringify(keys)), maskStamps(JSON.stringify(plain)));
    assert.ok(!plain.result.files.some((f: any) => f.path === 'copilot_bridge.py'));
  });
}

test('LangGraph package in Copilot mode', async () => {
  const { gen, cleanup } = memoryGenerator(dispatcherDemo(), LangGraphGenerator);
  try {
    const files = filesOf(await gen.withLlmAccess(CopilotCompile.MODE).generate(44, null, { modular: true }));
    assert.equal(files['copilot_bridge.py'], BRIDGE);
    assert.ok(files['requirements.txt'].includes('microsoft-copilot-sdk==2.0.12\n'));
    assert.ok(files['.env.example'].includes('# COPILOT_GITHUB_TOKEN='));
    assert.ok(!files['.env.example'].includes('DEEPSEEK_API_KEY'));
  } finally {
    cleanup();
  }
});
