// Settings → AI models and the wizard's keys step: "How should SynergyAI reach AI models?" (copilot-access.js).
// Also: a Copilot user's dispatchers never call /dispatch/route, an agent node switched to Copilot drops a model
// the plan does not list, and Hume EVI live voice is refused for a Copilot user.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (f) => readFileSync(fileURLToPath(new URL(`../assets/${f}`, import.meta.url)), 'utf8');
const json = (l) => JSON.parse(read(`i18n/${l}.json`));
const method = (src, name, prefix = '') => {
  const m = src.match(new RegExp(`\\n    ${prefix}${name}\\([^)]*\\) \\{[\\s\\S]*?\\n    \\}\\n`));
  assert.ok(m, `method ${name} not found`);
  return m[0];
};

const EN = json('en').copilot;

/** The block in a vm with a fake fetch; `answers` maps "METHOD /path" to a JSON body. */
function block(answers, opts = {}) {
  const calls = [];
  const timers = [];
  const ctx = vm.createContext({
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearInterval: () => {},
    Math, Date, JSON, String, Object, Array, Promise,
    localStorage: { getItem: () => 'jwt' },
    fetch: async (url, init = {}) => {
      const key = `${init.method || 'GET'} ${url.replace('/api', '')}`;
      calls.push({ key, body: init.body ? JSON.parse(init.body) : undefined });
      const body = answers[key] ?? { success: false, error: 'no answer' };
      return { ok: body.success !== false, status: body.success === false ? 502 : 200, json: async () => body };
    },
  });
  ctx.window = ctx;
  ctx.apiUrl = (p) => '/api' + p;
  vm.runInContext(read('js/copilot-access.js'), ctx);
  const host = { innerHTML: '', addEventListener() {}, querySelector: () => null };
  const choices = [];
  const b = new ctx.CopilotAccessBlock({ t: (k) => EN[k.replace('copilot.', '')] ?? k, onChoice: (c) => choices.push(c), ...opts });
  b.mount(host);
  return { b, host, calls, timers, choices };
}

const STATE = { success: true, chosen: false, connected: false, login: null, models: 0, model_ids: [], model: null };
const CONNECTED = { success: true, chosen: true, connected: true, login: 'jdoe', models: 2, model_ids: ['auto', 'gpt-5.2'], model: 'gpt-5.2' };

test('the block shows both choices; Copilot shows the account and model count', async () => {
  const { b, host, choices } = block({ 'GET /settings/copilot': CONNECTED }, { withModel: true, withSave: true });
  await b.load();
  assert.match(host.innerHTML, /How should SynergyAI reach AI models\?/);
  assert.match(host.innerHTML, /My own provider keys/);
  assert.match(host.innerHTML, /value="copilot" data-cpa="choice" checked/);
  assert.match(host.innerHTML, /Connected as jdoe · 2 models/);
  assert.match(host.innerHTML, /<option value="gpt-5\.2" selected>/);
  assert.match(host.innerHTML, /data-cpa="disconnect"/);
  assert.deepEqual(choices, [true], 'the host hides the key fields');
});

