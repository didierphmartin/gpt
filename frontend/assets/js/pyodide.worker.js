// Pool worker: one Pyodide instance, one verb (`runSkillScript`). Mirrors the
// per-run steps of pyodide-runner.js's `_runOne`. Handles are transferred from
// the main thread with readwrite already granted (workers cannot show the FSA
// prompt).
// MUST match pyodide-runner.js PYODIDE_VERSION so the worker behaves identically
// to the main-thread runner (event-loop/asyncio semantics differ across versions)
// and reuses the same cached Pyodide assets.
// Served from this app (scripts/vendor-pyodide.sh), never from a CDN.
const PYODIDE_INDEX_URL = new URL('../../vendor/pyodide/v0.27.7/', self.location).href;
try {
  importScripts(`${PYODIDE_INDEX_URL}pyodide.js`);
} catch (e) {
  throw new Error('Pyodide is not installed on this server (run scripts/vendor-pyodide.sh).');
}
// The input_files key check shared with pyodide-runner.js (same folder; ?v= follows index.html's).
importScripts('input-files-paths.js?v=20261107-inputpaths');
// How /outputs syncs with the outputs/ folder, shared with pyodide-runner.js (re-read before each script; a write-back never deletes).
importScripts('outputs-sync.js?v=20261129-outputs-sync');

let pyodide = null;
const mountedSkills = new Map();   // dirName -> mountPath
let outputsMounted = false;
const installedDeps = new Set();   // canonical dep names already installed
// NativeFS mount objects. Persisting writes to the real folders requires
// calling syncfs() on THESE objects (the value mountNativeFS returns) — the
// global pyodide.FS.syncfs does NOT cover a worker's transferred mounts.
// Confirmed by the Task 1 spike.
const flushables = [];

// Mirror of pyodide-runner.js PREBUILT_PACKAGES — the exact split rule for
// loadPackage (prebuilt) vs micropip (everything else). Must stay in sync
// with the runner so deps install identically off the main thread.
const PREBUILT_PACKAGES = new Set([
  'beautifulsoup4',
  'lxml', 'numpy', 'pandas', 'scipy', 'matplotlib',
  'pillow', 'pyyaml', 'regex', 'requests', 'pytz',
  'sqlite3', 'soupsieve', 'markupsafe', 'jinja2',
  'jsonschema',
]);

// Mirror of pyodide-runner.js loadPackagesStrict: a package Pyodide cannot fetch fails the install, named.
async function loadPackagesStrict(py, names) {
  const errors = [];
  await py.loadPackage(names, { messageCallback: () => {}, errorCallback: (m) => errors.push(String(m)) });
  if (errors.length) {
    throw new Error(`Python package(s) ${[].concat(names).join(', ')} could not be loaded: ${errors.join(' ').slice(0, 300)} `
      + "(the app's Pyodide copy lacks them: add them to scripts/vendor-pyodide.sh and the prebuilt lists, then rebuild)");
  }
}

// Progress reporter: logs to the worker console (surfaces in DevTools) AND
// posts a progress event so the main thread can show a per-worker timeline.
// This is the visibility that was missing — without it a slow/stuck worker
// looks like a frozen UI with no clue why.
function report(msg) {
  try { console.log('[pyodide.worker] ' + msg); } catch (_) {}
  try { self.postMessage({ type: 'progress', msg }); } catch (_) {}
}

async function ensureLoaded() {
  if (!pyodide) {
    report('loading Pyodide ' + PYODIDE_INDEX_URL + ' …');
    const t = Date.now();
    pyodide = await loadPyodide({ indexURL: PYODIDE_INDEX_URL });
    report(`Pyodide ready in ${Date.now() - t}ms`);
  }
  return pyodide;
}

// Skill store (Docker app): no folder handle, the main thread sends the skill's
// files; they are written into MEMFS at the mount path, fresh on every run (the
// previous copy is removed first). What the script changes there goes back to
// the main thread as result.skillChanges, which writes it to the store.
function removeTree(dir) {
  let names;
  try { names = pyodide.FS.readdir(dir); } catch (_) { return; }
  for (const n of names) {
    if (n === '.' || n === '..') continue;
    const abs = `${dir}/${n}`;
    if (pyodide.FS.isDir(pyodide.FS.stat(abs).mode)) { removeTree(abs); pyodide.FS.rmdir(abs); }
    else pyodide.FS.unlink(abs);
  }
}

