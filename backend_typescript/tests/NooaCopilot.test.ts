/**
 * Port of backend/tests/Unit/NooaCopilotTest.php: an NVIDIA NOOA program compiled while its user reaches
 * the models through GitHub Copilot -- the program starts its copilot_bridge.py once and every model client is an
 * OpenAI-compatible client on COPILOT_BASE_URL, never one without it. Plus: the Copilot output is PHP's, byte for byte. The E2E (NOOA_E2E=1)
 * runs the compiled programs in the runner venv against fake_mcp_server.py's fake /chat/completions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { NOOAGenerator } from '../src/AgentTeam/NOOAGenerator';
import { compile, phpCompile } from './support/memoryFixture';
import { maskStamps, phpSkipReason } from './support/phpCompiler';
import {
  FORMS, PHP_FIXTURES, VENV, assertKeysSnapshot, codeMap, compileTarget, count, defineCopilotE2E, playbookWorkflow, python,
  relay, sameAsPhp, stamp,
} from './support/copilotCompile';

/** The bridge-start condition and call (the block's behaviour, not its every character). */
const GUARD = 'if not os.environ.get("COPILOT_BASE_URL"):';
const START = 'os.environ["COPILOT_BASE_URL"] = _copilot_bridge.start_background()';

const build = (form: 'single' | 'modular' | 'a2a', mode: string | null) => compileTarget(relay(), NOOAGenerator, form, mode);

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
    assert.equal(count(code, GUARD), 1, `${form}: one guard`);
    if (form !== 'a2a') {
      assert.ok(code.indexOf('from nooa import Agent') > start, `${form}: before nooa is imported`);
      assert.ok(code.indexOf('def make_llm(') > start, `${form}: before any model is built`);
    }
  }
  // A2A: the launcher starts the bridge before it spawns the agent servers; they inherit its environment.
  const a2a = await build('a2a', 'copilot');
  const orch = a2a['orchestrator.py'];
  assert.ok(orch.indexOf(START) < orch.indexOf('class AgentSupervisor'));
  assert.match(orch, /subprocess\.Popen\(\[sys\.executable, "-u", path[^)]*\)/);
  const spawnCall = /subprocess\.Popen\((.*?)\)\n/s.exec(orch)!;
  assert.ok(!spawnCall[1].includes('env='), "the agent servers get the launcher's environment");
  // A server started alone starts its own bridge, read by path from the program folder; no name left behind.
  const common = a2a['common.py'];
  let fallback = common.substr(common.indexOf(GUARD), 900);
  fallback = fallback.slice(0, fallback.indexOf('\nPACKAGE_DIR'));
  assert.ok(fallback.includes('spec_from_file_location'));
  assert.ok(!fallback.includes('sys.path'));
  assert.ok(fallback.includes('del _importlib_util, _copilot_spec, _copilot_bridge'));
  assert.ok(!/^\s+(?!_)\w+\s*=(?!=)/m.test(fallback), 'every name it binds is _-prefixed');
  assert.equal(count(common, '__all__ = [n for n in dir() if not n.startswith("__")]'), 1);
  assert.ok(!a2a['api.py'].includes('copilot_bridge'), 'api.py imports orchestrator, which starts it');
  for (const [p, code] of Object.entries(a2a)) {
    if (p.startsWith('servers/')) assert.ok(!code.includes('copilot_bridge'), `${p}: its bridge comes from common.py`);
  }
});

test('testCopilotModelClient', async () => {
  for (const [form, factory] of [['single', null], ['modular', 'common.py'], ['a2a', 'common.py']] as const) {
    const py = python(await build(form, 'copilot'));
    const code = py[factory ?? Object.keys(py)[0]];
    // OPENAI_COMPATIBLE: copilot's base URL is COPILOT_BASE_URL, its key the literal "copilot"; an empty base stops the run.
    assert.equal(count(code, '    "copilot":  ("COPILOT_API_KEY",  None),'), 1, form);
    assert.equal(count(code, '        if p == "copilot" and not base:'), 1, form);
    assert.equal(count(code, 'api_key="copilot" if p == "copilot" else os.environ.get(env_key), **kwargs)'), 1, form);
    const all = Object.values(py).join('\n');
    assert.ok(!all.includes('"provider": "claude"'), `${form}: every agent reaches its model through Copilot`);
    assert.ok(!all.includes('"provider": "openai"'), form);
    assert.equal(count(all, 'llm=make_llm("copilot", "claude-sonnet-4-5", 4096, 0.7, None)'), 1, `${form}: model and form values kept`);
    assert.equal(count(all, 'llm=make_llm("copilot", "gpt-5", 4096, 0.7, None)'), 1, form);
  }
});

/**
 * The emitted make_llm, run (system python3, NOOA's get_llm_client recorded by a stand-in): a copilot model goes to
 * COPILOT_BASE_URL with the key "copilot" and the form's settings; with COPILOT_BASE_URL empty it raises and never
 * builds a client (it would fall back to OpenAI's own endpoint).
 */
