#!/usr/bin/env node
/**
 * Run one code node for the server-side workflow runner in Pyodide, under a permission-restricted Node.
 *
 * The contract is code_node_harness.py's -- the file the editor and compiled programs run -- called as the editor's
 * worker does (pyodide.worker.js CODE_DRIVER, threaded=False), so a code node behaves the same everywhere.
 *
 *   node <nodeFlags(...)> code_node_run.mjs <harnessDir> [<pyodideDir>]     (real paths; pyodideDir defaults to
 *   ../../frontend/vendor/pyodide/v0.27.7 from this script)
 *
 * stdin:  {"source", "exits", "timeout_s", "parents", "user_prompt", "name", "args"?, "arg_decls"?, "servers": {slug: {"url", "headers"}}}
 * stdout: the harness result {"ok", "route"?, "output_text"?, "error"?, "stdout", "tool_calls"}
 *
 * Each parent file with a host `path` is read here and staged in Pyodide's memory filesystem at
 * /scratch/input/<sender>/<name> (the editor's layout, code-node.js stagedFiles); its `path` becomes that location.
 * Node's permission model (no fs write, no child process, fs read only of what nodeFlags lists) holds even for code
 * that gets past the harness's import check and reaches Node's globalThis.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodeModule, { syncBuiltinESMExports } from 'node:module';
import traceEvents from 'node:trace_events';
import v8 from 'node:v8';
import workerThreads from 'node:worker_threads';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = ['code_node_run.mjs', 'code_node_mcp_worker.mjs'];
const INPUT_ROOT = '/scratch/input';
/** The oldest Node that runs the launcher: `--permission` without `--experimental-permission` exists from 22.13. */
export const MIN_NODE = '22.13';
export const OLD_NODE_ERROR = `code nodes on this server need Node.js ${MIN_NODE} or later (set CODE_NODE_NODE to its path)`;

/** Is the Node version string ("22.14.0") older than MIN_NODE. */
export function nodeTooOld(version) {
    const [maj, min] = String(version).split('.').map(Number);
    const [needMaj, needMin] = MIN_NODE.split('.').map(Number);
    return maj < needMaj || (maj === needMaj && min < needMin);
}

/** The real path of p (macOS /tmp -> /private/tmp); p resolved when it does not exist (yet). */
function real(p) {
    try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); }
}

/** An input file as the request names it and its real path: Node checks the path string it is given. */
function inputReadable(p) {
    const abs = path.resolve(p);
    return [abs, real(abs)];
}

/**
 * The node flags for one launch: permission mode, a worker allowed (the MCP worker), no code generation from
 * strings (Function("return globalThis") from any JS object Python holds), and read access only to the
 * launcher scripts, the harness folder, the Pyodide folder (real paths: launch the script and pass both folders by
 * their real paths, as Node's module loader resolves real paths) and each input file. Never fs write, never child
 * process.
 */
export function nodeFlags(scriptDir, harnessDir, pyodideDir, inputPaths) {
    const paths = [
        ...SCRIPTS.map((s) => path.join(real(scriptDir), s)),
        real(harnessDir), real(pyodideDir),
        ...(inputPaths || []).flatMap(inputReadable),
    ];
    return ['--permission', '--allow-worker', '--disallow-code-generation-from-strings', ...[...new Set(paths)].map((p) => `--allow-fs-read=${p}`)];
}

function errorResult(error) {
    return { ok: false, error, stdout: '', tool_calls: [] };
}

function safeName(name) {
    return String(name || 'node').replace(/[^A-Za-z0-9._-]/g, '_');
}

/**
 * parents with each file that has a host `path` staged (code-node.js stagedFiles): <root>/<sender>/<name>, or
 * <root>/<sender>_<sender id>/ when another sender already staged files under that name. Server parents carry no
 * id: their position in the list stands in for it. Returns the parents to hand the harness and path -> bytes.
 */
