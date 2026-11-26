import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const G = createRequire(import.meta.url)('../assets/js/agent-form-guide.js');
const lang = (l) => JSON.parse(readFileSync(new URL(`../assets/i18n/${l}.json`, import.meta.url), 'utf8'));
const get = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);

for (const l of ['en', 'es', 'fr']) {
  test(`every guide key exists in ${l}.json`, () => {
    const j = lang(l);
    const missing = G.keys().filter((k) => typeof get(j, k) !== 'string' || !get(j, k).trim());
    assert.deepEqual(missing, []);
  });
  test(`${l}.json has no guide section the guide does not show`, () => {
    assert.deepEqual(Object.keys(get(lang(l), 'workflow.agentForm.guide.sections')).sort(), [...G.SECTIONS].sort());
  });
}

test('sections follow the tabs on screen', () => assert.deepEqual(G.SECTIONS,
  ['documentation', 'settings', 'systemPrompt', 'mcpServers', 'schema', 'input', 'output', 'context', 'statistics', 'logs']));

test('html: a contents link per section, each section with a way back', () => {
  const out = G.html((k) => `[${k}]`);
  for (const s of G.SECTIONS) {
    assert.ok(out.includes(`data-guide-target="agent-guide-${s}"`), s);
    assert.ok(out.includes(`<section id="agent-guide-${s}"`), s);
  }
  assert.equal(out.split('data-guide-target="agent-guide-toc"').length - 1, G.SECTIONS.length);
  assert.ok(out.includes('id="agent-guide-toc"'));
  assert.ok(!/href=/.test(out), 'no links that change the URL');
});

test('decorate styles the bare tags only', () => assert.equal(
  G.decorate('<p>a</p><ul><li>b</li></ul><h5>c</h5><code>d</code>'),
  '<p class="mt-2">a</p><ul class="list-disc ml-5 mt-1 space-y-1"><li>b</li></ul><h5 class="font-semibold text-gray-900 mt-4 mb-1">c</h5><code class="px-1 rounded bg-gray-100 text-gray-900">d</code>'));

test('workflow-editor.js reads guide keys only through AgentFormGuide', () => {
  const src = readFileSync(new URL('../assets/js/workflow-editor.js', import.meta.url), 'utf8');
  const used = [...src.matchAll(/workflow\.agentForm\.guide\.[\w.]+/g)].map((m) => m[0]);
  const known = new Set(G.keys());
  assert.deepEqual(used.filter((k) => !known.has(k)), []);
  assert.ok(src.includes('window.AgentFormGuide.html('));
});