function readTree(root) {
  const out = {};
  const walk = (dir, rel) => {
    let names;
    try { names = pyodide.FS.readdir(dir); } catch (_) { return; }
    for (const n of names) {
      if (n === '.' || n === '..') continue;
      const abs = `${dir}/${n}`;
      const r = rel ? `${rel}/${n}` : n;
      if (pyodide.FS.isDir(pyodide.FS.stat(abs).mode)) walk(abs, r);
      else out[r] = pyodide.FS.readFile(abs);
    }
  };
  walk(root, '');
  return out;
}

// Python's bytecode cache (`__pycache__/`, `*.pyc`): never saved back to the store.
function isPyCache(rel) {
  return rel.split('/').includes('__pycache__') || rel.endsWith('.pyc');
}

// Mirror of pyodide-runner.js changedFiles: files of `after` that are new or differ from `before`,
// minus Python's bytecode cache.
function changedFiles(before, after) {
  const out = {};
  for (const [rel, b] of Object.entries(after)) {
    if (isPyCache(rel)) continue;   // bytecode Python wrote on import: never part of the skill
    const a = before[rel];
    if (!a || a.length !== b.length || a.some((v, i) => v !== b[i])) out[rel] = b;
  }
  return out;
}

// Same message as pyodide-runner.js: a worker never has /skills-root.
const SKILLS_ROOT_UNAVAILABLE = 'This skill wrote to the skills folder, which is not available for it here.';

function exists(p) {
  try { pyodide.FS.stat(p); return true; } catch (_) { return false; }
}

function copySkill(dirName, files) {
  const mountPath = `/skill/${dirName}`;
  pyodide.FS.mkdirTree(mountPath);
  removeTree(mountPath);
  for (const [rel, bytes] of Object.entries(files)) {
    const abs = `${mountPath}/${rel}`;
    ensureParentDir(abs);
    pyodide.FS.writeFile(abs, bytes);
  }
  return mountPath;
}

async function mountSkill(dirName, skillHandle, skillFiles) {
  if (skillFiles) return copySkill(dirName, skillFiles);
  if (mountedSkills.has(dirName)) return mountedSkills.get(dirName);
  const perm = await skillHandle.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted') throw new Error(`skill "${dirName}" not permitted in worker`);
  const mountPath = `/skill/${dirName}`;
  pyodide.FS.mkdirTree(mountPath);
  flushables.push(await pyodide.mountNativeFS(mountPath, skillHandle));
  mountedSkills.set(dirName, mountPath);
  return mountPath;
}

// Mounted once per worker. Other workers and the main thread write outputs/ too, so a later script re-reads it
// from disk first, and the write-back never removes what this worker does not hold (outputs-sync.js).
async function mountOutputs(outputsHandle) {
  if (outputsMounted) {
    await self.OutputsSync.repopulate(pyodide.FS, '/outputs');
    return '/outputs';
  }
  const perm = await outputsHandle.queryPermission({ mode: 'readwrite' });
  if (perm !== 'granted') throw new Error('outputs not permitted in worker');
  self.OutputsSync.install(pyodide.FS, '/outputs');
  pyodide.FS.mkdirTree('/outputs');
  flushables.push(await pyodide.mountNativeFS('/outputs', outputsHandle));
  outputsMounted = true;
  return '/outputs';
}

// Mirror of pyodide-runner.js planBundle: distro files (same file name in this Pyodide's lock, shared
// libraries included) load by name from the local index; other .whl files go through micropip; anything
// else is unknown.
function planBundle(files, lock) {
  const byFile = new Map(Object.values(lock || {}).map(p => [p.file_name, p]));
  const out = { distro: [], wheels: [], unknown: [] };
  for (const f of [...files].sort()) {
    const pkg = byFile.get(f);
    if (pkg) out.distro.push({ file: f, name: pkg.name, installDir: pkg.install_dir });
    else if (f.endsWith('.whl')) out.wheels.push(f);
    else out.unknown.push(f);
  }
  return out;
}

// Mirror of pyodide-runner.js installBundle: offline install of a skill's bundled packages; a distro package
// missing from the local index installs from its bundled bytes (shared libraries before the wheels).
async function installBundle(wheels) {
  const plan = planBundle(Object.keys(wheels), pyodide._api && pyodide._api.lockfile_packages);
  if (plan.unknown.length) {
    throw new Error(`This skill bundles files that are not Python packages for this Pyodide (0.27.7): ${plan.unknown.join(', ')}. Export the skill again.`);
  }
  const fromBytes = [...plan.wheels];
  const archives = [];
  if (plan.distro.length) {
    await loadPackagesStrict(pyodide, plan.distro.map(d => d.name));
    for (const d of plan.distro) {
      if (pyodide.loadedPackages[d.name] !== undefined) continue;
      if (d.file.endsWith('.whl')) fromBytes.push(d.file);
      else archives.push(d);
    }
  }
  for (const d of archives) {
    await pyodide._api.install(wheels[d.file], d.file, pyodide._api.package_loader.get_install_dir(d.installDir),
      'pyodide.loadPackage', 'skill bundle');
  }
  if (fromBytes.length) {
    pyodide.FS.mkdirTree('/tmp/skill-wheels');
    for (const f of fromBytes) pyodide.FS.writeFile(`/tmp/skill-wheels/${f}`, wheels[f]);
    await pyodide.loadPackage('micropip');
    pyodide.globals.set('_runner_wheel_urls', fromBytes.sort().map(f => `emfs:/tmp/skill-wheels/${f}`));
    await pyodide.runPythonAsync(`
import micropip
await micropip.install(list(_runner_wheel_urls), deps=False)
    `);
  }
}

