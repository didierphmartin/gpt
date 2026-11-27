import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

// "Disable execution" is gone: debug mode's Run/Reuse replaces it. An old workflow's flag is dropped on load.
const src = readFileSync(new URL('../assets/js/workflow-editor.js', import.meta.url), 'utf8');
const lang = (l) => JSON.parse(readFileSync(new URL(`../assets/i18n/${l}.json`, import.meta.url), 'utf8'));

function editor(timers = false) {
    const ctx = { ...(timers ? { setTimeout } : {}), console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.WorkflowPackage = { stripSecrets: (nodes) => ({ nodes, stripped: [] }) };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    return Object.create(ctx.WorkflowEditor.prototype);
}

test('a loaded node with disabled:true loses the flag (it runs) and is named for the notice', () => {
    const ed = editor();
    const nodes = [
        { id: 1, type: 'agent', config: { agent_name: 'Writer', disabled: true } },
        { id: 2, type: 'code', config: { name: 'Fix', disabled: true } },
        { id: 3, type: 'agent', config: { agent_name: 'Other', disabled: false } },
        { id: 4, type: 'agent', config: { agent_name: 'Plain' } },
    ];
    const r = ed._dropDisabledFlags(nodes);
    assert.deepEqual([...r.names], ['Writer', 'Fix']);
    assert.ok(r.nodes.every((n) => !('disabled' in n.config)));
    assert.equal(nodes[0].config.disabled, true, 'input untouched');
    assert.equal(editor()._dropDisabledFlags([{ id: 1, type: 'agent', config: {} }]).names.length, 0);
    const ing = { id: 5, type: 'loader', config: { disabled: true } };
    assert.equal(editor()._dropDisabledFlags([ing]).nodes[0].config.disabled, true, 'ingestion nodes keep their own');
});

test('no disable control, run skip or grey class remains for agent and code nodes', () => {
    assert.ok(!/agent-node-disabled/.test(src));
    assert.ok(!/node\.data && node\.data\.disabled/.test(src));
    assert.ok(!/'disabled node'/.test(src));
    assert.ok(!/agent-node \$\{agentType\}\$\{disabled/.test(src));
    assert.ok(!/code-node configurable \$\{cfg\.disabled/.test(src));
    assert.match(src, /workflow\.disabledDropped/);
});

for (const l of ['en', 'es', 'fr']) {
    test(`${l}: the one-time notice exists and the guide row is reuse`, () => {
        const j = lang(l);
        assert.match(j.workflow.disabledDropped, /\{\{names\}\}/);
        const rows = j.workflow.agentForm.guide.pages.settings.sections.node.rows;
        assert.equal(rows.disabled, undefined);
        for (const k of ['control', 'does', 'default', 'reset']) assert.ok(rows.reuse[k].trim());
    });
}

test('the guide row id is reuse', () => {
    const G = createRequire(import.meta.url)('../assets/js/agent-form-guide.js').agent;
    assert.ok(G.keys().some((k) => /\.rows\.reuse\.does$/.test(k)));
    assert.ok(!G.keys().some((k) => /\.rows\.disabled\./.test(k)));
});

test('the notice shows once per workflow per page session, the flag is dropped every time', () => {
    const ed = editor(true);
    const shown = [];
    ed.showNotification = (m) => shown.push(m);
    ed.t = (k, v) => `${k}:${v?.names}`;
    ed.editor = null;
    const graph = () => ({ nodes: [{ id: 1, type: 'agent', config: { agent_name: 'Writer', disabled: true } }], edges: [] });
    const errs = [];
    const imp = (id) => { ed.currentWorkflowId = id; try { ed.importGraphFromBackend(graph()); } catch (e) { errs.push(String(e)); } };
    imp(5); imp(5);
    assert.equal(shown.length, 1);
    assert.match(shown[0], /Writer/);
    imp(6);
    assert.equal(shown.length, 2);
    assert.deepEqual(errs.filter((e) => !/Drawflow|editor|addNode|undefined|null/i.test(e)), []);
});
