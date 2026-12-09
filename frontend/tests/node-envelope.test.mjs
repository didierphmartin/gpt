import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../assets/js/node-output.js');
const E = require('../assets/js/node-envelope.js');

test('validate text, data, size', () => {
    assert.deepEqual(E.validate({ text: 'hi' }), { ok: true, envelope: { text: 'hi' } });
    assert.match(E.validate({ data: [1] }).error, /data must be a JSON object/);
    assert.match(E.validate({ data: { x: 'a'.repeat(262145) } }).error, /256 KB/);
    assert.equal(E.validate({ data: { a: 1 } }).ok, true);
});

test('validate files', () => {
    assert.match(E.validate({ files: [{ name: '../a', ref: 'node-output:/a', type: 'text/plain' }] }).error, /invalid name/);
    for (const n of ['/a', 'a\\b', 'a//b', 'a/../b', '']) {
        assert.match(E.validate({ files: [{ name: n, ref: 'node-output:/a', type: 't' }] }).error, /invalid name/, n);
    }
    assert.equal(E.validate({ files: [{ name: 'a', ref: 'https://x/a', type: 'text/plain' }] }).error,
        'unsupported protocol "https" (allowed: mcp-resource, node-output)');
    const ok = E.validate({ files: [{ name: 'd/a.txt', ref: 'node-output:/a', type: 'text/plain' }] });
    assert.equal(ok.ok, true);
    assert.equal(ok.envelope.files[0].name, 'd/a.txt');
});

test('parseRef', () => {
    assert.deepEqual(E.parseRef('mcp-resource://codemap/codemap://export/t1/model.json'),
        { protocol: 'mcp-resource', server: 'codemap', uri: 'codemap://export/t1/model.json' });
    assert.equal(E.parseRef('mcp-resource://Share%20Point/x').server, 'Share Point');
    assert.deepEqual(E.parseRef('node-output:/a/b.json'), { protocol: 'node-output', path: 'a/b.json' });
    assert.ok(E.parseRef('ftp://x').error);
});

test('passOnTool and instruction', () => {
    const t = E.passOnTool();
    assert.equal(t.name, 'pass_on');
    assert.match(t.description, /mcp-resource/);
    assert.match(t.description, /node-output/);
    assert.match(E.INSTRUCTION_LINE, /pass_on\(text, data, files\)/);
});

test('fromDeclared and merge', () => {
    const declared = { summary: 'S', view: null, files: { 'a.json': '{}', 'b.bin': new Uint8Array([1, 2]) } };
    const d = E.fromDeclared(declared);
    assert.equal(d.text, 'S');
    assert.equal(d.files[0].ref, 'node-output:/a.json');
    assert.equal(d.files[0].content, '{}');
    const m = E.merge(declared, { data: { a: 1 } });
    assert.equal(m.files.length, 2);
    assert.deepEqual(m.data, { a: 1 });
    assert.equal(m.text, 'S');
    const m2 = E.merge(declared, { text: 'T', files: [{ name: 'x', ref: 'node-output:/x', type: 't', content: 'c' }] });
    assert.equal(m2.text, 'T');
    assert.deepEqual(m2.files.map((f) => f.name), ['x']);
});

test('isStop', () => {
    assert.equal(E.isStop('done\nSTOP: index: folder not found\n'), 'STOP: index: folder not found');
    assert.equal(E.isStop('STOP: x\nmore'), null);
});

test('inputBlock and stage', () => {
    const b = E.inputBlock('1 · Model', { text: 'T', data: { a: 1 }, files: [{ name: 'model.json', type: 'application/json', content: '{}' }] });
    assert.ok(b.startsWith('Input from node "1 · Model":'));
    assert.ok(b.includes('data: {"a":1}'));
    assert.ok(b.includes('files (in /scratch/input/1___Model/): model.json (application/json'));
    const s = E.stage('N', { data: { a: 1 }, files: [{ name: 'm.json', content: '{}' }] });
    assert.deepEqual(Object.keys(s).sort(), ['/scratch/input/N/data.json', '/scratch/input/N/m.json']);
});

test('passedSummary: what the tool result tells the model it passed on', () => {
    assert.deepEqual(E.passedSummary({ text: 'hi', data: { a: 1, b: 2 }, files: [{ name: 'm.json' }] }),
        { text: true, data: ['a', 'b'], files: ['m.json'] });
    assert.deepEqual(E.passedSummary({}), {});
});

test('carriesParts: data or files make the explicit block; text alone does not', () => {
    assert.equal(E.carriesParts({ text: 'x' }), false);
    assert.equal(E.carriesParts({ text: 'x', files: [] }), false);
    assert.equal(E.carriesParts({ data: {} }), true);
    assert.equal(E.carriesParts({ files: [{ name: 'a' }] }), true);
    assert.equal(E.carriesParts(null), false);
});

test('tabModel lists text, data and files; nothing for no envelope', () => {
    const m = E.tabModel({ text: 'hi', data: { a: 1 }, files: [{ name: 'a.txt', ref: 'node-output:/a', type: 'text/plain', content: 'abc' }] });
    assert.deepEqual(m.map(s => [s.title, s.kind]), [['Text', 'text'], ['Data', 'json'], ['Files', 'files']]);
    assert.equal(m[0].value, 'hi');
    assert.equal(m[1].value, '{\n  "a": 1\n}');
    assert.deepEqual(m[2].value, [{ name: 'a.txt', type: 'text/plain', size: 3, ref: 'node-output:/a', content: 'abc' }]);
    assert.deepEqual(E.tabModel(null), []);
    assert.deepEqual(E.tabModel({}), []);
});

test('a top-level file named data.json is refused: it is where stage() writes data', () => {
    const f = (name) => ({ files: [{ name, ref: 'node-output:/x.json', type: 'application/json' }] });
    assert.match(E.validate(f('data.json')).error, /data\.json.*reserved/);
    assert.match(E.validate({ data: { a: 1 }, ...f('data.json') }).error, /data\.json.*reserved/);
    assert.equal(E.validate(f('sub/data.json')).ok, true);     // only the top level collides
});

// A script that hands out work says what comes next (`then`); a model that ends its turn while that holds is sent it.
test('a script result with then keeps the node going until a JSON status without then', () => {
    const item = JSON.stringify({ status: 'ITEM', then: 'answer it, place it, call next.py again' });
    let t = E.pendingThen(null, item);
    assert.equal(t, 'answer it, place it, call next.py again');
    t = E.pendingThen(t, 'PLACED item:a done=2/9');                // a plain line keeps it
    assert.equal(t, 'answer it, place it, call next.py again');
    assert.equal(E.pendingThen(t, JSON.stringify({ status: 'ALL_DONE' })), null);
    assert.equal(E.pendingThen(null, 'not json'), null);
    assert.match(E.continueMessage('call next.py'), /not done[\s\S]*call next\.py/);
});
