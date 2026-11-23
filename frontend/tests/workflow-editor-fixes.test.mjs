import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// workflow-editor.js is a browser script (it ends with window.WorkflowEditor = …).
// Load it into a bare context and call its methods on an object made from the
// prototype, with a fake Drawflow editor, so no DOM or constructor is needed.
const src = readFileSync(new URL('../assets/js/workflow-editor.js', import.meta.url), 'utf8');
const pickSrc = readFileSync(new URL('../assets/js/mcp-server-pick.js', import.meta.url), 'utf8');
function loadEditorClass(documentStub) {
    const ctx = { console, document: documentStub, confirm: () => true };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(pickSrc, ctx);   // window.McpServerPick, loaded before the editor as in index.html
    vm.runInContext(src, ctx);
    return ctx.WorkflowEditor;
}

const noDom = { getElementById: () => null, querySelector: () => null };

test('saving the storage settings keeps the Output node data', () => {
    const WorkflowEditor = loadEditorClass(noDom);
    const nodes = { 7: { name: 'output', data: { type: 'output', keep: 'me' } } };
    const calls = [];
    const ed = Object.create(WorkflowEditor.prototype);
    ed.editor = {
        drawflow: { drawflow: { Home: { data: nodes } } },
        updateNodeDataFromId: (id, data) => { calls.push([id, data]); nodes[id].data = data; },
        updateConnectionNodes: () => {},
    };
    ed.createOutputNodeHtml = () => '<div>output</div>';

    ed.updateOutputNodeDisplay();

    assert.deepEqual(nodes[7].data, { type: 'output', keep: 'me' });
    assert.equal(calls.length, 0, 'the node data must not be replaced');
});

test('Delete on an unsaved workflow clears the canvas (no missing clearCanvas)', () => {
    const WorkflowEditor = loadEditorClass(noDom);
    // Both delete handlers (workflow and audio info boxes) must call a method
    // that exists; clearCanvas() never did.
    assert.equal(src.includes('this.clearCanvas('), false, 'clearCanvas() is not defined anywhere');
    assert.equal(typeof WorkflowEditor.prototype.clearWorkflow, 'function');
});

// The agent form ticks MCP servers; it saves the functions of the ticked servers.
function agentFormEditor(ticked, savedTools, isPlaybook) {
    const WorkflowEditor = loadEditorClass({
        ...noDom,
        querySelectorAll: (sel) => (sel === '#agent-edit-modal input.agent-server-checkbox:checked'
            ? ticked.map((server) => ({ dataset: { server } })) : []),
    });
    const ed = Object.create(WorkflowEditor.prototype);
    ed._agentToolGroups = { GitHub: ['mcp_a', 'mcp_b'], __builtin__: ['q'] };
    ed._agentSavedTools = savedTools;
    ed._agentSavedIsPlaybook = isPlaybook;
    return ed;
}

test('agent form: ticked servers save all their functions', () => {
    const ed = agentFormEditor(['GitHub'], ['mcp_a'], false);
    assert.deepEqual([...ed._agentFormSelectedTools()], ['mcp_a', 'mcp_b']);
});

test('agent form: a playbook agent saves its tools unchanged', () => {
    const ed = agentFormEditor([], ['mcp_a'], true);
    assert.deepEqual([...ed._agentFormSelectedTools()], ['mcp_a']);
});

// The window helper (drag, resize, remembered place) works on any panel/header markup it is told about.
function windowHelperProbe() {
    const asked = [];
    const overlay = { querySelector: (sel) => { asked.push(sel); return null; } };
    const WorkflowEditor = loadEditorClass({ ...noDom, getElementById: (id) => (id === 'x' ? overlay : null) });
    return { ed: Object.create(WorkflowEditor.prototype), asked };
}

test('window helper looks up the panel and header with the selectors it is given', () => {
    const { ed, asked } = windowHelperProbe();
    const cleanup = ed._pbInitOverlayWindow({ overlayId: 'x', modalSelector: '.p', headerSelector: '.h' });
    assert.ok(asked.includes('.p'), `asked for ${asked.join(', ')}`);
    assert.equal(typeof cleanup, 'function');
});

test('window helper defaults to the conversation markup', () => {
    const { ed, asked } = windowHelperProbe();
    ed._pbInitOverlayWindow({ overlayId: 'x' });
    assert.ok(asked.includes('.storage-config-modal'), `asked for ${asked.join(', ')}`);
});

test('agent and playbook forms remember their places separately', () => {
    const ed = Object.create(loadEditorClass(noDom).prototype);
    assert.equal(ed._nodeFormWindowKey({ agent_type: 'playbook' }), 'wf:playbook-form:rect:v1');
    assert.equal(ed._nodeFormWindowKey({ agent_type: 'worker' }), 'wf:agent-form:rect:v1');
    assert.equal(ed._nodeFormWindowKey(null), 'wf:agent-form:rect:v1');
});

test('closing a node form window releases its listeners', () => {
    const calls = [];
    const overlay = { remove: () => calls.push('removed') };
    const WorkflowEditor = loadEditorClass({ ...noDom, getElementById: (id) => (id === 'agent-edit-modal' ? overlay : null) });
    const ed = Object.create(WorkflowEditor.prototype);
    let opts = null;
    ed._pbInitOverlayWindow = (o) => { opts = o; return () => calls.push('cleanup'); };
    ed._mountNodeFormWindow('agent-edit-modal', 'k');
    assert.deepEqual({ ...opts }, { overlayId: 'agent-edit-modal', storageKey: 'k', minW: 520, minH: 360,
        modalSelector: '.wf-node-window-panel', headerSelector: '.wf-node-window-header' });
    overlay.remove();
    assert.deepEqual(calls, ['cleanup', 'removed']);
});
