import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

// window.CompiledRunner: where a workflow's compiled package lives, and whether it is still the workflow's code.
const SRC = () => readFileSync(new URL('../assets/js/compiled-runner.js', import.meta.url), 'utf8');

/** `stored` = localStorage entries, `files` = path → text under the synergyAI folder, `fetch` = the backend. */
function load({ stored = {}, files = new Map(), fetch, config } = {}) {
    const ctx = {
        console, TextEncoder, crypto: webcrypto, fetch, APP_CONFIG: config,
        apiUrl: (path) => '/api/' + path.replace(/^\//, ''),
        localStorage: { getItem: (k) => (k in stored ? stored[k] : null) },
        console: { error() {} },
        localFs: {
            getRootHandle: async () => ({ name: 'synergyAI' }),
            runnerShell: {
                cd: (name) => `cd ${name}`,
                python: (args) => `python ${args}`,
                then: (...cmds) => cmds.join(' && '),
            },
            async resolvePath(path, { kind = 'directory' } = {}) {
                if (kind !== 'file' || !files.has(path)) return null;
                return { getFile: async () => ({ text: async () => files.get(path) }) };
            },
        },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(SRC(), ctx);
    return ctx.CompiledRunner;
}

const pkg = () => [
    { path: 'api.py', code: '"""\n  Generated:  2026-12-28 10:00:00 UTC by the SynergyAI workflow editor\n"""\nWORKFLOW_VERSION = "12-20261228"   # every agent card must carry it\n' },
    { path: 'workflow.py', code: 'PROMPT = "Convert."\n' },
    { path: 'README.md', code: '# Convert all\n' },
    { path: 'docs/ARCHITECTURE.md', code: '# Layout\n' },
];

/** The package with one file's code replaced. */
const withCode = (path, fn) => pkg().map((f) => (f.path === path ? { ...f, code: fn(f.code) } : f));

const API = 'python/scripts/convert_all_modular/api.py';
const VERSION = 'python/scripts/convert_all_modular/compiled_version.json';

test('frameworks', () => {
    assert.deepEqual([...load().FRAMEWORKS], ['langgraph', 'adk', 'maf', 'nooa']);
});

test('rootName follows the editor folder rule', () => {
    const r = load();
    assert.equal(r.rootName('Convert all', 'modular', 'langgraph'), 'convert_all_modular');
    assert.equal(r.rootName('Convert all', 'a2a', 'langgraph'), 'convert_all_a2a');
    assert.equal(r.rootName('Convert all', 'modular', 'adk'), 'convert_all_adk');
    assert.equal(r.rootName('Convert all', 'a2a', 'nooa'), 'convert_all_nooa_a2a');
    assert.equal(r.rootName('Convert all', 'modular', 'langgraph', true), 'convert_all_modular_swarm');
    assert.equal(r.rootName('Convert all', 'modular', 'maf', true), 'convert_all_maf');
    assert.equal(r.rootName('', 'modular', 'langgraph', false, 12), 'workflow_12_modular');
});

test('rootName for LangGraph mirrors the server safeVar (LangGraphGenerator::safeVar)', () => {
    const r = load();
    const lg = (name) => r.rootName(name, 'modular', 'langgraph', false, 12);
    assert.equal(lg('Dispatcher (demo)'), 'dispatcher_demo_modular');
    assert.equal(lg('Résumé'), 'r_sum_modular');
    assert.equal(lg('a _ b'), 'a_b_modular');
    assert.equal(lg('(!!) ...'), 'workflow_12_modular');
    assert.equal(lg('—Draft—'), 'draft_modular');
    assert.equal(r.rootName('Dispatcher (demo)', 'a2a', 'langgraph', false, 12), 'dispatcher_demo_a2a');
    assert.equal(r.rootName('Dispatcher (demo)', 'modular', 'langgraph', true, 12), 'dispatcher_demo_modular_swarm');
});

test('codegenMode reads the stored choice as the editor does', () => {
    const mode = (raw) => load({ stored: raw === null ? {} : { 'wf:12:codegen': raw } }).codegenMode(12);
    assert.equal(mode(null), 'modular');
    assert.equal(mode('{"mode":"a2a"}'), 'a2a');
    assert.equal(mode('{"a2a":true}'), 'a2a');
    assert.equal(mode('{"mode":"single"}'), 'modular');
    assert.equal(mode('{"mode":"modular","a2a":true}'), 'modular');
    assert.equal(mode('not json'), 'modular');
});

test('fingerprint does not depend on the order of the files', async () => {
    const r = load();
    const base = await r.fingerprint(pkg());
    assert.match(base, /^[0-9a-f]{64}$/);
    assert.equal(await r.fingerprint(pkg().reverse()), base);
});

test('fingerprint ignores docs and the compile date, not code', async () => {
    const r = load();
    const base = await r.fingerprint(pkg());
    const same = async (files) => assert.equal(await r.fingerprint(files), base);
    await same(withCode('README.md', () => '# Other'));
    await same(withCode('docs/ARCHITECTURE.md', () => '# Other'));
    await same(withCode('api.py', (c) => c.replace('2026-12-28 10:00:00', '2027-01-05 08:30:00')));
    await same(withCode('api.py', (c) => c.replace('12-20261228', '12-20270105')));

    assert.notEqual(await r.fingerprint(withCode('workflow.py', () => 'PROMPT = "Convert to PDF."\n')), base);
    assert.notEqual(await r.fingerprint([...pkg(), { path: 'extra.py', code: '' }]), base);
});

/** The same package as compiled from another save: every node id renumbered (saveGraph re-inserts the nodes). */
const NODE_PKG = (ids, prompt = 'Write a poem.') => [
    { path: 'workflow.py', code: `"""Node ${ids[0]} (Poet)."""\nNODES = {\n    "${ids[0]}": {"display": "Poet", "next": "${ids[1]}"},\n    "${ids[1]}": {"display": "Critic"},\n}\nPROMPT_${ids[0]} = "${prompt}"\nMAX = 17050\n` },
    { path: 'agents/node.py', code: `# module for node ${ids[1]}\nNAME = "node_${ids[1]}_critic"\n` },
];

test('fingerprint is the same for the same code with renumbered node ids', async () => {
    const r = load();
    const before = await r.fingerprint(NODE_PKG(['1705', '17']), ['1705', '17']);
    // 17050 is not a whole-word id: it stays, and the 17 inside it is not replaced.
    assert.equal(await r.fingerprint(NODE_PKG(['1709', '1710']), [1709, 1710]), before);
    assert.notEqual(await r.fingerprint(NODE_PKG(['1709', '1710']), []), before);
});

test('fingerprint with node ids still sees a changed instruction', async () => {
    const r = load();
    const before = await r.fingerprint(NODE_PKG(['1705', '1706']), ['1705', '1706']);
    assert.notEqual(await r.fingerprint(NODE_PKG(['1709', '1710'], 'Write a sonnet.'), ['1709', '1710']), before);
});

test('nodeIds lists the workflow graph node ids in graph order', async () => {
    const api = backend({ success: true, data: { id: 12, graph: { nodes: [{ id: 1710 }, { id: 1709 }] } } });
    const r = load({ fetch: api.fetch, stored: { token: 'tok' } });
    assert.deepEqual([...await r.nodeIds(12)], ['1710', '1709']);
    assert.equal(api.calls[0].url, '/api/workflows/12');
    assert.equal(api.calls[0].init.headers.Authorization, 'Bearer tok');
    await assert.rejects(load({ fetch: backend({ error: 'Not yours' }, { ok: false, status: 403 }).fetch }).nodeIds(12),
        { message: 'Not yours' });
});

test('generateUrl follows the editor compile endpoints', () => {
    const r = load();
    assert.equal(r.generateUrl('/api', 12, 'langgraph', 'modular'), '/api/workflows/12/generate-python?modular=1');
    assert.equal(r.generateUrl('/api', 12, 'langgraph', 'a2a'), '/api/workflows/12/generate-python?a2a=1');
    assert.equal(r.generateUrl('/api', 12, 'adk', 'modular'), '/api/workflows/12/generate-adk?modular=1');
    assert.equal(r.generateUrl('/api/', 12, 'nooa', 'a2a'), '/api/workflows/12/generate-nooa?a2a=1');
});

/** A backend answering every request with `body`, remembering what was asked. */
function backend(body, { ok = true, status = 200 } = {}) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url, init });
        return { ok, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
    };
    return { calls, fetch };
}

