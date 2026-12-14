const assert = require('assert');
const T = require('../twin-step.js');

// lower
const p = T.lower({ type: 'step', name: 'A', doc: 'x', run: null });
assert.strictEqual(p.type, 'twin-pause');
assert.strictEqual(p.doc, 'x');
assert.deepStrictEqual(T.lower({ type: 'agent', a: 1 }), { type: 'agent', a: 1 });
// a Step has one output port: a code step always exits 'done', whatever run.exits says
assert.deepStrictEqual(
    T.lower({ type: 'step', name: 'C', run: { kind: 'code', code: 'x', exits: ['a', 'b'] } }),
    { type: 'code', name: 'C', code: 'x', exits: ['done'], run: { kind: 'code', code: 'x', exits: ['a', 'b'] } });
assert.deepStrictEqual(T.lower({ type: 'step', run: { kind: 'code', code: 'x' } }).exits, ['done']);
assert.ok(!('kind' in T.lower({ type: 'step', run: { kind: 'code', code: 'x' } })));
const comp = T.lower({ type: 'step', name: 'K', run: { kind: 'component', code_component_id: 7, args: { a: 1 } } });
assert.strictEqual(comp.type, 'code'); assert.strictEqual(comp.code_component_id, 7); assert.deepStrictEqual(comp.args, { a: 1 });
const tool = T.lower({ type: 'step', run: { kind: 'tool', server: 'sql', tool: 'call_proc', args: { p: 1 } } });
assert.strictEqual(tool.type, 'code');
assert.strictEqual(tool.code, 'def run(input, call_tool):\n    return call_tool("sql", "call_proc", ARGS)\n');
assert.deepStrictEqual(tool.mcp_servers, ['sql']);
assert.deepStrictEqual(tool.args, { p: 1 });
assert.deepStrictEqual(tool.exits, ['done']);
for (const k of ['workflow', 'process']) {
    const w = T.lower({ type: 'step', run: { kind: k, workflow_id: 9 } });
    assert.strictEqual(w.type, 'workflow'); assert.strictEqual(w.workflow_id, 9);
}

// toolCode
assert.ok(T.toolCode({ server: 'sql', tool: 'call_proc' }).includes('call_tool("sql", "call_proc", '));

// tagEnvelope
assert.deepStrictEqual(T.tagEnvelope({ text: 't', data: 1, files: [1] }, 'file'), { text: '', data: null, files: [1] });
assert.deepStrictEqual(T.tagEnvelope({ text: 't' }, 'file').files, []);
assert.deepStrictEqual(T.tagEnvelope({ text: 't', data: 1, files: [1] }, 'data'), { text: 't', data: 1, files: [] });
assert.deepStrictEqual(T.tagEnvelope({ text: 't' }, 'data'), { text: 't', data: null, files: [] });
assert.deepStrictEqual(T.tagEnvelope({ text: 't' }, 'trigger'), { text: '', data: null, files: [] });
assert.deepStrictEqual(T.tagEnvelope(null, 'file'), { text: '', data: null, files: [] });

// linkKey
assert.strictEqual(T.linkKey('a', 'output_1', 'b', 'input_1'), 'a|output_1|b|input_1');

// labelText
assert.strictEqual(T.labelText({ tag: 'file', detail: 'invoices.csv', transport: { name: 'MFT' } }), '📁 MFT · invoices.csv');
assert.strictEqual(T.labelText({ tag: 'data' }), '🧾');
assert.strictEqual(T.labelText({ tag: 'trigger', transport: { name: 'Kafka' } }), '⚡ Kafka');

// isActive / tagMismatch
assert.strictEqual(T.isActive({ type: 'step', run: null }), false);
assert.strictEqual(T.isActive({ type: 'step', run: { kind: 'code' } }), true);
assert.strictEqual(T.isActive({ type: 'agent', run: {} }), false);
assert.strictEqual(T.tagMismatch({ type: 'step', run: { kind: 'code', code: 'return {"text":1}' } }, 'file'), 'twin.warn.noFiles');
assert.strictEqual(T.tagMismatch({ type: 'step', run: { kind: 'code', code: 'return {"files":[]}' } }, 'file'), null);
assert.strictEqual(T.tagMismatch({ type: 'step', run: { kind: 'tool', server: 's', tool: 't' } }, 'file'), null);
assert.strictEqual(T.tagMismatch({ type: 'step', run: null }, 'file'), null);
// a component's code is unknown at edit time: no warning
assert.strictEqual(T.tagMismatch({ type: 'step', run: { kind: 'component', code_component_id: 3 } }, 'file'), null);
assert.strictEqual(T.tagMismatch({ type: 'step', run: { kind: 'code', code: '' } }, 'data'), null);

