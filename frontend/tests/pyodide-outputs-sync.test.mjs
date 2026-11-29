// outputs/ sync (assets/js/outputs-sync.js) against the vendored Pyodide's real nativefs (mountNativeFS + syncfs),
// with an in-memory fake of the File System Access handles it calls. Two Pyodide instances stand for two pool
// workers (or a worker and the main thread) sharing one outputs/ folder on disk. Skipped when Pyodide is not vendored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const VENDOR = fileURLToPath(new URL('../vendor/pyodide/v0.27.7/', import.meta.url));
const skip = !existsSync(VENDOR + 'pyodide.mjs') && 'Pyodide 0.27.7 is not vendored';
const OutputsSync = createRequire(import.meta.url)('../assets/js/outputs-sync.js');

// ---- in-memory File System Access fake: exactly what the vendored nativefs calls ----
let clock = Date.parse('2026-11-29T10:00:00Z');
const tick = () => (clock += 1000);

class FileSystemFileHandle {
  constructor(name) { this.kind = 'file'; this.name = name; this.bytes = new Uint8Array(); this.lastModified = tick(); }
  async getFile() {
    const { bytes, lastModified } = this;
    return { lastModified, arrayBuffer: async () => bytes.slice().buffer };
  }
  async createWritable() {
    const parts = [];
    return {
      write: async (d) => { parts.push(new Uint8Array(d)); },
      close: async () => {
        const n = parts.reduce((a, p) => a + p.length, 0); const out = new Uint8Array(n);
        let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
        this.bytes = out; this.lastModified = tick();
      },
    };
  }
}

class FileSystemDirectoryHandle {
  constructor(name = '') { this.kind = 'directory'; this.name = name; this.children = new Map(); }
  async getDirectoryHandle(name, { create = false } = {}) {
    let h = this.children.get(name);
    if (!h) { if (!create) throw new Error('NotFoundError ' + name); h = new FileSystemDirectoryHandle(name); this.children.set(name, h); }
    if (h.kind !== 'directory') throw new Error('TypeMismatchError ' + name);
    return h;
  }
  async getFileHandle(name, { create = false } = {}) {
    let h = this.children.get(name);
    if (!h) { if (!create) throw new Error('NotFoundError ' + name); h = new FileSystemFileHandle(name); this.children.set(name, h); }
    if (h.kind !== 'file') throw new Error('TypeMismatchError ' + name);
    return h;
  }
  async removeEntry(name) { if (!this.children.delete(name)) throw new Error('NotFoundError ' + name); }
  async *values() { yield* this.children.values(); }
  async *keys() { yield* this.children.keys(); }
  async *entries() { yield* this.children.entries(); }
  async resolve(target) {
    if (target === this) return [];
    for (const [n, h] of this.children) {
      if (h === target) return [n];
      if (h.kind === 'directory') { const sub = await h.resolve(target); if (sub) return [n, ...sub]; }
    }
    return null;
  }
}

/** Write `text` at `rel` on the fake disk (as another worker's flush would). */
async function diskWrite(root, rel, text) {
  const parts = rel.split('/'); const name = parts.pop();
  let d = root; for (const p of parts) d = await d.getDirectoryHandle(p, { create: true });
  const w = await (await d.getFileHandle(name, { create: true })).createWritable();
  await w.write(new TextEncoder().encode(text)); await w.close();
}

/** Text at `rel` on the fake disk, or null when missing. */
function diskRead(root, rel) {
  let h = root;
  for (const p of rel.split('/')) { h = h.kind === 'directory' && h.children.get(p); if (!h) return null; }
  return h.kind === 'file' ? new TextDecoder().decode(h.bytes) : null;
}

let loadPyodide;
async function pyodide() {
  loadPyodide ??= (await import(VENDOR + 'pyodide.mjs')).loadPyodide;
  return loadPyodide({ indexURL: VENDOR, stdout: () => {}, stderr: () => {} });
}

/** A worker's /outputs mount, as pyodide.worker.js mountOutputs / pyodide-runner.js ensureOutputsMounted make it. */
async function mountOutputs(py, disk) {
  OutputsSync.install(py.FS, '/outputs');
  py.FS.mkdirTree('/outputs');
  return py.mountNativeFS('/outputs', disk);
}

