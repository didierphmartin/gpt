import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// A compiled skill ("Promote to skill…" → Compiled) runs a copy of the workflow frozen at promotion time on the
// editor's own engine (runHeadless with `frozen`), so it behaves exactly as an interpreted skill: loops, code
// nodes, dispatchers, playbooks and failures included. Only the version differs: the copy, not the current one.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');

const FROZEN = {
    id: 12, name: 'Convert all', description: '', user_id: 3,
    graph: {
        nodes: [
            { id: 1, node_type: 'start', config: {} },
            { id: 2, node_type: 'code', config: { name: 'Enumerator', code: 'def run(input, call_tool):\n    return "again"', exits: ['again', 'done'] } },
            { id: 3, node_type: 'agent', config: { agent_name: 'Convert', instructions: 'Say "hi" — ${x} `tick`' } },
            { id: 4, node_type: 'output', config: {} },
        ],
        edges: [{ from: 1, to: 2 }, { from: 2, to: 3, from_port: 'output_1' }, { from: 3, to: 2 }, { from: 2, to: 4, from_port: 'output_2' }],
    },
};

function loadGenesis({ editor = null } = {}) {
    const el = () => ({ textContent: '', innerHTML: '', className: '', appendChild() {}, remove() {} });
    const ctx = {
        console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
        localStorage: { getItem: () => 'tok' },
        document: { createElement: el, head: el(), body: el(), getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
        addEventListener() {},
        apiUrl: (p) => '/api' + p,
        fetches: [],
        async fetch(url) {
            ctx.fetches.push(url);
            return { ok: true, json: async () => ({ success: true, data: FROZEN }) };
        },
        chatApp: { messages: [], addMessage(role, text) { this.messages.push({ role, text }); } },
        workflowEditor: editor,
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read('genesis-panel.js'), ctx);
    return ctx;
}

const PROMO = { skill_name: 'convert-all', description: 'Converts every item.', source_ref: 'workflow:12', execution: { mode: 'compiled' } };

/** The FROZEN = "<json>" line of a run.py, decoded (the Python literal is a JSON string). */
function frozenOf(py) {
    const m = /^FROZEN = (.*)$/m.exec(py);
    assert.ok(m, 'run.py has a FROZEN line');
    return m[1] === 'None' ? null : JSON.parse(JSON.parse(m[1]));
}

test('compiled run.py carries the workflow exactly as GET /workflows served it', async () => {
    const g = loadGenesis();
    const wf = await g.__GENESIS_TEST__.fetchFrozenWorkflow(12);
    const py = g.__GENESIS_TEST__.runPyTemplate(PROMO, 12, wf);
    assert.deepEqual(frozenOf(py), FROZEN);   // code, exits, the loop link, quotes and backticks intact
    assert.match(py, /starter\(WORKFLOW_ID, prompt, FROZEN\)/);
    assert.match(py, /COMPILED copy of workflow #12/);
});

test('interpreted run.py runs the current version (FROZEN = None)', () => {
    const g = loadGenesis();
    const py = g.__GENESIS_TEST__.runPyTemplate({ ...PROMO, execution: { mode: 'interpreted' } }, 12, null);
    assert.equal(frozenOf(py), null);
    assert.match(py, /by reference/);
});

test('a workflow with no nodes is not compiled', async () => {
    const g = loadGenesis();
    g.fetch = async () => ({ ok: true, json: async () => ({ data: { id: 12, graph: { nodes: [] } } }) });
    await assert.rejects(g.__GENESIS_TEST__.fetchFrozenWorkflow(12), /has no nodes to compile/);
});

test('the starter hands the frozen copy to the editor engine; interpreted hands none', async () => {
    const calls = [];
    const editor = {
        loadWorkflow() {},
        async runHeadless(id, prompt, opts) { calls.push({ id, prompt, frozen: opts.frozen }); return { result: { success: true, output: 'done' } }; },
    };
    const g = loadGenesis({ editor });
    const start = g.__GENESIS_TEST__.genesisWorkflowStart;
    assert.equal(JSON.parse(start(12, 'convert them', JSON.stringify(FROZEN))).started, true);
    assert.equal(JSON.parse(start(12, 'convert them')).started, true);
    for (let i = 0; i < 20 && calls.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(calls.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { id: 12, prompt: 'convert them', frozen: FROZEN });
    assert.equal(calls[1].frozen, null);
    assert.equal(g.chatApp.messages.length, 2);   // each run's answer is posted into the conversation
});

// ---- the editor: a frozen copy is loaded without a fetch, run by the same engine, and never saved ----

function makeEditor() {
    const log = [];
    const notes = [];
    const node = () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, remove() {}, setAttribute() {}, addEventListener() {} });
    const ctx = { console: { log() {}, warn() {}, error() {} },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: node, body: node(), head: node() } };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.alert = (m) => { throw new Error('alert: ' + m); };
    ctx.fetch = async (url) => { log.push('fetch ' + url); return { ok: true, json: async () => ({ data: { ...FROZEN, name: 'Current' } }) }; };
    vm.createContext(ctx);
    for (const f of ['skill-pick.js', 'run-folder-check.js']) vm.runInContext(read(f), ctx);
    vm.runInContext(read('workflow-editor.js'), ctx);
    ctx.i18n = { t: (key, p = {}) => (p.error ? key + ': ' + p.error : key) };
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    const noop = () => {};
    Object.assign(ed, {
        apiBase: '/api', currentWorkflowId: 12, nodeExecutionData: {},
        getAuthHeaders: () => ({}),
        showNotification: (m, type) => notes.push({ m, type }),
        _showGeneratingOverlay: () => ({ close: noop }),
        _persistIfDirty: async () => { log.push('persist'); },
        clearWorkflow() { log.push('clear'); },
        updateWorkflowInfoBox: noop, restoreNodeTimers: noop, restorePromptFromStartNode: noop,
        importGraphFromBackend: (graph) => log.push('import ' + graph.nodes.length),
        _refreshDecisionBadges: async () => {}, _refreshMissingBadges: async () => {}, _refreshModelWarnings: async () => {},
        _applyOrchestrationToCanvas: noop, renderSavedWorkflowsList: noop, hideHelpOverlay: noop,
        loadWorkflowSchedule: async () => {}, restoreLocalFolderForWorkflow: async () => {},
        _saveState: () => 'state', _reattachCompiled: noop,
        _ensureRunFolder: async () => true,
        executeWorkflowInBrowser: async (prompt) => { log.push('run ' + prompt + ' on ' + ed.currentWorkflowName); return { success: true, node_outputs: {} }; },
        _withSaveButtonBusy: async () => { log.push('SAVED'); },
    });
    return { ed, log, notes };
}