// uniqueName
assert.strictEqual(T.uniqueName(['Load', 'Convert'], 'Send'), true);
assert.strictEqual(T.uniqueName(['Load', 'Convert'], 'convert'), false);
assert.strictEqual(T.uniqueName(['Load', ' Convert '], '  CONVERT'), false);
assert.strictEqual(T.uniqueName([], 'x'), true);
assert.strictEqual(T.uniqueName([null, undefined, 'a'], 'b'), true);

// previewLines: the first non-empty lines of a doc as plain text
assert.deepStrictEqual(T.previewLines('# Title\n\nSome **bold** text\n- item one\n> quote\nfifth'), ['Title', 'Some bold text', 'item one']);
assert.deepStrictEqual(T.previewLines('1. first\n- [ ] task\n`code`', 5), ['first', 'task', 'code']);
assert.deepStrictEqual(T.previewLines(''), []);
assert.deepStrictEqual(T.previewLines(null), []);
// previewLines keeps identifiers and arithmetic, strips paired emphasis only
assert.deepStrictEqual(T.previewLines('call_tool'), ['call_tool']);
assert.deepStrictEqual(T.previewLines('2*3'), ['2*3']);
assert.deepStrictEqual(T.previewLines('snake_case_name here'), ['snake_case_name here']);
assert.deepStrictEqual(T.previewLines('**bold**'), ['bold']);
assert.deepStrictEqual(T.previewLines('__bold__ and _it_ and *it*'), ['bold and it and it']);

// nodeKeyName: the name a node has in a link key
assert.strictEqual(T.nodeKeyName({ type: 'step', name: 'Load' }), 'Load');
assert.strictEqual(T.nodeKeyName({ type: 'start' }), 'start');
assert.strictEqual(T.nodeKeyName({ type: 'output', name: 'Report' }), 'output:Report');
assert.strictEqual(T.nodeKeyName({ type: 'output' }), 'output');
assert.strictEqual(T.nodeKeyName(null), '');

// defaultMeta
assert.deepStrictEqual(T.defaultMeta(), { tag: 'data', detail: '', transport: { name: '', note: '', driver: null } });
assert.notStrictEqual(T.defaultMeta(), T.defaultMeta());

// remapMeta: keys come from names, not ids, so a reload under new ids gives the same keys
const meta = { tag: 'file', detail: 'a.csv', transport: { name: 'MFT', note: '', driver: null } };
const names1 = { 7: 'start', 9: 'Load', 8: 'output:R' };
const names2 = { 12: 'start', 15: 'Load', 13: 'output:R' };
const m1 = T.remapMeta([
    { from: 7, to: 9, from_port: 'output_1', to_port: 'input_1', meta },
    { from: 9, to: 8, from_port: 'output_1', to_port: 'input_1', meta: null },
], (id) => names1[id]);
const m2 = T.remapMeta([{ from: 12, to: 15, from_port: 'output_1', to_port: 'input_1', meta }], (id) => names2[id]);
assert.deepStrictEqual([...m1.keys()], ['start|output_1|Load|input_1']);
assert.deepStrictEqual([...m1.keys()], [...m2.keys()]);
assert.deepStrictEqual(m1.get('start|output_1|Load|input_1'), meta);
assert.strictEqual(T.remapMeta([{ from: 1, to: 2, meta }], () => '').size, 0);
assert.strictEqual(T.remapMeta(null, () => 'x').size, 0);
// edgeMeta: the export-side lookup, over a Drawflow-shaped node map
const nodesById = { 1: { data: { type: 'start' } }, 2: { data: { type: 'step', name: 'Load' } } };
const mm = new Map([['start|output_1|Load|input_1', meta]]);
assert.deepStrictEqual(T.edgeMeta(nodesById, { from: '1', to: '2', from_port: 'output_1', to_port: 'input_1' }, mm), meta);
assert.strictEqual(T.edgeMeta(nodesById, { from: '2', to: '1', from_port: 'output_1', to_port: 'input_1' }, mm), null);
assert.strictEqual(T.edgeMeta({ drawflow: { Home: { data: nodesById } } }, { from: '1', to: '2', from_port: 'output_1', to_port: 'input_1' }, mm), null);
console.log('twin-step: ok');
