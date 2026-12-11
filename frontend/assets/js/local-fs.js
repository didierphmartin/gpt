/**
 * Local FS bootstrap service.
 *
 * Bridges the user's configured "storage folder" name (e.g. synergyAi, kept
 * server-side in users.storage_folder) with a real File System Access API
 * directory handle. The handle is what lets the browser read/write the
 * actual folder on disk; the name is just metadata.
 *
 * The handle persists across sessions via IndexedDB. Chromium silently
 * re-grants permission on subsequent visits if it was granted before, so
 * after the first picker the user typically never sees it again.
 *
 * Usage:
 *   const fs = window.localFs;
 *   const handle = await fs.getRootHandle();      // null if not granted yet
 *   if (!handle) {
 *       // surface a button → fs.requestRootAccess('synergyAi')
 *   }
 */
(function () {
    'use strict';

    // Match the existing install-wizard storage exactly so the handle it
    // saves is the one we read here. Defined in pwa-install-prompt.js;
    // duplicating the constants is intentional (no shared module to import
    // from in this build).
    const DB_NAME = 'universalfs';
    const STORE_NAME = 'handles';
    const KEY = 'ufs-root-handle';
    const DB_VERSION = 1;

    // Where deployRunner fetches the runner's source from, derived from THIS
    // script's own URL rather than written as a relative path.
    //
    // It used to be the bare string 'langchain_runner', which a browser
    // resolves against the PAGE, not against this file. The wizard runs on
    // /gpt/frontend/index.html, so that asked for
    // /gpt/frontend/langchain_runner/install-manifest.json -- a 404 in every
    // environment, reported to the user as "Could not install the Python
    // runner here" with no hint that the path was wrong. This file is always
    // at <app root>/frontend/assets/js/local-fs.js, so three levels up is the
    // app root wherever the app is mounted.
    const RUNNER_SOURCE_URL = (function () {
        try {
            const self = document.currentScript && document.currentScript.src;
            if (self) return new URL('../../../langchain_runner', self).href;
        } catch (e) { /* fall through */ }
        return 'langchain_runner';
    })();

    /**
     * Open (or create) the local IndexedDB used to persist the directory
     * handle. FileSystemDirectoryHandle is structured-clonable so we can
     * store it as-is.
     */
    function openDb() {
        return new Promise((resolve, reject) => {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                req.result.createObjectStore(STORE_NAME);
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    function idbGet(key) {
        return openDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(key);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        }));
    }

    function idbSet(key, value) {
        return openDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(value, key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        }));
    }

    function idbDelete(key) {
        return openDb().then(db => new Promise((resolve, reject) => {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(key);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        }));
    }

    /**
     * Returns true when the browser supports FSA. False on Safari / Firefox
     * (the user's already accepted Chromium-only constraint).
     */
    function isSupported() {
        return typeof window.showDirectoryPicker === 'function';
    }

    /**
     * Returns the cached handle if permission is currently granted; otherwise
     * null. Never prompts. Silent on every page load when previously granted
     * (Chromium retains the grant per origin until cleared).
     */
    async function getRootHandle() {
        if (!isSupported()) return null;
        let handle;
        try {
            handle = await idbGet(KEY);
        } catch {
            return null;
        }
        if (!handle) return null;
        const status = await handle.queryPermission({ mode: 'readwrite' });
        if (status === 'granted') return handle;
        return null;
    }

    /**
     * Same as getRootHandle but returns one of three states so callers can
     * render an accurate UI ("not picked", "needs re-grant after revoke",
     * "ready").
     */
    async function getStatus() {
        if (!isSupported()) return { state: 'unsupported' };
        let handle;
        try {
            handle = await idbGet(KEY);
        } catch {
            return { state: 'unsupported' };
        }
        if (!handle) return { state: 'not_picked' };
        const status = await handle.queryPermission({ mode: 'readwrite' });
        if (status === 'granted') return { state: 'granted', handle, name: handle.name };
        if (status === 'prompt')  return { state: 'prompt',  handle, name: handle.name };
        return { state: 'denied', handle, name: handle.name };
    }

    /**
     * Trigger the directory picker and persist the handle. Must be invoked
     * from a user gesture (button click). When `expectedName` is provided
     * we verify that the chosen directory matches the configured storage
     * folder name; mismatch is surfaced via the returned `warning` field
     * but doesn't block — the user may have moved the folder.
     */
    async function requestRootAccess(expectedName = '') {
        if (!isSupported()) {
            return { ok: false, error: 'File System Access API not supported in this browser. Use Chrome, Edge, or Brave.' };
        }
        let handle;
        try {
            handle = await window.showDirectoryPicker({ mode: 'readwrite' });
        } catch (e) {
            // The user cancelling is a normal flow, not an error.
            if (e?.name === 'AbortError') return { ok: false, cancelled: true };
            return { ok: false, error: e?.message || String(e) };
        }
        // Always re-confirm permission — readwrite by default in Chromium
        // when triggered via the picker, but be defensive.
        const status = await handle.queryPermission({ mode: 'readwrite' });
        if (status !== 'granted') {
            const reqStatus = await handle.requestPermission({ mode: 'readwrite' });
            if (reqStatus !== 'granted') {
                return { ok: false, error: 'Permission denied.' };
            }
        }

        let warning = null;
        if (expectedName && handle.name !== expectedName) {
            warning = `Picked folder is "${handle.name}" but your configured root is "${expectedName}". This is fine if you renamed or moved it; otherwise pick the correct folder.`;
        }

        try {
            await idbSet(KEY, handle);
        } catch (e) {
            return { ok: false, error: 'Could not persist handle: ' + (e?.message || e) };
        }
        return { ok: true, handle, name: handle.name, warning };
    }

    /**
     * Ask again for access to the folder picked earlier. Chromium keeps the
     * handle but drops the grant (state 'prompt', e.g. after a browser
     * restart); only a user gesture can restore it, so call this from a click.
     */
    async function regrantAccess() {
        if (!isSupported()) return { ok: false };
        let handle;
        try {
            handle = await idbGet(KEY);
        } catch {
            return { ok: false };
        }
        if (!handle) return { ok: false };
        try {
            const status = await handle.requestPermission({ mode: 'readwrite' });
            return { ok: status === 'granted', name: handle.name };
        } catch (e) {
            return { ok: false, error: e?.message || String(e) };
        }
    }

    /**
     * Drop the stored handle so the next call to getRootHandle returns null.
     * Useful for "switch folder" or testing flows.
     */
    async function revoke() {
        try {
            await idbDelete(KEY);
        } catch (e) {
            console.warn('[local-fs] revoke failed:', e);
        }
    }

    /**
     * Resolve a slash-separated path under the root, returning the leaf
     * directory or file handle. Returns null if any segment is missing.
     * Convenience wrapper used by Skills / Workflows / Artifacts later.
     */
    async function resolvePath(path, { create = false, kind = 'directory' } = {}) {
        const root = await getRootHandle();
        if (!root) return null;
        const parts = path.split('/').filter(Boolean);
        let cur = root;
        for (let i = 0; i < parts.length; i++) {
            const isLast = i === parts.length - 1;
            const segKind = isLast ? kind : 'directory';
            try {
                if (segKind === 'file') {
                    cur = await cur.getFileHandle(parts[i], { create });
                } else {
                    cur = await cur.getDirectoryHandle(parts[i], { create });
                }
            } catch (e) {
                return null;
            }
        }
        return cur;
    }

    /**
     * Ensure the standard subdirectories exist under the root the user
     * picked: `skills/` (folder-backed skills) and `outputs/` (where
     * skill-generated documents are written by Pyodide). Idempotent —
     * safe to call on every app start so existing users get `outputs/`
     * lazily without a re-install.
     *
     * Returns an object with the resolved handles, or `null` when the
     * root isn't available (no permission, no FSA, picker not done yet).
     */
    async function ensureStandardSubdirs(rootHandleOpt = null) {
        const root = rootHandleOpt || await getRootHandle();
        if (!root) return null;
        try {
            const skillsHandle  = await root.getDirectoryHandle('skills',  { create: true });
            const outputsHandle = await root.getDirectoryHandle('outputs', { create: true });
            // `python/` is not optional decoration: the workflow editor writes
            // every compiled package to python/scripts/<pkg>/ under THIS root,
            // while the local runner reads them by real filesystem path from
            // its own install dir. The two only address the same place when the
            // install lives here — so the folder is created with the others.
            const pythonHandle  = await root.getDirectoryHandle('python',  { create: true });
            return { root, skills: skillsHandle, outputs: outputsHandle, python: pythonHandle };
        } catch (e) {
            console.warn('[local-fs] ensureStandardSubdirs failed:', e);
            return null;
        }
    }

    /**
     * Install the local Python runner into <granted root>/python/.
     *
     * Why the browser does this at all: a page cannot learn the granted
     * folder's absolute path, so it cannot tell setup.py where to install, and
     * the user would have to get the two to agree by hand. Writing the files
     * through the handle sidesteps that entirely — the folder the editor writes
     * packages into IS the folder the runner is installed in, by construction.
     *
     * What is left for a terminal: the virtualenv and pip install, which need a
     * process. That command is printed by the Setup modal.
     *
     * Idempotent, and safe to re-run to pick up a newer runner: each file is
     * overwritten, nothing else in the folder is touched. `.env` is never
     * written here — it holds provider keys and is synced separately.
     *
     * @returns {Promise<{written: string[], skipped: string[], error: string|null}>}
     */
    /**
     * The id in <granted folder>/python/.synergyai-folder-id, created on first
     * use. The terminal commands check it (runnerShell.guarded), so they only
     * run in the folder the browser can see. @returns {Promise<string|null>}
     */
    async function ensureFolderId(rootHandleOpt = null) {
        const root = rootHandleOpt || await getRootHandle();
        if (!root) return null;
        try {
            const py = await root.getDirectoryHandle('python', { create: true });
            const fh = await py.getFileHandle('.synergyai-folder-id', { create: true });
            const existing = (await (await fh.getFile()).text()).trim();
            if (/^[a-z0-9]{8,}$/.test(existing)) return existing;
            const id = Array.from(crypto.getRandomValues(new Uint8Array(8)), b => b.toString(16).padStart(2, '0')).join('');
            const w = await fh.createWritable();
            await w.write(id + '\n');
            await w.close();
            return id;
        } catch (e) {
            console.warn('[local-fs] ensureFolderId failed:', e);
            return null;
        }
    }

    async function deployRunner(rootHandleOpt = null, baseUrl = null) {
        const root = rootHandleOpt || await getRootHandle();
        if (!root) return { written: [], skipped: [], error: 'no folder granted' };
        const base = baseUrl || (window.APP_RUNNER_SOURCE_URL || RUNNER_SOURCE_URL);
        const out = { written: [], skipped: [], error: null };
        try {
            const manRes = await fetch(`${base}/install-manifest.json`, { cache: 'no-store' });
            if (!manRes.ok) throw new Error(`manifest HTTP ${manRes.status}`);
            const man = await manRes.json();
            const files = Array.isArray(man.runtime_files) ? man.runtime_files : [];
            const subdirs = Array.isArray(man.subdirs) ? man.subdirs : [];
            if (!files.length) throw new Error('manifest lists no runtime files');

            const pyDir = await root.getDirectoryHandle('python', { create: true });
            for (const d of subdirs) {
                await pyDir.getDirectoryHandle(String(d), { create: true });
            }
            for (const name of files) {
                // One failed file must not abort the install: a partial runner
                // with a named gap is easier to finish than an opaque failure.
                try {
                    const res = await fetch(`${base}/${name}`, { cache: 'no-store' });
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    const text = await res.text();
                    const fh = await pyDir.getFileHandle(String(name), { create: true });
                    const w = await fh.createWritable();
                    await w.write(text);
                    await w.close();
                    out.written.push(String(name));
                } catch (e) {
                    console.warn(`[local-fs] deployRunner could not write ${name}:`, e);
                    out.skipped.push(String(name));
                }
            }
        } catch (e) {
            out.error = e?.message || String(e);
            console.warn('[local-fs] deployRunner failed:', e);
        }
        return out;
    }

    /**
     * Terminal commands for the runner folder, in the user's own shell.
     *
     * The browser and the terminal are on the same machine, so the browser's
     * platform says which shell the user will paste into: PowerShell on
     * Windows, a POSIX shell everywhere else. The POSIX forms were printed on
     * Windows too and failed there at once — `$(find ~ …)` is not PowerShell,
     * a Windows venv has no bin/ (it is Scripts\), and `python3` usually opens
     * the Microsoft Store; `py` is the launcher the python.org installer adds.
     *
     * The File System Access API withholds the folder's absolute path, so the
     * setup wizard asks the user for it (checkPath / savePath) and `cd` goes
     * straight there. Without a saved path -- installs from before the wizard
     * asked -- `cd` falls back to finding the folder by name: first match, 6
     * levels below home, skipping dot-folders (POSIX) or Hidden ones such as
     * AppData (Windows). That search misses another drive or a folder outside
     * home, which is why the wizard asks.
     * PowerShell 5.1, the one Windows ships, has no `&&`, hence `if ($?)`.
     */
    const runnerShell = (function () {
        const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
        const windows = /^win/i.test(platform);
        const os = windows ? 'windows' : /^mac/i.test(platform) ? 'mac' : 'other';
        const PATH_KEY = 'synergyai.runnerFolderPath';
        const READY_MARKER = '.synergyai-ready';
        // The Pythons the runner's venv accepts (see venvSetup): a check that exits 0 on one of them.
        const PY_CHECK = 'import sys; sys.exit(0 if (3, 12) <= sys.version_info[:2] < (3, 14) else 1)';
        const PY_MISSING = 'SynergyAI needs Python 3.12 or 3.13, and none was found. Install one from '
            + 'https://www.python.org/downloads/ (on Windows, tick "Add python.exe to PATH"), then run this same command again.';
        const FOLDER_ID_FILE = '.synergyai-folder-id';
        // Windows and macOS folder names are case-insensitive; Linux's are not.
        const endsIn = (p, name) => {
            const last = p.split(/[\\/]/).pop();
            return os === 'other' ? last === name : last.toLowerCase() === name.toLowerCase();
        };
        const savedPath = (name) => {
            let p = null;
            try { p = localStorage.getItem(PATH_KEY); } catch (e) { /* storage blocked */ }
            // A path for a folder other than the one now granted is stale.
            return p && endsIn(p, name || 'synergyAI') ? p : null;
        };
        const sq = windows
            ? (s) => "'" + String(s).replace(/'/g, "''") + "'"
            : (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
        // `up` is how many folders below python/ the command runs from.
        const venvBin = (tool, up = 0) => windows
            ? (up ? '..\\'.repeat(up) : '.\\') + '.venv\\Scripts\\' + tool + '.exe'
            : (up ? '../'.repeat(up) : './') + '.venv/bin/' + tool;
        return {
            windows,
            os,
            savedPath,
            /**
             * Tidy a typed or pasted path and check it. Explorer's "Copy as
             * path" wraps it in double quotes; a trailing separator is dropped.
             * @returns {{path: string}|{error: 'absolute'|'name'}}
             */
            checkPath(input, name) {
                const p = String(input || '').trim().replace(/^(["'])(.*)\1$/, '$2').trim().replace(/[\\/]+$/, '');
                const absolute = windows ? /^([A-Za-z]:\\|\\\\)/.test(p) : p.startsWith('/');
                if (!absolute) return { error: 'absolute' };
                if (!endsIn(p, name || 'synergyAI')) return { error: 'name' };
                return { path: p };
            },
            savePath(path) {
                try { localStorage.setItem(PATH_KEY, path); } catch (e) { /* storage blocked */ }
            },
            /** A `cd` into <folder named `name`>/python[/subpath]. */
            cd(name, subpath = '') {
                const folder = name || 'synergyAI';
                const known = savedPath(folder);
                if (known) {
                    const sep = windows ? '\\' : '/';
                    const dir = known + sep + 'python' + (subpath ? sep + subpath.replace(/[\\/]/g, sep) : '');
                    return (windows ? 'Set-Location -LiteralPath ' : 'cd ') + sq(dir);
                }
                if (windows) {
                    const tail = subpath ? '\\' + subpath.replace(/\//g, '\\') : '';
                    return 'Set-Location "$((Get-ChildItem $HOME -Directory -Recurse -Depth 5 -Filter ' + sq(folder) +
                           ' -ErrorAction SilentlyContinue | Select-Object -First 1).FullName)\\python' + tail + '"';
                }
                return 'cd "$(find ~ -maxdepth 6 -type d -name ' + sq(folder) +
                       " -not -path '*/.*' -print -quit)/python" + (subpath ? '/' + subpath : '') + '"';
            },
            /** The venv's python with `args`, run from `up` folders below python/. */
            python(args, up = 0) { return venvBin('python', up) + ' ' + args; },
            /** pip in the venv (via python -m pip on Windows: pip.exe cannot upgrade itself). */
            pip(args) { return windows ? venvBin('python') + ' -m pip ' + args : venvBin('pip') + ' ' + args; },
            /** Run each command only if the previous one succeeded. */
            then(...cmds) {
                if (!windows) return cmds.join(' && ');
                return cmds.reduceRight((rest, c) => c + '; if ($?) { ' + rest + ' }');
            },
            /**
             * The one-time venv build, run from python/. Its last step writes
             * .venv/<READY_MARKER>, only once pip has succeeded: .venv itself
             * appears in the first second, long before the packages are in,
             * so the marker is what tells the wizard the install is done.
             *
             * It needs Python 3.12 or 3.13 (PY_CHECK): the runner's own
             * requirements need 3.10 or later (google-adk, agent-framework,
             * a2a-sdk), and NOOA, added to the same venv on its first Run,
             * exists only for 3.12 and 3.13. A bare `python3` was macOS's 3.9
             * on a fresh Mac: pip failed deep in the install and the wizard
             * waited for a marker that never came. So the command keeps a
             * .venv already on a suitable Python, else looks for one
             * (python3.13, python3.12, python3; `py -3.13`, `py -3.12` on
             * Windows) and builds .venv with it (--clear replaces a venv an
             * earlier attempt left on another Python), and when none is found
             * says so, with where to get one.
             */
            venvSetup() {
                const install = this.then(this.pip('install -r requirements.txt'),
                    windows ? 'New-Item -ItemType File -Force .venv\\' + READY_MARKER + ' | Out-Null'
                            : 'touch .venv/' + READY_MARKER);
                const ok = sq(PY_CHECK);
                const missing = sq(PY_MISSING);
                if (windows) {
                    return '$synOk = ' + ok + '; $synReuse = $false; '
                        + 'if (Test-Path .venv\\Scripts\\python.exe) { .\\.venv\\Scripts\\python.exe -c $synOk 2>$null; $synReuse = ($LASTEXITCODE -eq 0) }; '
                        + 'if ($synReuse) { ' + install + ' } else { $synPy = \'\'; '
                        + "foreach ($v in '3.13', '3.12') { py \"-$v\" -c $synOk 2>$null; if ($LASTEXITCODE -eq 0) { $synPy = $v; break } }; "
                        + 'if (-not $synPy) { Write-Host ' + missing + ' -ForegroundColor Red } '
                        + 'else { ' + this.then('py "-$synPy" -m venv --clear .venv', install) + ' } }';
                }
                return 'SYN_OK=' + ok + '; '
                    + 'if [ -x .venv/bin/python ] && .venv/bin/python -c "$SYN_OK" 2>/dev/null; then ' + install + '; '
                    + 'else SYN_PY=; for p in python3.13 python3.12 python3; do '
                    + 'if command -v "$p" >/dev/null 2>&1 && "$p" -c "$SYN_OK" 2>/dev/null; then SYN_PY=$p; break; fi; done; '
                    + 'if [ -z "$SYN_PY" ]; then echo ' + missing + '; '
                    + 'else ' + this.then('"$SYN_PY" -m venv --clear .venv', install) + '; fi; fi';
            },
            /**
             * Run `cmd` only in the folder the browser can see: the one holding
             * python/.synergyai-folder-id with `id` (see ensureFolderId). The
             * typed path and the granted folder are linked by name only, so a
             * same-named folder elsewhere would otherwise get the venv while
             * the browser keeps looking in the other one. No id: `cmd` as is.
             */
            guarded(id, cmd) {
                if (!id) return cmd;
                const msg = 'Wrong folder: this is not the folder SynergyAI has access to, so nothing was installed. '
                          + 'Check the path you typed in the wizard (Change path), or pick this folder again in Settings > Storage.';
                return windows
                    ? "if ((Get-Content " + FOLDER_ID_FILE + " -ErrorAction SilentlyContinue) -eq " + sq(id) + ") { " + cmd + " } else { Write-Host " + sq(msg) + " -ForegroundColor Red }"
                    : "if grep -qx " + sq(id) + " " + FOLDER_ID_FILE + " 2>/dev/null; then " + cmd + "; else echo " + sq(msg) + "; fi";
            },
            /** Path of the marker under the granted folder, for resolvePath. */
            readyMarkerPath: 'python/.venv/' + READY_MARKER,
        };
    })();

    window.localFs = {
        runnerShell,
        isSupported,
        getRootHandle,
        getStatus,
        requestRootAccess,
        regrantAccess,
        revoke,
        resolvePath,
        ensureStandardSubdirs,
        deployRunner,
        ensureFolderId,
    };
})();
