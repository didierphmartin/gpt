import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// "Promote to skill…": the generated run.py / SKILL.md, the starter run.py calls, and the old "frozen copy"
// compiled skills (a copy of the workflow inside run.py), which are now asked to be promoted again.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');

const WORKFLOW = {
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
            return { ok: true, json: async () => ({ success: true, data: WORKFLOW }) };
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

test('interpreted run.py runs the workflow by reference: no frozen copy in it', () => {
    const g = loadGenesis();
    const py = g.__GENESIS_TEST__.runPyTemplate({ ...PROMO, execution: { mode: 'interpreted' } }, 12);
    assert.doesNotMatch(py, /frozen/i);
    assert.match(py, /starter\(WORKFLOW_ID, prompt\)/);
    assert.match(py, /by reference/);
});

function starterWith() {
    const calls = [];
    const editor = {
        loadWorkflow() {},
        async runHeadless(id, prompt) { calls.push([id, prompt]); return { result: { success: true, output: 'done' } }; },
    };
    const g = loadGenesis({ editor });
    return { g, calls, start: g.__GENESIS_TEST__.genesisWorkflowStart };
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test('an old frozen-copy run.py is asked to be promoted again, and nothing runs', async () => {
    const { g, calls, start } = starterWith();
    assert.equal(JSON.parse(start(12, 'x', '{}')).started, false);
    await settle();
    assert.deepEqual(calls, []);
    assert.deepEqual(g.chatApp.messages.map((m) => m.text), [
        'This skill was made with an earlier version of skill promotion. Promote workflow #12 again to update it.',
    ]);
});

test('the promote-again text is the translated one, with the workflow number filled in', () => {
    const { g, start } = starterWith();
    g.i18n = { t: (key) => (key === 'genesis.promoteAgain' ? 'Encore #{{id}}' : key) };
    start(12, 'x', '{}');
    assert.equal(g.chatApp.messages[0].text, 'Encore #12');
});

test('the starter runs the current workflow (an old interpreted run.py passes None: undefined or null)', async () => {
    for (const third of [[], [null], [undefined]]) {
        const { calls, start } = starterWith();
        assert.equal(JSON.parse(start(12, 'x', ...third)).started, true);
        await settle();
        assert.deepEqual(calls, [[12, 'x']]);
    }
});

// ---- the editor: loadWorkflow always fetches the current version ----

function makeEditor() {
    const log = [];
    const notes = [];
    const node = () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, remove() {}, setAttribute() {}, addEventListener() {} });
    const ctx = { console: { log() {}, warn() {}, error() {} },
        document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], createElement: node, body: node(), head: node() } };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.alert = (m) => { throw new Error('alert: ' + m); };
    ctx.fetch = async (url) => { log.push('fetch ' + url); return { ok: true, json: async () => ({ data: { ...WORKFLOW, name: 'Current' } }) }; };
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

test('loadWorkflow has no data path: a workflow passed in is ignored and the current one is fetched', async () => {
    const { ed, log } = makeEditor();
    await ed.loadWorkflow(12, { data: { ...WORKFLOW, name: 'Passed in' } });
    assert.ok(log.some((l) => l.startsWith('fetch /api/workflows/12?_=')));
    assert.equal(ed.currentWorkflowName, 'Current');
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
