import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Ops = require('../assets/js/workflow-collab-ops.js');

const node = (uid, extra = {}) => ({
    name: 'code', class: 'code', pos_x: 10, pos_y: 20,
    inputs: { input_1: { connections: [] } },
    outputs: { output_1: { connections: [] } },
    data: { uid, type: 'code', db_node_id: 7, name: 'N' },
    ...extra,
});
const meta = { currentWorkflowName: 'W', currentWorkflowDescription: '' };
const html = (df) => `<div>${df}</div>`;

test('no change, no ops', () => {
    const home = { 1: node('a'), 2: node('b') };
    assert.deepEqual(Ops.diff(Ops.snapshot(home, meta), Ops.snapshot(home, meta), html), []);
});

test('db_node_id is per client: it never travels and never counts as a change', () => {
    const a = Ops.snapshot({ 1: node('a') }, meta);
    const moved = node('a'); moved.data.db_node_id = 99;
    assert.deepEqual(Ops.diff(a, Ops.snapshot({ 1: moved }, meta), html), []);
    assert.equal('db_node_id' in a.nodes.a.data, false);
});

test('a new node is one node.add with its data and HTML', () => {
    const ops = Ops.diff(Ops.snapshot({}, meta), Ops.snapshot({ 4: node('a') }, meta), html);
    assert.equal(ops.length, 1);
    assert.deepEqual(ops[0], { op: 'node.add', id: 'a', name: 'code', cls: 'code', x: 10, y: 20, ins: 1, outs: 1,
        data: { uid: 'a', type: 'code', name: 'N' }, html: '<div>4</div>' });
});

test('move, data, ports and a connection, in apply order', () => {
    const before = { 1: node('a'), 2: node('b') };
    const after = {
        1: node('a', { pos_x: 50, data: { uid: 'a', type: 'code', name: 'Renamed' },
            outputs: { output_1: { connections: [{ node: '2', output: 'input_1' }] }, output_2: { connections: [] } } }),
        2: node('b'),
    };
    const ops = Ops.diff(Ops.snapshot(before, meta), Ops.snapshot(after, meta), html);
    assert.deepEqual(ops.map((o) => o.op), ['node.ports', 'node.update', 'node.move', 'edge.add']);
    assert.deepEqual(ops[3], { op: 'edge.add', from: 'a', fromPort: 'output_1', to: 'b', toPort: 'input_1' });
});

test('removing a node does not also send its edges', () => {
    const before = {
        1: node('a', { outputs: { output_1: { connections: [{ node: '2', output: 'input_1' }] } } }),
        2: node('b'),
    };
    const ops = Ops.diff(Ops.snapshot(before, meta), Ops.snapshot({ 1: node('a') }, meta), html);
    assert.deepEqual(ops, [{ op: 'node.remove', id: 'b' }]);
});

test('a removed connection between kept nodes is an edge.remove', () => {
    const before = {
        1: node('a', { outputs: { output_1: { connections: [{ node: '2', output: 'input_1' }] } } }),
        2: node('b'),
    };
    const ops = Ops.diff(Ops.snapshot(before, meta), Ops.snapshot({ 1: node('a'), 2: node('b') }, meta), html);
    assert.deepEqual(ops, [{ op: 'edge.remove', from: 'a', fromPort: 'output_1', to: 'b', toPort: 'input_1' }]);
});

test('workflow fields are one meta.update', () => {
    const ops = Ops.diff(Ops.snapshot({}, meta), Ops.snapshot({}, { ...meta, currentWorkflowName: 'X', orchestration: 'swarm' }), html);
    assert.deepEqual(ops, [{ op: 'meta.update', fields: { currentWorkflowName: 'X', orchestration: 'swarm' } }]);
});

test('nodes without a uid are ignored (not yet named)', () => {
    const anon = node('a'); delete anon.data.uid;
    assert.deepEqual(Ops.diff(Ops.snapshot({}, meta), Ops.snapshot({ 1: anon }, meta), html), []);
});

test('opKey groups what one edit touches', () => {
    assert.equal(Ops.opKey({ op: 'node.move', id: 'a' }), Ops.opKey({ op: 'node.update', id: 'a' }));
    assert.equal(Ops.opKey({ op: 'edge.add', from: 'a', fromPort: 'o', to: 'b', toPort: 'i' }),
        Ops.opKey({ op: 'edge.remove', from: 'a', fromPort: 'o', to: 'b', toPort: 'i' }));
});

test('a guest edit gets back the secrets and paths it was never sent', () => {
    const S = Ops.SENTINEL;
    const local = { uid: 'a', connection: { host: 'db', password: 'pw' }, documents: [{ id: 1, name: 'x.pdf', path: '/u/x.pdf' }] };
    const fromGuest = { uid: 'a', connection: { host: 'db2', password: S }, documents: [{ id: 1, name: 'x.pdf' }, { name: 'new.pdf' }] };
    assert.deepEqual(Ops.restoreMasked(fromGuest, local), {
        uid: 'a', connection: { host: 'db2', password: 'pw' },
        documents: [{ id: 1, name: 'x.pdf', path: '/u/x.pdf' }, { name: 'new.pdf' }],
    });
    assert.equal(Ops.restoreMasked({ k: S }, {}).k, S);   // nothing to restore from: left as it is
});

test('debugMode is a shared workflow field: a change is a meta.update', () => {
    assert.ok(Ops.META_FIELDS.includes('debugMode'));
    const ops = Ops.diff(Ops.snapshot({}, { ...meta, debugMode: false }), Ops.snapshot({}, { ...meta, debugMode: true }), html);
    assert.deepEqual(ops, [{ op: 'meta.update', fields: { debugMode: true } }]);
});
