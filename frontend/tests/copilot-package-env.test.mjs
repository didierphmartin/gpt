// A compiled GitHub Copilot program signs in with COPILOT_GITHUB_TOKEN from its own .env: the editor's key sync
// writes the bridge's sign-in (GET /settings/copilot/package-token) instead of provider and router keys, keeps the
// MCP headers and every line already there, and never prints the token. No token: nothing written for it, and the
// user is told the program uses the machine's GitHub login.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const src = readFileSync(fileURLToPath(new URL('../assets/js/workflow-editor.js', import.meta.url)), 'utf8');
const method = (name) => {
  const m = src.match(new RegExp(`\\n    (?:async )?${name}\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}\\n`));
  assert.ok(m, `method ${name} not found`);
  return m[0].trim();
};
const TOKEN = 'gho_PACKAGETOKENSECRET';

/** An editor with only the key sync, over a fake folder (one .env) and a fake backend. */
function editor({ env, tokenAnswer = { success: true, token: TOKEN }, tokenStatus = 200 }) {
  const files = env == null ? {} : { '.env': env };
  const fetched = [];
  const printed = [];
  const notices = [];
  const dir = {
    async getFileHandle(name, opts = {}) {
      if (!(name in files) && !opts.create) throw new Error('NotFound');
      return {
        async getFile() { return { text: async () => files[name] }; },
        async createWritable() {
          let buf = '';
          return { async write(t) { buf += t; }, async close() { files[name] = buf; } };
        },
      };
    },
  };
  const backend = {
    '/api/admin/llm-settings': { status: 200, body: { providers: [{ provider_key: 'claude', api_key: 'sk-ant-NEW', enabled: true }] } },
    '/api/settings/copilot/package-token': { status: tokenStatus, body: tokenAnswer },
  };
  const out = (...a) => printed.push(a.map(String).join(' '));
  const ctx = vm.createContext({
    window: {
      localFs: { isSupported: () => true, resolvePath: async () => dir },
      DecisionRouting: { envPlan: () => ({ set: { JEV_API_KEY: 'jev-1' }, drop: [] }) },
      mcpClient: { getUserId: () => 2, request: async () => ({ servers: [{ name: 'Outlook', headers: { 'X-Outlook-Account': 'k1' } }] }) },
      CodeNode: { slug: (s) => s.toLowerCase() },
    },
    fetch: async (url) => {
      fetched.push(url);
      const r = backend[url];
      return { ok: r.status === 200, status: r.status, json: async () => r.body };
    },
    console: { log: out, warn: out, error: out, info: out, debug: out },
  });
  vm.runInContext(`this.o = {${['_syncRunnerEnv', '_copilotPackageToken', '_takeCompileNotice', '_writeCopilotBridge',
    '_generateAndWriteScript', 'generateMafScript'].map(method).join(', ')}};`, ctx);
  Object.assign(ctx.o, {
    apiBase: '/api',
    currentWorkflowIsRobot: false,
    getAuthHeaders: () => ({}),
    _decisionList: async () => [],
    t: (k) => k,
    showNotification: (msg, type) => notices.push([msg, type]),
    escapeHtml: (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;'),
  });
  return { o: ctx.o, ctx, files, fetched, printed, notices, backend };
}

const SHARED = ['# shared by every compiled program', 'OPENAI_API_KEY=sk-old', 'JEV_API_KEY=jev-old', 'MY_SETTING=1', 'MCP_HEADERS_OUTLOOK={"old":1}', ''].join('\n');

test('a Copilot package gets COPILOT_GITHUB_TOKEN, no provider or router keys; MCP headers and other lines stay', async () => {
  const e = editor({ env: SHARED });
  await e.o._syncRunnerEnv('python/scripts', 'copilot');
  const lines = e.files['.env'].split('\n');
  assert.ok(lines.includes(`COPILOT_GITHUB_TOKEN=${TOKEN}`));
  assert.ok(lines.includes('MCP_HEADERS_OUTLOOK={"X-Outlook-Account":"k1"}'), 'MCP headers refreshed');
  // Lines already in the shared file are kept as they were (another program may use them); nothing is added.
  assert.ok(lines.includes('OPENAI_API_KEY=sk-old'));
  assert.ok(lines.includes('JEV_API_KEY=jev-old'));
  assert.ok(lines.includes('MY_SETTING=1'));
  assert.ok(lines.includes('# shared by every compiled program'));
  assert.ok(!lines.includes('ANTHROPIC_API_KEY=sk-ant-NEW'));
  assert.ok(!lines.some((l) => /^ANTHROPIC_API_KEY=/.test(l)));
  assert.ok(!e.fetched.includes('/api/admin/llm-settings'), 'provider keys are not even read');
  assert.deepEqual(e.notices, []);
});

test('the token is never printed', async () => {
  const e = editor({ env: SHARED });
  await e.o._syncRunnerEnv('python/scripts/pkg', 'copilot');
  assert.ok(e.printed.length > 0, 'the sync logs its count');
  for (const line of e.printed) assert.ok(!line.includes(TOKEN), line);
});

test('a second compile replaces the token line instead of adding one', async () => {
  const e = editor({ env: `${SHARED}COPILOT_GITHUB_TOKEN=gho_OLD\n` });
  await e.o._syncRunnerEnv('python/scripts', 'copilot');
  const tokenLines = e.files['.env'].split('\n').filter((l) => l.startsWith('COPILOT_GITHUB_TOKEN='));
  assert.deepEqual(tokenLines, [`COPILOT_GITHUB_TOKEN=${TOKEN}`]);
});

test('no token (200, null): an older token line goes, MCP headers still written, the user is told', async () => {
  const e = editor({ env: `${SHARED}COPILOT_GITHUB_TOKEN=gho_OLD\n`, tokenAnswer: { success: true, token: null } });
  await e.o._syncRunnerEnv('python/scripts', 'copilot');
  assert.ok(!/COPILOT_GITHUB_TOKEN=/.test(e.files['.env']), 'the program then signs in with the machine login, as the notice says');
  assert.ok(e.files['.env'].includes('MCP_HEADERS_OUTLOOK={"X-Outlook-Account":"k1"}'));
  assert.ok(e.files['.env'].includes('OPENAI_API_KEY=sk-old'), 'shared provider keys stay');
  assert.equal(e.o._compileNotice, 'workflow.output.copilotNoToken');
  assert.deepEqual(e.notices, [], 'no corner toast');
});

test('token not readable (403/502): a token line already there stays, and the user is told so', async () => {
  for (const [answer, status] of [[{ success: false, error: 'x' }, 403], [{ success: false }, 502]]) {
    const e = editor({ env: `${SHARED}COPILOT_GITHUB_TOKEN=gho_OLD\n`, tokenAnswer: answer, tokenStatus: status });
    await e.o._syncRunnerEnv('python/scripts', 'copilot');
    assert.ok(e.files['.env'].includes('COPILOT_GITHUB_TOKEN=gho_OLD'));
    assert.ok(e.files['.env'].includes('MCP_HEADERS_OUTLOOK={"X-Outlook-Account":"k1"}'));
    assert.equal(e.o._compileNotice, 'workflow.output.copilotTokenUnread');
  }
});

test('the notice is a bold >=14px block for the next view, taken once; a token clears it', async () => {
  const e = editor({ env: SHARED, tokenAnswer: { success: true, token: null } });
  await e.o._syncRunnerEnv('python/scripts', 'copilot');
  const html = e.o._takeCompileNotice();
  assert.match(html, /font-weight:700/);
  assert.match(html, /font-size:14px/);
  assert.match(html, /workflow\.output\.copilotNoToken/);
  assert.equal(e.o._takeCompileNotice(), '');
  e.backend['/api/settings/copilot/package-token'] = { status: 200, body: { success: true, token: TOKEN } };
  e.o._compileNotice = 'stale';
  await e.o._syncRunnerEnv('python/scripts', 'copilot');
  assert.equal(e.o._takeCompileNotice(), '');
});

test('the views a compile opens show the notice: code view, run output, run overlays', () => {
  for (const name of ['_showLangGraphCodeModal', '_openRunOutputModal', '_runCompiled', '_runListening']) {
    assert.match(method(name), /this\._takeCompileNotice\(\)/, name);
  }
});

const BRIDGE = { path: 'copilot_bridge.py', code: '# the bridge\n' };

test('Generate (single file, MAF): a Copilot compile writes copilot_bridge.py beside the script', async () => {
  for (const llmAccess of ['copilot', 'keys']) {
    const e = editor({ env: SHARED });
    const files = [{ path: 'wf_maf.py', code: 'print(1)\n' }, { path: 'README.md', code: '#' }, ...(llmAccess === 'copilot' ? [BRIDGE] : [])];
    files.llmAccess = llmAccess;
    let shown = null;
    Object.assign(e.o, {
      currentWorkflowId: 64,
      _showGeneratingOverlay: () => ({ close() {} }),
      _persistIfDirty: async () => {},
      _ensureRunnerReady: async () => true,
      _singleFiles: async () => files,
      _showLangGraphCodeModal: (p) => { shown = p; },
    });
    e.ctx.window.localFs.getRootHandle = async () => ({ name: 'synergyAI' });
    e.ctx.alert = (m) => assert.fail(String(m));
    await e.o.generateMafScript();
    assert.equal(e.files['wf_maf.py'], 'print(1)\n');
    assert.equal(e.files['copilot_bridge.py'], llmAccess === 'copilot' ? '# the bridge\n' : undefined, llmAccess);
    assert.ok(shown);
  }
});

test('Run (single file): the raw download says Copilot, so the bridge is fetched and written too', async () => {
  const e = editor({ env: SHARED });
  const asked = [];
  e.ctx.fetch = async (url) => {
    if (url.includes('download=1')) {
      return { ok: true, text: async () => 'print(2)\n',
        headers: { get: (h) => ({ 'content-disposition': 'attachment; filename="wf.py"', 'x-llm-access': 'copilot' })[h.toLowerCase()] ?? null } };
    }
    const r = e.backend[url];
    return { ok: r.status === 200, status: r.status, json: async () => r.body };
  };
  Object.assign(e.o, { currentWorkflowId: 64, _singleFiles: async (t) => { asked.push(t); return [{ path: 'wf.py', code: 'print(2)\n' }, BRIDGE]; } });
  e.ctx.alert = (m) => assert.fail(String(m));
  assert.equal(await e.o._generateAndWriteScript('generate-nooa', 'workflow_nooa.py'), 'wf.py');
  assert.equal(e.files['wf.py'], 'print(2)\n');
  assert.equal(e.files['copilot_bridge.py'], '# the bridge\n');
  assert.deepEqual(asked, ['nooa']);
  assert.ok(e.files['.env'].includes(`COPILOT_GITHUB_TOKEN=${TOKEN}`));
});

test('a keys package is unchanged: provider and router keys, no Copilot token', async () => {
  const e = editor({ env: SHARED });
  await e.o._syncRunnerEnv('python/scripts', 'keys');
  const lines = e.files['.env'].split('\n');
  assert.ok(lines.includes('ANTHROPIC_API_KEY=sk-ant-NEW'));
  assert.ok(lines.includes('JEV_API_KEY=jev-1'));
  assert.ok(!e.fetched.includes('/api/settings/copilot/package-token'));
  assert.ok(!/COPILOT_GITHUB_TOKEN/.test(e.files['.env']));
});

test('the notices name no .env and exist in en/es/fr', () => {
  for (const lang of ['en', 'es', 'fr']) {
    const j = JSON.parse(readFileSync(fileURLToPath(new URL(`../assets/i18n/${lang}.json`, import.meta.url)), 'utf8'));
    for (const key of ['copilotNoToken', 'copilotTokenUnread']) {
      const msg = j.workflow.output[key];
      assert.equal(typeof msg, 'string', `${lang} ${key}`);
      assert.ok(!/\.env/.test(msg), `${lang} ${key}`);
    }
  }
});

test('every compile path passes the compile\'s llm_access to the key sync', () => {
  const calls = [...src.matchAll(/this\._syncRunnerEnv\(([^)]*)\)/g)].map((m) => m[1]);
  assert.ok(calls.length >= 6);
  for (const args of calls) assert.match(args, /,\s*\S/, `_syncRunnerEnv(${args}) misses llmAccess`);
});
