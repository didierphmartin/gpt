/**
 * The Copilot compile tests' shared workflows and helpers (the PHP tests LangGraphCopilotTest, AdkCopilotTest,
 * MafCopilotTest and NooaCopilotTest each hold their own copy): the relay workflow (Start -> Writer (claude) ->
 * Editor (openai) -> Output), the playbook workflow (Start -> PB (deepseek "fake-pb", one #Request Approval) ->
 * Output), compiled in memory (tests/support/memoryFixture.ts), and the E2E plumbing: the fake OpenAI-compatible
 * model (backend/tests/fixtures/fake_mcp_server.py's /chat/completions), a program run, a folder write.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { compile, filesOf, memoryGenerator, type Mode } from './memoryFixture';

export const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
export const PHP_FIXTURES = path.resolve(__dirname, '../../../backend/tests/fixtures');
export const BRIDGE_PATH = path.resolve(__dirname, '../../../frontend/assets/py/copilot_bridge.py');
export const FORMS: Mode[] = ['single', 'modular', 'a2a'];

function agent(name: string, provider: string, model: string): any {
  return { type: 'agent-template', agent_name: name, agent_type: 'standard', instructions: `You are ${name}.`,
    agent_provider: provider, model, tools: [], settings: { temperature: 0.7, max_tokens: 4096 } };
}

/** Workflow 44 "Relay run": Start -> Writer (claude) -> Editor (openai) -> Output. */
export function relay(): any {
  return {
    workflow: { id: 44, name: 'Relay run', user_id: '3' },
    user_id: '3',
    graph: {
      nodes: [
        { id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } },
        { id: '2', node_type: 'agent-template', config: agent('Writer', 'claude', 'claude-sonnet-4-5') },
        { id: '3', node_type: 'agent-template', config: agent('Editor', 'openai', 'gpt-5') },
        { id: '9', node_type: 'output', config: { type: 'output' } },
      ],
      edges: [
        { from: '1', to: '2', from_port: 'output_1' },
        { from: '2', to: '3', from_port: 'output_1' },
        { from: '3', to: '9', from_port: 'output_1' },
      ],
    },
  };
}

/** Workflow 74 "Playbook copilot": Start -> playbook PB (deepseek "fake-pb", one #Request Approval) -> Output. */
export function playbookWorkflow(): any {
  const pb = 'Title: Time Off\n\nTrigger: PTO.\n\nInstructions:\n1. Say hello.\n2. #Request Approval from the manager then finish.\n\nActions used: #Request Approval\n';
  return {
    workflow: { id: 74, name: 'Playbook copilot', description: 'x', user_id: 3, orchestration: 'workflow' },
    user_id: '3',
    graph: {
      nodes: [
        { id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } },
        { id: '2', node_type: 'playbook', config: { type: 'playbook', name: 'PB', playbook: pb, agent_provider: 'deepseek',
          model: 'fake-pb', writes_enabled: true } },
        { id: '3', node_type: 'output', config: { type: 'output' } },
      ],
      edges: [{ from: '1', to: '2' }, { from: '2', to: '3' }],
    },
  };
}

/** A compile result as path => code; the single file as its own file name, then its package files. */
export function codeMap(result: any): Record<string, string> {
  if (result.files !== undefined) return filesOf(result);
  const out: Record<string, string> = { [result.filename]: result.code };
  for (const f of result.package_files ?? []) out[f.path] = f.code;
  return out;
}

/** An ADK / MAF / NOOA compile of fx in one form; mode null = the generator's default. Throws on a refusal. */
export async function compileTarget(fx: any, Gen: any, form: Mode, mode: string | null): Promise<Record<string, string>> {
  const r = await compile(fx, Gen, form, mode);
  if (!r.ok) throw new Error(r.error);
  return codeMap(r.result);
}

