import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The Workflow node in the editor (plan 2026-12-14-workflow-node-2-editor, Task 2).
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-frontmatter.js', 'agent-turn.js', 'skill-pick.js', 'node-output.js', 'node-envelope.js', 'skill-steps.js',
    'decision-routing.js', 'code-node.js', 'last-run.js', 'workflow-loops.js', 'workflow-node.js'];
const editorSrc = read('workflow-editor.js');

function makeEditor(fetchImpl) {
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.fetch = fetchImpl;
    vm.createContext(ctx);
    for (const f of LIBS) vm.runInContext(read(f), ctx);
    vm.runInContext(editorSrc, ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    Object.assign(ed, { apiBase: '/api', getAuthHeaders: () => ({}) });
    return ed;
}

test('_wfNodeKind knows workflow and passthrough', () => {
    const ed = makeEditor();
    const nodes = { 1: { data: { type: 'workflow' } }, 2: { data: { type: 'passthrough', role: 'entry' } }, 3: { data: { type: 'code' } } };
    assert.equal(ed._wfNodeKind('1', nodes), 'workflow');
    assert.equal(ed._wfNodeKind('2', nodes), 'passthrough');
    assert.equal(ed._wfNodeKind('3', nodes), 'code');
});

test('_wfNodeB reads B once and gives its rows in the interpreter shape; null when it is gone', async () => {
    const urls = [];
    const body = { success: true, data: { id: 9, name: 'B', user_id: 7, orchestration: 'workflow', graph: {
        nodes: [{ id: '10', type: 'start', config: { type: 'start' } }, { id: '11', type: 'output', config: { type: 'output' } }],
        edges: [{ id: '1', from: '10', to: '11', from_port: 'output_1', to_port: 'input_1' }] } } };
    const ed = makeEditor(async (url) => {
        urls.push(url);
        return url.endsWith('/9') ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
    });
    const b = await ed._wfNodeB(9);
    assert.deepEqual([b.id, b.name, b.user_id, b.orchestration], [9, 'B', 7, 'workflow']);
    assert.deepEqual(Object.keys(b.nodes), ['10', '11']);
    assert.equal(b.nodes['10'].outputs.output_1.connections[0].node, '11');
    await ed._wfNodeB(9);
    assert.equal(urls.filter((u) => u.endsWith('/9')).length, 1);
    assert.equal(await ed._wfNodeB(4), null);
    assert.equal(await ed._wfNodeB(null), null);
});

test('a saved Workflow node is rebuilt as one on load', () => {
    const body = editorSrc.slice(editorSrc.indexOf('    importGraphFromBackend(graph) {'));
    assert.match(body.slice(0, 20000), /case 'workflow': \{[\s\S]{0,600}this\.addWorkflowNode\(/);
});

test('every workflow.workflowNode key the editor uses exists in en, es and fr', () => {
    // Full keys, plus the node code's short t('<key>') (its helper prefixes workflow.workflowNode.) and the computed ones.
    const used = new Set([...(editorSrc + read('workflow-package-ui.js')).matchAll(/workflow\.workflowNode\.([A-Za-z.]+[A-Za-z])/g)].map((m) => m[1]));
    // The short t('<key>') only inside the methods that declare the workflowNode helper (other forms in between,
    // e.g. the twin link/step forms, have their own t()).
    const HELPER = "const t = (k, p) => this.t(`workflow.workflowNode.${k}`, p);";
    for (let at = editorSrc.indexOf(HELPER); at >= 0; at = editorSrc.indexOf(HELPER, at + 1)) {
        const body = editorSrc.slice(at, editorSrc.indexOf('\n    }\n', at));
        for (const m of body.matchAll(/(?<![.\w])t\('([A-Za-z.]+)'/g)) used.add(m[1]);
    }
    for (const k of ['missing', 'outputs', 'kind', 'startOption', 'owner']) used.add(`warn.${k}`);
    for (const k of ['swarm', 'realtime', 'ingestion']) used.add(`kinds.${k}`);
    assert.ok(used.size >= 20, `only ${used.size} keys used`);
    for (const lang of ['en', 'es', 'fr']) {
        const wn = JSON.parse(readFileSync(new URL(`../assets/i18n/${lang}.json`, import.meta.url), 'utf8')).workflow.workflowNode || {};
        for (const k of used) {
            const v = k.split('.').reduce((o, p) => (o == null ? o : o[p]), wn);
            assert.equal(typeof v, 'string', `${lang}: workflow.workflowNode.${k}`);
        }
    }
});

test('a server run log of B fills its Workflow node (replay of the run events)', () => {
    const ed = makeEditor();
    Object.assign(ed, { nodeExecutionData: {}, dbNodeToDrawflowMap: { 1595: '3' } });
    const at = { host_id: 1595, path: ['Use B'], drawflow_id: null };
    ed._applyRunEventToNodeData({ type: 'node_start', node_id: 500000000, node_type: 'passthrough', role: 'entry', input: 'hi', ...at });
    ed._applyRunEventToNodeData({ type: 'node_complete', node_id: 500000001, node_type: 'agent', agent_name: 'T', success: true, output: 'x', ...at });
    ed._applyRunEventToNodeData({ type: 'node_complete', node_id: 500000002, node_type: 'passthrough', role: 'exit', success: true, output: 'FR', ...at });
    const nd = ed.nodeExecutionData['3'];
    assert.equal(nd.input, 'hi');
    assert.equal(nd.output, 'FR');
    assert.deepEqual(Array.from(nd.activity, (a) => a.message), ['Use B › T: done']);
    assert.equal(ed.nodeExecutionData['500000001'], undefined);
});