const flush = (py) => new Promise((res, rej) => py.FS.syncfs(false, (e) => (e ? rej(e) : res())));
const has = (py, p) => { try { py.FS.stat(p); return true; } catch { return false; } };
const run = (py, code) => py.runPythonAsync(code);

let A, B;
// Two instances shared by the tests (loading Pyodide is slow); each test starts with nothing mounted.
const unmountAll = (py) => {
  for (const p of ['/outputs', '/skill/demo']) { try { py.FS.unmount(p); } catch { /* not mounted */ } }
  try { py.FS.rmdir('/outputs'); } catch { /* not there */ }
};
const workers = async () => {
  if (!A) { A = await pyodide(); B = await pyodide(); }
  unmountAll(A); unmountAll(B);
  return [A, B];
};

test('two workers: A mounted outputs/, B writes client/x, A writes backend/y and flushes: client/x stays on disk', { skip }, async () => {
  const [a, b] = await workers();
  const disk = new FileSystemDirectoryHandle();
  await mountOutputs(a, disk);
  await mountOutputs(b, disk);
  await run(b, "import os; os.makedirs('/outputs/client', exist_ok=True); open('/outputs/client/x','w').write('from B')");
  await flush(b);
  assert.equal(diskRead(disk, 'client/x'), 'from B');

  // A's script runs without re-populating first (the worst case: a write-back racing B's).
  await run(a, "import os; os.makedirs('/outputs/backend', exist_ok=True); open('/outputs/backend/y','w').write('from A')");
  await flush(a);
  assert.equal(diskRead(disk, 'backend/y'), 'from A');
  assert.equal(diskRead(disk, 'client/x'), 'from B', 'A\'s write-back deleted a file B wrote');
});

test('a worker that mounted before another wrote design/a.json sees it in its next script', { skip }, async () => {
  const [a] = await workers();
  const disk = new FileSystemDirectoryHandle();
  await mountOutputs(a, disk);
  await diskWrite(disk, 'design/a.json', '{"v":1}');
  // Before each script: re-read outputs/ from disk.
  await OutputsSync.repopulate(a.FS, '/outputs');
  assert.equal(await run(a, "open('/outputs/design/a.json').read()"), '{"v":1}');

  // And a newer version on disk replaces the worker's older copy.
  await diskWrite(disk, 'design/a.json', '{"v":2}');
  await OutputsSync.repopulate(a.FS, '/outputs');
  assert.equal(await run(a, "open('/outputs/design/a.json').read()"), '{"v":2}');
});

test('a file the script itself changed is written back', { skip }, async () => {
  const [, b] = await workers();
  const disk = new FileSystemDirectoryHandle();
  await diskWrite(disk, 'report.md', 'old');
  await mountOutputs(b, disk);
  await OutputsSync.repopulate(b.FS, '/outputs');
  assert.equal(await run(b, "open('/outputs/report.md').read()"), 'old');
  tick();
  await run(b, "open('/outputs/report.md','w').write('new'); open('/outputs/fresh.txt','w').write('made')");
  await flush(b);
  assert.equal(diskRead(disk, 'report.md'), 'new');
  assert.equal(diskRead(disk, 'fresh.txt'), 'made');
});

test('only /outputs changes: another nativefs mount still removes what the memory no longer holds', { skip }, async () => {
  const [a] = await workers();
  const disk = new FileSystemDirectoryHandle();
  await diskWrite(disk, 'gone.txt', 'x');
  OutputsSync.install(a.FS, '/outputs');
  a.FS.mkdirTree('/skill/demo');
  await a.mountNativeFS('/skill/demo', disk);
  a.FS.unlink('/skill/demo/gone.txt');
  await flush(a);
  assert.equal(diskRead(disk, 'gone.txt'), null);
});

test('install is idempotent: one wrapper however many times a worker mounts', { skip }, async () => {
  const [a] = await workers();
  const nfs = a.FS.filesystems.NATIVEFS_ASYNC;
  const before = nfs.reconcile;
  OutputsSync.install(a.FS, '/outputs');
  OutputsSync.install(a.FS, '/outputs');
  assert.equal(nfs.reconcile, before);
});

test('repopulate of a path that is not mounted is a no-op', { skip }, async () => {
  const [a] = await workers();
  await OutputsSync.repopulate(a.FS, '/not-mounted');
});