/** A LangGraph compile of fx (generate() with {modular} / {a2a}); the single file as its own file name only. */
export async function compileLangGraph(fx: any, Gen: any, form: Mode, mode: string | null): Promise<Record<string, string>> {
  const { gen, cleanup } = memoryGenerator(fx, Gen);
  try {
    if (mode !== null) gen.withLlmAccess(mode);
    const out = await gen.generate(Number(fx.workflow.id), String(fx.user_id), form === 'single' ? {} : { [form]: true });
    return out.files !== undefined ? filesOf(out) : { [out.filename]: out.code };
  } finally {
    cleanup();
  }
}

/** The .py files of a compile, the copied bridge left out (key order kept). */
export function python(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [p, c] of Object.entries(files)) if (p.endsWith('.py') && p !== 'copilot_bridge.py') out[p] = c;
  return out;
}

export function count(hay: string, needle: string): number {
  return hay.split(needle).length - 1;
}

/** PHP preg_replace('/^(\s*Generated:).*$/m', '$1', ...) over every file: the compile time masked. */
export function stamp(files: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [p, c] of Object.entries(files)) out[p] = c.replace(/^(\s*Generated:).*$/gm, '$1');
  return out;
}

export function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

// ---------- E2E ----------

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function canConnect(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const c = net.connect({ host: '127.0.0.1', port, timeout: 100 });
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
    c.once('timeout', () => { c.destroy(); resolve(false); });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The fake model server (fake_mcp_server.py <port> <log>) and its /v1 base URL. */
export async function startFakeModel(py: string, log: string): Promise<{ proc: ChildProcess; base: string }> {
  const port = await freePort();
  const proc = spawn(py, [path.join(PHP_FIXTURES, 'fake_mcp_server.py'), String(port), log], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    if (await canConnect(port)) return { proc, base: `http://127.0.0.1:${port}/v1` };
    await sleep(100);
  }
  proc.kill('SIGKILL');
  throw new Error('the fake model server never started listening');
}

/** Runs argv in cwd with env (plus PATH/HOME, unbuffered); returns [exit code, console]. */
export function runProgram(argv: string[], cwd: string, env: Record<string, string>): [number, string] {
  const r = spawnSync(argv[0], argv.slice(1), {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PYTHONUNBUFFERED: '1', ...env },
  });
  return [r.status ?? -1, (r.stdout ?? '') + (r.stderr ?? '')];
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [p, code] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, p)), { recursive: true });
    writeFileSync(path.join(root, p), code);
  }
}

export function tmpDir(prefix: string): string {
  const d = path.join(tmpdir(), `${prefix}_${randomBytes(4).toString('hex')}`);
  mkdirSync(d, { recursive: true });
  return d;
}

/** The stand-in copilot_bridge.py: logs each start (pid) to BRIDGE_LOG and answers base. */
export function bridgeStub(base: string): string {
  return 'import os\n\ndef start_background(state_dir=None):\n'
    + '    with open(os.environ["BRIDGE_LOG"], "a") as f:\n        f.write(f"{os.getpid()}\\n")\n'
    + `    return '${base}'\n`;
}

/**
 * PHP's README without the sections the TypeScript port does not write yet: "What this workflow does" and the
 * "This folder" heading (README docs, merged 35b75f2d; K-22 in docs/backend-parity-tracker.md). Everything else in
 * it, the Copilot sections included, stays. COPILOT_README_FULL=1 keeps the README whole.
 */
export function withoutK22(readme: string): string {
  if (process.env.COPILOT_README_FULL === '1') return readme;
  const L = readme.split('\n');
  const out: string[] = [];
  for (let i = 0; i < L.length; i++) {
    if (L[i] === '## What this workflow does') {
      while (i < L.length && L[i] !== '## This folder') i++;
    }
    if (L[i] === '## This folder' && L[i + 1] === '') {
      i++;
      continue;
    }
    out.push(L[i]);
  }
  return out.join('\n');
}