test('testCopilotClientNeverReachesAProviderDirectly', async () => {
  const code = Object.values(python(await build('single', 'copilot')))[0];
  const from = code.indexOf('OPENAI_COMPATIBLE = {');
  const end = code.indexOf('\n    raise RuntimeError(f"Unknown provider {provider!r} for model {model!r}")\n', code.indexOf('def make_llm('));
  assert.notEqual(end, -1, 'the end of make_llm');
  const block = code.slice(from, end) + "\n    raise RuntimeError('unknown provider')\n";
  const probe = "import json, os\nCALLS = []\ndef get_llm_client(model, **kw):\n    CALLS.append([model, kw])\n    return 'client'\n"
    + block + '\n'
    + "os.environ['COPILOT_BASE_URL'] = 'http://127.0.0.1:9/v1'\n"
    + "make_llm('copilot', 'gpt-5', 4096, 0.7, None)\n"
    + "os.environ['COPILOT_BASE_URL'] = ''\n"
    + "try:\n    make_llm('copilot', 'gpt-5', 4096, 0.7, None)\n    print('NO ERROR')\nexcept RuntimeError as e:\n    print('ERROR', e)\n"
    + 'print(json.dumps(CALLS))\n';
  const f = path.join(tmpdir(), `nooacopilot_probe_${process.pid}.py`);
  writeFileSync(f, probe);
  const r = spawnSync('python3', [f], { encoding: 'utf8' });
  unlinkSync(f);
  const out = ((r.stdout ?? '') + (r.stderr ?? '')).trim().split('\n');
  assert.equal(r.status, 0, out.join('\n'));
  assert.ok(out[0].startsWith('ERROR GitHub Copilot: COPILOT_BASE_URL is empty'));
  assert.deepEqual(JSON.parse(out[1]), [['openai/gpt-5', { api_base: 'http://127.0.0.1:9/v1', api_key: 'copilot', max_tokens: 4096, temperature: 0.7 }]],
    'one client, on the bridge; none without it');
});

test('testPlaybookModelClient', async () => {
  const r = await compile(playbookWorkflow(), NOOAGenerator, 'single', 'copilot');
  assert.ok(r.ok, r.error);
  const code: string = r.result.code;
  let factory = code.slice(code.indexOf('def _make_llm('));
  factory = factory.slice(0, factory.indexOf('\ndef ', 1));
  assert.equal(count(factory, '        case "copilot":\n'), 1);
  let arm = factory.substr(factory.indexOf('        case "copilot":\n'), 900);
  arm = arm.slice(0, arm.indexOf('        case ', 10));
  assert.ok(arm.includes('ChatOpenAI('));
  assert.ok(arm.indexOf('if not os.environ.get("COPILOT_BASE_URL"):') < arm.indexOf('ChatOpenAI('),
    'an empty COPILOT_BASE_URL stops it before any client is built');
  assert.ok(arm.includes('base_url=os.environ["COPILOT_BASE_URL"]'));
  assert.ok(arm.includes('api_key="copilot"'));
  assert.ok(code.includes('PLAYBOOKS = '));
  assert.ok(!code.includes('"provider": "deepseek"'));
  assert.equal(count(factory, "      copilot    → ChatOpenAI on the program's copilot_bridge.py (COPILOT_BASE_URL)\n"), 1);
  assert.equal(count(factory, 'Supported: claude, openai, gemini, grok, deepseek, kimi, glm, copilot."'), 1);
});

test('testKeysModeUnchanged', { skip: phpSkipReason() || false }, async () => {
  const fixture = JSON.parse(readFileSync(path.join(PHP_FIXTURES, 'nooa_keys_before_copilot.json'), 'utf8'));
  for (const form of FORMS) {
    const def = await build(form, null);
    assert.deepEqual(stamp(await build(form, 'keys')), stamp(def), form);
    for (const [p, code] of Object.entries(def)) assert.ok(!/copilot/i.test(code), `${form}: ${p}`);
    // Byte-identical to the output before Copilot mode existed: PHP's sha256 snapshot (see assertKeysSnapshot).
    const php = phpCompile(relay(), 'nooa', form);
    assertKeysSnapshot(def, fixture[form], php.ok ? codeMap(php.result) : null, form);
  }
});

test('the Copilot output is PHP\'s, byte for byte (relay + playbook, every form)', { skip: phpSkipReason() || false }, async () => {
  for (const [fx, forms] of [[relay(), FORMS], [playbookWorkflow(), ['single', 'modular'] as const]] as const) {
    for (const form of forms) {
      const php = phpCompile(fx, 'nooa', form, 'copilot');
      const ts = await compile(fx, NOOAGenerator, form, 'copilot');
      assert.equal(ts.ok ? null : ts.error, php.ok ? null : php.error, `${form}: same refusal`);
      if (!php.ok) continue;
      assert.equal(sameAsPhp(codeMap(ts.result), codeMap(php.result), maskStamps), '', form);
    }
  }
});

// ---------- E2E (NOOA_E2E=1): the compiled programs against a fake OpenAI-compatible model ----------

// The python that runs the compiled programs: NOOA_TEST_PYTHON, else the runner venv's.
defineCopilotE2E(NOOAGenerator, 'NOOA_E2E', process.env.NOOA_TEST_PYTHON || VENV, 'nooacopilot');
