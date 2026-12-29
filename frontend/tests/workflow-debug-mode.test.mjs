import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Debug mode is a workflow setting (agent_workflows.debug_mode), off by default, saved with the workflow like MLflow tracing.
const src = readFileSync(new URL('../assets/js/workflow-editor.js', import.meta.url), 'utf8');

function editor(extra = {}) {
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.WorkflowPackage = { stripSecrets: (nodes) => ({ nodes, stripped: [] }) };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    Object.assign(ed, {
        exportWorkflow: () => ({ nodes: [], edges: [] }),
        _bundleCodeComponents: async () => [],
        orchestration: 'workflow', mlflowTracing: false, ...extra,
    });
    return ed;
}

test('the save payload carries debug_mode as 0/1', async () => {
    assert.equal((await editor({ debugMode: true })._buildWorkflowPayload()).payload.debug_mode, 1);
    assert.equal((await editor({ debugMode: false })._buildWorkflowPayload()).payload.debug_mode, 0);
    assert.equal((await editor({})._buildWorkflowPayload()).payload.debug_mode, 0);
});

test('debugMode is wired through constructor, load, reset, dirty tuple, both save payloads and the checkbox', () => {
    const count = (re) => (src.match(re) || []).length;
    assert.ok(count(/this\.debugMode = false;/g) >= 2, 'constructor default and reset');
    assert.ok(count(/this\.debugMode = !!Number\(/g) >= 2, 'both load paths');
    assert.equal(count(/debug_mode: this\.debugMode \? 1 : 0/g), 3, 'three save payloads');
    assert.match(src, /this\.mlflowTracing, this\.debugMode, this\.outputFolder/, 'dirty tuple');
    assert.match(src, /wf-debug-toggle/);
    assert.match(src, /workflow\.debugMode\.help/);
});

// The Run/Reuse choice lives in the node form only: a switch on the card pushed the ✏️ edit button out of view.
test('debug mode adds no Run/Reuse switch to the cards (the form toggle is the only control)', () => {
    const css = readFileSync(new URL('../assets/css/workflow-editor.css', import.meta.url), 'utf8');
    assert.ok(!/node-reuse-switch/.test(src), 'no card switch is created or handled in the editor');
    assert.ok(!/node-reuse-switch/.test(css), 'no card switch styling is left');
    assert.ok(/id="agent-node-reuse"/.test(src), 'the agent/playbook form toggle stays');
    assert.ok(/data-f="reuse"/.test(src), 'the code form toggle stays');
});

test('"Run again" (debug mode on) and "Reuse last output" (off) sit right of "Save as template"; Input Merge Strategy after them', () => {
    const row = src.slice(src.indexOf('id="agent-save-template-block"'), src.indexOf('id="agent-merge-slot-template"'));
    assert.ok(row.includes('id="agent-node-run-again"'), 'Run again is between Save as template and the merge slot');
    assert.ok(row.includes('id="agent-node-reuse"'), 'Reuse last output is between Save as template and the merge slot');
    assert.ok(row.indexOf('id="agent-node-run-again"') < row.indexOf('id="agent-node-reuse"'));
    assert.ok(/\(this\.editingNodeId && this\.debugMode\) \? `\s*<!-- Debug mode on: Run again/.test(row), 'Run again only when editing a canvas node in debug mode');
    assert.ok(/\(this\.editingNodeId && !this\.debugMode\) \? `\s*<!-- Debug mode off: Reuse last output/.test(row), 'Reuse only when editing a canvas node outside debug mode');
    assert.ok(row.includes("workflow.debugMode.runAgainLabel"));
    assert.ok(src.includes("pb && !document.querySelector('.agent-node-debug-block')"), 'a playbook keeps whichever toggle is shown');
});

test('the code form shows run_again in debug mode and reuse outside it', () => {
    assert.match(src, /node && !attached && this\.debugMode \? `[^`]*data-f="run_again"/);
    assert.match(src, /node && !attached && !this\.debugMode \? `[^`]*data-f="reuse"/);
    assert.match(src, /f\('run_again'\)\.addEventListener\('change', \(\) => this\._setNodeRunAgain\(nodeId, f\('run_again'\)\.checked\)\)/);
    assert.match(src, /getElementById\('agent-node-run-again'\)\?\.addEventListener\('change'/);
});

for (const l of ['en', 'es', 'fr']) {
    test(`${l}: Run again has a label and a help line`, () => {
        const j = JSON.parse(readFileSync(new URL(`../assets/i18n/${l}.json`, import.meta.url), 'utf8'));
        const dm = j.workflow.debugMode;
        assert.ok(dm.runAgainLabel?.trim() && dm.runAgainHelp?.trim());
        const rows = j.workflow.agentForm.guide.pages.settings.sections.node.rows;
        for (const k of ['control', 'does', 'default', 'reset']) assert.ok(rows.runAgain?.[k]?.trim(), k);
    });
}

test('outlines: blue node-reuse-on outside debug mode, orange node-run-again-on in it', () => {
    const css = readFileSync(new URL('../assets/css/workflow-editor.css', import.meta.url), 'utf8');
    assert.match(css, /\.workflow-node\.node-run-again-on \{[^}]*dashed #f97316/);
    assert.match(src, /toggle\('node-reuse-on', !this\.debugMode && !!nodes\[id\]\.data\?\.reuse\)/);
    assert.match(src, /toggle\('node-run-again-on', !!this\.debugMode && !!nodes\[id\]\.data\?\.run_again\)/);
});
