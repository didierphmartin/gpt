/**
 * Port of backend/tests/Unit/AdkCopilotTest.php: a Google ADK program compiled while its user reaches
 * the models through GitHub Copilot -- the program starts its copilot_bridge.py once and every model is a LiteLlm
 * on COPILOT_BASE_URL. Plus: the Copilot output is PHP's, byte for byte. The E2E (ADK_E2E=1)
 * runs the compiled programs in the runner venv against fake_mcp_server.py's fake /chat/completions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { ADKGenerator } from '../src/AgentTeam/ADKGenerator';
import { compile, phpCompile } from './support/memoryFixture';
import { maskStamps, phpSkipReason } from './support/phpCompiler';
import {
  FORMS, PHP_FIXTURES, VENV, assertKeysSnapshot, codeMap, compileTarget, count, defineCopilotE2E, playbookWorkflow, python,
  relay, sameAsPhp, stamp, topLevel, probeFactory, assertStopsWithoutBaseUrl,
} from './support/copilotCompile';

/** The bridge-start condition and call (the block's behaviour, not its every character). */
const GUARD = 'if not os.environ.get("COPILOT_BASE_URL"):';
const START = 'os.environ["COPILOT_BASE_URL"] = copilot_bridge.start_background()';

const build = (form: 'single' | 'modular' | 'a2a', mode: string | null) => compileTarget(relay(), ADKGenerator, form, mode);

test('testCopilotProgramStartsBridgeOnce', async () => {
  for (const [form, starterIn] of [['single', null], ['modular', 'common.py'], ['a2a', 'orchestrator.py']] as const) {
    const files = await build(form, 'copilot');
    assert.ok('copilot_bridge.py' in files, `${form}: the package carries the bridge`);
    const py = python(files);
    const starter = starterIn ?? Object.keys(py)[0];
    const counts = Object.fromEntries(Object.entries(py).map(([p, c]) => [p, count(c, START)]).filter(([, n]) => n));
    // A2A: the launcher starts it; common.py (each agent server imports it) holds only the fallback.
    const expected = form === 'a2a' ? { 'common.py': 1, 'orchestrator.py': 1 } : { [starter]: 1 };
    assert.deepEqual(counts, expected, `${form}: where the bridge is started`);
    const code = py[starter];
    const start = code.indexOf(GUARD);
    assert.notEqual(start, -1, form);
    assert.ok(code.indexOf('load_dotenv(os.path.join(') < start, `${form}: after the .env is read (its COPILOT_GITHUB_TOKEN)`);
    if (form !== 'a2a') assert.ok(code.indexOf('def _make_model(') > start, `${form}: before any model is built`);
  }
  // A2A: the launcher starts the bridge before it spawns the agent servers; they inherit its environment.
  const a2a = await build('a2a', 'copilot');
  const orch = a2a['orchestrator.py'];
  assert.ok(orch.indexOf(START) < orch.indexOf('class AgentSupervisor'));
  assert.match(orch, /subprocess\.Popen\(\[sys\.executable, "-u", path[^)]*\)/);
  const spawnCall = /subprocess\.Popen\((.*?)\)\n/s.exec(orch)!;
  assert.ok(!spawnCall[1].includes('env='), "the agent servers get the launcher's environment");
  // A server started alone starts its own bridge, read by path from the program folder: nothing on sys.path.
  const common = a2a['common.py'];
  const fallback = common.substr(common.indexOf(GUARD), 600);
  assert.ok(fallback.includes('spec_from_file_location'));
  assert.ok(!fallback.includes('sys.path'));
  assert.ok(!a2a['api.py'].includes('copilot_bridge'), 'api.py imports orchestrator, which starts it');
  for (const [p, code] of Object.entries(a2a)) {
    if (p.startsWith('servers/')) assert.ok(!code.includes('copilot_bridge'), `${p}: its bridge comes from common.py`);
  }
});

