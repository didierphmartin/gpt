import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// genesisCompiledStart: what a compiled skill's scripts/run.py calls. It runs the workflow's compiled
// program through the local runner and posts into the chat; missing or out-of-date code is refused.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const EN = JSON.parse(readFileSync(new URL('../assets/i18n/en.json', import.meta.url), 'utf8'));
const settle = () => new Promise((r) => setTimeout(r, 30));
const CMD = 'cd synergyAI && python3 main.py';

/**
 * The app with a stubbed CompiledRunner. `folders` are the compiled packages present; `current` are those
 * of them holding the workflow's present code.
 */
function load({
    healthy = true, name = 'Convert all', folders = ['convert_all_modular'], current = folders,
    version = async () => 'v1', run = async () => ({ output: 'the result $& {{id}}' }), folderState = 'granted',
} = {}) {
    const el = () => ({ textContent: '', innerHTML: '', className: '', appendChild() {}, remove() {} });
    const calls = [];
    const ctx = {
        console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
        localStorage: { getItem: () => 'tok' },
        document: { createElement: el, head: el(), body: el(), getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
        addEventListener() {},
        apiUrl: (p) => '/api' + p,
        fetch: async (url, init = {}) => {
            calls.push(['fetch', url, init.method || 'GET', init.body ? JSON.parse(init.body) : null]);
            return { ok: true, json: async () => ({ success: true, data: { id: 12, name } }) };
        },
        localFs: { getStatus: async () => ({ state: folderState }) },
        chatApp: { messages: [], addMessage(role, text) { this.messages.push({ role, text }); } },
        // The workflow editor must never be touched.
        get workflowEditor() { throw new Error('the workflow editor was touched'); },
    };
    ctx.window = ctx;
    ctx.CompiledRunner = {
        FRAMEWORKS: ['langgraph', 'adk', 'maf', 'nooa'],
        health: async () => { calls.push(['health']); return healthy; },
        runnerStartCmd: async () => CMD,
        codegenMode: () => 'modular',
        rootName: (n, mode, framework, swarm, id) => (calls.push(['rootName', n, mode, framework, swarm, id]), 0) || n.replace(/ /g, '_').toLowerCase() + '_' + (framework === 'langgraph' ? mode : framework),
        currentVersion: async (...a) => { calls.push(['currentVersion', ...a]); return version(); },
        async status({ workflowId, framework, root, version: v }) {
            calls.push(['status', workflowId, framework, root, v]);
            if (!folders.includes(root)) return 'missing';
            return current.includes(root) ? 'up_to_date' : 'out_of_date';
        },
        async start(root) { calls.push(['start', root]); return 'http://127.0.0.1:9001/'; },
        async verify(url, id) { calls.push(['verify', url, id]); return { base: 'http://127.0.0.1:9001', version: '1' }; },
        async run(target, prompt, opts) {
            calls.push(['run', target.base, prompt]);
            target.runId = 'r1';
            return run(opts);
        },
    };
    vm.createContext(ctx);
    vm.runInContext(read('genesis-panel.js'), ctx);
    const texts = () => ctx.chatApp.messages.map((m) => m.text);
    const started = (framework = 'langgraph') => ctx.genesisCompiledStart(12, framework, 'convert x');
    const did = (what) => calls.filter((c) => c[0] === what);
    return { ctx, calls, texts, started, did };
}

const NOT_COMPILED = 'Workflow #12 is not compiled for LangGraph. Compile it (Compile menu), or promote it again.';
const CHANGED = 'Workflow #12 changed since it was compiled for LangGraph. Compile it again (Compile menu), or promote it again.';

test('it answers at once, before anything has happened', async () => {
    const g = load();
    const first = JSON.parse(g.started());
    assert.equal(first.started, true);
    assert.equal(g.did('start').length, 0);
    assert.deepEqual(g.texts(), []);
    assert.equal(JSON.parse(g.started()).run, first.run + 1);
    await settle();
    assert.equal(g.ctx.__GENESIS_TEST__.genesisCompiledStart, g.ctx.genesisCompiledStart);
});

test('up to date: the compiled package is started, verified and run, and its output is posted', async () => {
    const g = load();
    g.started();
    await settle();
    assert.deepEqual(g.did('currentVersion'), [['currentVersion', 12, 'langgraph', 'modular']]);
    assert.deepEqual(g.did('status'), [['status', 12, 'langgraph', 'convert_all_modular', 'v1']]);
    assert.deepEqual(g.did('start'), [['start', 'convert_all_modular']]);
    assert.deepEqual(g.did('verify'), [['verify', 'http://127.0.0.1:9001/', 12]]);
    assert.deepEqual(g.did('run'), [['run', 'http://127.0.0.1:9001', 'convert x']]);
    assert.deepEqual(g.ctx.chatApp.messages, [{ role: 'assistant', text: '🧬 **Workflow #12 completed** (LangGraph)\n\nthe result $& {{id}}' }]);
});

test('runner down: the command to start it, and nothing is started', async () => {
    const g = load({ healthy: false });
    g.started();
    await settle();
    assert.deepEqual(g.texts(), [`The local runner is not running. Start it with: ${CMD}`]);
    assert.equal(g.did('start').length, 0);
});

test('no compiled package, or only the one of the old name after a rename: not compiled', async () => {
    for (const options of [{ folders: [] }, { name: 'Renamed' }]) {
        const g = load(options);
        g.started();
        await settle();
        assert.deepEqual(g.texts(), [NOT_COMPILED]);
        assert.equal(g.did('start').length, 0);
    }
});

test('out of date: changed since it was compiled; a compiler that now refuses also gives its reason', async () => {
    for (const [options, expected] of [
        [{ current: [] }, CHANGED],
        [{ current: [], version: async () => { throw new Error('Loop not supported $&'); } }, `${CHANGED}\n\nLoop not supported $&`],
    ]) {
        const g = load(options);
        g.started();
        await settle();
        assert.deepEqual(g.texts(), [expected]);
        assert.equal(g.did('start').length, 0);
    }
});

test('no answer from the server is a failure, not a change of the workflow', async () => {
    const g = load({ version: async () => { throw new TypeError('Failed to fetch'); } });
    g.started();
    await settle();
    assert.deepEqual(g.texts(), ['⚠️ Workflow #12 (LangGraph) failed: Failed to fetch']);
    assert.equal(g.did('status').length, 0);
    assert.equal(g.did('start').length, 0);
});

test('a refusal for a workflow with no compiled package: not compiled', async () => {
    const g = load({ folders: [], version: async () => { throw new Error('Loop not supported'); } });
    g.started();
    await settle();
    assert.deepEqual(g.texts(), [NOT_COMPILED]);
    assert.equal(g.did('start').length, 0);
});

test('the framework is named in the texts', async () => {
    for (const [id, label] of [['adk', 'ADK'], ['maf', 'MAF'], ['nooa', 'NOOA']]) {
        const g = load({ folders: [] });
        g.started(id);
        await settle();
        assert.deepEqual(g.texts(), [NOT_COMPILED.replace('LangGraph', label)]);
    }
});

test('a failed run is reported', async () => {
    const g = load({ run: async () => { throw new Error('boom $&'); } });
    g.started();
    await settle();
    assert.deepEqual(g.texts(), ['⚠️ Workflow #12 (LangGraph) failed: boom $&']);
});

const GATE = 'This workflow asks a person for approval during its run, which a skill run cannot answer: it was declined. To approve it, run the workflow from the workflow editor.';

test('a gate_request is denied on the run server, said once, and the run is still followed to its end', async () => {
    let finish;
    const g = load({
        run: ({ onEvent, onStream }) => new Promise((resolve) => {
            finish = resolve;
            assert.equal(onStream, undefined);   // the stream is not closed early: the run is followed to its end
            onEvent({ type: 'message', text: 'working' });
            onEvent({ type: 'gate_request', kind: 'approval', tool_call_id: 'g1' });
            onEvent({ type: 'gate_request', kind: 'approval', tool_call_id: 'g2' });
        }),
    });
    g.started();
    await settle();
    const posts = g.calls.filter((c) => c[0] === 'fetch' && c[2] === 'POST');
    assert.deepEqual(posts.map((c) => c[1]), [
        'http://127.0.0.1:9001/runs/r1/tool-result', 'http://127.0.0.1:9001/runs/r1/tool-result']);
    assert.deepEqual(posts.map((c) => c[3]), [
        { tool_call_id: 'g1', decision: 'denied', comment: GATE },
        { tool_call_id: 'g2', decision: 'denied', comment: GATE }]);
    assert.deepEqual(g.texts(), [GATE]);
    finish({ output: 'done without approval' });
    await settle();
    assert.deepEqual(g.texts(), [GATE, '🧬 **Workflow #12 completed** (LangGraph)\n\ndone without approval']);
});

test('a denied gate that fails the run reports the failure', async () => {
    let fail;
    const g = load({
        run: ({ onEvent }) => new Promise((_, reject) => {
            fail = reject;
            onEvent({ type: 'gate_request', kind: 'approval', tool_call_id: 'g1' });
        }),
    });
    g.started();
    await settle();
    fail(new Error('approval denied'));
    await settle();
    assert.deepEqual(g.texts(), [GATE, '⚠️ Workflow #12 (LangGraph) failed: approval denied']);
});

const NO_FOLDER = 'Workflow #12 runs from your local synergyAI folder, which this browser may not open yet. Allow folder access (Settings → Storage, or the folder prompt the app shows), then ask again.';

test('a local folder this browser may not open: say to allow access, and nothing starts', async () => {
    for (const folderState of ['prompt', 'denied', 'none']) {
        const g = load({ folderState });
        g.started();
        await settle();
        assert.deepEqual(g.texts(), [NO_FOLDER], folderState);
        assert.equal(g.did('health').length, 0);
        assert.equal(g.did('status').length, 0);
        assert.equal(g.did('start').length, 0);
    }
});

test('the folder name is the one the server gives, from the workflow id too', async () => {
    const g = load();
    g.started();
    await settle();
    assert.deepEqual(g.did('rootName'), [['rootName', 'Convert all', 'modular', 'langgraph', false, 12]]);
});

test('the texts are the translated ones', async () => {
    const g = load({ folders: [] });
    g.ctx.i18n = { t: (key) => (key === 'genesis.compiledMissing' ? 'Pas compilé #{{id}} ({{framework}})' : key) };
    g.started();
    await settle();
    assert.deepEqual(g.texts(), ['Pas compilé #12 (LangGraph)']);
});

test('the three languages have every compiled-run text, with the same placeholders', () => {
    const holes = (s) => (s.match(/\{\{\w+\}\}/g) || []).sort();
    for (const key of ['compiledOutOfDate', 'compiledMissing', 'compiledRunnerDown', 'compiledGate', 'compiledDone', 'compiledFailed',
        'compiledFolderAccess', 'compiledRootMismatch']) {
        assert.ok(EN.genesis[key], key);
        for (const lang of ['es', 'fr']) {
            const v = JSON.parse(readFileSync(new URL(`../assets/i18n/${lang}.json`, import.meta.url), 'utf8')).genesis[key];
            assert.ok(v, `${lang} ${key}`);
            assert.deepEqual(holes(v), holes(EN.genesis[key]), `${lang} ${key}`);
        }
    }
});
