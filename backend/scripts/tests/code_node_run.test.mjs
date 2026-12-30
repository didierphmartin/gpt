// code_node_run.mjs: the harness in Pyodide under a permission-restricted Node (no MCP yet).
// Run: node --test backend/scripts/tests/code_node_run.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeFlags } from '../code_node_run.mjs';

// Real paths, as the executors pass them (frontend/vendor/pyodide may be a symlink).
const ROOT = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'));
const SCRIPT_DIR = path.join(ROOT, 'backend', 'scripts');
const LAUNCHER = path.join(SCRIPT_DIR, 'code_node_run.mjs');
const HARNESS_DIR = path.join(ROOT, 'frontend', 'assets', 'py');
const PYODIDE_DIR = fs.realpathSync(path.join(ROOT, 'frontend', 'vendor', 'pyodide', 'v0.27.7'));

function inputPaths(req) {
    return (req.parents || []).flatMap((p) => (p.files || []).map((f) => f.path).filter(Boolean));
}

function runNode(req) {
    const flags = nodeFlags(SCRIPT_DIR, HARNESS_DIR, PYODIDE_DIR, inputPaths(req));
    const p = spawnSync(process.execPath, [...flags, LAUNCHER, HARNESS_DIR, PYODIDE_DIR],
        { input: JSON.stringify(req), encoding: 'utf8', timeout: 60000 });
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

// The probes pass check_code (no import statement of a non-stdlib module) and reach Node's globalThis.
const ESCAPE = (body) => [
    'def run(input, call_tool):',
    '    b = __builtins__',
    '    imp = b["__import__"] if isinstance(b, dict) else getattr(b, "__import__")',
    '    g = imp("pyodide_js").constructor.constructor("return globalThis")()',
    '    try:',
    `        r = ${body}`,
    '        return {"route": "done", "output": "ESCAPED " + str(r)}',
    '    except Exception as e:',
    '        return {"route": "done", "output": "BLOCKED " + str(e)}',
    '',
].join('\n');

function assertBlocked(res) {
    if (res.ok === false) return;
    assert.match(res.output_text, /^BLOCKED /, JSON.stringify(res));
    assert.match(res.output_text, /restricted|ERR_ACCESS_DENIED/, res.output_text);
}

test('escape: reading /etc/hosts fails', () => {
    assertBlocked(runNode(req(ESCAPE('g.process.getBuiltinModule("fs").readFileSync("/etc/hosts", "utf8")'), { exits: ['done'] })));
});

test('escape: writing a file fails and nothing is written', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cn-esc-'));
    const target = path.join(dir, 'escaped.txt');
    try {
        const res = runNode(req(ESCAPE(`g.process.getBuiltinModule("fs").writeFileSync(${JSON.stringify(target)}, "x")`), { exits: ['done'] }));
        assertBlocked(res);
        assert.equal(fs.existsSync(target), false);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('escape: child_process fails', () => {
    assertBlocked(runNode(req(ESCAPE('g.process.getBuiltinModule("child_process").execSync("id").toString()'), { exits: ['done'] })));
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