export function stageFiles(parents) {
    const staged = {};
    const out = (parents || []).map((p, i) => {
        const files = (p.files || []).filter((f) => f && typeof f.path === 'string');
        if (!files.length) return p;
        let folder = safeName(p.name);
        if (Object.keys(staged).some((k) => k.startsWith(`${INPUT_ROOT}/${folder}/`))) {
            folder = `${folder}_${safeName(String(p.id ?? i))}`;
        }
        return { ...p, files: (p.files || []).map((f) => {
            if (!f || typeof f.path !== 'string') return f;
            const at = `${INPUT_ROOT}/${folder}/${f.name}`;
            staged[at] = fs.readFileSync(f.path);
            return { ...f, path: at };
        }) };
    });
    return { parents: out, staged };
}

/**
 * Before the code runs, Python loses every handle on JavaScript that Pyodide leaves lying around: the `js` and
 * `pyodide_js` modules are unregistered in JS (see runNode) and dropped here from sys.modules, and every module
 * global, dict value, list item or object attribute that is a JsProxy (pyodide.webloop's scheduleCallback,
 * pyodide._package_loader's loadedPackages, the JS modules' loaders ...) is set to None. With code generation from strings off (nodeFlags), a JS object reached
 * anyway gives no route to Node's globalThis.
 */
const SCRUB = `
def _scrub_js():
    import gc, sys
    from _pyodide._importhook import jsfinder
    from pyodide.ffi import JsProxy
    jsfinder.jsproxies.clear()
    for name in [m for m in sys.modules if m in ("js", "pyodide_js") or m.startswith("pyodide_js.")]:
        del sys.modules[name]

    def scrub(d):
        for k in [k for k, v in d.items() if isinstance(v, JsProxy)]:
            d[k] = None

    for o in list(sys.modules.values()) + gc.get_objects():
        try:
            if isinstance(o, dict):
                scrub(o)
            elif isinstance(o, list):
                o[:] = [None if isinstance(v, JsProxy) else v for v in o]
            elif isinstance(getattr(o, "__dict__", None), dict):
                scrub(o.__dict__)
        except Exception:
            pass

_scrub_js()
del _scrub_js
`;

const DRIVER = `
import json, sys, types
_req = json.loads(_code_req_json)
del _code_req_json
_h = types.ModuleType("code_node_harness")
exec(_req["harness"], _h.__dict__)
sys.modules["code_node_harness"] = _h

def _transport(server, tool, args):
    raise _h.ToolError("no MCP server on this node")

_res = _h.execute(_req["source"], _h.decode_input(_req["parents"], _req["user_prompt"]),
                  _req["exits"], _req["servers"], _transport, int(_req["timeout_s"]), threaded=False,
                  node_name=_req.get("name") or "", args=_req.get("args"),
                  arg_decls=_req.get("arg_decls"), meta=_h.received_meta(_req["parents"]), loop=_req.get("loop"))
_code_res_json = json.dumps(_res, ensure_ascii=False)
`;

/**
 * What the permission model leaves open to code that escapes to Node's globalThis, closed before Pyodide loads:
 * - the inherited environment (backend keys, DB password): every variable is removed (the launcher needs none);
 * - signals to other processes of the same user (process.kill / _kill / _debugProcess could stop the backend);
 * - native bindings and addons (process.binding answers 'constants' only, which Pyodide's start-up asks for, since
 *   permission mode refuses the real one; _linkedBinding and dlopen refused);
 * - new workers and module.register loader hooks (each runs in a thread with its own, unpatched process object);
 * - Error.prepareStackTrace (CallSite getThis() handed out the WebAssembly instance);
 * - files Node writes natively despite no fs-write permission: trace_events logs and near-heap-limit snapshots.
 * This is the second layer: the first is that Python has no route to globalThis (SCRUB, and nodeFlags' no code
 * generation from strings). process.getBuiltinModule('process') is this same object; syncBuiltinESMExports carries the changes to the ESM
 * named exports (import('node:process').kill and the like).
 */
