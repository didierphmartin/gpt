import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// A skill made from a workflow runs that workflow on the editor's canvas. While another workflow is running
// (an agent of workflow A calling the skill made from workflow B, or a chat calling it during an editor run),
// opening B would replace A on the canvas mid-run, and A <-> B skills would start each other without end.
// So the skill refuses and points to the Workflow node, which nests workflows with cycle and depth checks.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');

function loadGenesis(editor) {
    const el = () => ({ textContent: '', innerHTML: '', className: '', appendChild() {}, remove() {} });
    const ctx = {
        console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
        localStorage: { getItem: () => 'tok' },
        document: { createElement: el, head: el(), body: el(), getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
        addEventListener() {},
        apiUrl: (p) => '/api' + p,
        async fetch() { return { ok: true, json: async () => ({ success: true, data: {} }) }; },
        chatApp: { messages: [], addMessage(role, text) { this.messages.push({ role, text }); } },
        workflowEditor: editor,
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read('compiled-runner.js'), ctx);
    vm.runInContext(read('genesis-panel.js'), ctx);
    return ctx;
}

function editorStub(active) {
    const calls = [];
    return {
        calls,
        workflowRunActive: active,
        loadWorkflow() { calls.push('load'); },
        async runHeadless(id, prompt) { calls.push(['run', id, prompt]); return { result: { success: true, output: 'ok' } }; },
    };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test('a workflow skill refuses while another workflow is running: nothing opens, the chat says why', async () => {
    const ed = editorStub(true);
    const g = loadGenesis(ed);
    const res = JSON.parse(g.__GENESIS_TEST__.genesisWorkflowStart(7, 'go'));
    assert.equal(res.started, false);
    assert.match(res.error, /Workflow #7 can't start while another workflow is running/);
    await settle();
    assert.deepEqual(ed.calls, []);
    assert.deepEqual(g.chatApp.messages.map((m) => m.text), [
        "Workflow #7 can't start while another workflow is running. To put one workflow inside another, use a Workflow node.",
    ]);
});

test('the refusal text is the translated one, with the workflow number filled in', () => {
    const g = loadGenesis(editorStub(true));
    g.i18n = { t: (key) => (key === 'genesis.workflowBusy' ? 'Occupé #{{id}}' : key) };
    assert.equal(JSON.parse(g.__GENESIS_TEST__.genesisWorkflowStart(7, 'go')).error, 'Occupé #7');
});

test('with no workflow running the skill runs as before', async () => {
    const ed = editorStub(false);
    const g = loadGenesis(ed);
    assert.equal(JSON.parse(g.__GENESIS_TEST__.genesisWorkflowStart(7, 'go')).started, true);
    await settle();
    assert.deepEqual(ed.calls, [['run', 7, 'go']]);
});

// ---- the editor knows when a workflow is running ----

function makeEditor() {
    const node = () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, remove() {}, setAttribute() {}, addEventListener() {} });
    const ctx = { console: { log() {}, warn() {}, error() {} },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: node, body: node(), head: node() } };
    ctx.window = ctx;
    ctx.self = ctx;
    vm.createContext(ctx);
    for (const f of ['skill-pick.js', 'run-folder-check.js']) vm.runInContext(read(f), ctx);
    vm.runInContext(read('workflow-editor.js'), ctx);
    return Object.create(ctx.WorkflowEditor.prototype);
}

test('workflowRunActive is true during a browser run and false after it, even when the run throws', async () => {
    const ed = makeEditor();
    assert.equal(ed.workflowRunActive, false);
    let during = null;
    ed._executeWorkflowInBrowser = async (prompt, opts) => { during = ed.workflowRunActive; return { prompt, opts }; };
    const res = await ed.executeWorkflowInBrowser('hi', { headless: true });
    assert.equal(during, true);
    assert.equal(res.prompt, 'hi');
    assert.equal(res.opts.headless, true);
    assert.equal(ed.workflowRunActive, false);

    ed._executeWorkflowInBrowser = async () => { throw new Error('boom'); };
    await assert.rejects(ed.executeWorkflowInBrowser('hi'), /boom/);
    assert.equal(ed.workflowRunActive, false);
});

test('a compiled run in progress counts as a running workflow', () => {
    const ed = makeEditor();
    ed._runCompiledEs = {};
    assert.equal(ed.workflowRunActive, true);
});
