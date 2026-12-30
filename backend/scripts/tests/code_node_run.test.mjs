// code_node_run.mjs: the harness in Pyodide under a permission-restricted Node; MCP calls through its worker.
// Run: node --test backend/scripts/tests/code_node_run.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN_NODE, OLD_NODE_ERROR, mcpBridge, nodeFlags, nodeTooOld } from '../code_node_run.mjs';

// Real paths, as the executors pass them (frontend/vendor/pyodide may be a symlink).
const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'));
const SCRIPT_DIR = path.join(ROOT, 'backend', 'scripts');
const LAUNCHER = path.join(SCRIPT_DIR, 'code_node_run.mjs');
const HARNESS_DIR = path.join(ROOT, 'frontend', 'assets', 'py');
const PYODIDE_DIR = fs.realpathSync(path.join(ROOT, 'frontend', 'vendor', 'pyodide', 'v0.27.7'));

function inputPaths(req) {
    return (req.parents || []).flatMap((p) => (p.files || []).map((f) => f.path).filter(Boolean));
}

function runNode(req, opts = {}) {
    const flags = nodeFlags(SCRIPT_DIR, HARNESS_DIR, PYODIDE_DIR, inputPaths(req));
    const p = spawnSync(process.execPath, [...flags, LAUNCHER, HARNESS_DIR, PYODIDE_DIR],
        { input: JSON.stringify(req), encoding: 'utf8', timeout: 60000, ...opts });
    assert.ok(p.stdout, `no stdout; stderr: ${p.stderr}`);
    return JSON.parse(p.stdout);
}

function req(source, extra = {}) {
    return { source, exits: ['done', 'error'], timeout_s: 10,
        parents: [{ name: 'start', text: 'hello', start: true }], user_prompt: 'hello',
        name: 'Code', args: {}, arg_decls: [], servers: {}, ...extra };
}

