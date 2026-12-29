import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeOutputSchema, outputSchemaSupportedBy, assertOutputSchemaSupported, outputSchemaUnsupportedMessage,
  outputSchemaRefusal, OutputSchemaRefusedError, providerLabel, isJson, finishOutputSchema, FINISH_PROMPT,
} from '../src/Services/OutputSchema';

// A node's output schema: one reading for every run (twin of backend/tests/Unit/OutputSchemaTest.php),
// and never silently ignored.
const SCHEMA = { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] };

test('the builder form keeps its name and strictness', () => {
  assert.deepEqual(normalizeOutputSchema({ name: 'article', description: 'An article', strict: false, schema: SCHEMA }),
    { name: 'article', description: 'An article', strict: false, schema: SCHEMA });
});

test('a bare JSON Schema is named output and strict', () => {
  assert.deepEqual(normalizeOutputSchema(SCHEMA), { name: 'output', description: '', strict: true, schema: SCHEMA });
});

test('nothing usable is no schema', () => {
  for (const v of [null, undefined, {}, 'x', [], { name: 'only a name' }]) assert.equal(normalizeOutputSchema(v), null);
});

test('only Claude, OpenAI and Gemini can force a schema', async () => {
  const cfg = (k: string) => ({ provider_key: k, api_key: 'k', model: 'm', base_url: 'https://x.test', chat_endpoint: '', api_format: 'openai', max_tokens: 10, temperature: 0, system_prompt: null });
  const { ClaudeProvider } = await import('../src/Providers/ClaudeProvider');
  const { OpenAIProvider } = await import('../src/Providers/OpenAIProvider');
  const { GeminiProvider } = await import('../src/Providers/GeminiProvider');
  const { GrokProvider } = await import('../src/Providers/GrokProvider');
  const { KimiProvider } = await import('../src/Providers/KimiProvider');
  const { DeepSeekProvider } = await import('../src/Providers/DeepSeekProvider');
  const { CustomProvider } = await import('../src/Providers/CustomProvider');
  for (const P of [ClaudeProvider, OpenAIProvider, GeminiProvider]) assert.equal(outputSchemaSupportedBy(new P(cfg('x') as any)), true, P.name);
  for (const P of [GrokProvider, KimiProvider, DeepSeekProvider, CustomProvider]) assert.equal(outputSchemaSupportedBy(new P(cfg('x') as any)), false, P.name);
});

test('the refusal names the provider and what to do', () => {
  assert.equal(outputSchemaUnsupportedMessage('Kimi'),
    "Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.");
  assert.equal(outputSchemaUnsupportedMessage(''),
    "This provider can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.");
});

test('a provider that cannot force a schema refuses the node; no schema runs anywhere', () => {
  assert.throws(() => assertOutputSchemaSupported({ getName: () => 'kimi' }, 'kimi', normalizeOutputSchema(SCHEMA)),
    (e: any) => e instanceof OutputSchemaRefusedError
      && e.message === "Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.");
  assert.doesNotThrow(() => assertOutputSchemaSupported({}, 'kimi', null));
  assert.doesNotThrow(() => assertOutputSchemaSupported({ outputSchemaCapable: true }, 'claude', normalizeOutputSchema(SCHEMA)));
});

test('with Copilot chosen the refusal names Copilot', () => {
  const copilot = { getName: () => 'copilot' };
  assert.equal(outputSchemaRefusal('claude', copilot),
    "Claude runs through GitHub Copilot here, which can't apply an output schema. "
    + "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.");
  assert.equal(outputSchemaRefusal('kimi', { getName: () => 'kimi' }), outputSchemaUnsupportedMessage('kimi'));
  assert.equal(outputSchemaRefusal('copilot', copilot), outputSchemaUnsupportedMessage('copilot'));
  assert.match(outputSchemaUnsupportedMessage('openai'), /^OpenAI can/);
  assert.match(outputSchemaUnsupportedMessage('deepseek'), /^DeepSeek can/);
});

test('providers are named as people read them', () => {
  assert.equal(providerLabel('openai'), 'OpenAI');
  assert.equal(providerLabel('deepseek'), 'DeepSeek');
  assert.equal(providerLabel('copilot'), 'GitHub Copilot');
  assert.equal(providerLabel('mistral'), 'Mistral');
});

test('an answer is JSON only as an object or a list', () => {
  assert.equal(isJson(' {"a":1} '), true);
  assert.equal(isJson('[1]'), true);
  assert.equal(isJson('"text"'), false);
  assert.equal(isJson('{broken'), false);
  assert.equal(isJson(''), false);
});

function providerAnswering(replies: any[], calls: any[]) {
  return { chat: async (o: any) => (calls.push(o), replies.shift()) };
}

test('a prose answer gets one finishing turn without tools', async () => {
  const calls: any[] = [];
  const schema = normalizeOutputSchema(SCHEMA)!;
  const p = providerAnswering([{ text: '{"title":"Lunch"}', usage: { input_tokens: 5, output_tokens: 3 } }], calls);
  const out = await finishOutputSchema(p, { text: 'The memo is titled Lunch.', usage: { input_tokens: 10, output_tokens: 4 } } as any, schema,
    { client_tools: [{ name: 'pass_on' }], max_tokens: 99, user_id: 7, memory_context: 'remember me', skill_content: 'skill', tool_choice: 'required' } as any);
  assert.equal(out.text, '{"title":"Lunch"}');
  assert.deepEqual(out.usage, { input_tokens: 15, output_tokens: 7 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    message: 'The memo is titled Lunch.', conversation_history: [], system_prompt: FINISH_PROMPT, no_tools: true,
    output_schema: schema, user_id: 7, max_tokens: 99,
  });
});

test('a JSON answer or a pending client tool needs no finishing turn', async () => {
  const calls: any[] = [];
  const p = providerAnswering([], calls);
  const schema = normalizeOutputSchema(SCHEMA)!;
  assert.equal((await finishOutputSchema(p, { text: ' {"title":"x"}' } as any, schema)).text, ' {"title":"x"}');
  await finishOutputSchema(p, { text: '', pending_client_tool_call: true } as any, schema);
  assert.deepEqual(calls, []);
});

test('no JSON after the finishing turn fails the node', async () => {
  const p = providerAnswering([{ text: 'Sorry, here it is: Lunch' }], []);
  await assert.rejects(finishOutputSchema(p, { text: 'prose' } as any, normalizeOutputSchema(SCHEMA)!),
    { message: "The model did not give its answer in the node's output schema \"output\"." });
});
