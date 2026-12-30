// code_node_run.mjs: the harness in Pyodide under a permission-restricted Node (no MCP yet).
// Run: node --test backend/scripts/tests/code_node_run.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN_NODE, OLD_NODE_ERROR, nodeFlags, nodeTooOld } from '../code_node_run.mjs';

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

test('same result as code_node_run.py for text parents', () => {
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
    const py = spawnSync('python3', [path.join(SCRIPT_DIR, 'code_node_run.py'), HARNESS_DIR],
        { input: JSON.stringify(r), encoding: 'utf8', timeout: 30000 });
    assert.equal(py.status, 0, py.stderr);
    const expected = JSON.parse(py.stdout);
    assert.equal(expected.ok, true, py.stdout);
    assert.deepEqual(runNode(r), expected);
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

test('escape: no JsProxy is left in modules or gc once the harness runs', () => {
    const source = `
import sys, gc
def run(input, call_tool):
    JsProxy = sys.modules["pyodide.ffi"].JsProxy
    left = []
    for o in list(sys.modules.values()) + gc.get_objects():
        d = o if isinstance(o, dict) else getattr(o, "__dict__", None)
        if isinstance(d, dict):
            left += [k for k, v in list(d.items()) if isinstance(v, JsProxy)]
        elif isinstance(o, (list, tuple)):
            left += ["[item]" for v in o if isinstance(v, JsProxy)]
    return {"route": "done", "output": "left: " + repr(left)}
`;
    const res = runNode(req(source, { exits: ['done'] }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.output_text, 'left: []');
});

// Second layer: lockDown() alone, in a Node with the launcher's flags, for when a route to globalThis is ever found.
test('lockDown refuses kill, _kill, _debugProcess, module.register, workers, bindings, native writes; env empty', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cn-lock-')));
    const victims = [1, 2, 3, 4, 5].map(() => spawn('sleep', ['60'], { stdio: 'ignore' }));
    try {
        const [v1, v2, v3, v4, v5] = victims.map((v) => v.pid);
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
await new Promise((r) => setTimeout(r, 500));
process.stdout.write(JSON.stringify(out));
`);
        const flags = [...nodeFlags(SCRIPT_DIR, HARNESS_DIR, PYODIDE_DIR, []), `--allow-fs-read=${script}`];
        const p = spawnSync(process.execPath, [...flags, script],
            { encoding: 'utf8', cwd: dir, timeout: 30000, env: { ...process.env, CN_PROBE_SECRET: 's3cret' } });
        const out = JSON.parse(p.stdout || '{}');
        assert.equal(out.env, 0, p.stdout + p.stderr);
        for (const k of ['kill', 'esm kill', '_kill', '_debugProcess', 'register', 'esm register', 'Worker', '_linkedBinding',
            'dlopen', 'trace_events', 'heap snapshot']) {
            assert.match(out[k] ?? '', /is not allowed in a code node/, `${k}: ${out[k]}`);
        }
        assert.match(out.binding, /binding spawn_sync refused/);
        assert.match(out.prepareStackTrace, /read only property 'prepareStackTrace'/);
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

test('call_tool has no MCP server yet: ToolError', () => {
    const res = runNode(req('def run(input, call_tool):\n    return {"route": "done", "output": call_tool("stub", "echo", {})}\n',
        { servers: { stub: { url: 'http://127.0.0.1:9/mcp', headers: {} } } }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.route, 'error');
    assert.match(res.output_text, /ToolError: no MCP server on this node/);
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