test('runHeadless with a frozen copy: no fetch, the copy is on the canvas, the same engine runs it', async () => {
    const { ed, log } = makeEditor();
    await ed.runHeadless(12, 'go', { frozen: FROZEN });
    assert.deepEqual(log, ['persist', 'clear', 'import 4', 'run go on Convert all']);
    assert.equal(ed._frozenCopy, true);
});

test('runHeadless without a copy fetches the current version (interpreted)', async () => {
    const { ed, log } = makeEditor();
    await ed.runHeadless(12, 'go');
    assert.deepEqual(log, ['persist', 'fetch /api/workflows/12?_=' + log[1].split('?_=')[1], 'clear', 'import 4', 'run go on Current']);
    assert.equal(ed._frozenCopy, false);
});

test('a frozen copy on the canvas is never saved over the workflow', async () => {
    const { ed, log, notes } = makeEditor();
    await ed.loadWorkflow(12, { data: FROZEN });
    await ed.saveWorkflow();
    assert.ok(!log.includes('SAVED'));
    assert.deepEqual(notes, [{ m: 'workflow.messages.frozenCopyNoSave', type: 'warning' }]);
    // the automatic flush drops the edits instead of writing them
    ed._workflowDirty = true;
    ed._persistIfDirty = ed.constructor.prototype._persistIfDirty;
    await ed._persistIfDirty();
    assert.ok(!log.includes('SAVED'));
    // loading the current version lifts the guard
    await ed.loadWorkflow(12);
    await ed.saveWorkflow();
    assert.ok(log.includes('SAVED'));
});

// SKILL.md must be strict YAML: the automatic description has "agents: A, B" (a mapping error unquoted).
test('SKILL.md frontmatter parses in strict YAML and in our own reader, description intact', async () => {
    const { execFileSync } = await import('node:child_process');
    const g = loadGenesis();
    const descr = "Runs the 'Convert all' agent workflow (2 agents: Enumerator, Convert) on a \"user\" prompt.\nC:\\tmp";
    const md = g.__GENESIS_TEST__.skillMd({ ...PROMO, description: descr });
    const front = md.split('\n---\n')[0].replace(/^---\n/, '');
    const py = 'import sys, json, yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))';
    let parsed;
    try { parsed = JSON.parse(execFileSync('python3', ['-c', py], { input: front }).toString()); }
    catch (e) { if (/No module named/.test(String(e.stderr))) return; throw e; }   // no PyYAML here: skip
    const expected = "Runs the 'Convert all' agent workflow (2 agents: Enumerator, Convert) on a 'user' prompt. C:/tmp";
    assert.equal(parsed.description, expected);
    assert.equal(parsed.name, 'convert-all');
    // skills-fs.js strips the one outer quote pair and unescapes nothing: same text.
    const ctx = { window: {}, console, TextDecoder, TextEncoder };
    vm.createContext(ctx);
    vm.runInContext(read('skills-fs.js'), ctx);
    assert.equal(ctx.window.skillsFs.parseFrontmatter(md).meta.description, expected);
});

test('without parameters, the run steps do not point at "the parameters documented above"', () => {
    const g = loadGenesis();
    const bare = g.__GENESIS_TEST__.skillMd({ ...PROMO, parameter_schema: null });
    assert.doesNotMatch(bare, /parameters documented above/);
    assert.doesNotMatch(bare, /## Parameters/);
    const withParams = g.__GENESIS_TEST__.skillMd({ ...PROMO, parameter_schema: { format: { type: 'string', default: 'pdf' } } });
    assert.match(withParams, /## Parameters/);
    assert.match(withParams, /parameters documented above/);
});
