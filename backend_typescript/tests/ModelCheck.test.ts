import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelCheck, CheckedAgent } from '../src/AgentTeam/ModelCheck';

/**
 * Twin of backend/tests/Unit/ModelCheckTest.php: models checked before a run, on the server (spec
 * 2026-12-15-model-preflight-design), same rules and the same texts, each naming the model and its provider.
 */

function a(name: string, provider: string | null = 'openai', model: string | null = null, more: Partial<CheckedAgent> = {}): CheckedAgent {
  return { name, provider: provider ?? 'openai', model, agent_type: 'worker', routing_mode: null, ...more };
}

function copilot(models: string[]): any[] {
  return [{ name: 'copilot', available: models.length > 0, supported_models: models, model: models[0] ?? null }];
}

test('testAListThatCannotBeReadChecksNothing', () => {
  assert.deepEqual(ModelCheck.problems([a('W', 'openai', 'gpt-4o')], null), []);
  assert.equal(ModelCheck.refusal([]), '');
});

test('testCopilotModelOutsideThePlan', () => {
  const list = ModelCheck.problems([a('Writer', 'openai', 'gpt-4o'), a('Plain'), a('Ok', 'openai', 'gpt-5.2')], copilot(['gpt-5.2']));
  assert.equal(ModelCheck.refusal(list), "This workflow can't run yet:\n- Writer: model \"gpt-4o\" from openai is not in your GitHub Copilot plan.");
});

test('testCopilotNotConnectedListsWhatEachNodeNeeds', () => {
  const list = ModelCheck.problems([a('Writer', 'claude', 'claude-opus-4'), a('Plain')], [{ name: 'copilot', available: false, supported_models: [] }]);
  assert.equal(ModelCheck.refusal(list), [
    "This workflow can't run yet:",
    "- GitHub Copilot isn't connected. Connect it in Settings → AI models.",
    '- Writer: needs model "claude-opus-4" from claude.',
    '- Plain: needs the default model from openai.',
  ].join('\n'));
});

test('testKeysProviderNotConnected', () => {
  const list = ModelCheck.problems([a('Writer', 'claude', 'claude-opus-4'), a('Ok')],
    [{ name: 'openai', available: true }, { name: 'claude', available: false }]);
  assert.deepEqual(list.map((p) => ModelCheck.line(p)),
    ['Writer: model "claude-opus-4" from claude: claude is not connected. Add its key in Settings → AI models, or choose another provider.']);
  // Not in the list: the role package may hide a provider that chat still runs, so it is not refused.
  assert.deepEqual(ModelCheck.problems([a('G', 'gemini')], [{ name: 'openai', available: true }]), []);
});

test('testKeysNothingConnected', () => {
  const list = ModelCheck.problems([a('Writer', 'openai', 'gpt-4o')], []);
  assert.deepEqual(list.map((p) => ModelCheck.line(p)),
    ['No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.', 'Writer: needs model "gpt-4o" from openai.']);
});

test('testADecisionRoutedDispatcherIsNotChecked', () => {
  const d = (mode: string | null) => a('Router', 'claude', 'x', { agent_type: 'dispatcher', routing_mode: mode });
  const keys = [{ name: 'openai', available: true }, { name: 'claude', available: false }];
  assert.deepEqual(ModelCheck.problems([d('jev')], keys), []);
  assert.deepEqual(ModelCheck.problems([d(null)], keys), []);
  assert.equal(ModelCheck.problems([d('llm')], keys).length, 1);
  assert.equal(ModelCheck.problems([d(null)], copilot(['gpt-5.2'])).length, 1);
  assert.equal(ModelCheck.problems([d('jev')], copilot(['gpt-5.2'])).length, 1); // Copilot routes with the model
});
