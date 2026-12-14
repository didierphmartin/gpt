/**
 * Port of backend/tests/Unit/LangGraphCopilotTest.php: a LangGraph program compiled while its user reaches the models
 * through GitHub Copilot -- the program starts its copilot_bridge.py once and every model is a ChatOpenAI on
 * COPILOT_BASE_URL. Plus: the Copilot output is PHP's, byte for byte. The E2E runs the compiled programs in the runner
 * venv (LANGGRAPH_TEST_PYTHON overrides; skipped when it is missing, as in PHP) against fake_mcp_server.py's fake
 * /chat/completions; no real Copilot is ever called.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { LangGraphGenerator } from '../src/AgentTeam/LangGraphGenerator';
import { memoryGenerator, phpCompile } from './support/memoryFixture';
import { fileMap, maskStamps, phpSkipReason } from './support/phpCompiler';
import {
  FORMS, VENV, bridgeStub, compileLangGraph, count, freePort, python, relay, runProgram, sameAsPhp, startFakeModel, stamp,
  tmpDir, writeFiles, topLevel, probeFactory, assertStopsWithoutBaseUrl,
} from './support/copilotCompile';

/** The bridge-start block, verbatim. */
const START = 'if not os.environ.get("COPILOT_BASE_URL"):\n'
  + '    import copilot_bridge  # GitHub Copilot bridge, copied into this folder\n'
  + '    os.environ["COPILOT_BASE_URL"] = copilot_bridge.start_background()\n';

const build = (form: 'single' | 'modular' | 'a2a', mode: string | null) => compileLangGraph(relay(), LangGraphGenerator, form, mode);

test('testCopilotProgramStartsBridgeOnce', async () => {
  for (const [form, starterIn] of [['single', null], ['modular', 'common.py'], ['a2a', 'orchestrator.py']] as const) {
    const py = python(await build(form, 'copilot'));
    const counts = Object.fromEntries(Object.entries(py).map(([p, c]) => [p, count(c, START)]).filter(([, n]) => n));
    const starter = starterIn ?? Object.keys(py)[0];
    assert.deepEqual(counts, { [starter]: 1 }, `${form}: the bridge starts once, in ${starter}`);
    const code = py[starter];
    const start = code.indexOf(START);
    assert.ok(code.indexOf('load_dotenv(os.path.join(') < start, `${form}: after the .env is read (its COPILOT_GITHUB_TOKEN)`);
    if (form !== 'a2a') assert.ok(code.indexOf('def _make_llm(') > start, `${form}: before any model is built`);
  }
  // A2A: the agent servers the launcher spawns inherit its environment; a server started alone starts its own bridge.
  const a2a = await build('a2a', 'copilot');
  assert.ok(a2a['orchestrator.py'].includes('proc = subprocess.Popen([sys.executable, "-u", path, "--port", str(port)], cwd=_HERE,'
    + '\n                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)'));
  assert.ok(Object.keys(a2a).join(',').includes('copilot_bridge.py'));
  for (const agent of ['agents/2_writer.py', 'agents/3_editor.py']) {
    const code = a2a[agent];
    assert.ok(code.includes('if not os.environ.get("COPILOT_BASE_URL"):'), agent);
    assert.ok(code.includes('    sys.path.insert(0, os.path.dirname(_HERE))'), agent);
    assert.equal(count(code, 'copilot_bridge.start_background()'), 1, agent);
  }
  assert.ok(!a2a['api.py'].includes('copilot_bridge'), 'api.py imports orchestrator, which starts it');
});

test('testCopilotModelClient', async () => {
  const client = 'def _copilot(model, temperature, max_tokens):\n';
  for (const [form, factory] of [['single', null], ['modular', 'common.py'], ['a2a', 'agents/2_writer.py']] as const) {
    const py = python(await build(form, 'copilot'));
    const code = py[factory ?? Object.keys(py)[0]];
    assert.ok(code.includes('        case "copilot":\n            return _copilot(model, temperature, max_tokens)\n'), form);
    assert.ok(code.includes(client), form);
    const fn = code.substr(code.indexOf(client), 1000);
    assert.ok(fn.indexOf('    if not os.environ.get("COPILOT_BASE_URL"):\n') > 0
      && fn.indexOf('    if not os.environ.get("COPILOT_BASE_URL"):\n') < fn.indexOf('return ChatOpenAI('),
      `${form}: an empty COPILOT_BASE_URL stops it before the client`);
    assert.ok(fn.includes('return ChatOpenAI('));
    assert.ok(fn.includes('base_url=os.environ["COPILOT_BASE_URL"],'));
    assert.ok(fn.includes('api_key="copilot",'));
    assert.ok(fn.includes('max_tokens=max_tokens,'));
    const all = Object.values(py).join('\n');
    assert.ok(!all.includes('"provider": "claude"'), `${form}: every agent reaches its model through Copilot`);
    assert.ok(all.includes('claude-sonnet-4-5'), `${form}: models kept`);
  }
});