// Mirror of pyodide-runner.js ensureDeps: a skill's bundled packages
// (.wheels/pyodide/, passed as { file: bytes }) install offline (installBundle); otherwise loadPackage for prebuilt names,
// micropip for everything else (pinned wheels, anything not in the prebuilt
// set). Split is by PREBUILT_PACKAGES membership — NOT by `==` presence.
async function ensureDeps(deps, wheels) {
  if (!Array.isArray(deps) || deps.length === 0) return;
  const fresh = deps.filter(d => !installedDeps.has(d));
  if (fresh.length === 0) return;

  const prebuilt = fresh.filter(d => PREBUILT_PACKAGES.has(String(d).toLowerCase()));
  const viaMicropip = fresh.filter(d => !PREBUILT_PACKAGES.has(String(d).toLowerCase()));
  const bundled = Object.keys(wheels || {});

  const tDeps = Date.now();
  report(`installing deps [${fresh.join(', ')}] …`);
  if (bundled.length) {
    await installBundle(wheels);
  } else {
    if (prebuilt.length) {
      await loadPackagesStrict(pyodide, prebuilt.map(d => String(d).toLowerCase()));
    }
    if (viaMicropip.length) {
      await pyodide.loadPackage('micropip');
      pyodide.globals.set('_runner_micropip_deps', viaMicropip);
      await pyodide.runPythonAsync(`
import micropip
for _dep in list(_runner_micropip_deps):
    await micropip.install(_dep)
      `);
    }
  }
  for (const d of fresh) installedDeps.add(d);
  report(`deps ready in ${Date.now() - tDeps}ms`);
}

// Mirror of pyodide-runner.js ensureParentDir: create only the PARENT dirs of
// an absolute path so writeFile doesn't blow up on the leaf.
function ensureParentDir(path) {
  const idx = path.lastIndexOf('/');
  if (idx <= 0) return;
  pyodide.FS.mkdirTree(path.slice(0, idx));
}

