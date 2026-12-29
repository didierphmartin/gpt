import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOutputSchema, outputSchemaSupportedBy, assertOutputSchemaSupported } from '../src/Services/OutputSchema';

// A node's output schema: one reading for every run (PHP OutputSchemaTest), and never silently ignored.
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

test('a provider that cannot force a schema refuses the node; no schema runs anywhere', () => {
  assert.throws(() => assertOutputSchemaSupported({}, 'kimi', normalizeOutputSchema(SCHEMA)),
    { message: "Kimi can't apply an output schema on this backend yet. Remove the node's output schema to run it here." });
  assert.doesNotThrow(() => assertOutputSchemaSupported({}, 'kimi', null));
  assert.doesNotThrow(() => assertOutputSchemaSupported({ outputSchemaCapable: true }, 'claude', normalizeOutputSchema(SCHEMA)));
});


test('providers are named as people read them', async () => {
  const { providerLabel } = await import('../src/Services/OutputSchema');
  assert.equal(providerLabel('openai'), 'OpenAI');
  assert.equal(providerLabel('deepseek'), 'DeepSeek');
  assert.equal(providerLabel('copilot'), 'GitHub Copilot');
  assert.equal(providerLabel('mistral'), 'Mistral');
});