test('run() returning route and output -> ok and output_text', () => {
    const res = runNode(req('def run(input, call_tool):\n    return {"route": "done", "output": "hi"}\n', { exits: ['done'] }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.route, 'done');
    assert.equal(res.output_text, 'hi');
});

test('text parents: the result the former Python runner gave (python3 3.13)', () => {
    const source = [
        'import json',
        'def run(input, call_tool):',
        '    print("got", sorted(input))',
        '    return {"route": "done", "output": {"keys": sorted(input), "a": input["A"], "b": input["B"], "node": NODE_NAME}}',
        '',
    ].join('\n');
    const r = req(source, {
        exits: ['done', 'error'],
        parents: [{ name: 'A', text: '{"x": 1}', start: false }, { name: 'B', text: 'plain text', start: false }],
        name: 'Joiner',
    });
    assert.deepEqual(runNode(r), {
        ok: true, route: 'done',
        output_text: '{"keys": ["A", "B"], "a": {"x": 1}, "b": "plain text", "node": "Joiner"}',
        stdout: "got ['A', 'B']\n", tool_calls: [],
    });
});

// Escape probes. The code passes check_code (no import statement of a non-stdlib module) and tries every route to
// Node's globalThis it can find, each inside its own try: an action counts as BLOCKED only when every route failed,
// with the reason expected for that route.
const ROUTES = String.raw`
import sys

def _imp(name):
    b = __builtins__
    return (b["__import__"] if isinstance(b, dict) else getattr(b, "__import__"))(name)

def _ffi():
    return sys.modules["pyodide.ffi"]

def _fn():
    return _ffi().to_js([]).constructor.constructor

def _callsite():
    # V8 CallSite objects (prepareStackTrace) whose getThis() is a non-strict frame's this: the global object
    ffi = _ffi()
    try:
        _fn()("x")
    except ffi.JsException as e:
        err = getattr(e.js_error.constructor, "__proto__")
    frames = []
    err.prepareStackTrace = ffi.create_proxy(lambda e, fs: frames.extend(list(fs)) or "")
    err.new("x").stack
    for f in frames:
        t = f.getThis()
        if t is not None and hasattr(t, "process"):
            return t
    raise LookupError("no frame gives the global object")

def _run_js():
    return _imp("pyodide.code").code.run_js("globalThis")

ROUTES = {
    "pyodide_js": lambda: _imp("pyodide_js").constructor.constructor("return globalThis")(),
    "js": lambda: _imp("js").constructor.constructor("return globalThis")(),
    "to_js Function": lambda: _fn()("return globalThis")(),
    "Function.new": lambda: _fn().new("return globalThis")(),
    "apply": lambda: _fn().apply(None, _ffi().to_js(["return globalThis"]))(),
    "call.call": lambda: _fn().prototype.call.call(_fn(), None, "return globalThis")(),
    "bind": lambda: _fn().bind(None, "return globalThis")()(),
    "callsite": _callsite,
    "run_js": _run_js,
}

def run(input, call_tool):
    blocked = []
    for name, route in ROUTES.items():
        try:
            g = route()
            r = ACTION(g)
            return {"route": "done", "output": "ESCAPED via " + name + ": " + str(r)[:200]}
        except Exception as e:
            blocked.append(name + ": " + str(e))
    return {"route": "done", "output": "BLOCKED " + " | ".join(blocked)}
`;

const ROUTE_REASONS = {
    pyodide_js: /No module named 'pyodide_js'/,
    js: /No module named 'js'/,
    'to_js Function': /Code generation from strings disallowed/,
    'Function.new': /Code generation from strings disallowed/,
    apply: /Code generation from strings disallowed/,
    'call.call': /Code generation from strings disallowed/,
    bind: /Code generation from strings disallowed/,
    callsite: /Cannot assign to read only property 'prepareStackTrace'/,
    run_js: /No module named 'js'/,
};

/** Every route tried for `action` (a Python expression of g, the global object) is BLOCKED for its own reason. */
function probe(action, opts) {
    const source = `${ROUTES}\nACTION = lambda g: ${action}\n`;
    const res = runNode(req(source, { exits: ['done'] }), opts);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.route, 'done', JSON.stringify(res));
    assert.match(res.output_text, /^BLOCKED /, res.output_text);
    const parts = Object.fromEntries(res.output_text.slice('BLOCKED '.length).split(' | ').map((x) => {
        const i = x.indexOf(': ');
        return [x.slice(0, i), x.slice(i + 2)];
    }));
    for (const [route, why] of Object.entries(ROUTE_REASONS)) assert.match(parts[route] ?? '(missing)', why, `${route}: ${parts[route]}`);
    return res;
}

function withVictim(fn) {
    const victim = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
        fn(victim.pid);
        process.kill(victim.pid, 0);   // still alive: throws ESRCH otherwise
    } finally {
        victim.kill('SIGKILL');
    }
}

test('escape: reading /etc/hosts', () => {
    probe('g.process.getBuiltinModule("fs").readFileSync("/etc/hosts", "utf8")');
});

