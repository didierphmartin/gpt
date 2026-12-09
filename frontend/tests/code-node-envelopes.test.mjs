import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../assets/js/node-output.js');
require('../assets/js/node-envelope.js');
const C = require('../assets/js/code-node.js');

const parents = [{ id: '3', name: 'Fetch Docs', text: 'hi' }, { id: '4', name: 'Other', text: 'x' }];

test('withEnvelopes: text + files sender, no data', () => {
    const r = C.withEnvelopes(parents, { 3: { text: 'hi', files: [{ name: 'a.txt', ref: 'node-output:/a', type: 'text/plain', content: 'AAA' }] } });
    assert.deepEqual(r.parents[0], { id: '3', name: 'Fetch Docs', text: 'hi',
        files: [{ name: 'a.txt', ref: 'node-output:/a', type: 'text/plain', path: '/scratch/input/Fetch_Docs/a.txt' }] });
    assert.ok(!('data' in r.parents[0]));
    assert.deepEqual(r.inputFiles, { '/scratch/input/Fetch_Docs/a.txt': 'AAA' });
    assert.deepEqual(r.parents[1], parents[1]);
});

test('withEnvelopes: text-only envelope adds nothing; data is carried', () => {
    const r = C.withEnvelopes(parents, { 3: { text: 'hi' }, 4: { data: { k: 1 } } });
    assert.deepEqual(r.parents[0], parents[0]);
    assert.deepEqual(r.parents[1].data, { k: 1 });
    assert.deepEqual(r.inputFiles, {});
});

test('envelopeFromRun resolves content by ref', () => {
    const bytes = new Uint8Array([1, 2]);
    const r = C.envelopeFromRun({ envelope: { text: 't', files: [{ name: 'o.bin', ref: 'r1', type: 'x/y' }] }, output_text: 't' },
        [{ name: 'a', ref: 'r1', type: 'x/y', content: bytes }]);
    assert.deepEqual(r, { envelope: { text: 't', files: [{ name: 'o.bin', ref: 'r1', type: 'x/y', content: bytes }] } });
});

test('envelopeFromRun: unknown ref is an error', () => {
    const r = C.envelopeFromRun({ envelope: { files: [{ name: 'o.txt', ref: 'nope', type: 't' }] } }, []);
    assert.deepEqual(r, { error: 'files: o.txt was not received by this node' });
});

test('envelopeFromRun: no envelope falls back to envelopeOf', () => {
    assert.deepEqual(C.envelopeFromRun({ output_text: '{"a":1}' }, []), { envelope: { data: { a: 1 } } });
    assert.deepEqual(C.envelopeFromRun({ output_text: 'plain' }, []), { envelope: { text: 'plain' } });
});

test('loopOf and runRequest', () => {
    const inputFiles = {};
    assert.equal(C.loopOf('Loop Sender', undefined, inputFiles), null);
    const l = C.loopOf('Loop Sender', { files: [{ name: 'f', ref: 'r', type: 't', content: 'c' }] }, inputFiles);
    assert.deepEqual(l, { text: '', data: null, files: [{ name: 'f', ref: 'r', type: 't', path: '/scratch/input/Loop_Sender/f' }] });
    assert.equal(C.runRequest({}, [], 'p', null, l).loop, l);
    assert.ok(!('loop' in C.runRequest({}, [], 'p', null)));
});

test('withEnvelopes: a parent whose envelope is data only has no text', () => {
    const r = C.withEnvelopes([{ id: '1', name: 'A', text: '{"k":1}' }], { 1: { data: { k: 1 } } });
    assert.ok(!r.parents[0].text);
    assert.deepEqual(r.parents[0].data, { k: 1 });
});

test('withEnvelopes + loopOf: senders with the same name stage their files in separate folders', () => {
    const f = (c) => ({ files: [{ name: 'order.json', ref: `node-output:/${c}`, type: 'application/json', content: c }] });
    const r = C.withEnvelopes([{ id: '3', name: 'Model', text: '' }, { id: '4', name: 'Model', text: '' }], { 3: f('A'), 4: f('B') });
    assert.equal(r.parents[0].files[0].path, '/scratch/input/Model/order.json');
    assert.equal(r.parents[1].files[0].path, '/scratch/input/Model_4/order.json');
    const l = C.loopOf('Model', f('C'), r.inputFiles, '8');
    assert.equal(l.files[0].path, '/scratch/input/Model_8/order.json');
    assert.deepEqual(Object.values(r.inputFiles).sort(), ['A', 'B', 'C']);
});
