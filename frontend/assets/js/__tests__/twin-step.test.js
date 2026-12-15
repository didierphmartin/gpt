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
const tool = T.lower({ type: 'step', run: { kind: 'tool', server: 'SQL Server', tool: 'call_proc', args: { p: 1 } } });
assert.strictEqual(tool.type, 'code');
// call_tool takes the slug (PHP twin: TwinStepTest::TOOL_CODE, byte for byte); mcp_servers keeps the name.
assert.strictEqual(tool.code, 'def run(input, call_tool):\n    return call_tool("sql_server", "call_proc", ARGS)\n');
assert.deepStrictEqual(tool.mcp_servers, ['SQL Server']);
assert.deepStrictEqual(tool.args, { p: 1 });
assert.deepStrictEqual(tool.exits, ['done']);
for (const k of ['workflow', 'process']) {
    const w = T.lower({ type: 'step', run: { kind: k, workflow_id: 9 } });
    assert.strictEqual(w.type, 'workflow'); assert.strictEqual(w.workflow_id, 9);
}

// toolCode
assert.ok(T.toolCode({ server: 'SQL Server', tool: 'call_proc' }).includes('call_tool("sql_server", "call_proc", '));
assert.ok(T.toolCode({ server: 'PubMed MCP', tool: 'search' }).includes('call_tool("pubmed_mcp", "search", '));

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
assert.strictEqual(T.tagMismatch({ type: 'step', run: { kind: 'tool', server: 's', tool: 't' } }, 'file'), 'twin.warn.toolNoFiles');
assert.strictEqual(T.tagMismatch({ type: 'step', run: { kind: 'tool', server: 's', tool: 't' } }, 'data'), null);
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
// pauseFields: one field per distinct outgoing tag, in the order file, data, trigger
assert.deepStrictEqual(T.pauseFields(['data', 'file', 'data']),
    [{ tag: 'file', label_key: 'twin.pause.file' }, { tag: 'data', label_key: 'twin.pause.data' }]);
// a last step with no outgoing link still asks for confirmation
assert.deepStrictEqual(T.pauseFields([]), [{ tag: 'trigger', label_key: 'twin.pause.trigger' }]);
assert.deepStrictEqual(T.pauseFields(null), [{ tag: 'trigger', label_key: 'twin.pause.trigger' }]);
assert.deepStrictEqual(T.pauseFields(['trigger', 'file', 'bogus']).map(f => f.tag), ['file', 'trigger']);
// runProblem: what an attached run still needs ('' when complete), an i18n key under twin.step
assert.strictEqual(T.runProblem(null), '');
assert.strictEqual(T.runProblem({ kind: 'code', code: '  ' }), 'codeRequired');
assert.strictEqual(T.runProblem({ kind: 'code', code: 'x' }), '');
assert.strictEqual(T.runProblem({ kind: 'component' }), 'pickComponent');
assert.strictEqual(T.runProblem({ kind: 'component', code_component_id: 3 }), '');
assert.strictEqual(T.runProblem({ kind: 'workflow' }), 'pickWorkflow');
assert.strictEqual(T.runProblem({ kind: 'process', workflow_id: 4 }), '');
assert.strictEqual(T.runProblem({ kind: 'tool', server: 's' }), 'toolNeedsBoth');
assert.strictEqual(T.runProblem({ kind: 'tool', server: 's', tool: 't' }), '');

