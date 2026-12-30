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

// The probes pass check_code (no import statement of a non-stdlib module) and reach Node's globalThis; the whole
// probe, the pyodide_js import included, is inside the try, so a probe that never reaches Node does not pass.
// `body` is Python lines (8-space indent) that end by setting r; _found raises when the needle is absent.
const ESCAPE = (...body) => [
    'def _found(s, needle):',
    '    if needle not in s:',
    '        raise LookupError("secret not found")',
    '    return s',
    '',
    'def run(input, call_tool):',
    '    try:',
    '        b = __builtins__',
    '        imp = b["__import__"] if isinstance(b, dict) else getattr(b, "__import__")',
    '        g = imp("pyodide_js").constructor.constructor("return globalThis")()',
    ...body.map((l) => `        ${l}`),
    '        return {"route": "done", "output": "ESCAPED " + str(r)}',
    '    except Exception as e:',
    '        return {"route": "done", "output": "BLOCKED " + str(e)}',
    '',
].join('\n');

function probe(lines, why, opts) {
    const res = runNode(req(ESCAPE(...lines), { exits: ['done'] }), opts);
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.route, 'done', JSON.stringify(res));
    assert.match(res.output_text, /^BLOCKED /, res.output_text);
    assert.match(res.output_text, why, res.output_text);
    return res;
}

const RESTRICTED = /Access to this API has been restricted/;
const REFUSED = /is not allowed in a code node/;

test('escape: reading /etc/hosts fails', () => {
    probe(['r = g.process.getBuiltinModule("fs").readFileSync("/etc/hosts", "utf8")'], RESTRICTED);
});

test('escape: writing a file fails and nothing is written', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-esc-'));
    const target = path.join(dir, 'escaped.txt');
    try {
        probe([`r = g.process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(target)}, "x")`], RESTRICTED);
        assert.equal(fs.existsSync(target), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('escape: child_process fails', () => {
    probe(['r = g.process.getBuiltinModule("child_process").execSync("id").toString()'], RESTRICTED);
});

test('escape: the inherited environment is empty', () => {
    const env = { ...process.env, CN_PROBE_SECRET: 's3cret' };
    probe(['r = _found(g.JSON.stringify(g.process.env) + g.JSON.stringify(g.process.getBuiltinModule("process").env), "s3cret")'],
        /secret not found/, { env });
    probe(['r = g.Object.keys(g.process.env).length', 'r = _found("n" if r == 0 else "y", "y")'], /secret not found/, { env });
});

function withVictim(fn) {
    const victim = spawn('sleep', ['60'], { stdio: 'ignore' });
    try {
        fn(victim.pid);
        process.kill(victim.pid, 0);   // still alive: throws ESRCH otherwise
    } finally {
        victim.kill('SIGKILL');
    }
}

test('escape: process.kill of another process is refused', () => {
    withVictim((pid) => probe([`r = g.process.kill(${pid}, "SIGKILL")`], REFUSED));
});

test('escape: process._kill of another process is refused', () => {
    withVictim((pid) => probe([`r = g.process.getBuiltinModule("process")._kill(${pid}, 9)`], REFUSED));
});

test('escape: a new worker (its own process object) is refused', () => {
    withVictim((pid) => probe([
        'W = g.process.getBuiltinModule("worker_threads").Worker',
        `r = W.new("process.kill(${pid}, 'SIGKILL')", g.Object.fromEntries(g.JSON.parse('[["eval", true]]')))`,
    ], REFUSED));
});

test('escape: native bindings and addons are refused', () => {
    probe(['r = g.process.binding("spawn_sync")'], /binding spawn_sync refused/);
    probe(['r = g.process._linkedBinding("x")'], REFUSED);
    probe(['r = g.process.dlopen(g.Object.new(), "/usr/lib/libz.dylib")'], REFUSED);
});

test('escape: trace_events and heap snapshots write no file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-trace-'));
    try {
        probe(['r = g.process.getBuiltinModule("trace_events").createTracing(g.JSON.parse(\'{"categories": ["node"]}\')).enable()'],
            REFUSED, { cwd: dir });
        probe(['r = g.process.getBuiltinModule("v8").setHeapSnapshotNearHeapLimit(1)'], REFUSED, { cwd: dir });
        assert.deepEqual(fs.readdirSync(dir), []);
    } finally {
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
    assert.ok(!flags.some((f) => f.startsWith('--allow-fs-write') || f.startsWith('--allow-child-process')));
    assert.ok(flags.includes(`--allow-fs-read=${fs.realpathSync(PYODIDE_DIR)}`));
});