/** Review M1: the emitted _copilot, run with COPILOT_BASE_URL empty, raises and builds no client. */
test('testCopilotClientStopsWithoutBaseUrl', async () => {
  for (const [form, factory] of [['single', null], ['modular', 'common.py'], ['a2a', 'agents/2_writer.py']] as const) {
    const py = python(await build(form, 'copilot'));
    const code = py[factory ?? Object.keys(py)[0]];
    const r = probeFactory(topLevel(code, 'def _copilot('), "_copilot('gpt-5', 0.7, 4096)");
    assertStopsWithoutBaseUrl(r, form);
    assert.equal(r.setCalls[0].base_url, 'http://127.0.0.1:9/v1', form);
  }
});

test('testKeysModeUnchanged', async () => {
  for (const form of FORMS) {
    const def = await build(form, null);
    assert.deepEqual(stamp(await build(form, 'keys')), stamp(def), form);
    for (const [p, code] of Object.entries(def)) assert.ok(!/copilot/i.test(code), `${form}: ${p}`);
  }
});

test('the Copilot output is PHP\'s, byte for byte (every form, the single file\'s package files too)', { skip: phpSkipReason() || false }, async () => {
  for (const form of FORMS) {
    const php = phpCompile(relay(), 'langgraph', form, 'copilot');
    assert.ok(php.ok, php.error);
    const { gen, cleanup } = memoryGenerator(relay(), LangGraphGenerator);
    try {
      const ts = await gen.withLlmAccess('copilot').generate(44, '3', form === 'single' ? {} : { [form]: true });
      assert.equal(sameAsPhp(fileMap(ts), fileMap(php.result), maskStamps), '', form);
    } finally {
      cleanup();
    }
  }
});

// ---------- E2E: the compiled programs against a fake OpenAI-compatible model ----------

const PY = process.env.LANGGRAPH_TEST_PYTHON || VENV;
const E2E = !existsSync(PY) ? `runner venv python missing (${PY})` : false;

test('testCompiledProgramsAnswerThroughCopilotBaseUrl', { skip: E2E }, async () => {
  const tmp = tmpDir('lgcopilot');
  const { proc, base } = await startFakeModel(PY, `${tmp}/llm.jsonl`);
  try {
    const env = { COPILOT_BASE_URL: base, SYNERGYAI_OUTPUT_ROOT: `${tmp}/outputs`, RUNS_DIR: `${tmp}/runs`, A2A_BASE_PORT: String(await freePort()) };
    for (const [form, entryIn] of [['single', null], ['modular', 'workflow.py'], ['a2a', 'orchestrator.py']] as const) {
      const files = await build(form, 'copilot');
      const entry = entryIn ?? Object.keys(files)[0];
      writeFiles(`${tmp}/${form}`, files);
      const [rc, consoleText] = runProgram([PY, entry, 'go'], `${tmp}/${form}`, env);
      process.stdout.write(`\n--- ${form} ---\n${consoleText.slice(-1500)}\n`);
      assert.equal(rc, 0, consoleText);
      assert.ok(consoleText.includes('answer from gpt-5'), `${form}: the Editor's own model, through COPILOT_BASE_URL`);
    }
    const models = readFileSync(`${tmp}/llm.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l).model);
    assert.deepEqual([...new Set(models)], ['claude-sonnet-4-5', 'gpt-5']);
  } finally {
    proc.kill('SIGKILL');
    rmSync(tmp, { recursive: true, force: true });
  }
});

/**
 * A2A without COPILOT_BASE_URL: the launcher starts the bridge once and its agent servers use it. The package's
 * copilot_bridge.py is swapped for a stand-in that logs each start and answers the fake model's URL.
 */
test('testA2ALauncherStartsOneBridgeItsAgentsShare', { skip: E2E }, async () => {
  const tmp = tmpDir('lgcopilot');
  const { proc, base } = await startFakeModel(PY, `${tmp}/llm.jsonl`);
  try {
    const files = await build('a2a', 'copilot');
    files['copilot_bridge.py'] = bridgeStub(base);
    writeFiles(`${tmp}/a2a`, files);
    const [rc, consoleText] = runProgram([PY, 'orchestrator.py', 'go'], `${tmp}/a2a`, { BRIDGE_LOG: `${tmp}/bridge.log`,
      SYNERGYAI_OUTPUT_ROOT: `${tmp}/outputs`, A2A_BASE_PORT: String(await freePort()) });
    process.stdout.write(`\n--- a2a, bridge started by the launcher ---\n${consoleText.slice(-1500)}\n`);
    assert.equal(rc, 0, consoleText);
    assert.ok(consoleText.includes('answer from gpt-5'));
    assert.equal(readFileSync(`${tmp}/bridge.log`, 'utf8').trim().split('\n').length, 1, 'one bridge for the launcher and its two agent servers');
  } finally {
    proc.kill('SIGKILL');
    rmSync(tmp, { recursive: true, force: true });
  }
});