test('Connect shows GitHub code and link, then the account once signed in', async () => {
  const answers = {
    'GET /settings/copilot': { ...STATE },
    'POST /settings/copilot/connect': { success: true, user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900 },
    'GET /settings/copilot/connect': { success: true, state: 'pending' },
  };
  const { b, host, calls, timers } = block(answers);
  await b.load();
  b._change({ target: { matches: (q) => q === '[data-cpa="choice"]', value: 'copilot' } });
  assert.match(host.innerHTML, /Connect GitHub Copilot/);
  assert.match(host.innerHTML, /font-bold[^"]*">Connect GitHub Copilot: until then/, 'bold warning at the place of action');
  assert.match(host.innerHTML, /type="password"[^>]*data-cpa="token"/, 'the token field is masked');

  await b.connect();
  assert.match(host.innerHTML, /Enter the code <strong[^>]*>ABCD-1234<\/strong> <button[^>]*data-cpa="copy"[^>]*aria-label="Copy the code"[^>]*>📋<\/button> at <a href="https:\/\/github\.com\/login\/device"/);
  assert.equal(timers.length, 1);
  await timers[0]();
  assert.match(host.innerHTML, /ABCD-1234/, 'still pending');

  answers['GET /settings/copilot/connect'] = { success: true, state: 'connected', login: 'jdoe', models: 2 };
  answers['GET /settings/copilot'] = { ...CONNECTED, chosen: false };
  await timers[0]();
  assert.match(host.innerHTML, /Connected as jdoe · 2 models/);
  assert.doesNotMatch(host.innerHTML, /ABCD-1234/);
  assert.deepEqual(calls.map((c) => c.key), ['GET /settings/copilot', 'POST /settings/copilot/connect',
    'GET /settings/copilot/connect', 'GET /settings/copilot/connect', 'GET /settings/copilot']);
});

test('a failed sign-in says why, in bold, where the user acted', async () => {
  const { b, host, timers } = block({
    'GET /settings/copilot': { ...STATE, chosen: true },
    'POST /settings/copilot/connect': { success: true, user_code: 'X', verification_uri: 'https://github.com/login/device', expires_in: 900 },
    'GET /settings/copilot/connect': { success: true, state: 'failed', reason: 'not authorized to use this Copilot feature' },
  });
  await b.load();
  await b.connect();
  await timers[0]();
  assert.match(host.innerHTML, /font-bold[^"]*" role="alert">not authorized to use this Copilot feature/);
});

test('Save sends a pasted token once, then the choice and model; the token is gone afterwards', async () => {
  const answers = {
    'GET /settings/copilot': { ...STATE },
    'POST /settings/copilot/token': { success: true, state: 'connected', login: 'jdoe', models: 2 },
    'POST /settings/copilot': { success: true, chosen: true },
  };
  const { b, host, calls } = block(answers, { withSave: true });
  await b.load();
  b._change({ target: { matches: (q) => q === '[data-cpa="choice"]', value: 'copilot' } });
  b.s.token = 'github_pat_PASTED';
  answers['GET /settings/copilot'] = CONNECTED;
  const res = await b.save();
  assert.equal(res.ok, true);
  assert.deepEqual(calls.slice(1).map((c) => [c.key, c.body]), [
    ['POST /settings/copilot/token', { token: 'github_pat_PASTED' }],
    ['POST /settings/copilot', { chosen: true }],
    ['GET /settings/copilot', undefined],
  ]);
  assert.doesNotMatch(host.innerHTML, /github_pat_/);
  assert.match(host.innerHTML, /Saved\./);
});

test('switching back to provider keys saves chosen=false and shows the key fields', async () => {
  const answers = { 'GET /settings/copilot': CONNECTED, 'POST /settings/copilot': { success: true, chosen: false } };
  const { b, calls, choices } = block(answers, { withSave: true });
  await b.load();
  b._change({ target: { matches: (q) => q === '[data-cpa="choice"]', value: 'keys' } });
  assert.deepEqual(choices, [true, false]);
  answers['GET /settings/copilot'] = { ...CONNECTED, chosen: false };
  await b.save();
  assert.deepEqual(calls.find((c) => c.key === 'POST /settings/copilot').body, { chosen: false });
  assert.equal(calls.some((c) => c.key === 'POST /settings/copilot/token'), false);
});

test('the eye shows and hides the token', async () => {
  const { b, host } = block({ 'GET /settings/copilot': { ...STATE, chosen: true } });
  await b.load();
  await b._click({ target: { closest: () => ({ dataset: { cpa: 'eye' } }) } });
  assert.match(host.innerHTML, /type="text"[^>]*data-cpa="token"/);
});

test('i18n: every key the block uses exists in en/es/fr and in the wizard, with the brief\'s English', () => {
  const used = [...new Set([...read('js/copilot-access.js').matchAll(/'(copilot\.\w+)'/g)].map((m) => m[1]))];
  assert.ok(used.length > 10);
  const wizard = read('js/pwa-install-prompt.js');
  for (const l of ['en', 'es', 'fr']) {
    const c = json(l).copilot;
    for (const k of used) assert.equal(typeof c[k.slice(8)], 'string', `${l} ${k}`);
    assert.equal(typeof c.title, 'string');
    assert.equal(typeof c.noVoice, 'string');
    for (const k of used) assert.ok(wizard.includes(`"${k}": ${JSON.stringify(c[k.slice(8)])}`), `wizard ${l} ${k}`);
  }
  assert.equal(EN.choiceTitle, 'How should SynergyAI reach AI models?');
  assert.equal(EN.keys, 'My own provider keys');
  assert.equal(EN.copilot, 'GitHub Copilot');
  assert.equal(EN.connect, 'Connect GitHub Copilot');
  assert.equal(EN.enterCode, 'Enter the code {code} at {link}');
  assert.equal(EN.connected, 'Connected as {login} · {n} models');
  assert.equal(EN.pasteToken, 'Or paste a fine-grained token with “Copilot Requests”');
  assert.equal(EN.noVoice, 'Not available with GitHub Copilot: Copilot does not offer live voice.');
  for (const l of ['en', 'es', 'fr']) assert.doesNotMatch(JSON.stringify(json(l).copilot), /\.env/);
});

const weSrc = read('js/workflow-editor.js');

test('agent node switched to Copilot: a model the plan does not list becomes the plan\'s pick', () => {
  const ctx = vm.createContext({});
  vm.runInContext(`this.o = {${method(weSrc, '_modelOnProviderChange')}};`, ctx);
  const o = Object.assign(ctx.o, { providers: [{ name: 'copilot', model: 'auto', supported_models: ['auto', 'gpt-5.2'] }] });
  assert.equal(o._modelOnProviderChange('copilot', 'claude-sonnet-4-5'), '');
  assert.equal(o._modelOnProviderChange('copilot', 'gpt-5.2'), 'gpt-5.2');
  assert.equal(o._modelOnProviderChange('claude', 'claude-sonnet-4-5'), 'claude-sonnet-4-5', 'other providers keep it');
});

test('agent form of a node stored with another provider lists the Copilot plan, preselecting the user\'s model', () => {
  const ctx = vm.createContext({});
  vm.runInContext(`this.o = {${method(weSrc, '_agentFormModelOptions')}, ${method(weSrc, '_modelOnProviderChange')}, ${method(weSrc, '_playbookModelOptions')}};`, ctx);
  const o = Object.assign(ctx.o, {
    providers: [{ name: 'copilot', model: 'gpt-5.2', supported_models: ['auto', 'gpt-5.2'] }],
    _modelCatalog: { deepseek: [{ id: 'deepseek-v4-pro' }] },
    escapeHtml: (x) => String(x),
  });
  const html = o._agentFormModelOptions({ provider: 'deepseek', model: 'deepseek-v4-flash' });
  assert.doesNotMatch(html, /deepseek/);
  assert.match(html, /<option value="gpt-5\.2" selected>/);
  assert.match(html, /<option value="auto" >/);
  // A plan model already stored stays; a node on a listed provider is unchanged.
  assert.match(o._agentFormModelOptions({ provider: 'deepseek', model: 'auto' }), /<option value="auto" selected>/);
  assert.match(o._agentFormModelOptions({ provider: 'copilot', model: 'auto' }), /<option value="auto" selected>/);
});

test('a Copilot user\'s dispatchers route with their model: the list carries model_only, no /dispatch/route', async () => {
  const ctx = vm.createContext({});
  ctx.window = ctx;
  vm.runInContext(read('js/decision-routing.js'), ctx);
  const src = method(weSrc, '_decisionList', 'async ');
  vm.runInContext(`this.o = {${src}};`, ctx);
  const o = Object.assign(ctx.o, { apiBase: '/api', getAuthHeaders: () => ({}) });
  ctx.fetch = async () => ({ ok: true, json: async () => ({ success: true, default: null, providers: [], model_only: true }) });
  const list = await o._decisionList();
  assert.equal(list.model_only, true);
  assert.equal(ctx.DecisionRouting.effectiveKey('jev', list), null, 'a stored decision provider still routes with the model');
  // The run calls /dispatch/route only when effectiveKey is not null.
  assert.match(weSrc, /const key = window\.DecisionRouting\.effectiveKey\(data\.settings\?\.routing_mode, list\);\n\s+if \(key !== null\) \{/);
});

test('Hume EVI live voice is refused for a Copilot user', () => {
  const chatSrc = read('js/chat.js');
  const ctx = vm.createContext({});
  ctx.window = ctx;
  vm.runInContext(`this.o = {${method(chatSrc, '_eviRefusal')}};`, ctx);
  assert.equal(Object.assign(ctx.o, { providers: [{ name: 'copilot' }] })._eviRefusal(), EN.noVoice);
  assert.equal(Object.assign(ctx.o, { providers: [{ name: 'claude' }] })._eviRefusal(), null);
  assert.match(chatSrc, /async connectToEVI\(\) \{\n\s+const refused = this\._eviRefusal\(\);/);
  assert.match(chatSrc, /if \(providerName === 'evi'\) \{\n\s+const refused = this\._eviRefusal\(\);/);
});

test('not offered on this install: no Copilot choice; a user switched before is told why and switched back on Save', async () => {
  const none = block({ 'GET /settings/copilot': { success: true, available: false, chosen: false } }, { withSave: true });
  await none.b.load();
  assert.equal(none.host.innerHTML, '');
  assert.equal(none.b.isCopilot(), false);
  assert.equal(none.b.needsSave(), false);
  assert.deepEqual(none.choices, [false]);

  const answers = { 'GET /settings/copilot': { success: true, available: false, chosen: true }, 'POST /settings/copilot': { success: true, chosen: false } };
  const was = block(answers, { withSave: true });
  await was.b.load();
  assert.match(was.host.innerHTML, /font-bold[^"]*">GitHub Copilot is available in the individual edition\./);
  assert.doesNotMatch(was.host.innerHTML, /data-cpa="choice"/);
  assert.equal(was.b.needsSave(), true);
  answers['GET /settings/copilot'] = { success: true, available: false, chosen: false };
  assert.equal((await was.b.save()).ok, true);
  assert.deepEqual(was.calls.find((c) => c.key === 'POST /settings/copilot').body, { chosen: false });
});

test('Settings: the provider-keys Save also saves the choice when the radio differs from it', async () => {
  const src = read('js/settings-panel.js');
  const order = [];
  const ctx = vm.createContext({
    console, JSON, Object,
    document: { getElementById: () => null },
    fetch: async () => { order.push('keys'); return { ok: true, json: async () => ({ success: true }) }; },
  });
  ctx.window = ctx;
  vm.runInContext(`this.o = {${method(src, 'saveApiKeys', 'async ')}};`, ctx);
  const panel = (needs, ok = true) => Object.assign(Object.create(ctx.o), {
    providers: ['claude'], allKeyProviders: () => ['claude'], providerLocked: {}, notes: [],
    getUserId: () => 2, getAuthToken: () => 't', apiBaseUrl: '/api', t: (k) => EN[k.slice(8)] ?? k,
    loadApiKeys() {}, showNotification(m, kind) { this.notes.push(kind); },
    copilotBlock: { needsSave: () => needs, save: async () => { order.push('copilot'); return ok ? { ok: true } : { ok: false, error: 'x' }; } },
  });

  // getElementById is null: endpoints/prompts are empty, so saveApiKeys stops at "No changes" — after the choice.
  await panel(true).saveApiKeys();
  assert.deepEqual(order, ['copilot']);

  order.length = 0;
  await panel(false).saveApiKeys();
  assert.deepEqual(order, [], 'radio matches the saved choice: nothing extra');

  order.length = 0;
  const p = panel(true, false);
  await p.saveApiKeys();
  assert.deepEqual(order, ['copilot'], 'a failed choice save stops the keys save');
  assert.deepEqual(p.notes, ['error']);
});