test('currentVersion fingerprints what the compile endpoint returns, node ids normalised', async () => {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url, init });
        const body = url.includes('/generate-')
            ? { success: true, data: { root: 'poem_modular', files: NODE_PKG(['1709', '1710']) } }
            : { success: true, data: { id: 12, graph: { nodes: [{ id: 1709 }, { id: 1710 }] } } };
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    const r = load({ fetch, stored: { token: 'tok' } });
    assert.equal(await r.currentVersion(12, 'langgraph', 'modular'),
        await r.fingerprint(NODE_PKG(['1', '2']), ['1', '2']));
    const gen = calls.find((c) => c.url.includes('/generate-'));
    assert.equal(gen.url, '/api/workflows/12/generate-python?modular=1');
    assert.equal(gen.init.headers.Authorization, 'Bearer tok');
});

test('currentVersion throws the server text on a refusal or failure', async () => {
    // The graph answers; the compile endpoint refuses.
    const run = (api) => load({
        fetch: (url, init) => (url.includes('/generate-')
            ? api.fetch(url, init)
            : backend({ success: true, data: { graph: { nodes: [] } } }).fetch(url, init)),
    }).currentVersion(12, 'adk', 'modular');
    await assert.rejects(run(backend({ success: false, error: 'Loop not supported' })), { message: 'Loop not supported' });
    await assert.rejects(run(backend({ error: 'Not yours' }, { ok: false, status: 403 })), { message: 'Not yours' });
    await assert.rejects(run(backend('', { ok: false, status: 500 })), { message: 'HTTP 500' });
    await assert.rejects(run(backend({ success: true, data: { filename: 'x.py' } })), { message: 'Unexpected manifest response' });
});

