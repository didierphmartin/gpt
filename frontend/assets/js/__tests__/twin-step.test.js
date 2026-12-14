const assert = require('assert');
const T = require('../twin-step.js');

// lower
const p = T.lower({ type: 'step', name: 'A', doc: 'x', run: null });
assert.strictEqual(p.type, 'twin-pause');
assert.strictEqual(p.doc, 'x');
assert.deepStrictEqual(T.lower({ type: 'agent', a: 1 }), { type: 'agent', a: 1 });
assert.deepStrictEqual(
    T.lower({ type: 'step', name: 'C', run: { kind: 'code', code: 'x', exits: ['a', 'b'] } }),
    { type: 'code', name: 'C', code: 'x', exits: ['a', 'b'], run: { kind: 'code', code: 'x', exits: ['a', 'b'] } });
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
console.log('twin-step: ok');
