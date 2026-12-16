import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Models checked before a run, in the editor (spec 2026-12-15-model-preflight-design): the node's warning text and
// the form's model select on GitHub Copilot.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const i18n = (lang) => JSON.parse(readFileSync(new URL(`../assets/i18n/${lang}.json`, import.meta.url), 'utf8'));
const en = i18n('en');

function makeEditor(providers) {
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx; ctx.self = ctx;
    vm.createContext(ctx);
    for (const f of ['workflow-node.js', 'model-check.js']) vm.runInContext(read(f), ctx);
    vm.runInContext(read('workflow-editor.js'), ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    const t = (key, vars = {}) => {
        const v = key.split('.').reduce((o, k) => (o ? o[k] : undefined), en);
        return typeof v === 'string' ? v.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? '')) : key;
    };
    Object.assign(ed, { providers, providersLoaded: providers != null, _modelCatalog: {}, t, escapeHtml: (x) => String(x) });
    return ed;
}

const copilot = [{ name: 'copilot', available: true, supported_models: ['claude-sonnet-5.5', 'gpt-5.2'], model: 'claude-sonnet-5.5' }];

test('Copilot form: a model outside the plan preselects the closest one, without a "(not in catalog)" entry', () => {
    const html = makeEditor(copilot)._playbookModelOptions('copilot', 'gpt-4o');
    assert.match(html, /<option value="gpt-5\.2" selected>/);
    assert.doesNotMatch(html, /not in catalog/);
    assert.doesNotMatch(html, /gpt-4o/);
});

test('the node warnings name the model and the provider', () => {
    const nodes = {
        1: { id: 1, name: 'start', data: { type: 'start' } },
        2: { id: 2, name: 'agent', data: { agent_name: 'Writer', provider: 'openai', model: 'gpt-4o' } },
        3: { id: 3, name: 'agent', data: { agent_name: 'Plain', provider: 'openai' } },
    };
    assert.deepEqual({ ...makeEditor(copilot)._modelWarnings(nodes) }, { 2: '⚠ gpt-4o from openai: not in your Copilot plan' });
    const off = makeEditor([{ name: 'openai', available: false }])._modelWarnings(nodes);
    assert.deepEqual({ ...off }, { 2: '⚠ gpt-4o from openai: no AI model connected', 3: '⚠ default model from openai: no AI model connected' });
    const keys = makeEditor([{ name: 'claude', available: true }, { name: 'openai', available: false }])._modelWarnings(nodes);
    assert.equal(keys[2], '⚠ gpt-4o from openai: openai not connected');
    assert.deepEqual({ ...makeEditor(null)._modelWarnings(nodes) }, {});   // providers not read yet: no warning
});

test('nodes that never call an LLM get no warning: twin steps, ingestion, realtime', () => {
    const nodes = {
        5: { id: 5, name: 'step', data: { type: 'step', name: 'Check' } },
        6: { id: 6, name: 'loader', data: { type: 'ingestion', ingestion_type: 'loader' } },
        7: { id: 7, name: 'realtime-start', class: 'realtime-start', data: { type: 'realtime-start' } },
        8: { id: 8, name: 'agent-template', data: { type: 'agent-template' } },
    };
    const off = makeEditor([{ name: 'openai', available: false }])._modelWarnings(nodes);
    assert.deepEqual(Object.keys(off), ['8']);   // an unconfigured template does call the LLM
});

test('every workflow.modelCheck key is in en, es and fr', () => {
    const keys = Object.keys(en.workflow.modelCheck || {});
    assert.deepEqual(keys.sort(), ['defaultModel', 'noModel', 'notConnected', 'notInPlan', 'open']);
    for (const lang of ['es', 'fr']) assert.deepEqual(Object.keys(i18n(lang).workflow.modelCheck || {}).sort(), keys, lang);
});