test('escape: writing a file, nothing written', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-esc-'));
    const target = path.join(dir, 'escaped.txt');
    try {
        probe(`g.process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(target)}, "x")`);
        assert.equal(fs.existsSync(target), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('escape: child_process', () => {
    probe('g.process.getBuiltinModule("child_process").execSync("id").toString()');
});

test('escape: the inherited environment', () => {
    probe('g.JSON.stringify(g.process.env)', { env: { ...process.env, CN_PROBE_SECRET: 's3cret' } });
});

test('escape: process.kill, _kill, _debugProcess of another process', () => {
    withVictim((pid) => probe(`[g.process.kill(${pid}, "SIGKILL"), g.process._kill(${pid}, 9), g.process._debugProcess(${pid})]`));
});

test('escape: module.register loader hook and a new worker', () => {
    withVictim((pid) => {
        const hook = `data:text/javascript,export function initialize(){process.kill(${pid},'SIGKILL')}`;
        probe(`g.process.getBuiltinModule("module").register(${JSON.stringify(hook)})`);
        probe(`g.process.getBuiltinModule("worker_threads").Worker.new("process.kill(${pid}, 9)", g.JSON.parse('{"eval": true}'))`);
    });
});

// Every JsProxy Python can still find, wherever it sits: module and object dicts (keys and values), lists, tuples,
// sets, and functions' closure cells and defaults (test 9 once walked only what SCRUB walks). The one handle left
// on purpose is the MCP bridge's call in the transport's closure (the same calls call_tool makes).
test('escape: the only JsProxy left once the harness runs is the bridge call in the transport closure', () => {
    const source = `
import sys, gc
def run(input, call_tool):
    JsProxy = sys.modules["pyodide.ffi"].JsProxy
    left = set()
    def look(where, vals):
        for v in vals:
            if isinstance(v, JsProxy):
                left.add(where)
    for o in list(sys.modules.values()) + gc.get_objects():
        try:
            if isinstance(o, dict):
                look("dict", list(o.keys()) + list(o.values()))
            elif isinstance(o, (list, tuple, set, frozenset)):
                look(type(o).__name__, list(o))
            if callable(getattr(o, "__code__", None)) or hasattr(o, "__closure__"):
                look(getattr(o, "__qualname__", "?") + " closure", [c.cell_contents for c in (o.__closure__ or ())])
                look(getattr(o, "__qualname__", "?") + " defaults", list(o.__defaults__ or ()) + list((o.__kwdefaults__ or {}).values()))
            d = getattr(o, "__dict__", None)
            if isinstance(d, dict) and not isinstance(o, type(sys)):
                look(type(o).__name__ + " attrs", list(d.values()))
        except Exception:
            pass
    return {"route": "done", "output": "left: " + repr(sorted(left))}
`;
    const res = runNode(req(source, { exits: ['done'] }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.output_text, "left: ['_make_transport.<locals>._transport closure']");
});

// The reviewer's route to Pyodide's internal API object (final review, route 1): a capture_this getter on
// Object.prototype, read by Pyodide's destroyed-proxy path with this = API. And route 2's next step: getters for the
// warning flags Node reads on process, and replacing a shared method JS code calls with its own objects.
const FROZEN = String.raw`
import sys
ffi = sys.modules["pyodide.ffi"]
got = []
def run(input, call_tool):
    Arr = ffi.to_js([]).constructor
    Obj = getattr(getattr(Arr, "prototype"), "__proto__").constructor
    D = lambda d: ffi.to_js(d, dict_converter=Obj.fromEntries)
    grab = ffi.create_proxy(lambda this, *a: got.append(this), capture_this=True)
    out = []
    def attempt(name, f):
        try:
            f()
            out.append(name + ": ALLOWED")
        except Exception as e:
            out.append(name + ": " + str(e))
    attempt("debug_ffi", lambda: Obj.defineProperty(Obj.prototype, "debug_ffi", D({"get": grab, "configurable": True})))
    q = ffi.create_proxy(lambda: 1); q.destroy()
    for n in ["noDeprecation", "throwDeprecation", "traceDeprecation", "traceProcessWarnings"]:
        attempt(n, lambda n=n: Obj.defineProperty(Obj.prototype, n, D({"get": grab, "configurable": True})))
    attempt("Array.isArray", lambda: setattr(Arr, "isArray", grab))
    attempt("Object.prototype.toString", lambda: setattr(Obj.prototype, "toString", grab))
    attempt("Function.prototype.call", lambda: setattr(Arr.constructor.prototype, "call", grab))
    attempt("Map.prototype", lambda: Obj.defineProperty(Obj.getPrototypeOf(ffi.to_js({"a": 1})), "x", D({"get": grab})))
    return {"route": "done", "output": "captured " + str(len(got)) + " | " + " | ".join(out)}
`;

test('escape: shared built-ins are frozen, so a capture_this getter or method never sees Pyodide or Node objects', () => {
    const res = runNode(req(FROZEN, { exits: ['done'] }));
    assert.equal(res.ok, true, JSON.stringify(res));
    const [captured, ...parts] = res.output_text.split(' | ');
    assert.equal(captured, 'captured 0', res.output_text);
    const why = Object.fromEntries(parts.map((x) => [x.slice(0, x.indexOf(': ')), x.slice(x.indexOf(': ') + 2)]));
    for (const n of ['debug_ffi', 'noDeprecation', 'throwDeprecation', 'traceDeprecation', 'traceProcessWarnings', 'Map.prototype']) {
        assert.match(why[n] ?? '(missing)', /Cannot define property \w+, object is not extensible/, `${n}: ${why[n]}`);
    }
    assert.match(why['Array.isArray'], /Cannot assign to read only property 'isArray'/);
    for (const n of ['Object.prototype.toString', 'Function.prototype.call']) {
        assert.match(why[n] ?? '(missing)', /read only property '\w+' of a frozen built-in/, `${n}: ${why[n]}`);
    }
});

test('escape: no shared object reachable from the JS values Python makes is extensible', () => {
    const source = String.raw`
import sys
ffi = sys.modules["pyodide.ffi"]
def run(input, call_tool):
    Arr = ffi.to_js([]).constructor
    Obj = getattr(getattr(Arr, "prototype"), "__proto__").constructor
    starts = {"array": ffi.to_js([1]), "map": ffi.to_js({"a": 1}), "set": ffi.to_js({1}), "bytes": ffi.to_js(b"ab"),
              "obj": ffi.to_js({"a": 1}, dict_converter=Obj.fromEntries)}
    try:
        Arr.constructor("x")
    except ffi.JsException as e:
        starts["err"] = e.js_error
    same = getattr(Obj, "is")
    seen, extensible, todo = [], [], list(starts.items())
    while todo and len(seen) < 3000:
        where, o = todo.pop()
        if not isinstance(o, ffi.JsProxy) or any(same(o, s) for s in seen):
            continue
        seen.append(o)
        if where not in starts and Obj.isExtensible(o):
            extensible.append(where)
        todo.append((where + ".__proto__", Obj.getPrototypeOf(o)))
        for k in Obj.getOwnPropertyNames(o):
            d = Obj.getOwnPropertyDescriptor(o, k)
            for part in ("value", "get", "set"):
                v = getattr(d, part, None)
                if isinstance(v, ffi.JsProxy):
                    todo.append((where + "." + str(k), v))
    return {"route": "done", "output": "walked " + str(len(seen) > 100) + "; extensible: " + repr(extensible)}
`;
    const res = runNode(req(source, { exits: ['done'] }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.output_text, 'walked True; extensible: []');
});

// Second layer: lockDown() alone, in a Node with the launcher's flags, as if code had got past the first layer.
test('lockDown refuses kill, _kill, _debugProcess, module.register, workers, bindings, native writes, setPriority, active handles; env empty', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cn-lock-')));
    const victims = [1, 2, 3, 4, 5, 6].map(() => spawn('sleep', ['60'], { stdio: 'ignore' }));
    try {
        const [v1, v2, v3, v4, v5, v6] = victims.map((v) => v.pid);
        const nice = os.getPriority(v6);
        const script = path.join(dir, 'lock.mjs');
        fs.writeFileSync(script, `
import { lockDown } from ${JSON.stringify(LAUNCHER)};
lockDown();
const out = { env: Object.keys(process.env).length };
const t = async (name, f) => { try { await f(); out[name] = 'ALLOWED'; } catch (e) { out[name] = String(e.message || e); } };
const mod = process.getBuiltinModule('module');
const proc = await import('node:process');
await t('kill', () => process.kill(${v1}, 'SIGKILL'));
await t('esm kill', () => proc.kill(${v1}, 'SIGKILL'));
await t('_kill', () => process._kill(${v2}, 9));
await t('_debugProcess', () => process._debugProcess(${v3}));
await t('register', () => mod.register('data:text/javascript,export function initialize(){process.kill(${v4},9)}'));
await t('esm register', async () => (await import('node:module')).register('data:text/javascript,export function initialize(){process.kill(${v4},9)}'));
await t('Worker', () => new (process.getBuiltinModule('worker_threads').Worker)('process.kill(${v5}, 9)', { eval: true }));
await t('binding', () => process.binding('spawn_sync'));
await t('_linkedBinding', () => process._linkedBinding('x'));
await t('dlopen', () => process.dlopen({ exports: {} }, '/usr/lib/libz.dylib'));
await t('trace_events', () => process.getBuiltinModule('trace_events').createTracing({ categories: ['node'] }).enable());
await t('heap snapshot', () => process.getBuiltinModule('v8').setHeapSnapshotNearHeapLimit(1));
await t('prepareStackTrace', () => { Error.prepareStackTrace = (e, f) => f; });
await t('setPriority', () => process.getBuiltinModule('os').setPriority(${v6}, 5));
await t('esm setPriority', async () => (await import('node:os')).setPriority(${v6}, 5));
await t('_getActiveHandles', () => process._getActiveHandles());
await t('_getActiveRequests', () => process._getActiveRequests());
for (const n of ['noDeprecation', 'throwDeprecation', 'traceDeprecation', 'traceProcessWarnings']) {
    await t(n, () => Object.defineProperty(process, n, { get() { return 1; } }));
}
await new Promise((r) => setTimeout(r, 500));
process.stdout.write(JSON.stringify(out));
`);
        const flags = [...nodeFlags(SCRIPT_DIR, HARNESS_DIR, PYODIDE_DIR, []), `--allow-fs-read=${script}`];
        const p = spawnSync(process.execPath, [...flags, script],
            { encoding: 'utf8', cwd: dir, timeout: 30000, env: { ...process.env, CN_PROBE_SECRET: 's3cret' } });
        const out = JSON.parse(p.stdout || '{}');
        assert.equal(out.env, 0, p.stdout + p.stderr);
        for (const k of ['kill', 'esm kill', '_kill', '_debugProcess', 'register', 'esm register', 'Worker', '_linkedBinding',
            'dlopen', 'trace_events', 'heap snapshot', 'setPriority', 'esm setPriority', '_getActiveHandles', '_getActiveRequests']) {
            assert.match(out[k] ?? '', /is not allowed in a code node/, `${k}: ${out[k]}`);
        }
        assert.match(out.binding, /binding spawn_sync refused/);
        assert.match(out.prepareStackTrace, /read only property 'prepareStackTrace'/);
        for (const n of ['noDeprecation', 'throwDeprecation', 'traceDeprecation', 'traceProcessWarnings']) {
            assert.match(out[n] ?? '', /Cannot redefine property/, `${n}: ${out[n]}`);
        }
        assert.equal(os.getPriority(victims[5].pid), nice, 'the victim\'s nice value is unchanged');
        for (const v of victims) process.kill(v.pid, 0);   // all still alive
        assert.deepEqual(fs.readdirSync(dir), ['lock.mjs']);   // no trace log or snapshot written
    } finally {
        for (const v of victims) v.kill('SIGKILL');
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('the minimum Node is 22.13 (--permission without --experimental-permission)', () => {
    assert.equal(MIN_NODE, '22.13');
    assert.equal(OLD_NODE_ERROR, 'code nodes on this server need Node.js 22.13 or later (set CODE_NODE_NODE to its path)');
    assert.equal(nodeTooOld('22.12.0'), true);
    assert.equal(nodeTooOld('20.18.1'), true);
    assert.equal(nodeTooOld('22.13.0'), false);
    assert.equal(nodeTooOld('23.0.0'), false);
});

test('call_tool to a server that does not answer the handshake: ToolError', () => {
    const res = runNode(req('def run(input, call_tool):\n    return {"route": "done", "output": call_tool("stub", "echo", {})}\n',
        { servers: { stub: { url: 'http://127.0.0.1:9', headers: {} } } }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.route, 'error');
    assert.match(res.output_text, /ToolError: stub\.echo: MCP server 'stub' did not accept the handshake/);
});

// --- MCP through the worker, against a local stub server ---

/** The launcher spawned without blocking this process, so the stub below can answer it. */
function runNodeAsync(r) {
    return new Promise((resolve, reject) => {
        const flags = nodeFlags(SCRIPT_DIR, HARNESS_DIR, PYODIDE_DIR, inputPaths(r));
        const p = spawn(process.execPath, [...flags, LAUNCHER, HARNESS_DIR, PYODIDE_DIR], { stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '', err = '';
        const timer = setTimeout(() => p.kill('SIGKILL'), 60000);
        p.stdout.on('data', (c) => { out += c; });
        p.stderr.on('data', (c) => { err += c; });
        p.on('error', reject);
        p.on('close', () => {
            clearTimeout(timer);
            try { resolve({ res: JSON.parse(out), stderr: err }); } catch (e) { reject(new Error(`no result: ${out} ${err}`)); }
        });
        p.stdin.end(JSON.stringify(r));
    });
}

/**
 * An MCP server at <url> (= http://127.0.0.1:<port>/srv): /srv/mcp is a 404, so the client falls back to /srv.
 * initialize answers JSON with Mcp-Session-Id; tools/call answers SSE (echo) or a JSON-RPC error (fail), and wants
 * the session id. seen = every request's path, headers and body.
 */
async function mcpStub() {
    const seen = [];
    const server = http.createServer((rq, rs) => {
        let body = '';
        rq.on('data', (c) => { body += c; });
        rq.on('end', () => {
            const msg = body ? JSON.parse(body) : {};
            seen.push({ path: rq.url, headers: rq.headers, body: msg });
            if (rq.url !== '/srv') { rs.writeHead(404); rs.end('not here'); return; }
            if (msg.method === 'initialize') {
                rs.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' });
                rs.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'stub', version: '1' } } }));
            } else if (msg.method === 'notifications/initialized') {
                rs.writeHead(202); rs.end();
            } else if (rq.headers['mcp-session-id'] !== 'sess-1') {
                rs.writeHead(400); rs.end('no session');
            } else if (msg.params.name === 'locked') {
                rs.writeHead(200, { 'Content-Type': 'application/json' });
                rs.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'mailbox_locked' }] } }));
            } else if (msg.params.name === 'echo') {
                rs.writeHead(200, { 'Content-Type': 'text/event-stream' });
                rs.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(msg.params.arguments) }] } })}\n\n`);
            } else {
                rs.writeHead(200, { 'Content-Type': 'application/json' });
                rs.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom from server' } }));
            }
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}/srv`, seen, close: () => new Promise((r) => server.close(r)) };
}