/** Where two texts first differ: line number and both lines. */
export function firstDiff(got: string, want: string): string {
  const g = got.split('\n');
  const w = want.split('\n');
  for (let i = 0; i < Math.max(g.length, w.length); i++) {
    if (g[i] !== w[i]) {
      return `line ${i + 1} (TS ${g.length} lines, PHP ${w.length})\n  TS : ${JSON.stringify(g[i])}\n  PHP: ${JSON.stringify(w[i])}`;
    }
  }
  return 'same lines, different bytes';
}


/** A PHP and a TypeScript file map compared byte for byte (stamps masked, PHP's README without K-22): '' or the first difference. */
export function sameAsPhp(got: Record<string, string>, want: Record<string, string>, mask: (s: string) => string): string {
  if (JSON.stringify(Object.keys(got)) !== JSON.stringify(Object.keys(want))) {
    return `files differ: TS ${JSON.stringify(Object.keys(got))} PHP ${JSON.stringify(Object.keys(want))}`;
  }
  for (const p of Object.keys(want)) {
    const b = mask(p.endsWith('README.md') ? withoutK22(want[p]) : want[p]);
    const a = mask(got[p]);
    if (a !== b) return `${p} differs from PHP: ${firstDiff(a, b)}`;
  }
  return '';
}

/**
 * testKeysModeUnchanged's snapshot check (backend/tests/fixtures/<target>_keys_before_copilot.json: PHP's sha256 of
 * each keys-mode file, taken before Copilot mode existed). Two kinds of file are not checked against a hash:
 * README.md (the TypeScript README lacks "What this workflow does", K-22, before and after Copilot mode alike) and a
 * file that bakes the compile date (A2A's WORKFLOW_VERSION = "<id>-<Ymd>": its hash holds the day the snapshot was
 * taken, in PHP's timezone). A dated file is compared with PHP's own keys output of today instead, byte for byte.
 * Returns the file names checked each way.
 */
export function assertKeysSnapshot(files: Record<string, string>, snapshot: Record<string, string>,
  phpFiles: Record<string, string> | null, label: string): { hashed: string[]; againstPhp: string[] } {
  const dated = (c: string) => /WORKFLOW_VERSION = "\d+-\d{8}"/.test(c);
  const s = stamp(files);
  const got: Record<string, string> = {};
  const want: Record<string, string> = {};
  const againstPhp: string[] = [];
  for (const [p, c] of Object.entries(s)) {
    if (p === 'README.md') continue;
    if (dated(c)) {
      againstPhp.push(p);
      continue;
    }
    got[p] = sha256(c);
  }
  for (const [p, h] of Object.entries(snapshot)) if (p !== 'README.md' && got[p] !== undefined) want[p] = h;
  // Same files as the snapshot (README and dated files aside), same hashes.
  const expectedNames = Object.keys(snapshot).filter((p) => p !== 'README.md' && !againstPhp.includes(p));
  if (JSON.stringify(Object.keys(got)) !== JSON.stringify(expectedNames)) {
    throw new Error(`${label}: files ${JSON.stringify(Object.keys(got))} != snapshot ${JSON.stringify(expectedNames)}`);
  }
  for (const p of Object.keys(got)) {
    if (got[p] !== want[p]) throw new Error(`${label}: ${p} is not the keys output before Copilot mode`);
  }
  if (againstPhp.length > 0) {
    if (phpFiles === null) throw new Error(`${label}: ${againstPhp.join(', ')} bake the date; no PHP to compare with`);
    for (const p of againstPhp) {
      const mask = (x: string) => x.replace(/^(\s*Generated:).*$/gm, '$1');
      if (mask(files[p]) !== mask(phpFiles[p] ?? '')) throw new Error(`${label}: ${p} differs from PHP's keys output`);
    }
  }
  return { hashed: Object.keys(got), againstPhp };
}