test('readVersion is null when the file is missing or unparsable', async () => {
    const root = 'convert_all_modular';
    assert.equal(await load().readVersion(root), null);
    assert.equal(await load({ files: new Map([[VERSION, '{oops']]) }).readVersion(root), null);
    const ok = await load({ files: new Map([[VERSION, '{"version":"abc"}']]) }).readVersion(root);
    assert.equal(ok.version, 'abc');
});

test('hasPackage looks for api.py', async () => {
    assert.equal(await load().hasPackage('convert_all_modular'), false);
    assert.equal(await load({ files: new Map([[API, '']]) }).hasPackage('convert_all_modular'), true);
});

test('status: missing, out of date, up to date', async () => {
    const files = new Map();
    const r = load({ files });
    const version = await r.fingerprint(pkg());
    const state = () => r.status({ workflowId: 12, framework: 'langgraph', root: 'convert_all_modular', version });

    assert.equal(await state(), 'missing');
    files.set(API, '# api');
    assert.equal(await state(), 'out_of_date');   // no version file

    const current = { workflow_id: 12, framework: 'langgraph', version, compiled_at: '2026-12-28T00:00:00Z' };
    const put = (v) => files.set(VERSION, JSON.stringify(v));
    put(current);
    assert.equal(await state(), 'up_to_date');
    put({ ...current, version: 'f'.repeat(64) });
    assert.equal(await state(), 'out_of_date');
    put({ ...current, framework: 'adk' });
    assert.equal(await state(), 'out_of_date');
    put({ ...current, workflow_id: 13 });
    assert.equal(await state(), 'out_of_date');
});