// lowerNodes: a copy of a Drawflow node map with every Step lowered; ids, ports and the input map untouched
const live = {
    1: { id: 1, name: 'start', data: { type: 'start' }, outputs: { output_1: { connections: [{ node: '2', output: 'input_1' }] } } },
    2: { id: 2, name: 'step', data: { type: 'step', name: 'Ask', doc: 'd', run: null }, inputs: { input_1: { connections: [{ node: '1', input: 'output_1' }] } } },
};
const lowered = T.lowerNodes(live);
assert.notStrictEqual(lowered, live);
assert.strictEqual(lowered[2].data.type, 'twin-pause');
assert.strictEqual(lowered[2].id, 2);
assert.strictEqual(lowered[2].inputs, live[2].inputs);
assert.strictEqual(live[2].data.type, 'step');   // the canvas keeps its Step
assert.strictEqual(lowered[1], live[1]);          // not a step: the same node
const plain = { 1: { data: { type: 'start' } } };
assert.strictEqual(T.lowerNodes(plain), plain);   // nothing to lower: the same map
// pauseData: the pause's data field: JSON that parses is data, anything else text, blank nothing
assert.deepStrictEqual(T.pauseData('{"n": 1}'), { text: '', data: { n: 1 } });
assert.deepStrictEqual(T.pauseData('[1,2]'), { text: '', data: [1, 2] });
assert.deepStrictEqual(T.pauseData('approved by Ann'), { text: 'approved by Ann', data: null });
assert.deepStrictEqual(T.pauseData('  '), { text: '', data: null });
assert.deepStrictEqual(T.pauseData(undefined), { text: '', data: null });
console.log('twin-step: ok');
// serial: jobs run one after the other, in call order; a failed job does not block the next
(async () => {
    const run = T.serial();
    const log = [];
    const job = (name, ms) => () => new Promise((r) => { log.push('start ' + name); setTimeout(() => { log.push('end ' + name); r(name); }, ms); });
    const a = run(job('a', 30)), b = run(job('b', 1));
    const bad = run(() => Promise.reject(new Error('x'))), c = run(job('c', 1));
    assert.deepStrictEqual(await Promise.all([a, b]), ['a', 'b']);
    await assert.rejects(bad, /x/);
    assert.strictEqual(await c, 'c');
    assert.deepStrictEqual(log, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
    console.log('twin-step serial: ok');
})().catch((e) => { console.error(e); process.exit(1); });
// Tags inside a used twin (a process step): the browser keeps each link's meta through WorkflowNode.toNodes and the
// expansion, and connectionTag reads it on the copied ids, as the server applies every edge's meta.
(async () => {
    const WN = require('../workflow-node.js');
    const meta = (tag) => ({ tag, detail: '', transport: { name: '', note: '', driver: null } });
    const code = { kind: 'code', code: 'def run(input, call_tool):\n    return input\n' };
    const b = { id: 9, name: 'Sub', user_id: 3, orchestration: 'workflow', nodes: WN.toNodes({
        nodes: [{ id: 10, type: 'start', config: {} },
            { id: 11, type: 'step', config: { type: 'step', name: 'S1', run: code } },
            { id: 12, type: 'step', config: { type: 'step', name: 'S2', run: code } },
            { id: 13, type: 'output', config: {} }],
        edges: [{ id: 1, from: 10, to: 11, meta: meta('data') }, { id: 2, from: 11, to: 12, meta: meta('trigger') },
            { id: 3, from: 12, to: 13 }] }) };
    const host = WN.toNodes({ nodes: [{ id: 1, type: 'start', config: {} },
        { id: 2, type: 'workflow', config: { type: 'workflow', name: 'Process', workflow_id: 9 } },
        { id: 3, type: 'output', config: {} }], edges: [{ id: 5, from: 1, to: 2 }, { id: 6, from: 2, to: 3 }] });
    const out = await WN.expand(host, { id: 1, name: 'Twin', user_id: 3 }, async () => ({ ...b, nodes: T.lowerNodes(b.nodes) }));
    assert.ok(out.nodes, out.error);
    const byName = (name) => Object.keys(out.nodes).find((id) => out.nodes[id].data.name === name && out.nodes[id].data.host_id != null);
    const s1 = byName('S1'), s2 = byName('S2');
    assert.strictEqual(out.nodes[s1].data.type, 'code');   // lowered before the expansion
    assert.strictEqual(T.connectionTag(out.nodes, s1, s2), 'trigger');
    const entry = Object.keys(out.nodes).find((id) => out.nodes[id].data.role === 'entry');
    assert.strictEqual(T.connectionTag(out.nodes, entry, s1), 'data');   // B's Start link, now from the entry
    const exit = Object.keys(out.nodes).find((id) => out.nodes[id].data.role === 'exit');
    assert.strictEqual(T.connectionTag(out.nodes, s2, exit), null);       // untagged
    assert.strictEqual(T.connectionTag(out.nodes, '1', entry), null);     // the host's own link: no meta on the connection
    console.log('twin-step tags inside a process step: ok');
})().catch((e) => { console.error(e); process.exit(1); });

// walkthrough: a twin of documentation steps only is shown, not run: its steps in process order
{
    const link = (to) => ({ connections: [{ node: String(to), output: 'input_1' }] });
    const doc3 = {
        1: { id: 1, data: { type: 'start' }, outputs: { output_1: link(3) } },
        3: { id: 3, data: { type: 'step', name: 'Receive', doc: 'Check the **form**.', run: null }, outputs: { output_1: link(2) } },
        2: { id: 2, data: { type: 'step', name: 'Ship', doc: '', run: null }, outputs: { output_1: link(9) } },
        9: { id: 9, data: { type: 'output' }, outputs: {} },
    };
    const w = T.walkthrough(doc3);
    assert.deepStrictEqual(w.map((s) => s.id), ['3', '2']);              // process order, not id order
    assert.deepStrictEqual(w[0], { id: '3', name: 'Receive', doc: 'Check the **form**.' });
    assert.strictEqual(w[1].doc, '');
    // one active step: the twin runs (pauses and all), no walkthrough
    const mixed = { ...doc3, 2: { ...doc3[2], data: { ...doc3[2].data, run: { kind: 'code', code: 'x' } } } };
    assert.strictEqual(T.walkthrough(mixed), null);
    // no step at all: nothing to show
    assert.strictEqual(T.walkthrough({ 1: doc3[1], 9: doc3[9] }), null);
    // parallel branches: each step once; a step not reached from Start still listed, at the end
    const par = {
        1: { id: 1, data: { type: 'start' }, outputs: { output_1: { connections: [{ node: '4' }, { node: '5' }] } } },
        4: { id: 4, data: { type: 'step', name: 'S1', run: null }, outputs: { output_1: link(6) } },
        5: { id: 5, data: { type: 'step', name: 'S2', run: null }, outputs: { output_1: link(6) } },
        6: { id: 6, data: { type: 'step', name: 'Join', run: null }, outputs: {} },
        7: { id: 7, data: { type: 'step', name: 'Loose', run: null }, outputs: {} },
    };
    assert.deepStrictEqual(T.walkthrough(par).map((s) => s.name), ['S1', 'S2', 'Join', 'Loose']);
    // a loop does not hang
    const loop = { 1: { id: 1, data: { type: 'step', name: 'A', run: null }, outputs: { output_1: link(2) } },
                   2: { id: 2, data: { type: 'step', name: 'B', run: null }, outputs: { output_1: link(1) } } };
    assert.deepStrictEqual(T.walkthrough(loop).map((s) => s.name).sort(), ['A', 'B']);
}
console.log('walkthrough ok');