/**
 * The E2E scenarios AdkCopilotTest, MafCopilotTest and NooaCopilotTest each run (opt-in: process.env[flag] === '1'
 * and the python exists): the relay compiled in every form answers through COPILOT_BASE_URL with each node's own
 * model; the playbook package (its gate answered by PLAYBOOK_GATE_MODE=auto) too; without COPILOT_BASE_URL the
 * program starts one bridge (a stand-in that logs each start), and an A2A agent server started alone its own.
 */
export function defineCopilotE2E(Gen: any, flag: string, py: string, prefix: string): void {
  const skip = process.env[flag] !== '1' ? `Set ${flag}=1 to run.` : !existsSync(py) ? 'venv python missing' : false;

  test('testCompiledProgramsAnswerThroughCopilotBaseUrl', { skip }, async () => {
    const tmp = tmpDir(prefix);
    const { proc, base } = await startFakeModel(py, `${tmp}/llm.jsonl`);
    try {
      const env = { COPILOT_BASE_URL: base, SYNERGYAI_OUTPUT_ROOT: `${tmp}/outputs`, RUNS_DIR: `${tmp}/runs`, A2A_BASE_PORT: String(await freePort()) };
      for (const [form, entryIn] of [['single', null], ['modular', 'workflow.py'], ['a2a', 'orchestrator.py']] as const) {
        const files = await compileTarget(relay(), Gen, form, 'copilot');
        const entry = entryIn ?? Object.keys(files)[0];
        writeFiles(`${tmp}/${form}`, files);
        const [rc, consoleText] = runProgram([py, entry, 'go'], `${tmp}/${form}`, env);
        process.stdout.write(`\n--- ${form} ---\n${consoleText.slice(-1200)}\n`);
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

  test('testPlaybookAnswersThroughCopilotBaseUrl', { skip }, async () => {
    const tmp = tmpDir(prefix);
    const { proc, base } = await startFakeModel(py, `${tmp}/llm.jsonl`);
    try {
      const r = await compile(playbookWorkflow(), Gen, 'modular', 'copilot');
      assert.ok(r.ok, r.error);
      writeFiles(`${tmp}/pb`, codeMap(r.result));
      const [rc, consoleText] = runProgram([py, 'workflow.py', 'go'], `${tmp}/pb`, { COPILOT_BASE_URL: base,
        PLAYBOOK_GATE_MODE: 'auto', SYNERGYAI_OUTPUT_ROOT: `${tmp}/outputs`, RUNS_DIR: `${tmp}/runs` });
      process.stdout.write(`\n--- playbook package ---\n${consoleText.slice(-800)}\n`);
      assert.equal(rc, 0, consoleText);
      assert.ok(consoleText.includes('answer from fake-pb after tool'));
    } finally {
      proc.kill('SIGKILL');
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('testBridgeStartedByTheProgram', { skip }, async () => {
    const tmp = tmpDir(prefix);
    const { proc, base } = await startFakeModel(py, `${tmp}/llm.jsonl`);
    try {
      for (const [form, entryIn] of [['single', null], ['modular', 'workflow.py'], ['a2a', 'orchestrator.py']] as const) {
        const files = await compileTarget(relay(), Gen, form, 'copilot');
        const entry = entryIn ?? Object.keys(files)[0];
        files['copilot_bridge.py'] = bridgeStub(base);
        writeFiles(`${tmp}/${form}`, files);
        const log = `${tmp}/${form}_bridge.log`;
        const [rc, consoleText] = runProgram([py, entry, 'go'], `${tmp}/${form}`, { BRIDGE_LOG: log,
          SYNERGYAI_OUTPUT_ROOT: `${tmp}/outputs`, RUNS_DIR: `${tmp}/runs`, A2A_BASE_PORT: String(await freePort()) });
        process.stdout.write(`\n--- ${form}, bridge started by the program ---\n${consoleText.slice(-1200)}\n`);
        assert.equal(rc, 0, consoleText);
        assert.ok(consoleText.includes('answer from gpt-5'), form);
        assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1, `${form}: one bridge for the whole run`);
      }
      // An agent server started alone (orchestrator.py --no-spawn): no COPILOT_BASE_URL, its own bridge.
      const server = readdirSync(`${tmp}/a2a/servers`).filter((f) => f.endsWith('.py')).sort()[0];
      const log = `${tmp}/alone_bridge.log`;
      const p = spawn(py, [`servers/${server}`, '--port', String(await freePort())], { cwd: `${tmp}/a2a`, stdio: 'ignore',
        env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', BRIDGE_LOG: log } });
      try {
        for (let i = 0; i < 300 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 100));
        assert.ok(existsSync(log), 'an agent server alone starts its own bridge');
        assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1);
      } finally {
        p.kill('SIGKILL');
      }
    } finally {
      proc.kill('SIGKILL');
      rmSync(tmp, { recursive: true, force: true });
    }
  });
}

/** The top-level block of code starting with the line head (a def or a class), up to the next top-level line. */
export function topLevel(code: string, head: string): string {
  const from = code.indexOf('\n' + head);
  if (from < 0) throw new Error(`no top-level ${head}`);
  const rest = code.slice(from + 1);
  const m = /\n(?=[^\s#])/g;
  m.lastIndex = head.length;
  const hit = m.exec(rest);
  return (hit ? rest.slice(0, hit.index) : rest) + '\n';
}

/**
 * Review M1 (twin of CopilotFactoryProbe::run): runs an emitted model factory (system python3, every client class
 * recorded by a stand-in), then call with COPILOT_BASE_URL empty and set.
 */
export function probeFactory(block: string, call: string): { empty: string; emptyCalls: any[]; set: string; setCalls: any[] } {
  const probe = "import json, os, sys, types\nCALLS = []\n"
    + 'class _Rec:\n    def __init__(self, *a, **kw):\n        CALLS.append(kw)\n'
    + "_m = types.ModuleType('langchain_openai'); _m.ChatOpenAI = _Rec; sys.modules['langchain_openai'] = _m\n"
    + "LiteLlm = _Rec; ReasoningRoundTripClient = _Rec; AnthropicClient = _Rec\nMODEL_NAME_OVERRIDE = ''\n"
    + block + '\n'
    + `def attempt():\n    try:\n        ${call}\n        return 'built'\n    except RuntimeError as e:\n        return 'ERROR ' + str(e)\n`
    + "os.environ['COPILOT_BASE_URL'] = ''\nprint(attempt())\nprint(json.dumps(CALLS))\n"
    + "os.environ['COPILOT_BASE_URL'] = 'http://127.0.0.1:9/v1'\nprint(attempt())\nprint(json.dumps(CALLS))\n";
  const f = path.join(tmpdir(), `copilot_probe_${process.pid}_${randomBytes(4).toString('hex')}.py`);
  writeFileSync(f, probe);
  const r = spawnSync('python3', [f], { encoding: 'utf8' });
  rmSync(f, { force: true });
  const out = ((r.stdout ?? '') + (r.stderr ?? '')).trim().split('\n');
  if (r.status !== 0 || out.length !== 4) throw new Error(`probe failed (${r.status}):\n${out.join('\n')}`);
  return { empty: out[0], emptyCalls: JSON.parse(out[1]), set: out[2], setCalls: JSON.parse(out[3]) };
}

/** The probe's verdict: empty COPILOT_BASE_URL raises and builds nothing; set, one client is built. */
export function assertStopsWithoutBaseUrl(r: { empty: string; emptyCalls: any[]; set: string }, label = ''): void {
  assert.ok(r.empty.startsWith('ERROR GitHub Copilot: COPILOT_BASE_URL is empty'), `${label}: ${r.empty}`);
  assert.deepEqual(r.emptyCalls, [], `${label}: no client is built without the bridge`);
  assert.equal(r.set, 'built', label);
}
