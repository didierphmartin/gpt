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