// ---- the runner client --------------------------------------------------

/** A runner or run server: `route(url)` gives {status, body}; every request is remembered. */
function server(route) {
    const calls = [];
    const fetch = async (url, init) => {
        calls.push({ url, init });
        const { status = 200, body = {} } = route(url);
        const text = typeof body === 'string' ? body : JSON.stringify(body);
        return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
    };
    return { calls, fetch };
}

/** An EventSource the test drives: `opened` resolves with the instance run() created. */
function fakeEventSource() {
    let created;
    const opened = new Promise((resolve) => { created = resolve; });
    class Source {
        constructor(url) { this.url = url; this.closed = false; this.listeners = {}; created(this); }
        addEventListener(type, fn) { this.listeners[type] = fn; }
        close() { this.closed = true; }
        /** A named frame; without `data` it is a dropped connection. */
        emit(type, data) { this.listeners[type](data === undefined ? {} : { data: JSON.stringify(data) }); }
        message(data) { this.onmessage({ data: typeof data === 'string' ? data : JSON.stringify(data) }); }
    }
    return { Source, opened };
}

test('health: true when the runner answers, false otherwise', async () => {
    const up = server(() => ({}));
    assert.equal(await load({ fetch: up.fetch }).health(), true);
    assert.equal(up.calls[0].url, 'http://127.0.0.1:8765/health');
    assert.equal(await load({ fetch: server(() => ({ status: 500 })).fetch }).health(), false);
    assert.equal(await load({ fetch: async () => { throw new TypeError('refused'); } }).health(), false);
});

test('health: the guest edition has no local runner and asks nothing', async () => {
    const up = server(() => ({}));
    const r = load({ fetch: up.fetch, config: { GPT_EDITION: 'guest' } });
    assert.equal(await r.health(), false);
    assert.equal(up.calls.length, 0);
});

test('start posts the folder and returns the run server url', async () => {
    const api = server(() => ({ body: { url: 'http://127.0.0.1:9001/' } }));
    const r = load({ fetch: api.fetch });
    assert.equal(r.base, 'http://127.0.0.1:8765');
    assert.equal(await r.start('convert_all_modular'), 'http://127.0.0.1:9001/');
    assert.equal(api.calls[0].url, 'http://127.0.0.1:8765/api/workflow-server/start');
    assert.equal(api.calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(api.calls[0].init.body), { folder: 'convert_all_modular' });
});

test('start explains an older runner and passes the server text on otherwise', async () => {
    const start = (answer) => load({ fetch: server(() => answer).fetch }).start('x');
    await assert.rejects(start({ status: 404, body: 'Not Found' }),
        /older version \(no workflow-server route\)\. Restart it .* then: cd synergyAI && python main\.py$/);
    await assert.rejects(start({ status: 400, body: { error: 'no api.py' } }), { message: 'no api.py' });
    await assert.rejects(start({ status: 500, body: 'crashed' }), { message: 'crashed' });
    await assert.rejects(start({ status: 500, body: '' }), { message: 'HTTP 500' });
});

test('verify accepts this workflow speaking run/1', async () => {
    const api = server(() => ({ body: { workflow_id: 12, protocol: 'run/1', version: '12-20261228' } }));
    const target = await load({ fetch: api.fetch }).verify('http://127.0.0.1:9001', 12);
    assert.equal(api.calls[0].url, 'http://127.0.0.1:9001/.well-known/workflow.json');
    assert.equal(target.base, 'http://127.0.0.1:9001');
    assert.equal(target.version, '12-20261228');
});