test('testCopilotModelClient', async () => {
  const arm = '        case "copilot":\n';
  for (const [form, factory] of [['single', null], ['modular', 'common.py'], ['a2a', 'common.py']] as const) {
    const py = python(await build(form, 'copilot'));
    const code = py[factory ?? Object.keys(py)[0]];
    assert.equal(count(code, arm), 1, form);
    let kase = code.substr(code.indexOf(arm), 900);
    const next = kase.indexOf('        case ', arm.length);
    kase = kase.slice(0, next > 0 ? next : 900);
    assert.ok(kase.indexOf('if not os.environ.get("COPILOT_BASE_URL"):') > 0
      && kase.indexOf('if not os.environ.get("COPILOT_BASE_URL"):') < kase.indexOf('LiteLlm('),
      `${form}: an empty COPILOT_BASE_URL stops it before the client`);
    assert.ok(kase.includes('LiteLlm('), form);
    assert.ok(kase.includes('model="openai/" + model'), form);
    assert.ok(kase.includes('api_base=os.environ["COPILOT_BASE_URL"]'), form);
    assert.ok(kase.includes('api_key="copilot"'), form);
    const all = Object.values(py).join('\n');
    assert.ok(!all.includes('_make_model("claude"'), `${form}: every agent reaches its model through Copilot`);
    assert.ok(!all.includes('_make_model("openai"'), form);
    assert.ok(all.includes('_make_model("copilot", "claude-sonnet-4-5"'), `${form}: models kept`);
  }
});

test('testPlaybookModelClient', async () => {
  const r = await compile(playbookWorkflow(), ADKGenerator, 'single', 'copilot');
  assert.ok(r.ok, r.error);
  const code: string = r.result.code;
  let arm = code.slice(code.indexOf('def _make_llm('));
  arm = arm.substr(arm.indexOf('        case "copilot":\n'), 900);
  assert.ok(arm.indexOf('if not os.environ.get("COPILOT_BASE_URL"):') > 0
    && arm.indexOf('if not os.environ.get("COPILOT_BASE_URL"):') < arm.indexOf('ChatOpenAI('));
  assert.ok(arm.includes('ChatOpenAI('));
  assert.ok(arm.includes('base_url=os.environ["COPILOT_BASE_URL"]'));
  assert.ok(arm.includes('api_key="copilot"'));
  assert.ok(code.includes('PLAYBOOKS = '));
  assert.ok(!code.includes('"provider": "deepseek"'));
});

/** Review M1: the emitted _make_model and playbook _make_llm, run with COPILOT_BASE_URL empty, raise and build no client. */
test('testCopilotClientStopsWithoutBaseUrl', async () => {
  for (const [form, factory] of [['single', null], ['modular', 'common.py'], ['a2a', 'common.py']] as const) {
    const py = python(await build(form, 'copilot'));
    const code = py[factory ?? Object.keys(py)[0]];
    const r = probeFactory(topLevel(code, 'def _make_model('), "_make_model('copilot', 'gpt-5')");
    assertStopsWithoutBaseUrl(r, form);
    assert.equal(r.setCalls[0].api_base, 'http://127.0.0.1:9/v1', form);
  }
  const pb = await compile(playbookWorkflow(), ADKGenerator, 'single', 'copilot');
  assert.ok(pb.ok, pb.error);
  const r = probeFactory(topLevel(pb.result.code, 'def _make_llm('), "_make_llm('copilot', 'gpt-5')");
  assertStopsWithoutBaseUrl(r, 'playbook');
  assert.equal(r.setCalls[0].base_url, 'http://127.0.0.1:9/v1');
});

test('testKeysModeUnchanged', { skip: phpSkipReason() || false }, async () => {
  const fixture = JSON.parse(readFileSync(path.join(PHP_FIXTURES, 'adk_keys_before_copilot.json'), 'utf8'));
  for (const form of FORMS) {
    const def = await build(form, null);
    assert.deepEqual(stamp(await build(form, 'keys')), stamp(def), form);
    for (const [p, code] of Object.entries(def)) assert.ok(!/copilot/i.test(code), `${form}: ${p}`);
    // Byte-identical to the output before Copilot mode existed: PHP's sha256 snapshot (see assertKeysSnapshot).
    const php = phpCompile(relay(), 'adk', form);
    assertKeysSnapshot(def, fixture[form], php.ok ? codeMap(php.result) : null, form);
  }
});

test('the Copilot output is PHP\'s, byte for byte (relay + playbook, every form)', { skip: phpSkipReason() || false }, async () => {
  for (const [fx, forms] of [[relay(), FORMS], [playbookWorkflow(), ['single', 'modular'] as const]] as const) {
    for (const form of forms) {
      const php = phpCompile(fx, 'adk', form, 'copilot');
      const ts = await compile(fx, ADKGenerator, form, 'copilot');
      assert.equal(ts.ok ? null : ts.error, php.ok ? null : php.error, `${form}: same refusal`);
      if (!php.ok) continue;
      assert.equal(sameAsPhp(codeMap(ts.result), codeMap(php.result), maskStamps), '', form);
    }
  }
});

// ---------- E2E (ADK_E2E=1): the compiled programs against a fake OpenAI-compatible model ----------

defineCopilotE2E(ADKGenerator, 'ADK_E2E', VENV, 'adkcopilot');
