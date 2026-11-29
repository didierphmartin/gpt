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
});

test('the cache lives at <root>/.last-run, outside every Pyodide-mounted tree (outputs/ is synced away)', async () => {
  assert.deepEqual(LastRun.dirParts(3, 'k'), ['.last-run', '3', 'k']);
  assert.notEqual(LastRun.dirParts(3, 'k')[0], 'outputs');
  const root = fakeDir();
  await LastRun.save(root, 3, 'k', env(), 0);
  assert.deepEqual([...root.dirs.keys()], ['.last-run']);
});

test('non-UTF-8 and BOM bytes under a text type load byte-identical', async () => {
  const root = fakeDir();
  const latin = new Uint8Array([0x63, 0xe9, 0x2c, 0x0a]);
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
  await LastRun.save(root, 1, 'k', { files: [
    { name: 'x.csv', ref: 'a', type: 'text/csv', content: latin },
    { name: 'y.txt', ref: 'b', type: 'text/plain', content: bom } ] }, 0);
  const g = await LastRun.load(root, 1, 'k');
  assert.deepEqual([...g.files[0].content], [...latin]);
  assert.equal(g.files[1].content, '﻿a');
});

test('bad file names reject the save; uids stay one safe segment', async () => {
  const root = fakeDir();
  for (const name of ['../x', 'a//b', '/abs', 'a\\b', 'a/./b', '']) {
    await assert.rejects(LastRun.save(root, 1, 'k', { files: [{ name, content: 'x' }] }, 0), /invalid file name/);
  }
  assert.equal(root.dirs.size, 0);
  assert.equal(LastRun.nodeKey({ data: { uid: 'a/../b' } }), 'a_.._b');
  assert.equal(LastRun.nodeKey({ data: { uid: '..' } }), '_');
  assert.equal(LastRun.dirParts(1, '..').at(-1), '_');
});

