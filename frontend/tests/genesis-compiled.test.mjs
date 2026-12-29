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
    vm.runInContext(read('compiled-runner.js'), ctx);
    vm.runInContext(read('genesis-panel.js'), ctx);
    return ctx;
}

const PROMO = { skill_name: 'convert-all', description: 'Converts every item.', source_ref: 'workflow:12', execution: { mode: 'compiled', framework: 'langgraph' } };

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
        'This skill was made with an earlier version of skill promotion. Delete it, then promote workflow #12 again to recreate it.',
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
        _showGeneratingOverlay: () => ({ close: noop }),
        _persistIfDirty: async () => { log.push('persist'); },
        clearWorkflow() { log.push('clear'); },
        updateWorkflowInfoBox: noop, restoreNodeTimers: noop, restorePromptFromStartNode: noop,
        importGraphFromBackend: (graph) => log.push('import ' + graph.nodes.length),
        _refreshDecisionBadges: async () => {}, _refreshMissingBadges: async () => {}, _refreshModelWarnings: async () => {},
        _applyOrchestrationToCanvas: noop, renderSavedWorkflowsList: noop, hideHelpOverlay: noop,
        loadWorkflowSchedule: async () => {}, restoreLocalFolderForWorkflow: async () => {},
        _saveState: () => 'state', _reattachCompiled: noop,
    });
    return { ed, log };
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

// ---- compiled = the workflow's program for a chosen framework ----

/** The dialog over a fake DOM: `dialog.click()` approves, `dialog.select` is the framework choice. */
function openDialog({ packages = [], mode = 'compiled', editor = null, existing = [] } = {}) {
    const g = loadGenesis({ editor });
    g.localFs = {
        getStatus: async () => ({ state: 'granted' }),
        resolvePath: async (path) => (packages.includes(path) ? {} : null),
    };
    g.written = [];
    g.skillsFs = { mode: async () => 'folder', skillExists: async (name) => existing.includes(name), writeSkillFiles: async (name, files) => { g.written.push({ name, files }); } };
    g.bodies = [];
    g.fetch = async (url, opts = {}) => {
        if (opts.body) g.bodies.push(JSON.parse(opts.body));
        return { json: async () => ({ success: true, allowed: true, data: WORKFLOW }) };
    };
    const stub = (extra) => ({ on: {}, addEventListener(type, fn) { this.on[type] = fn; }, ...extra });
    const select = stub({ value: 'langgraph' });
    const parts = {
        '.gen-btn-dismiss': stub(), '.gen-btn-approve': stub(), 'select[name="gen-framework"]': select,
        'input[name="gen-exec-mode"]:checked': { value: mode },
    };
    const toasts = [];
    // innerHTML sets textContent to the text without tags, as the DOM does.
    g.document.createElement = () => ({ textContent: '', html: '', className: '', style: {},
        get innerHTML() { return this.html; },
        set innerHTML(v) { this.html = v; this.textContent = v.replace(/<[^>]*>/g, ''); },
        appendChild() {}, remove() {}, addEventListener() {}, querySelector: (q) => parts[q] || null });
    g.document.documentElement = { classList: { add() {}, remove() {} } };
    g.document.removeEventListener = () => {};
    g.document.body.appendChild = (n) => toasts.push(n);
    const p = { id: 5, skill_name: 'convert-all', description: 'Converts.', source_ref: 'workflow:12', eval_queries: [] };
    g.genesisSystem.showProposal(p);
    const click = () => parts['.gen-btn-approve'].on.click({ target: {} });
    const toastText = () => toasts.map((n) => n.textContent).join('\n');
    const approve = parts['.gen-btn-approve'];
    const dismiss = parts['.gen-btn-dismiss'];
    return { g, p, select, click, toastText, approve, dismiss, toasts, html: () => toasts[0].innerHTML };
}

function compilingEditor(refusal) {
    const calls = [];
    return { calls, editor: {
        loadWorkflow() {},
        async compileForSkill(id, framework) {
            calls.push([id, framework]);
            if (refusal) throw new Error(refusal);
            return { root: 'convert_all_maf', version: 'v', compiled: true };
        },
    } };
}

test('the dialog offers the four frameworks, under their names', () => {
    const d = openDialog();
    for (const [value, label] of [['langgraph', 'LangGraph'], ['adk', 'ADK'], ['maf', 'MAF'], ['nooa', 'NOOA']]) {
        assert.ok(d.html().includes(`<option value="${value}">${label}</option>`), label);
    }
});

test('the default framework is the one already compiled, else LangGraph', async () => {
    const adk = openDialog({ packages: ['python/scripts/convert_all_adk/api.py'] });
    await settle();
    assert.equal(adk.select.value, 'adk');
    const none = openDialog();
    await settle();
    assert.equal(none.select.value, 'langgraph');
});