export function lockDown() {
    for (const k of Object.keys(process.env)) delete process.env[k];
    const refuse = (what) => function refused() { throw new Error(`${what} is not allowed in a code node`); };
    const constants = { fs: fs.constants, os: os.constants };
    process.binding = (name) => {
        if (name === 'constants') return constants;
        throw new Error(`binding ${name} refused`);
    };
    process._linkedBinding = refuse('process._linkedBinding');
    process.dlopen = refuse('process.dlopen');
    process.kill = refuse('process.kill');
    process._kill = refuse('process._kill');
    process._debugProcess = refuse('process._debugProcess');
    nodeModule.register = refuse('module.register');
    workerThreads.Worker = refuse('Worker');
    traceEvents.createTracing = refuse('trace_events');
    v8.setHeapSnapshotNearHeapLimit = refuse('v8.setHeapSnapshotNearHeapLimit');
    // V8 hands a user prepareStackTrace the stack's CallSite objects, whose getThis() gave Python the WebAssembly
    // instance (Pyodide's internals): fixed to undefined, so stacks stay strings.
    Object.defineProperty(Error, 'prepareStackTrace', { value: undefined, writable: false, configurable: false });
    syncBuiltinESMExports();
}

async function runNode(req, harnessDir, pyodideDir) {
    const harness = fs.readFileSync(path.join(harnessDir, 'code_node_harness.py'), 'utf8');
    const { parents, staged } = stageFiles(req.parents || []);
    lockDown();
    const { loadPyodide } = await import(pathToFileURL(path.join(pyodideDir, 'pyodide.mjs')).href);
    // Pyodide's own output goes to stderr: stdout carries the result alone.
    const toStderr = (line) => process.stderr.write(`${line}\n`);
    const pyodide = await loadPyodide({
        indexURL: pyodideDir.endsWith('/') ? pyodideDir : `${pyodideDir}/`, jsglobals: {},
        stdout: toStderr, stderr: toStderr, messageCallback: toStderr, errorCallback: toStderr,
    });
    for (const [at, bytes] of Object.entries(staged)) {
        pyodide.FS.mkdirTree(path.posix.dirname(at));
        pyodide.FS.writeFile(at, new Uint8Array(bytes));
    }
    pyodide.globals.set('_code_req_json', JSON.stringify({
        harness, source: req.source, exits: req.exits, timeout_s: req.timeout_s, parents,
        user_prompt: req.user_prompt || '', name: req.name, args: req.args, arg_decls: req.arg_decls,
        loop: req.loop, servers: Object.keys(req.servers || {}),
    }));
    for (const name of ['pyodide_js', 'js']) pyodide.unregisterJsModule(name);
    pyodide.runPython(SCRUB);
    pyodide.runPython(DRIVER);
    return JSON.parse(pyodide.globals.get('_code_res_json'));
}

function readStdin() {
    return new Promise((resolve, reject) => {
        const chunks = [];
        process.stdin.on('data', (c) => chunks.push(c));
        process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        process.stdin.on('error', reject);
    });
}

function print(result, code) {
    process.stdout.write(JSON.stringify(result), () => process.exit(code));
}

async function main() {
    if (nodeTooOld(process.versions.node)) {
        print(errorResult(OLD_NODE_ERROR), 1);
        return;
    }
    const harnessDir = process.argv[2];
    const pyodideDir = process.argv[3] || path.resolve(SCRIPT_DIR, '../../frontend/vendor/pyodide/v0.27.7');
    try {
        const req = JSON.parse(await readStdin());
        print(await runNode(req, harnessDir, pyodideDir), 0);
    } catch (e) {
        print(errorResult(`code node runner failed: ${e && e.message ? e.message : e}`), 1);
    }
}

function isMain() {
    if (!process.argv[1]) return false;
    const self = fileURLToPath(import.meta.url);
    try { return fs.realpathSync(process.argv[1]) === self; } catch (_) { return path.resolve(process.argv[1]) === self; }
}

if (isMain()) main();