test('a failed save leaves the previous cache loadable', async () => {
  const root = fakeDir();
  await LastRun.save(root, 1, 'k', env(), 0);
  const wrap = (d, state) => new Proxy(d, { get(t, p) {
    const v = t[p];
    if (p === 'getDirectoryHandle') return async (...a) => wrap(await v.apply(t, a), state);
    if (p === 'getFileHandle') return async (...a) => {
      const h = await v.apply(t, a);
      return { getFile: h.getFile, async createWritable() {
        if (++state.n === 2) throw new Error('disk full');
        return h.createWritable();
      } };
    };
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  await assert.rejects(LastRun.save(wrap(root, { n: 0 }), 1, 'k', { text: 'new', files: [
    { name: 'a', content: '1' }, { name: 'b', content: '2' }] }, 0), /disk full/);
  const g = await LastRun.load(root, 1, 'k');
  assert.equal(g.text, 'hi'); assert.equal(g.files.length, 2);
});

test('declared and output are optional extras: kept and loaded; a cache without them still loads', async () => {
  const root = fakeDir();
  const declared = { summary: 'two files', view: 'index.md', files: { 'index.md': '# Hi', 'm.json': '{}' } };
  await LastRun.save(root, 1, 'k', { files: [{ name: 'index.md', ref: 'node-output:/index.md', type: 'text/plain', content: '# Hi' },
    { name: 'm.json', ref: 'node-output:/m.json', type: 'application/json', content: '{}' }] }, 0, { declared, output: 'done' });
  const g = await LastRun.load(root, 1, 'k');
  assert.equal(g.output, 'done');
  assert.deepEqual({ ...g.declared, files: { ...g.declared.files } },
    { summary: 'two files', view: 'index.md', viewText: '# Hi', files: { 'index.md': '# Hi', 'm.json': '{}' } });
  const j = JSON.parse(LastRun.toCache({ text: 'x' }, 'T', { declared, output: 'done' }).json);
  assert.equal(j.version, 1);
  assert.deepEqual(j.declared, { summary: 'two files', view: 'index.md', viewText: '# Hi', files: ['index.md', 'm.json'] });
  const old = await LastRun.fromCache(JSON.stringify({ version: 1, produced_at: 'T', text: 'x', files: [] }), async () => '');
  assert.equal('declared' in old, false);
  assert.equal('output' in old, false);
});

test('route is an optional extra (version stays 1): kept and loaded; a cache without it has none', async () => {
  const root = fakeDir();
  await LastRun.save(root, 1, 'd', { text: 'x' }, 0, { route: { to: ['uX'], notes: 'why' } });
  const j = JSON.parse(LastRun.toCache({ text: 'x' }, 'now', { route: { exit: 'b' } }).json);
  assert.equal(j.version, 1);
  assert.deepEqual(j.route, { exit: 'b' });
  assert.deepEqual({ ...(await LastRun.load(root, 1, 'd')).route }, { to: ['uX'], notes: 'why' });
  await LastRun.save(root, 1, 'e', { text: 'x' }, 0);
  assert.equal((await LastRun.load(root, 1, 'e')).route, undefined);
});

// ---- config_hash: a kept output records the settings it was produced with ----
const agentData = () => ({ agent_name: 'A', instructions: 'write the plan', agent_provider: 'anthropic', model: 'm1',
  settings: { temperature: 0.2, max_tokens: 4096 }, tools: ['read'], skills: [{ dir_name: 'html', order: 1 }],
  bound_skill: 'html', merge_strategy: 'labeled', uid: 'u1' });

test('configHash: the same settings give the same short hex hash, whatever the key order', () => {
  const a = LastRun.configHash(agentData());
  assert.match(a, /^[0-9a-f]{16}$/);
  assert.equal(LastRun.configHash(agentData()), a);
  const reordered = { uid: 'u1', settings: { max_tokens: 4096, temperature: 0.2 }, model: 'm1', tools: ['read'],
    merge_strategy: 'labeled', bound_skill: 'html', skills: [{ order: 1, dir_name: 'html' }], agent_provider: 'anthropic',
    instructions: 'write the plan', agent_name: 'A' };
  assert.equal(LastRun.configHash(reordered), a);
  assert.equal(LastRun.configHash({ ...agentData(), output_schema_id: null, skill_content: undefined }), a,
    'an unset (null / undefined) key is the same as no key');
  assert.equal(LastRun.configHash({ ...agentData(), args: {}, mcp_servers: [], agent_type: '', tool_settings: { a: [] } }), a,
    'an empty value ({}, [], \'\', or an object of empty values) is the same as no key: PHP saves {} as []');
  assert.equal(LastRun.configHash({ x: {} }), LastRun.configHash({ x: [] }));
});

test('configHash: what the node does changes it; flags, identity, names and position do not', () => {
  const base = LastRun.configHash(agentData());
  const changed = {
    instructions: { instructions: 'write the plan, with paths' },
    model: { model: 'm2' },
    provider: { agent_provider: 'openai' },
    skill: { skills: [{ dir_name: 'pdf', order: 1 }] },
    bound_skill: { bound_skill: 'pdf' },
    settings: { settings: { temperature: 0.2, max_tokens: 8000 } },
    tools: { tools: ['read', 'write'] },
    merge: { merge_strategy: 'concat' },
    code: { code: 'print(1)' },
    playbook: { playbook_id: 4 },
    documents: { documents: [{ id: 1, name: 'a.pdf' }] },
  };
  for (const [what, patch] of Object.entries(changed)) {
    assert.notEqual(LastRun.configHash({ ...agentData(), ...patch }), base, what);
  }
  const same = {
    reuse: { reuse: true }, run_again: { run_again: true }, uid: { uid: 'u2' }, db_node_id: { db_node_id: 9 },
    name: { name: 'Renamed' }, agent_name: { agent_name: 'Renamed' }, description: { description: 'x' },
    position: { pos_x: 10, pos_y: 20 }, agent_id: { agent_id: 3 }, isTemplate: { isTemplate: false },
    code_component_missing: { code_component_missing: true },
  };
  for (const [what, patch] of Object.entries(same)) {
    assert.equal(LastRun.configHash({ ...agentData(), ...patch }), base, what);
  }
  assert.equal(LastRun.configHash(undefined), LastRun.configHash({}));
});

test('config_hash is an optional extra (version stays 1): kept and loaded; a cache without it has none', async () => {
  const root = fakeDir();
  await LastRun.save(root, 1, 'h', { text: 'x' }, 0, { config_hash: 'abc123' });
  assert.equal((await LastRun.load(root, 1, 'h')).config_hash, 'abc123');
  const j = JSON.parse(LastRun.toCache({ text: 'x' }, 'now', { config_hash: 'abc123' }).json);
  assert.equal(j.version, 1);
  assert.equal(j.config_hash, 'abc123');
  await LastRun.save(root, 1, 'e', { text: 'x' }, 0);
  assert.equal((await LastRun.load(root, 1, 'e')).config_hash, undefined);
});