test('verify refuses another workflow, another protocol, no identity and an unsaved workflow', async () => {
    const verify = (answer, id = 12) => load({ fetch: server(() => answer).fetch }).verify('http://x/', id);
    await assert.rejects(verify({ body: { workflow_id: 44, protocol: 'run/1' } }),
        { message: 'http://x/ is serving workflow 44, not 12 — stop that process' });
    await assert.rejects(verify({ body: { workflow_id: 12, protocol: 'run/2' } }),
        { message: 'http://x/ speaks protocol run/2, this editor speaks run/1' });
    await assert.rejects(verify({ status: 404 }), { message: 'http://x/ did not serve its identity' });
    await assert.rejects(verify({}, null), { message: 'Save the workflow first.' });
});

/** run() against a run server that accepts the POST, its EventSource opened. */
async function openRun({ options = {}, prompt = 'hi' } = {}) {
    const api = server(() => ({ body: { run_id: 'r1' } }));
    const es = fakeEventSource();
    const events = [];
    const target = { base: 'http://127.0.0.1:9001' };
    const result = load({ fetch: api.fetch }).run(target, prompt,
        { onEvent: (ev) => events.push(ev), EventSourceImpl: es.Source, ...options });
    return { api, events, target, result, source: await es.opened };
}

test('run posts the prompt, forwards messages and resolves with the done frame', async () => {
    const { api, events, target, result, source } = await openRun();
    assert.equal(api.calls[0].url, 'http://127.0.0.1:9001/runs');
    assert.deepEqual(JSON.parse(api.calls[0].init.body), { prompt: 'hi' });
    assert.equal(target.runId, 'r1');
    assert.equal(source.url, 'http://127.0.0.1:9001/runs/r1/events');

    source.message({ type: 'node_start' });
    source.message('not json');
    source.emit('done', { output: 'ok' });
    assert.equal((await result).output, 'ok');
    assert.equal(JSON.stringify(events), '[{"type":"node_start"}]');
    assert.equal(source.closed, true);
});

test('run sends a session when given one', async () => {
    const { api, result, source } = await openRun({ options: { session: 's1' } });
    assert.deepEqual(JSON.parse(api.calls[0].init.body), { prompt: 'hi', session: 's1' });
    source.emit('done', {});
    await result;
});

test('run keeps streaming when the event handler fails', async () => {
    const { result, source } = await openRun({ options: { onEvent: () => { throw new Error('ui'); } } });
    source.message({ type: 'node_start' });
    source.emit('done', { output: 'ok' });
    assert.equal((await result).output, 'ok');
});

test('run rejects with the error frame', async () => {
    const { result, source } = await openRun();
    source.emit('error', { error: 'boom' });
    await assert.rejects(result, { message: 'boom' });
    assert.equal(source.closed, true);
});

test('run gives up on a dead server after three reconnects with nothing between', async () => {
    const { result, source } = await openRun();
    source.emit('error');
    source.emit('error');
    source.message({ type: 'alive' });   // resets the count
    source.emit('error');
    source.emit('error');
    assert.equal(source.closed, false);
    source.emit('error');
    await assert.rejects(result, /lost the run server at http:\/\/127\.0\.0\.1:9001\/runs\/r1\/events \(3 failed reconnects, no events\)/);
    assert.equal(source.closed, true);
});

test('run rejects a refused POST with the server text', async () => {
    const r = load({ fetch: server(() => ({ status: 409, body: 'busy' })).fetch });
    await assert.rejects(r.run({ base: 'http://x' }, 'hi', { EventSourceImpl: fakeEventSource().Source }), { message: 'busy' });
});

test('run reports the run id after the POST, then the stream it later closes', async () => {
    const seen = [];
    const { result, source, target } = await openRun({ options: {
        onStarted: (runId) => seen.push(['started', runId]),
        onStream: (es) => seen.push(['stream', es]),
        onEvent: (ev) => seen.push(['event', ev.type]),
    } });
    source.message({ type: 'node_start' });
    source.emit('done', {});
    await result;
    assert.deepEqual(seen.map(([what]) => what), ['started', 'stream', 'event']);
    assert.equal(seen[0][1], 'r1');
    assert.equal(target.runId, 'r1');
    assert.equal(seen[1][1], source);
    assert.equal(seen[1][1].closed, true);
});
