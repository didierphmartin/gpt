import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

// Promoting a workflow as a compiled skill compiles it when its package is missing or out of date
// (WorkflowEditor.compileForSkill), and every package compile records its version in compiled_version.json.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const editorSrc = read('workflow-editor.js');
const runnerSrc = read('compiled-runner.js');

const FILES = [
    { path: 'api.py', code: 'WORKFLOW_VERSION = "12-20261228"\n' },
    { path: 'workflow.py', code: 'NODES = {"1709": "Convert"}\nPROMPT = "Convert."\n' },
    { path: 'README.md', code: '# Convert all\n' },
];

/** An in-memory synergyAI folder: path → text. */
function memoryFs(files) {
    const dirHandle = (dir) => ({
        async getFileHandle(name) {
            return {
                async createWritable() {
                    let buf = '';
                    return { async write(x) { buf += x; }, async close() { files.set(`${dir}/${name}`, buf); } };
                },
            };
        },
    });
    return {
        getRootHandle: async () => ({ name: 'synergyAI' }),
        async resolvePath(path, { kind = 'directory' } = {}) {
            if (kind === 'file') return files.has(path) ? { getFile: async () => ({ text: async () => files.get(path) }) } : null;
            return dirHandle(path);
        },
    };
}

function makeEditor({ stored = {}, files = new Map(), current = 12, swarm = false, status = 'missing' } = {}) {
    const log = [];
    const ctx = {
        console: { log() {}, warn() {}, error() {} }, TextEncoder, crypto: webcrypto,
        document: { getElementById: () => null, querySelector: () => null },
        localStorage: { getItem: (k) => (k in stored ? stored[k] : null), setItem() {} },
    };
    ctx.window = ctx;
    ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext(runnerSrc, ctx);
    vm.runInContext(editorSrc, ctx);
    ctx.i18n = { t: (key) => key };
    ctx.localFs = memoryFs(files);
    const R = ctx.CompiledRunner;
    R.currentVersion = async (...a) => { log.push(['currentVersion', ...a]); return 'v-now'; };
    R.status = async (o) => { log.push(['status', { ...o }]); return status; };
    R.nodeIds = async (id) => { log.push(['nodeIds', id]); return ['1709', '1710']; };
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    Object.assign(ed, {
        currentWorkflowId: current, currentWorkflowName: 'Convert all', orchestration: swarm ? 'swarm' : 'workflow',
        apiBase: '/api',
        t: (key) => key,
        async loadWorkflow(id) { log.push(['load', id]); this.currentWorkflowId = id; },
        async _fetchManifest(mode, target) { log.push(['fetch', mode, target]); return { root: 'convert_all_adk', files: FILES }; },
        async _syncRunnerEnv() {}, async _robotPackageEnv() {},
    });
    return { ed, log, files, R, ctx };
}

test('compileForSkill: up to date -> nothing written, compiled false', async () => {
    const { ed, log } = makeEditor({ status: 'up_to_date' });
    let wrote = 0;
    ed._writeManifest = async () => { wrote++; };
    const out = await ed.compileForSkill(12, 'adk');
    assert.deepEqual({ ...out }, { root: 'convert_all_adk', version: 'v-now', compiled: false });
    assert.equal(wrote, 0);
    assert.deepEqual(log[0], ['currentVersion', 12, 'adk', 'modular']);
    assert.deepEqual(log[1], ['status', { workflowId: 12, framework: 'adk', root: 'convert_all_adk', version: 'v-now' }]);
});

for (const status of ['out_of_date', 'missing']) {
    test(`compileForSkill: ${status} -> _writeManifest('modular', 'adk') once, compiled true`, async () => {
        const { ed } = makeEditor({ status });
        const calls = [];
        ed._writeManifest = async (...a) => { calls.push(a); return { root: 'convert_all_adk' }; };
        const out = await ed.compileForSkill(12, 'adk');
        assert.deepEqual(calls, [['modular', 'adk']]);
        assert.equal(out.compiled, true);
        assert.equal(out.root, 'convert_all_adk');
    });
}

test('compileForSkill: a stored A2A choice compiles the a2a layout', async () => {
    const { ed, log } = makeEditor({ stored: { 'wf:12:codegen': '{"mode":"a2a"}' } });
    const calls = [];
    ed._writeManifest = async (...a) => { calls.push(a); return { root: 'convert_all_adk_a2a' }; };
    const out = await ed.compileForSkill(12, 'adk');
    assert.deepEqual(calls, [['a2a', 'adk']]);
    assert.equal(out.root, 'convert_all_adk_a2a');
    assert.deepEqual(log[0], ['currentVersion', 12, 'adk', 'a2a']);
});