// Mirror of pyodide-runner.js writeInput: strings → UTF-8; Uint8Array passes
// through; other typed-array views are re-viewed as Uint8Array; ArrayBuffer is
// wrapped; plain objects are coerced to pretty JSON; everything else is logged
// and skipped. The Claude-quirk recovery branches (self-keyed wrap, single-key
// wrap, string-encoded wrap) are carried over so behavior matches the runner.
function writeInput(absPath, data) {
  ensureParentDir(absPath);
  let bytes;
  if (typeof data === 'string') {
    const lowerPath = absPath.toLowerCase();
    const isJsonPath = lowerPath.endsWith('.json');
    const trimmed = data.trim();
    const looksLikeJsonObj = !isJsonPath
      && trimmed.length > 8
      && trimmed.startsWith('{')
      && trimmed.endsWith('}');
    if (looksLikeJsonObj) {
      let parsed = null;
      try { parsed = JSON.parse(data); } catch (_) {}
      if (!parsed) {
        try {
          parsed = JSON.parse(data.replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
        } catch (_) {}
      }
      if (parsed && typeof parsed === 'object') {
        // Self-keyed wrap: {"<absPath>": "<body>"} — write inner string.
        if (typeof parsed[absPath] === 'string') {
          const innerBytes = new TextEncoder().encode(parsed[absPath]);
          pyodide.FS.writeFile(absPath, innerBytes);
          return;
        }
        const pkeys = Object.keys(parsed);
        if (pkeys.length === 1
          && typeof parsed[pkeys[0]] === 'string'
          && pkeys[0].startsWith('/')) {
          const innerBytes = new TextEncoder().encode(parsed[pkeys[0]]);
          pyodide.FS.writeFile(absPath, innerBytes);
          return;
        }
      }
      // STRUCTURAL UNWRAP — last-resort, ported from pyodide-runner.js so the
      // worker matches chat's main-thread runner. Fires when every JSON.parse
      // strategy failed: typically a `{"<path>": "<HTML>"}` wrap whose HTML
      // body contains backslash sequences that are INVALID JSON escapes (JS
      // regex like `\d`, Windows paths, CSS), so the outer JSON can't parse.
      // Regex-extract the inner body and decode only the VALID JSON escapes,
      // leaving invalid ones (e.g. `\d`) intact for the document. Without this
      // the raw `{"...": "..."}` wrapper was written as the file content —
      // the "broken HTML with literal \n" failure.
      const headMatch = data.match(/^\s*\{\s*"([^"]+)"\s*:\s*"/);
      if (headMatch) {
        const innerKey = headMatch[1];
        const trimmedTail = data.replace(/\s+$/, '');
        if ((innerKey === absPath || innerKey.startsWith('/')) && trimmedTail.endsWith('}')) {
          const withoutBrace = trimmedTail.slice(0, -1).replace(/\s+$/, '');
          if (withoutBrace.endsWith('"')) {
            const innerStart = headMatch[0].length;
            const innerEnd = withoutBrace.length - 1;
            let inner = data.slice(innerStart, innerEnd);
            const escapesBefore = (inner.match(/\\["\\\/bfnrt]/g) || []).length;
            if (escapesBefore > 0) {
              inner = inner
                .replace(/\\\\/g, '\x01')   // protect literal backslashes
                .replace(/\\"/g, '"')
                .replace(/\\\//g, '/')
                .replace(/\\n/g, '\n')
                .replace(/\\r/g, '\r')
                .replace(/\\t/g, '\t')
                .replace(/\\b/g, '\b')
                .replace(/\\f/g, '\f')
                .replace(/\x01/g, '\\');    // restore protected backslashes
            }
            console.log(`[pyodide.worker] writeInput: regex-unwrapped malformed JSON wrap for "${absPath}" (inner key "${innerKey}", ${inner.length} chars, decoded ${escapesBefore} escapes)`);
            pyodide.FS.writeFile(absPath, new TextEncoder().encode(inner));
            return;
          }
        }
      }
    }
    bytes = new TextEncoder().encode(data);
  } else if (data instanceof Uint8Array) {
    bytes = data;
  } else if (ArrayBuffer.isView(data)) {
    bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  } else if (data instanceof ArrayBuffer) {
    bytes = new Uint8Array(data);
  } else if (data !== null && typeof data === 'object') {
    // Self-keyed double-wrap: value is {<absPath>: "<content>"}.
    if (typeof data[absPath] === 'string') {
      bytes = new TextEncoder().encode(data[absPath]);
      pyodide.FS.writeFile(absPath, bytes);
      return;
    }
    const keys = Object.keys(data);
    if (keys.length === 1
      && typeof data[keys[0]] === 'string'
      && keys[0].startsWith('/')) {
      bytes = new TextEncoder().encode(data[keys[0]]);
      pyodide.FS.writeFile(absPath, bytes);
      return;
    }
    // Plain object/array → pretty JSON, dropping over-escaped `\"` first.
    try {
      const dropOverEscape = (v) => {
        if (typeof v === 'string') {
          return v.indexOf('\\"') !== -1 ? v.replace(/\\"/g, '"') : v;
        }
        if (Array.isArray(v)) return v.map(dropOverEscape);
        if (v !== null && typeof v === 'object') {
          const out = {};
          for (const [k, vv] of Object.entries(v)) out[k] = dropOverEscape(vv);
          return out;
        }
        return v;
      };
      const json = JSON.stringify(dropOverEscape(data), null, 2);
      bytes = new TextEncoder().encode(json);
    } catch (e) {
      console.error(`[pyodide.worker] writeInput: object at "${absPath}" failed JSON.stringify (${e?.message || e}); skipping`);
      return;
    }
  } else {
    const t = data === null ? 'null' : data === undefined ? 'undefined' : typeof data;
    console.error(`[pyodide.worker] writeInput: unsupported data type "${t}" for path "${absPath}"; skipping.`);
    return;
  }
  pyodide.FS.writeFile(absPath, bytes);
}

// Mirror of pyodide-runner.js readOutput: decode UTF-8; on invalid UTF-8
// return the raw bytes so binary outputs aren't corrupted; null if missing.
// A script declares the workflow node's output by writing files under /node-output/ (emptied before each run).
// Text for the usual text extensions when it decodes as UTF-8, bytes (Uint8Array) for anything else.
const NODE_OUTPUT_DIR = '/node-output';
const NODE_OUTPUT_TEXT = /\.(json|md|html|htm|txt|csv|xml)$/i;
// Empty a folder of the worker FS (it stays, empty). Used for /node-output and for /scratch/input, where a
// workflow node's upstream files are staged: a reused worker must never hand a node a previous run's files.
function clearTree(pyodide, dir) {
  let names;
  try { names = pyodide.FS.readdir(dir); } catch (_) { return; }
  for (const n of names) {
    if (n === '.' || n === '..') continue;
    const abs = `${dir}/${n}`;
    if (pyodide.FS.isDir(pyodide.FS.stat(abs).mode)) { clearTree(pyodide, abs); pyodide.FS.rmdir(abs); } else pyodide.FS.unlink(abs);
  }
}
function resetNodeOutput(pyodide) {
  clearTree(pyodide, NODE_OUTPUT_DIR);
  try { pyodide.FS.mkdir(NODE_OUTPUT_DIR); } catch (_) {}
}
function collectNodeOutput(pyodide) {
  const out = {};
  const walk = (dir, rel) => {
    let names;
    try { names = pyodide.FS.readdir(dir); } catch (_) { return; }
    for (const n of names) {
      if (n === '.' || n === '..') continue;
      const abs = `${dir}/${n}`;
      const r = rel ? `${rel}/${n}` : n;
      if (pyodide.FS.isDir(pyodide.FS.stat(abs).mode)) { walk(abs, r); continue; }
      const bytes = pyodide.FS.readFile(abs);
      let v = bytes;
      if (NODE_OUTPUT_TEXT.test(n)) {
        try { v = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (_) { v = bytes; }
      }
      out[r] = v;
    }
  };
  walk(NODE_OUTPUT_DIR, '');
  return out;
}

function readOutput(absPath) {
  let bytes;
  try {
    bytes = pyodide.FS.readFile(absPath);
  } catch {
    return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return bytes;
  }
}

// Verbatim copy of pyodide-runner.js RUN_HARNESS: sets sys.argv + cwd, exposes
// the SYNERGYAI_* env vars (so grouped skills self-bucket outputs identically),
// runs the script as __main__, captures stdout/stderr, and translates
// SystemExit / exceptions to an exit code. Reads globals _runner_argv,
// _runner_script, _runner_cwd, _runner_env_{dir_name,group,out_dir}; writes
// _runner_{stdout,stderr,exit}. Keep in sync with the runner.
const RUN_HARNESS = `
import os, sys, runpy, io, traceback

_argv = list(_runner_argv)
_script = str(_runner_script)
_cwd = str(_runner_cwd)

_env_dir_name = str(_runner_env_dir_name)
_env_group    = str(_runner_env_group)
_env_out_dir  = str(_runner_env_out_dir)

_saved_argv = sys.argv
_saved_cwd = os.getcwd()
_saved_stdout = sys.stdout
_saved_stderr = sys.stderr
_saved_dir_name = os.environ.get('SYNERGYAI_SKILL_DIR_NAME')
_saved_group    = os.environ.get('SYNERGYAI_SKILL_GROUP')
_saved_out_dir  = os.environ.get('SYNERGYAI_OUTPUT_DIR')
_stdout_buf = io.StringIO()
_stderr_buf = io.StringIO()
_runner_exit = 0
_script_dir = os.path.dirname(os.path.abspath(_script))
_saved_path = list(sys.path)
_saved_modules = set(sys.modules)

def _restore_env(name, val):
    if val is None:
        os.environ.pop(name, None)
    else:
        os.environ[name] = val

try:
    # Like "python scripts/x.py": the script's folder is first on the path, so it imports the modules next to it.
    sys.path.insert(0, _script_dir)
    sys.argv = [_script] + _argv
    os.chdir(_cwd)
    sys.stdout = _stdout_buf
    sys.stderr = _stderr_buf
    os.environ['SYNERGYAI_SKILL_DIR_NAME'] = _env_dir_name
    os.environ['SYNERGYAI_SKILL_GROUP']    = _env_group
    os.environ['SYNERGYAI_OUTPUT_DIR']     = _env_out_dir
    try:
        runpy.run_path(_script, run_name='__main__')
    except SystemExit as e:
        if isinstance(e.code, int):
            _runner_exit = e.code
        elif e.code is None:
            _runner_exit = 0
        else:
            print(e.code, file=sys.stderr)
            _runner_exit = 1
    except BaseException:
        traceback.print_exc()
        _runner_exit = 1
finally:
    sys.argv = _saved_argv
    # Forget this skill's own modules: another skill may have a module of the same name (core_common, ...).
    sys.path[:] = _saved_path
    for _m in [k for k in sys.modules if k not in _saved_modules]:
        _f = getattr(sys.modules.get(_m), '__file__', None) or ''
        if _f.startswith(_script_dir + '/'):
            del sys.modules[_m]
    os.chdir(_saved_cwd)
    sys.stdout = _saved_stdout
    sys.stderr = _saved_stderr
    _restore_env('SYNERGYAI_SKILL_DIR_NAME', _saved_dir_name)
    _restore_env('SYNERGYAI_SKILL_GROUP',    _saved_group)
    _restore_env('SYNERGYAI_OUTPUT_DIR',     _saved_out_dir)

_runner_stdout = _stdout_buf.getvalue()
_runner_stderr = _stderr_buf.getvalue()
`;

// payload: { dirName, script, argv, inputFiles, readOutputs, dependencies,
//            persist } — the object produced by chat.js _buildSkillScriptRequest
// and consumed by pyodide-runner.js _runOne — plus three transport extras the
// main thread adds: { skillHandle | skillFiles, wheels, outputsHandle, prefetched, skillsRoot? }.
// `prefetched` is an optional array of { path, contents } the main thread
// fetched via the backend proxy (workers do not call the URL proxy — keep
// network on the main thread for one consistent fetch path).
// (`preInputFiles` from the main-thread call site is intentionally ignored.)
async function runSkillScript(payload) {
  const t0 = Date.now();
  await ensureLoaded();

  // Skills fetch through the same-origin backend proxy and read its auth token
  // via `from js import window` -> window.authManager.token. A worker has no
  // `window`, so expose a minimal shim with the token the main thread passed in.
  // Without it the proxy POST is unauthenticated (401) and fetches return HTTP 0
  // ("site unreachable") even though the site is fine.
  globalThis.window = globalThis.window || globalThis;
  globalThis.window.authManager = { token: payload.authToken || null };

  const mount = await mountSkill(payload.dirName, payload.skillHandle, payload.skillFiles);
  await mountOutputs(payload.outputsHandle);
  // payload.skillsRoot ({ '<path>/<rel>': bytes }): the skill and the skills it requires, read-only here.
  if (payload.skillsRoot) {
    pyodide.FS.mkdirTree('/skills-root');
    removeTree('/skills-root');
    for (const [rel, bytes] of Object.entries(payload.skillsRoot)) {
      ensureParentDir(`/skills-root/${rel}`);
      pyodide.FS.writeFile(`/skills-root/${rel}`, bytes);
    }
  }

  // Materialize any prefetched URL content into /tmp (mirrors main-thread prefetch).
  for (const f of (payload.prefetched || [])) {
    pyodide.FS.mkdirTree('/tmp');
    pyodide.FS.writeFile(f.path, f.contents);
  }

  // Install deps (loadPackage for prebuilt; micropip for the rest).
  await ensureDeps(payload.dependencies, payload.wheels);

  // Resolve a caller-supplied path: absolute paths (starting with `/`) pass
  // through verbatim; relative paths resolve against the skill mount (the cwd
  // of the running script). Mirrors _runOne's `resolveAbs`.
  const resolveAbs = (p) => p.startsWith('/') ? p : `${mount}/${p}`;

  // Write inputFiles into the FS BEFORE running. Tolerate the JSON-encoded-
  // string form the way _runOne does before iterating entries.
  let inputFilesObj = payload.inputFiles;
  if (typeof inputFilesObj === 'string') {
    try {
      inputFilesObj = JSON.parse(inputFilesObj);
    } catch (e) {
      console.error('[pyodide.worker] input_files is a string but not valid JSON; skipping all input file writes:', e?.message || e);
      inputFilesObj = null;
    }
  }
  // Same refusal as _runOne: nothing is written for a key that is not an absolute path outside the skill folder.
  const refused = self.InputFilesPaths.refusal(inputFilesObj, mount);
  if (refused) {
    report(refused);
    return { stdout: '', stderr: refused, exitCode: 2, outputs: {}, durationMs: Date.now() - t0 };
  }
  clearTree(pyodide, '/scratch/input');
  if (inputFilesObj && typeof inputFilesObj === 'object') {
    for (const [rel, data] of Object.entries(inputFilesObj)) {
      try {
        writeInput(resolveAbs(rel), data);
      } catch (e) {
        console.error(`[pyodide.worker] writeInput threw for ${rel}:`, e?.message || e, 'data type:', typeof data);
      }
    }
    // Post-write verification: stat each staged path so we KNOW whether it
    // exists in the FS at the moment the script is about to run. This is the
    // definitive answer to "did input_files actually land in /scratch?" —
    // surfaced via report() so it shows in the main thread's [wf-pool] logs.
    for (const rel of Object.keys(inputFilesObj)) {
      const abs = resolveAbs(rel);
      try {
        const st = pyodide.FS.stat(abs);
        report(`staged ${abs}: ok (${st.size}B)`);
      } catch (e) {
        report(`staged ${abs}: MISSING (${e?.message || e})`);
      }
    }
  }

  // Output bucketing, mirroring _runOne (pyodide-runner.js:1010-1023): a
  // grouped skill (dirName like "GEO/geo-crawlers") buckets its outputs into
  // /outputs/<group>; pre-create that dir so scripts can write into it.
  const envGroup = (typeof payload.dirName === 'string' && payload.dirName.includes('/'))
    ? payload.dirName.split('/')[0]
    : '';
  const envOutDir = (envGroup && /^[A-Za-z0-9._-]+$/.test(envGroup))
    ? `/outputs/${envGroup}`
    : '/outputs';
  if (envGroup) { try { pyodide.FS.mkdir(envOutDir); } catch (_) {} }

  // Globals consumed by RUN_HARNESS. Script path resolves exactly as _runOne:
  // `${mount}/${script}` (= `/skill/<dirName>/<script>`), cwd = skill mount,
  // argv as a real Python list, plus the SYNERGYAI_* env values.
  pyodide.globals.set('_runner_argv', pyodide.toPy(payload.argv || []));
  pyodide.globals.set('_runner_script', `${mount}/${payload.script}`);
  pyodide.globals.set('_runner_cwd', mount);
  pyodide.globals.set('_runner_env_dir_name', payload.dirName || '');
  pyodide.globals.set('_runner_env_group', envGroup);
  pyodide.globals.set('_runner_env_out_dir', envOutDir);

  resetNodeOutput(pyodide);
  report(`running ${payload.dirName}/${payload.script} [${(payload.argv || []).join(' ')}] …`);
  const tRun = Date.now();
  await pyodide.runPythonAsync(RUN_HARNESS);
  const exit = pyodide.globals.get('_runner_exit') ?? 0;
  report(`script finished in ${Date.now() - tRun}ms (exit ${exit})`);

  // Persist every NativeFS mount (incl. /outputs) back to the real folders on
  // disk by calling syncfs() on each mount object. Without this the script's
  // writes live only in the worker's in-memory FS and never reach the user's
  // disk (proven by the Task 1 spike — the global FS.syncfs does not suffice).
  if (payload.persist !== false) {
    for (const fs of flushables) await fs.syncfs();
  }

  const stdout = pyodide.globals.get('_runner_stdout') ?? '';
  const stderr = pyodide.globals.get('_runner_stderr') ?? '';

  const outputs = {};
  for (const rel of (payload.readOutputs || [])) {
    let val = readOutput(resolveAbs(rel));
    // Grouped skills bucket their writes into /outputs/<group>/ (via
    // SYNERGYAI_OUTPUT_DIR), but the model's read_outputs frequently points at
    // /outputs/<file> WITHOUT the group. When the plain path is missing, retry
    // inside the group bucket and return it under the key the model asked for —
    // otherwise the model sees its output as "missing", assumes the run failed,
    // and re-runs the whole skill in a loop (the exact failure we diagnosed).
    if (val == null && envGroup && rel.startsWith('/outputs/')
        && !rel.startsWith(`/outputs/${envGroup}/`)) {
      const bucketed = rel.replace('/outputs/', `/outputs/${envGroup}/`);
      const alt = readOutput(bucketed);
      if (alt != null) {
        report(`output ${rel} found in group bucket → ${bucketed}`);
        val = alt;
      }
    }
    outputs[rel] = val;
  }

  // Platform safety net: surface the files the script ACTUALLY wrote, even when
  // the model set NO read_outputs (or guessed the wrong filename). Skill scripts
  // announce writes to stdout/stderr as `wrote <path>` (e.g. `[geo-content] … —
  // wrote /outputs/GEO/GEO-CONTENT-EXTRACT.md`). Read those back so the model
  // always has concrete proof its deliverable exists on disk and never re-runs a
  // skill that already succeeded. Additive — never overwrites a model-requested
  // key, and capped so a chatty script can't blow up the result.
  const writtenRe = /\bwrote\s+(\/[^\s'"]+\.[A-Za-z0-9]+)/g;
  let wroteCount = 0;
  for (const src of [stderr, stdout]) {
    let m;
    while ((m = writtenRe.exec(src)) !== null && wroteCount < 12) {
      const p = m[1];
      if (!(p in outputs)) {
        const v = readOutput(p);
        if (v != null) { outputs[p] = v; wroteCount++; report(`auto-surfaced written output ${p}`); }
      }
    }
  }

  let exitCode = pyodide.globals.get('_runner_exit') ?? 0;
  let stderrOut = pyodide.globals.get('_runner_stderr') ?? '';
  // Writes under /skills-root would be lost here: fail the run instead (a given read-only copy: only when changed).
  const rootChanged = payload.skillsRoot ? Object.keys(changedFiles(payload.skillsRoot, readTree('/skills-root'))).length > 0 : exists('/skills-root');
  if (payload.skillsRoot && !rootChanged) {
    removeTree('/skills-root');
    try { pyodide.FS.rmdir('/skills-root'); } catch (_) {}
  }
  if (rootChanged) {
    removeTree('/skills-root');
    try { pyodide.FS.rmdir('/skills-root'); } catch (_) {}
    exitCode = 1;
    stderrOut = (stderrOut ? stderrOut + '\n' : '') + SKILLS_ROOT_UNAVAILABLE;
  }
  return {
    stdout: pyodide.globals.get('_runner_stdout') ?? '',
    stderr: stderrOut,
    exitCode,
    outputs,
    nodeOutput: collectNodeOutput(pyodide),
    // Store mode: what the script changed in its skill folder, for the main thread to save.
    ...(payload.skillFiles ? { skillChanges: changedFiles(payload.skillFiles, readTree(mount)) } : {}),
    durationMs: Date.now() - t0,
  };
}

// Code nodes (workflow editor): run the shared harness on one node. call_tool is a blocking
// XHR to the backend (allowed in a worker), so the user's run() stays plain synchronous Python.
const CODE_DRIVER = `
import json, sys, types
_req = json.loads(_code_req_json)
_h = types.ModuleType("code_node_harness")
exec(_req["harness"], _h.__dict__)
sys.modules["code_node_harness"] = _h
from js import XMLHttpRequest

def _transport(server, tool, args):
    xhr = XMLHttpRequest.new()
    xhr.open("POST", _req["api_base"] + "/workflows/code-node/tool-call", False)
    xhr.setRequestHeader("Content-Type", "application/json")
    if _req.get("token"):
        xhr.setRequestHeader("Authorization", "Bearer " + _req["token"])
    _call = {"server": server, "tool": tool, "args": args}
    if _req.get("workflow_id"):
        _call["workflow_id"] = _req["workflow_id"]   # a robot workflow's call runs as the robot
    xhr.send(json.dumps(_call))
    try:
        body = json.loads(xhr.responseText or "{}")
    except ValueError:
        body = {}
    if xhr.status != 200 or not body.get("ok"):
        raise _h.ToolError(body.get("error") or f"HTTP {xhr.status}")
    return body["result"]

_res = _h.execute(_req["code"], _h.decode_input(_req["parents"], _req["user_prompt"]),
                  _req["exits"], _req["servers"], _transport, _req["timeout_s"], threaded=False,
                  node_name=_req.get("name") or "", args=_req.get("args"),
                  arg_decls=_req.get("arg_decls"), meta=_h.received_meta(_req["parents"]), loop=_req.get("loop"))
_code_res_json = json.dumps(_res, ensure_ascii=False)
`;

async function runCodeNode(payload) {
  await ensureLoaded();
  const { inputFiles, ...req } = payload;
  // The files of the node's senders, staged where the node's code reads them (as runSkillScript does).
  clearTree(pyodide, '/scratch/input');
  for (const [path, data] of Object.entries(inputFiles || {})) writeInput(path, data);
  pyodide.globals.set('_code_req_json', JSON.stringify(req));
  await pyodide.runPythonAsync(CODE_DRIVER);
  return JSON.parse(pyodide.globals.get('_code_res_json'));
}

// Code nodes: the harness's own static check (syntax, imports, run defined) without running anything.
const CHECK_DRIVER = `
import json, types
_req = json.loads(_code_req_json)
_h = types.ModuleType("code_node_harness")
exec(_req["harness"], _h.__dict__)
try:
    _h.check_code(_req["code"])
    _code_check_msg = ""
except _h.CodeNodeError as e:
    _code_check_msg = str(e)
`;

async function checkCodeNode(payload) {
  await ensureLoaded();
  pyodide.globals.set('_code_req_json', JSON.stringify(payload));
  await pyodide.runPythonAsync(CHECK_DRIVER);
  return { error: pyodide.globals.get('_code_check_msg') || null };
}

self.onmessage = async (e) => {
  const { id, verb, payload } = e.data || {};
  try {
    let result;
    if (verb === 'runSkillScript') result = await runSkillScript(payload);
    else if (verb === 'runCode') result = await runCodeNode(payload);
    else if (verb === 'checkCode') result = await checkCodeNode(payload);
    else throw new Error(`unknown verb: ${verb}`);
    self.postMessage({ id, ok: true, result });
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
};
