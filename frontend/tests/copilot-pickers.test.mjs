// GitHub Copilot is one provider with many models: Verify/Compare offer one choice per model (the primary's own
// model disabled), the model goes with every request, an unconnected Copilot says why instead of sending, and the
// agent-node model select lists the plan's models with no "(provider default)".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (f) => readFileSync(fileURLToPath(new URL(`../assets/js/${f}`, import.meta.url)), 'utf8');
const method = (src, name) => {
  const m = src.match(new RegExp(`\\n    ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n    \\}\\n`));
  assert.ok(m, `method ${name} not found`);
  return m[0];
};

const chatSrc = read('chat.js');
const CHAT = ['_pickerModel', '_auxChoices', '_isPrimaryChoice', '_auxModel', '_auxLabel', '_firstAuxChoice', '_sendBlockedReason', 'getProviderDisplayName']
  .map((n) => method(chatSrc, n)).join(',');

function chat(providers, currentProvider) {
  const ctx = vm.createContext({});
  vm.runInContext(`this.o = {${CHAT}};`, ctx);
  return Object.assign(ctx.o, { providers, currentProvider });
}

const COPILOT = { name: 'copilot', display_name: 'GitHub Copilot', model: 'auto', available: true, supported_models: ['auto', 'claude-sonnet-5.5', 'gpt-5.2'] };
const DOWN = { name: 'copilot', display_name: 'GitHub Copilot', model: null, available: false, supported_models: [], error: "GitHub Copilot isn't connected." };

test('Copilot offers one Verify/Compare choice per model; only the primary model is the primary', () => {
  const c = chat([COPILOT], 'copilot');
  assert.deepEqual(Array.from(c._auxChoices(), (x) => x.model), ['auto', 'claude-sonnet-5.5', 'gpt-5.2']);
  assert.equal(c._isPrimaryChoice('copilot', 'auto'), true);
  assert.equal(c._isPrimaryChoice('copilot', 'gpt-5.2'), false);
  assert.deepEqual({ ...c._firstAuxChoice() }, { provider: 'copilot', model: 'claude-sonnet-5.5', label: 'GitHub Copilot · claude-sonnet-5.5' });
  assert.equal(c._auxModel('copilot', 'gpt-5.2'), 'gpt-5.2');
  assert.equal(c._auxLabel('copilot', 'gpt-5.2'), 'GitHub Copilot · gpt-5.2');
  assert.equal(c._pickerModel('copilot'), 'auto');
});

test('keys users keep one choice per provider and send no model', () => {
  const c = chat([{ name: 'claude', display_name: 'Claude', available: true }, { name: 'gemini', display_name: 'Gemini', available: true },
    { name: 'evi', display_name: 'EVI', available: true }], 'claude');
  assert.deepEqual(Array.from(c._auxChoices(), (x) => [x.provider, x.model]), [['claude', null], ['gemini', null]]);
  assert.equal(c._isPrimaryChoice('claude', null), true);
  assert.equal(c._isPrimaryChoice('gemini', null), false);
  assert.equal(c._firstAuxChoice().provider, 'gemini');
  assert.equal(c._auxModel('gemini', null), undefined);
  assert.equal(c._pickerModel('claude'), undefined);
  assert.equal(c._auxLabel('gemini', null), 'Gemini');
  assert.equal(c._sendBlockedReason(), null);
});

test('an unconnected Copilot blocks the send with its reason', () => {
  assert.equal(chat([DOWN], 'copilot')._sendBlockedReason(), DOWN.error);
  assert.equal(chat([DOWN], null)._sendBlockedReason(), DOWN.error, 'no provider picked because none is available');
  assert.equal(chat([COPILOT], 'copilot')._sendBlockedReason(), null);
});

const weSrc = read('workflow-editor.js');
function options(providers, catalog = {}) {
  const ctx = vm.createContext({});
  vm.runInContext(`this.o = {${method(weSrc, '_playbookModelOptions')}};`, ctx);
  return Object.assign(ctx.o, { providers, _modelCatalog: catalog, escapeHtml: (s) => String(s) });
}
const opts = (html) => [...html.matchAll(/<option value="([^"]*)" (selected)?/g)].map((m) => (m[2] ? `*${m[1]}` : m[1]));

test('agent-node model select: Copilot lists the plan, pre-selects its model, no provider default', () => {
  const o = options([COPILOT]);
  assert.deepEqual(opts(o._playbookModelOptions('copilot', '')), ['*auto', 'claude-sonnet-5.5', 'gpt-5.2']);
  assert.deepEqual(opts(o._playbookModelOptions('copilot', 'gpt-5.2')), ['auto', 'claude-sonnet-5.5', '*gpt-5.2']);
});

test('agent-node model select: catalog providers unchanged', () => {
  const o = options([COPILOT, { name: 'claude' }], { claude: [{ id: 'claude-sonnet-5.5', label: 'Sonnet' }] });
  assert.deepEqual(opts(o._playbookModelOptions('claude', '')), ['*', 'claude-sonnet-5.5']);
});