test('compileForSkill: LangGraph names the folder after the codegen mode', async () => {
    const { ed } = makeEditor({ status: 'up_to_date' });
    ed._writeManifest = async () => {};
    assert.equal((await ed.compileForSkill(12, 'langgraph')).root, 'convert_all_modular');
});

test('compileForSkill: opens the promoted workflow', async () => {
    const { ed, log } = makeEditor({ current: 5 });
    ed._writeManifest = async () => ({ root: 'convert_all_adk' });
    await ed.compileForSkill(12, 'adk');
    assert.deepEqual(log[0], ['load', 12]);
    assert.equal(log.filter((l) => l[0] === 'load').length, 1);
});

test('compileForSkill: a workflow that could not be opened is not compiled', async () => {
    for (const leftOpen of [5, null]) {   // the fetch failed before / after the canvas was cleared
        const { ed, log } = makeEditor({ current: 5 });
        ed.loadWorkflow = async (id) => { log.push(['load', id]); ed.currentWorkflowId = leftOpen; };
        let wrote = 0;
        ed._writeManifest = async () => { wrote++; };
        await assert.rejects(ed.compileForSkill(12, 'adk'), { message: 'genesis.compiledOpenFailed' });
        assert.equal(wrote, 0);
        assert.deepEqual(log, [['load', 12]]);
    }
});

test('compileForSkill: the open workflow is not reloaded', async () => {
    const { ed, log } = makeEditor({ current: 12 });
    ed._writeManifest = async () => ({ root: 'convert_all_adk' });
    await ed.compileForSkill(12, 'adk');
    assert.equal(log.filter((l) => l[0] === 'load').length, 0);
});

test('compileForSkill: a swarm is refused, nothing written', async () => {
    const { ed, log } = makeEditor({ swarm: true });
    let wrote = 0;
    ed._writeManifest = async () => { wrote++; };
    await assert.rejects(ed.compileForSkill(12, 'langgraph'), { message: 'genesis.compiledSwarm' });
    assert.equal(wrote, 0);
    assert.equal(log.filter((l) => l[0] === 'status').length, 0);
});

test('compileForSkill: a compiler refusal propagates unchanged', async () => {
    const { ed } = makeEditor();
    ed._writeManifest = async () => { throw new Error('Agent "Convert" has no model'); };
    await assert.rejects(ed.compileForSkill(12, 'adk'), { message: 'Agent "Convert" has no model' });
});

test('compileForSkill: a package written under another folder than the one it will be run from is refused', async () => {
    const { ed } = makeEditor({ status: 'missing' });
    ed.currentWorkflowName = 'Dispatcher (demo)';
    ed._writeManifest = async () => ({ root: 'dispatcher_demo__modular' });
    await assert.rejects(ed.compileForSkill(12, 'langgraph'), { message: 'genesis.compiledRootMismatch' });
    ed._writeManifest = async () => ({ root: 'dispatcher_demo_modular' });
    assert.equal((await ed.compileForSkill(12, 'langgraph')).root, 'dispatcher_demo_modular');
});

test('compileForSkill: an all-punctuation name is named workflow_<id>, as the server does', async () => {
    const { ed } = makeEditor({ status: 'up_to_date' });
    ed.currentWorkflowName = '(!!)';
    assert.equal((await ed.compileForSkill(12, 'langgraph')).root, 'workflow_12_modular');
});

test('_runnerStartCmd is CompiledRunner.runnerStartCmd', async () => {
    const { ed, R } = makeEditor();
    R.runnerStartCmd = async () => 'cd X && python main.py';
    assert.equal(await ed._runnerStartCmd(), 'cd X && python main.py');
});

test('_writeManifest writes compiled_version.json with the fingerprint of the written files', async () => {
    const { ed, files, R, log } = makeEditor();
    const data = await ed._writeManifest('modular', 'adk');
    assert.equal(data.root, 'convert_all_adk');
    assert.equal(files.get('python/scripts/convert_all_adk/api.py'), FILES[0].code);
    const v = JSON.parse(files.get('python/scripts/convert_all_adk/compiled_version.json'));
    assert.deepEqual(Object.keys(v).sort(), ['compiled_at', 'framework', 'version', 'workflow_id']);
    assert.equal(v.workflow_id, 12);
    assert.equal(v.framework, 'adk');
    assert.equal(v.version, await R.fingerprint(FILES, ['1709', '1710']));
    assert.notEqual(v.version, await R.fingerprint(FILES));
    assert.deepEqual(log.filter((l) => l[0] === 'nodeIds'), [['nodeIds', 12]]);
    assert.equal(new Date(v.compiled_at).toISOString(), v.compiled_at);
});

