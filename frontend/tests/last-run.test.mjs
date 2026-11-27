import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const LastRun = require('../assets/js/last-run.js');

function nf() { const e = new Error('nf'); e.name = 'NotFoundError'; return e; }
function fakeDir() {
  const dirs = new Map(), files = new Map();
  return {
    dirs, files,
    async getDirectoryHandle(n, o = {}) {
      if (!dirs.has(n)) { if (!o.create) throw nf(); dirs.set(n, fakeDir()); }
      return dirs.get(n);
    },
    async getFileHandle(n, o = {}) {
      if (!files.has(n)) { if (!o.create) throw nf(); files.set(n, new Uint8Array(0)); }
      const self = this;
      return {
        async createWritable() {
          return { async write(d) { self.files.set(n, typeof d === 'string' ? new TextEncoder().encode(d) : new Uint8Array(d)); }, async close() {} };
        },
        async getFile() {
          const b = self.files.get(n);
          return { async text() { return new TextDecoder().decode(b); }, async arrayBuffer() { return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } };
        },
      };
    },
    async removeEntry(n) { if (!dirs.delete(n) && !files.delete(n)) throw nf(); },
  };
}
const env = () => ({ text: 'hi', data: { a: 1 }, files: [
  { name: 'img.bin', ref: 'r1', type: 'application/octet-stream', content: new Uint8Array([1, 2, 255]) },
  { name: 'units/a.json', ref: 'r2', type: 'application/json', content: '{"x":1}' } ] });

test('nodeKey', () => {
  assert.equal(LastRun.nodeKey({ data: { uid: 'u1' } }), 'u1');
  assert.equal(LastRun.nodeKey({ data: { name: 'My node/1' } }), 'My_node_1');
  assert.equal(LastRun.nodeKey({ name: 'a b' }), 'a_b');
});

test('round trip', async () => {
  const root = fakeDir();
  await LastRun.save(root, 7, 'u1', env(), new Date('2026-01-01T00:00:00Z'));
  const got = await LastRun.load(root, 7, 'u1');
  assert.equal(got.text, 'hi'); assert.deepEqual(got.data, { a: 1 });
  assert.equal(got.produced_at, '2026-01-01T00:00:00.000Z');
  assert.deepEqual([...got.files[0].content], [1, 2, 255]);
  assert.equal(got.files[1].content, '{"x":1}');
  assert.equal(got.files[1].name, 'units/a.json'); assert.equal(got.files[1].ref, 'r2');
});

test('missing is null; workflows do not collide; save replaces', async () => {
  const root = fakeDir();
  assert.equal(await LastRun.load(root, 1, 'u1'), null);
  await LastRun.save(root, 1, 'u1', env(), 0);
  await LastRun.save(root, 2, 'u1', { text: 'other' }, 0);
  assert.equal((await LastRun.load(root, 2, 'u1')).text, 'other');
  assert.equal((await LastRun.load(root, 1, 'u1')).text, 'hi');
  await LastRun.save(root, 1, 'u1', { text: 'new' }, 0);
  const g = await LastRun.load(root, 1, 'u1');
  assert.equal(g.text, 'new'); assert.deepEqual(g.files, []);
});

test('envelope.json holds no file content', () => {
  const c = LastRun.toCache(env(), '2026-01-01T00:00:00Z');
  const j = JSON.parse(c.json);
  assert.equal(j.version, 1);
  assert.deepEqual(Object.keys(j.files[0]).sort(), ['name', 'ref', 'size', 'type']);
  assert.ok(!c.json.includes('"x":1'));
  assert.deepEqual(Object.keys(c.files), ['img.bin', 'units/a.json']);
  assert.deepEqual(LastRun.dirParts(3, 'k'), ['outputs', '.last-run', '3', 'k']);
});
