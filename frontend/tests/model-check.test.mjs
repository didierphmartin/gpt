import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

// Models checked before a run (spec 2026-12-15-model-preflight-design): the rules and the exact texts.
const MC = createRequire(import.meta.url)('../assets/js/model-check.js');

const agent = (id, name, data = {}) => ({ id, name: 'agent', data: { agent_name: name, ...data } });
const graph = (...ns) => Object.fromEntries(ns.map((n) => [String(n.id), n]));
const copilot = (models, more = {}) => [{ name: 'copilot', available: models.length > 0, supported_models: models, model: models[0] || null, ...more }];

test('a list that cannot be read checks nothing', () => {
    assert.deepEqual(MC.problems(graph(agent(2, 'Writer', { provider: 'openai', model: 'gpt-4o' })), null), []);
});

test('Copilot: a model outside the plan names the model and its provider', () => {
    const list = MC.problems(graph(agent(2, 'Writer', { provider: 'openai', model: 'gpt-4o' })), copilot(['gpt-5.2', 'claude-sonnet-5.5']));
    assert.equal(list.length, 1);
    assert.equal(MC.line(list[0]), 'Writer: model "gpt-4o" from openai is not in your GitHub Copilot plan.');
});

test('Copilot: an empty model passes (Copilot uses the chosen model), a listed one too', () => {
    assert.deepEqual(MC.problems(graph(agent(2, 'A', { provider: 'openai' }), agent(3, 'B', { model: 'gpt-5.2' })), copilot(['gpt-5.2'])), []);
});

test('Copilot not connected: one line saying so, then what each node needs', () => {
    const list = MC.problems(graph(agent(2, 'Writer', { agent_provider: 'claude', model: 'claude-opus-4' }), agent(3, 'Plain', {})),
        [{ name: 'copilot', available: false, supported_models: [] }]);
    assert.equal(MC.refusal(list), [
        "This workflow can't run yet:",
        "- GitHub Copilot isn't connected. Connect it in Settings → AI models.",
        '- Writer: needs model "claude-opus-4" from claude.',
        '- Plain: needs the default model from openai.',
    ].join('\n'));
});

test('Keys: a provider that is not connected names the model and the provider', () => {
    const list = MC.problems(graph(agent(2, 'Writer', { provider: 'claude', model: 'claude-opus-4' }), agent(3, 'Ok', { provider: 'openai' })),
        [{ name: 'openai', available: true }, { name: 'claude', available: false }]);
    assert.deepEqual(list.map(MC.line), ['Writer: model "claude-opus-4" from claude: claude is not connected. Add its key in Settings → AI models, or choose another provider.']);
    const off = MC.problems(graph(agent(2, 'G', { provider: 'gemini' })), [{ name: 'openai', available: true }, { name: 'gemini', available: false }]);
    assert.equal(MC.line(off[0]), 'G: the default model from gemini: gemini is not connected. Add its key in Settings → AI models, or choose another provider.');
    // Not in the list: the role package may hide a provider that chat still runs, so it is not refused.
    assert.deepEqual(MC.problems(graph(agent(2, 'G', { provider: 'gemini' })), [{ name: 'openai', available: true }]), []);
});

test('Keys: nothing connected gives one line, then what each node needs', () => {
    const list = MC.problems(graph(agent(2, 'Writer', { provider: 'openai', model: 'gpt-4o' })), [{ name: 'openai', available: false }]);
    assert.deepEqual(list.map(MC.line), [
        'No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.',
        'Writer: needs model "gpt-4o" from openai.',
    ]);
    assert.equal(MC.line(MC.problems(graph(agent(2, 'W', {})), [])[0]), 'No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.');
});

test('a dispatcher routing with a decision model is not checked', () => {
    const d = (mode) => agent(2, 'Router', { agent_type: 'dispatcher', provider: 'claude', model: 'x', settings: mode === undefined ? {} : { routing_mode: mode } });
    const keys = [{ name: 'openai', available: true }, { name: 'claude', available: false }];
    assert.deepEqual(MC.problems(graph(d('jev')), keys), []);
    assert.deepEqual(MC.problems(graph(d(undefined)), keys), []);           // keys + unset: may route by decision model
    assert.equal(MC.problems(graph(d('llm')), keys).length, 1);
    assert.equal(MC.problems(graph(d(undefined)), copilot(['gpt-5.2'])).length, 1);   // Copilot has no decision models
    assert.equal(MC.problems(graph(d('jev')), copilot(['gpt-5.2'])).length, 1);       // ... and routes with the model
});

test('only reached agent nodes are checked, named by nameOf', () => {
    const nodes = graph(agent(2, 'Writer', { model: 'gpt-4o' }), agent(3, 'Spare', { model: 'gpt-4o' }), { id: 4, name: 'output', data: { type: 'output' } });
    const list = MC.problems(nodes, copilot(['gpt-5.2']), { reached: new Set(['2', '4']), nameOf: (id, n) => `Use B › ${n.data.agent_name}` });
    assert.deepEqual(list.map(MC.line), ['Use B › Writer: model "gpt-4o" from openai is not in your GitHub Copilot plan.']);
});

test('refusal is empty without problems', () => {
    assert.equal(MC.refusal([]), '');
});

test('closest: longest shared prefix, a tie goes to the chosen model, under 3 characters to the chosen model or the first', () => {
    const plan = ['claude-sonnet-5.5', 'gpt-5.2', 'gpt-5.2-mini', 'gemini-3-pro'];
    assert.equal(MC.closest('gpt-4o', plan, 'claude-sonnet-5.5'), 'gpt-5.2');
    assert.equal(MC.closest('gpt-4o', plan, 'gpt-5.2-mini'), 'gpt-5.2-mini');
    assert.equal(MC.closest('claude-opus-4', plan, null), 'claude-sonnet-5.5');
    assert.equal(MC.closest('o3', plan, 'gemini-3-pro'), 'gemini-3-pro');
    assert.equal(MC.closest('o3', plan, null), 'claude-sonnet-5.5');
    assert.equal(MC.closest('o3', plan, 'not-in-plan'), 'claude-sonnet-5.5');
});

test('the node warning carries model and provider for the canvas text', () => {
    const [p] = MC.problems(graph(agent(2, 'W', { provider: 'openai', model: 'gpt-4o' })), copilot(['gpt-5.2']));
    assert.deepEqual(MC.nodeWarning(p), { key: 'workflow.modelCheck.notInPlan', vars: { model: 'gpt-4o', provider: 'openai' } });
});