test('_compiledRootName keeps its folder names', () => {
    const { ed } = makeEditor();
    assert.equal(ed._compiledRootName(), 'convert_all_modular');
    assert.equal(ed._compiledRootName('maf'), 'convert_all_maf');
    ed.orchestration = 'swarm';
    assert.equal(ed._compiledRootName(), 'convert_all_modular_swarm');
    const a2a = makeEditor({ stored: { 'wf:12:codegen': '{"mode":"a2a"}' } }).ed;
    assert.equal(a2a._compiledRootName('nooa'), 'convert_all_nooa_a2a');
    assert.equal(a2a._compiledRootName(), 'convert_all_a2a');
});

/** A scripted EventSource: `script(es)` drives it once the listeners are attached. */
function fakeEventSource(script) {
    return class {
        constructor(url) { this.url = url; this.listeners = {}; this.closed = false; setTimeout(() => script(this), 0); }
        addEventListener(type, fn) { this.listeners[type] = fn; }
        emit(type, data) { (type === 'message' ? this.onmessage : this.listeners[type])({ data: JSON.stringify(data) }); }
        close() { this.closed = true; }
    };
}

/** An editor whose compiled turn talks to a scripted run server. */
function turnEditor(script) {
    const { ed, ctx } = makeEditor();
    const seen = { posts: [], events: [], logs: [], bubbles: [], finish: [], es: null };
    ctx.fetch = async (url, init) => {
        seen.posts.push([url, JSON.parse(init.body)]);
        return { ok: true, json: async () => ({ run_id: 'r1' }) };
    };
    ctx.EventSource = fakeEventSource(script);
    Object.assign(ed, {
        _compiledSession: { mode: 'batch' },
        async _handlePlaybookEvent(dfId, ev) {
            seen.es = this._runCompiledEs;
            seen.what = this._runCompiledWhat;
            seen.events.push([dfId, ev]);
            if (ev.boom) throw new Error('boom');
        },
        _wfNodeLog: (...a) => seen.logs.push(a),
        _pbBubble: (who, text) => seen.bubbles.push([who, text]),
        _pbPendingClear() {},
        _pbOverlayFinish: (ok, text) => seen.finish.push([ok, text]),
        _extractDocument: () => null,
    });
    return { ed, seen };
}

test('_compiledTurn: runs through CompiledRunner.run, keeps its UI, clears the stream state', async () => {
    const { ed, seen } = turnEditor(async (es) => {
        es.emit('message', { type: 'node_start' });
        es.emit('message', { boom: true });
        await new Promise((r) => setTimeout(r, 5));
        es.emit('done', { run_id: 'r1', status: 'completed', output: 'All converted.' });
    });
    const target = { base: 'http://127.0.0.1:9001' };
    await ed._compiledTurn(target, 'go', 's1');
    assert.deepEqual(seen.posts, [['http://127.0.0.1:9001/runs', { prompt: 'go', session: 's1' }]]);
    assert.equal(target.runId, 'r1');
    assert.equal(ed._runTarget, target);
    assert.deepEqual(seen.events.map((e) => e[0]), ['compiled', 'compiled']);
    assert.ok(seen.es, 'the stream is the editor\'s _runCompiledEs while it runs');
    assert.deepEqual({ ...seen.what }, { name: 'Convert all', base: 'http://127.0.0.1:9001', runId: 'r1' });
    assert.deepEqual(seen.logs, [['compiled', 'error', 'event handling failed: boom', 'error']]);
    assert.deepEqual(seen.bubbles, [['agent', 'All converted.']]);
    assert.deepEqual(seen.finish, []);
    assert.equal(ed._runCompiledEs, null);
    assert.equal(ed._runCompiledWhat, null);
    assert.equal(seen.es.closed, true);
});

test('_compiledTurn: a protocol error finishes the overlay as failed', async () => {
    const { ed, seen } = turnEditor((es) => es.emit('error', { error: 'agent crashed' }));
    await ed._compiledTurn({ base: 'http://127.0.0.1:9001' }, 'go');
    assert.deepEqual(seen.posts[0][1], { prompt: 'go' });
    assert.deepEqual(seen.finish, [[false, 'agent crashed']]);
    assert.equal(ed._runCompiledEs, null);
});