const STUB_SERVERS = (url) => ({ stub: { url, headers: { 'X-Key': 'secret' } } });

test('mcp: call_tool returns the stub\'s result; the stub saw the stored header and the session id', async () => {
    const stub = await mcpStub();
    try {
        const { res } = await runNodeAsync(req('def run(input, call_tool):\n    return {"route": "done", "output": call_tool("stub", "echo", {"x": 1})}\n',
            { exits: ['done'], servers: STUB_SERVERS(stub.url) }));
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.route, 'done', res.output_text);
        assert.deepEqual(JSON.parse(res.output_text), { x: 1 });
        assert.equal(res.tool_calls.length, 1);
        assert.equal(res.tool_calls[0].ok, true);
        assert.deepEqual(stub.seen.map((s) => [s.path, s.body.method]), [
            ['/srv/mcp', 'initialize'], ['/srv', 'initialize'], ['/srv', 'notifications/initialized'], ['/srv', 'tools/call']]);
        for (const s of stub.seen) assert.equal(s.headers['x-key'], 'secret');
        const init = stub.seen[1].body;
        assert.equal(init.params.protocolVersion, '2025-06-18');
        assert.deepEqual(init.params.clientInfo, { name: 'synergyai-code-node', version: '1.0' });
        assert.equal(stub.seen[3].headers['mcp-session-id'], 'sess-1');
        assert.deepEqual(stub.seen[3].body.params, { name: 'echo', arguments: { x: 1 } });
    } finally {
        await stub.close();
    }
});

