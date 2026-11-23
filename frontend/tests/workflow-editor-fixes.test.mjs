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

// A fake element: enough DOM for the window helper and the backdrop wiring.
function fakeEl(extra = {}) {
    const listeners = {};
    const classes = new Set();
    return {
        style: {}, dataset: {}, isConnected: true, children: [],
        classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c), toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) },
        addEventListener: (t, fn) => { (listeners[t] ||= []).push(fn); },
        removeEventListener: () => {},
        appendChild(c) { this.children.push(c); return c; },
        getBoundingClientRect: () => ({ left: 10, top: 10, width: 600, height: 400 }),
        fire(t, e) { (listeners[t] || []).forEach((fn) => fn(e)); },
        ...extra,
    };
}

test('a window the user placed is marked sized, so its CSS caps can lift', () => {
    const modal = fakeEl();
    const header = fakeEl();
    const overlay = fakeEl({ querySelector: (sel) => (sel === '.p' ? modal : sel === '.h' ? header : null) });
    const store = { k: JSON.stringify({ left: 20, top: 30, width: 700, height: 500 }) };
    const ctx = {
        console, confirm: () => true,
        document: { ...noDom, getElementById: (id) => (id === 'o' ? overlay : null), createElement: () => fakeEl() },
        localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
        getComputedStyle: () => ({ position: 'fixed', transform: 'none' }),
        innerWidth: 1600, innerHeight: 1000,
        addEventListener: () => {}, removeEventListener: () => {},
        requestAnimationFrame: (fn) => fn(),
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    ed._pbInitOverlayWindow({ overlayId: 'o', storageKey: 'k', minW: 520, minH: 360, modalSelector: '.p', headerSelector: '.h' });
    assert.equal(modal.style.width, '700px', 'the remembered rect is applied');
    assert.ok(modal.classList.contains('pb-ov-sized'));
});

test('a click on the backdrop dismisses the form only when it started there', () => {
    const ed = Object.create(loadEditorClass(noDom).prototype);
    const backdrop = fakeEl();
    let dismissed = 0;
    ed._wireBackdropDismiss(backdrop, () => dismissed++);
    const child = {};
    backdrop.fire('pointerdown', { target: child });      // a header drag that ends over the backdrop
    backdrop.fire('click', { target: backdrop });
    assert.equal(dismissed, 0);
    backdrop.fire('pointerdown', { target: backdrop });
    backdrop.fire('click', { target: backdrop });
    assert.equal(dismissed, 1);
});

test('dismissing a node agent form keeps the edits, like the X', () => {
    const ed = Object.create(loadEditorClass(noDom).prototype);
    const calls = [];
    ed.saveAgent = () => calls.push('save');
    ed.closeAgentEditModal = () => calls.push('close');
    ed.editingNodeId = 7;
    ed._dismissAgentForm();
    ed.editingNodeId = null;
    ed._dismissAgentForm();
    assert.deepEqual(calls, ['save', 'close']);
});

// Playbook form, MCP Servers tab: the shared server grid, ticked (read-only) by the playbook's bound instructions.
function playbookTabEditor(extraEls = {}) {
    const el = { innerHTML: '' };
    // A div whose textContent comes back escaped as innerHTML, as escapeHtml relies on.
    const createElement = () => { let t = ''; return { set textContent(v) { t = String(v); }, get innerHTML() { return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); } }; };
    const ctx = { console, confirm: () => true, document: { ...noDom, createElement, getElementById: (id) => (id === 'agent-mcp-servers-display' ? el : (extraEls[id] ?? null)) } };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(readFileSync(new URL('../assets/js/code-node.js', import.meta.url), 'utf8'), ctx);
    vm.runInContext(pickSrc, ctx);
    vm.runInContext(src, ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    ed._mcpServersMeta = [{ name: 'Okta' }, { name: 'Slack' }];
    ed._loadMcpServersMeta = async () => ed._mcpServersMeta;
    ed.availableTools = [];
    ed._agentFormSelectedTools = () => [];
    ed.t = (k, p) => k + (p ? JSON.stringify(p) : '');
    return { ed, el };
}

test('playbook MCP tab ticks the servers its instructions use', async () => {
    const { ed, el } = playbookTabEditor();
    ed._pbAgentBoundActions = [{ name: '#Create<1>', target: 'Okta.create_user' }];
    await ed._renderAgentMcpServers();
    const inputs = el.innerHTML.match(/<input[^>]*>/g) || [];
    assert.equal(inputs.length, 2);
    assert.ok(inputs.every((i) => i.includes('disabled')));
    assert.match(el.innerHTML, /data-server="Okta" checked/);
    assert.doesNotMatch(el.innerHTML, /data-server="Slack" checked/);
    assert.match(el.innerHTML, /create_user/);
    assert.match(el.innerHTML, /#Create&lt;1&gt;/);
});

test('playbook MCP tab: a Validate run that binds nothing shows every server unticked', async () => {
    const { ed, el } = playbookTabEditor();
    ed._pbAgentBoundActions = [];          // a Validate ran and bound nothing: wins over the saved tools
    ed._editingAgentTools = ['mcp_old'];
    await ed._renderAgentMcpServers();
    assert.doesNotMatch(el.innerHTML, /checked/);
    assert.match(el.innerHTML, /noneBound/);
});

test('playbook MCP tab: no Validate yet uses the saved tools', async () => {
    const { ed, el } = playbookTabEditor();
    ed._pbAgentBoundActions = null;
    ed._pbOpenedAsPlaybook = true;
    ed._editingAgentTools = ['mcp_post'];
    ed.availableTools = [{ name: 'mcp_post', server: 'Slack', description: 'Post a message' }];
    await ed._renderAgentMcpServers();
    assert.match(el.innerHTML, /data-server="Slack" checked/);
    assert.match(el.innerHTML, /Post a message/);
});

test('playbook MCP tab: an LLM agent switched to playbook claims no servers before a Validate', async () => {
    const { ed, el } = playbookTabEditor();
    ed._pbAgentBoundActions = null;
    ed._pbOpenedAsPlaybook = false;           // opened as an LLM agent: its saved tools are server picks, not bindings
    ed._editingAgentTools = ['mcp_post'];
    ed.availableTools = [{ name: 'mcp_post', server: 'Slack' }];
    await ed._renderAgentMcpServers();
    assert.doesNotMatch(el.innerHTML, /checked/);
    assert.match(el.innerHTML, /noneBound/);
});

test('playbook MCP tab: a target naming the server by slug ticks the user\'s server row', async () => {
    const { ed, el } = playbookTabEditor();
    ed._pbAgentBoundActions = [{ name: '#Create', target: 'okta.create_user' }];
    await ed._renderAgentMcpServers();
    assert.equal((el.innerHTML.match(/<input/g) || []).length, 2, 'no extra "not yours" okta row');
    assert.match(el.innerHTML, /data-server="Okta" checked/);
});

test('playbook MCP tab: a node that runs the playbook the job names explains why nothing is ticked', async () => {
    const { ed, el } = playbookTabEditor({ 'agent-pb-source': { value: 'input' }, 'agent-pb-input-field': { value: ' ticket_pb ' } });
    ed._pbAgentBoundActions = [{ name: '#Old', target: 'Okta.create_user' }];   // a stale Validate must not tick anything
    await ed._renderAgentMcpServers();
    assert.doesNotMatch(el.innerHTML, /checked/);
    assert.match(el.innerHTML, /fromJob\{"field":"ticket_pb"\}/);
    assert.doesNotMatch(el.innerHTML, /usedCount|noneBound/);
});
