import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = fileURLToPath(new URL('../assets/js/node-output.js', import.meta.url));
globalThis.window = undefined;
new Function(readFileSync(path, 'utf8'))();
const { fromBackend, fromScript, decide, safeName, manifest, stage } = globalThis.__NODE_OUTPUT_TEST__;

const DECLARED = { summary: 'Model exported: 1 units, 1 work items, 1 blockers', view: 'model.html',
  files: { 'model.json': '{"a":1}', 'model.html': '<p>v</p>' } };

test('failure after declaration: the error is the output, nothing is forwarded', () => {
  assert.deepEqual(decide({ declared: DECLARED, failed: true, errorText: 'Error: did not finish', llmText: 'done' }),
    { output: 'Error: did not finish', files: null });
});

test('a declared error is the output', () => {
  assert.deepEqual(decide({ declared: { error: 'declared output model.json could not be read: gone' }, failed: false, llmText: 'x' }),
    { output: 'declared output model.json could not be read: gone', files: null });
});

test('no declaration: the LLM text, as today', () => {
  assert.deepEqual(decide({ declared: null, failed: false, llmText: 'hello' }), { output: 'hello', files: null });
});

test('a declaration: the manifest and the files', () => {
  const r = decide({ declared: DECLARED, failed: false, llmText: 'note', nodeName: 'codeman' });
  assert.equal(r.files, DECLARED.files);
  assert.match(r.output, /^Output of node "codeman"/);
  assert.match(r.output, /folder: \/scratch\/input\/codeman\//);
});

test('staging: one folder per sender, names made safe', () => {
  assert.deepEqual(stage('convert to Java', { 'a/b.json': 'x' }), { '/scratch/input/convert_to_Java/a/b.json': 'x' });
  assert.deepEqual(Object.keys({ ...stage('codeman', { 'm.json': '1' }), ...stage('convert to Java', { 'm.json': '2' }) }),
    ['/scratch/input/codeman/m.json', '/scratch/input/convert_to_Java/m.json']);
  assert.equal(safeName('a/b c'), 'a_b_c');
});

test('fromBackend: the view is kept apart from the files passed on', () => {
  const d = fromBackend({ summary: 's', view: { path: 'model.html', mimeType: 'text/html', text: '<p>v</p>' },
    files: [{ path: 'model.json', mimeType: 'application/json', text: '{}' }] });
  assert.deepEqual(Object.keys(d.files), ['model.json']);
  assert.equal(d.view, 'model.html');
  assert.equal(d.viewText, '<p>v</p>');
  assert.deepEqual(Object.keys(stage('codeman', d.files)), ['/scratch/input/codeman/model.json']);
});

test('fromBackend keeps a blob as bytes', () => {
  const d = fromBackend({ summary: 's', view: null, files: [
    { path: 'x.png', mimeType: 'image/png', bytes_base64: Buffer.from([0x89, 0x50]).toString('base64') },
    { path: 'm.json', mimeType: 'application/json', text: '{}' }] });
  assert.ok(d.files['x.png'] instanceof Uint8Array);
  assert.deepEqual([...d.files['x.png']], [0x89, 0x50]);
  assert.equal(d.files['m.json'], '{}');
  assert.deepEqual(fromBackend({ error: 'boom' }), { error: 'boom' });
  assert.equal(fromBackend(null), null);
});

test('fromScript: summary file, view, nothing written', () => {
  const d = fromScript({ '_summary.txt': 'Report ready\n', 'index.md': '# r', 'data.csv': 'a,b' });
  assert.equal(d.summary, 'Report ready');
  assert.equal(d.view, 'index.md');
  assert.deepEqual(Object.keys(d.files).sort(), ['data.csv', 'index.md']);
  assert.equal(fromScript({}), null);
  assert.equal(fromScript(undefined), null);
});

test('the manifest stays short for a large model', () => {
  const files = { 'model.json': '{}', 'order.json': '{}', 'model.html': 'x' };
  for (let i = 0; i < 43; i++) files[`items/i${i}.json`] = '{}';
  for (let i = 0; i < 44; i++) files[`units/u${i}.json`] = '{}';
  for (let i = 0; i < 90; i++) files[`types/t${i}.json`] = '{}';
  const m = manifest('codeman', { summary: 's', view: 'model.html', files });
  assert.ok(m.split('\n').length < 15, m);
  assert.match(m, /items\/… \(43 files\)/);
});

test('a plain agent gets a small view, not a large one', () => {
  const small = manifest('n', { summary: 's', view: 'v.md', files: { 'v.md': '0123456789' } }, { forPlainAgent: true });
  assert.match(small, /0123456789/);
  const big = manifest('n', { summary: 's', view: 'v.md', files: { 'v.md': 'x'.repeat(60000) } }, { forPlainAgent: true });
  assert.ok(!big.includes('x'.repeat(100)));
});

test('a step that failed after the declaration wins: its error, no files', () => {
  assert.deepEqual(decide({ declared: DECLARED, failed: false, stepFailedAfter: true,
    errorText: 'Error: conversion failed at item 12', llmText: 'Error: conversion failed at item 12' }),
    { output: 'Error: conversion failed at item 12', files: null });
});

test('fromBackend keeps each file\'s uri as an mcp-resource ref of the server', () => {
  const d = fromBackend({ summary: 's', view: null, server: 'code map', files: [
    { path: 'model.json', mimeType: 'application/json', uri: 'codemap://export/t/model.json', text: '{}' },
    { path: 'old.json', mimeType: 'application/json', text: '{}' }] });
  assert.deepEqual({ ...d.refs }, { 'model.json': 'mcp-resource://code%20map/codemap://export/t/model.json' });
  assert.deepEqual({ ...fromBackend({ summary: 's', files: [{ path: 'a.json', uri: 'u://a', text: '{}' }] }).refs }, {});
});

test('an empty reply stopped at the output limit says so, with the limit and the node', () => {
  const { emptyReply } = globalThis.__NODE_OUTPUT_TEST__;
  assert.equal(emptyReply({ nodeName: '2 · Code', stopReason: 'max_tokens', outTokens: 64000, maxTokens: 64000 }),
    'Error: 2 · Code: the reply reached the output limit (64000 tokens, Max Tokens 64000) before any text or tool call. '
    + 'Raise the node\'s Max Tokens or give it a smaller task.');
  assert.equal(emptyReply({ nodeName: 'n', stopReason: 'length', outTokens: 900 }),
    'Error: n: the reply reached the output limit (900 tokens) before any text or tool call. '
    + 'Raise the node\'s Max Tokens or give it a smaller task.');
});

test('an empty reply for another reason names the stop reason', () => {
  const { emptyReply } = globalThis.__NODE_OUTPUT_TEST__;
  assert.equal(emptyReply({ nodeName: 'n', stopReason: 'end_turn', outTokens: 3 }),
    'Error: n: the model returned no text and no tool call (stop reason end_turn, 3 output tokens).');
  assert.equal(emptyReply({ nodeName: 'n' }),
    'Error: n: the model returned no text and no tool call (stop reason not given, 0 output tokens).');
});