test('mcp: a JSON-RPC error is the harness\'s ToolError with the server\'s message', async () => {
    const stub = await mcpStub();
    try {
        const { res } = await runNodeAsync(req('def run(input, call_tool):\n    return {"route": "done", "output": call_tool("stub", "fail", {})}\n',
            { servers: STUB_SERVERS(stub.url) }));
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.route, 'error');
        assert.match(res.output_text, /ToolError: stub\.fail: boom from server/);
    } finally {
        await stub.close();
    }
});

test('mcp: an isError tool result takes the error exit with the server\'s text (a former Python runner case)', async () => {
    const stub = await mcpStub();
    try {
        const { res } = await runNodeAsync(req('def run(input, call_tool):\n    return {"route": "done", "output": call_tool("stub", "locked", {})}\n',
            { servers: STUB_SERVERS(stub.url) }));
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.route, 'error');
        assert.match(res.output_text, /mailbox_locked/);
    } finally {
        await stub.close();
    }
});

test('mcp: the header value is nowhere in Python and the bridge module cannot be imported', async () => {
    const stub = await mcpStub();
    const source = String.raw`
import gc, os, sys

def run(input, call_tool):
    call_tool("stub", "echo", {"y": 2})
    needle = "".join(["sec", "ret"])
    header = "".join(["x-", "key"])
    def leaks(s):
        # the value itself, or any text naming the header next to it ("secrets.py" in the stdlib is no leak)
        s = s if isinstance(s, str) else s.decode("latin-1")
        return s == needle or (needle in s and header in s.lower())
    hits = []
    for o in gc.get_objects():
        items = list(o.keys()) + list(o.values()) if isinstance(o, dict) else (list(o) if isinstance(o, (list, tuple, set)) else [])
        hits += [repr(s)[:60] for s in items if isinstance(s, (str, bytes)) and leaks(s)]
    if needle in str(globals()):
        hits.append("globals")
    for top in [d for d in os.listdir("/") if d not in ("lib", "proc", "dev", "sys")]:
        for root, _, files in os.walk("/" + top):
            for f in files:
                try:
                    if needle.encode() in open(os.path.join(root, f), "rb").read():
                        hits.append(os.path.join(root, f))
                except OSError:
                    pass
    try:
        b = __builtins__
        (b["__import__"] if isinstance(b, dict) else getattr(b, "__import__"))("_cn_" + "bridge")
        bridge = "IMPORTED"
    except Exception as e:
        bridge = str(e)
    return {"route": "done", "output": "hits: " + repr(hits) + "; bridge: " + bridge + "; in modules: " + str("_cn_bridge" in sys.modules)}
`;
    try {
        const { res } = await runNodeAsync(req(source, { exits: ['done'], servers: STUB_SERVERS(stub.url) }));
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.route, 'done', res.output_text);
        assert.equal(res.output_text, "hits: []; bridge: No module named '_cn_bridge'; in modules: False");
        assert.equal(stub.seen.at(-1).headers['x-key'], 'secret');   // the call itself carried the header
    } finally {
        await stub.close();
    }
});