test('a framework picked by hand is not replaced by the default', async () => {
    const d = openDialog({ packages: ['python/scripts/convert_all_adk/api.py'] });
    d.select.value = 'nooa';
    d.select.on.change();
    await settle();
    assert.equal(d.select.value, 'nooa');
});

test('a compiled build compiles the workflow, then writes a skill linking to the program', async () => {
    const { calls, editor } = compilingEditor();
    const d = openDialog({ editor });
    await settle();
    d.select.value = 'maf';
    d.select.on.change();
    await d.click();
    assert.deepEqual(calls, [[12, 'maf']]);
    assert.equal(d.g.written.length, 1);
    const files = d.g.written[0].files;
    assert.match(files['SKILL.md'], /^execution: compiled\nframework: maf$/m);
    assert.match(files['SKILL.md'], /runs workflow #12's program compiled for MAF through the local runner/);
    assert.match(files['SKILL.md'], /refuses to run when the workflow changed since its last compile/);
    const py = files['scripts/run.py'];
    assert.match(py, /^WORKFLOW_ID = 12$/m);
    assert.match(py, /^FRAMEWORK = "maf"$/m);
    assert.match(py, /getattr\(window, "genesisCompiledStart", None\)/);
    assert.match(py, /starter\(WORKFLOW_ID, FRAMEWORK, prompt\)/);
    assert.doesNotMatch(py, /genesisWorkflowStart|convert_all/);
});

test('a compiler refusal stops the build: no files, and the toast says why', async () => {
    const { editor } = compilingEditor('Loop not supported');
    const d = openDialog({ editor });
    await d.click();
    assert.deepEqual(d.g.written, []);
    assert.match(d.toastText(), /Loop not supported/);
    assert.equal(d.g.bodies.at(-1).outcome, 'failed');
});

test('a skill of the same name is never replaced: nothing compiled, nothing written, the toast says why', async () => {
    for (const mode of ['compiled', 'interpreted']) {
        const { calls, editor } = compilingEditor();
        const d = openDialog({ mode, editor, existing: ['convert-all'] });
        await d.click();
        assert.deepEqual(calls, [], mode);
        assert.deepEqual(d.g.written, [], mode);
        assert.match(d.toastText(), /A skill named "convert-all" already exists, so nothing was created\. To create this one, delete or rename the existing skill first\./, mode);
        assert.equal(d.g.bodies.at(-1).outcome, 'failed', mode);
    }
});

test('an interpreted build compiles nothing', async () => {
    const { calls, editor } = compilingEditor();
    const d = openDialog({ mode: 'interpreted', editor });
    await d.click();
    assert.deepEqual(calls, []);
    assert.match(d.g.written[0].files['SKILL.md'], /^execution: interpreted$/m);
    assert.doesNotMatch(d.g.written[0].files['SKILL.md'], /framework:/);
    assert.match(d.g.written[0].files['scripts/run.py'], /genesisWorkflowStart/);
});

test('while a compiled skill builds, both buttons are off and the dialog says it is compiling', async () => {
    let fail;
    const d = openDialog({ editor: { loadWorkflow() {}, compileForSkill: () => new Promise((_, reject) => { fail = reject; }) } });
    d.approve.textContent = 'Create skill';
    const done = d.click();
    await settle();
    assert.equal(d.approve.disabled, true);
    assert.equal(d.dismiss.disabled, true);
    assert.equal(d.approve.textContent, 'Compiling for LangGraph…');
    fail(new Error('Loop not supported'));
    await done;
    assert.equal(d.approve.disabled, false);
    assert.equal(d.dismiss.disabled, false);
    assert.equal(d.approve.textContent, 'Create skill');
});

test('a retry as Interpreted carries no warning from an earlier compiled attempt', async () => {
    const d = openDialog({ mode: 'interpreted', editor: compilingEditor().editor });
    d.p.compileNotice = 'No Copilot token.';
    await d.click();
    assert.equal(d.p.compileNotice, undefined);
    const toast = d.toasts.find((n) => n.id === 'genesis-toast');
    assert.equal(toast.textContent, 'Skill created: convert-all');
});

test('the compile warning is shown with the created skill', async () => {
    const { editor } = compilingEditor();
    let notice = '<div class="compile-notice" role="alert">No Copilot token.</div>';
    editor._takeCompileNotice = () => { const n = notice; notice = ''; return n; };
    const d = openDialog({ editor });
    await d.click();
    const toast = d.toasts.find((n) => n.id === 'genesis-toast');
    assert.equal(toast.textContent, 'Skill created: convert-all. No Copilot token.');
    assert.match(toast.className, /genesis-toast-warn/);
});