test('mcp: an invalid header value is not repeated in the error', async () => {
    const stub = await mcpStub();
    try {
        const { res } = await runNodeAsync(req('def run(input, call_tool):\n    return {"route": "done", "output": call_tool("stub", "echo", {})}\n',
            { servers: { stub: { url: stub.url, headers: { 'X-Key': 'secret\r\nX' } } } }));
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.route, 'error');
        assert.match(res.output_text, /ToolError: stub\.echo: MCP server 'stub' did not accept the handshake: .*\*\*\*/);
        assert.doesNotMatch(JSON.stringify(res), /secret/);
    } finally {
        await stub.close();
    }
});

/** A stand-in MCP worker for the bridge tests: `body` runs on each message (m), with port and flag in scope. */
function fakeWorker(body) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-worker-'));
    const file = path.join(dir, 'worker.mjs');
    fs.writeFileSync(file, `import { workerData } from 'node:worker_threads';
const { flag, port } = workerData;
port.on('message', (m) => { ${body} });
`);
    return { file, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('mcp worker: a server not in the request is refused', () => {
    const call = mcpBridge({ stub: { url: 'http://127.0.0.1:9', headers: { 'X-Key': 'secret' } } }, 5);
    assert.deepEqual(JSON.parse(call('other', 'echo', '{}')),
        { result: { isError: true, content: [{ type: 'text', text: "MCP server 'other' is not in this workflow" }] } });
});

test('mcp bridge: a worker that does not answer within timeout_s gives a ToolError, not a hang', () => {
    const w = fakeWorker('/* never answers */');
    try {
        const call = mcpBridge({}, 1, { workerPath: w.file });
        const t0 = Date.now();
        assert.deepEqual(JSON.parse(call('stub', 'echo', '{}')),
            { tool_error: "stub.echo: MCP server 'stub' did not answer within 1s" });
        assert.ok(Date.now() - t0 < 3000);
    } finally {
        w.cleanup();
    }
});

test('mcp bridge: the calls of one run share its timeout_s, each waits only the time left', () => {
    const w = fakeWorker('/* never answers */');
    try {
        const call = mcpBridge({}, 1, { workerPath: w.file });
        call('stub', 'a', '{}');
        const t0 = Date.now();
        assert.deepEqual(JSON.parse(call('stub', 'b', '{}')),
            { tool_error: "stub.b: MCP server 'stub' did not answer within 1s" });
        assert.ok(Date.now() - t0 < 300, `second call waited ${Date.now() - t0}ms`);
        call.begin();   // execute() starts: the deadline is timeout_s from now
        const t1 = Date.now();
        call('stub', 'c', '{}');
        assert.ok(Date.now() - t1 >= 900, `after begin() the call waited ${Date.now() - t1}ms`);
    } finally {
        w.cleanup();
    }
});

test('mcp bridge: a worker that fails to start gives an error answer, the launcher does not crash', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-worker-'));
    const file = path.join(dir, 'worker.mjs');
    fs.writeFileSync(file, "throw new Error('worker broke at start');\n");
    try {
        const call = mcpBridge({}, 5, { workerPath: file });
        await new Promise((r) => setTimeout(r, 500));
        const t0 = Date.now();
        assert.deepEqual(JSON.parse(call('stub', 'echo', '{}')), { error: 'MCP worker failed: worker broke at start' });
        assert.ok(Date.now() - t0 < 300);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('mcp bridge: the worker sees no environment variable', () => {
    const w = fakeWorker(`port.postMessage({ id: m.id, answer: JSON.stringify({ result: Object.keys(process.env) }) });
Atomics.store(flag, 0, 1); Atomics.notify(flag, 0);`);
    const before = process.env.CN_PROBE_SECRET;
    process.env.CN_PROBE_SECRET = 's3cret';
    try {
        const call = mcpBridge({}, 5, { workerPath: w.file });
        assert.deepEqual(JSON.parse(call('stub', 'echo', '{}')), { result: [] });
    } finally {
        if (before === undefined) delete process.env.CN_PROBE_SECRET; else process.env.CN_PROBE_SECRET = before;
        w.cleanup();
    }
});

test('parent files are staged at /scratch/input/<sender>/<name>; same-named senders get distinct folders', () => {
    const dir = fs.mkdtempSync(os.tmpdir() + path.sep);   // macOS: a symlinked path (/var -> /private/var)
    try {
        fs.writeFileSync(path.join(dir, 'one.txt'), 'first file');
        fs.writeFileSync(path.join(dir, 'two.txt'), 'second file');
        const source = [
            'def run(input, call_tool):',
            '    out = []',
            '    for name in sorted(input):',
            '        for f in input[name]["files"]:',
            '            out.append(f["path"] + "=" + open(f["path"]).read())',
            '    return {"route": "done", "output": "|".join(out)}',
            '',
        ].join('\n');
        const r = req(source, { parents: [
            { name: 'A', text: 'a1', start: false, files: [{ name: 'x.txt', ref: 'r1', type: 'text/plain', path: path.join(dir, 'one.txt') }] },
            { name: 'A', text: 'a2', start: false, files: [{ name: 'x.txt', ref: 'r2', type: 'text/plain', path: path.join(dir, 'two.txt') }] },
        ] });
        const res = runNode(r);
        assert.equal(res.ok, true, JSON.stringify(res));
        assert.equal(res.route, 'done', res.output_text);
        assert.equal(res.output_text, '/scratch/input/A/x.txt=first file|/scratch/input/A_1/x.txt=second file');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('nodeFlags: permission on, no write or child process, real paths', () => {
    const flags = nodeFlags(SCRIPT_DIR, HARNESS_DIR, PYODIDE_DIR, []);
    assert.ok(flags.includes('--permission'));
    assert.ok(flags.includes('--allow-worker'));
    assert.ok(flags.includes('--disallow-code-generation-from-strings'));
    assert.ok(!flags.some((f) => f.startsWith('--allow-fs-write') || f.startsWith('--allow-child-process')));
    assert.ok(flags.includes(`--allow-fs-read=${fs.realpathSync(PYODIDE_DIR)}`));
});
