import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';

// window.CompiledRunner: where a workflow's compiled package lives, and whether it is still the workflow's code.
const SRC = () => readFileSync(new URL('../assets/js/compiled-runner.js', import.meta.url), 'utf8');

/** `stored` = localStorage entries, `files` = path → text under the synergyAI folder. */
function load({ stored = {}, files = new Map() } = {}) {
    const ctx = {
        console, TextEncoder, crypto: webcrypto,
        localStorage: { getItem: (k) => (k in stored ? stored[k] : null) },
        localFs: {
            async resolvePath(path, { kind = 'directory' } = {}) {
                if (kind !== 'file' || !files.has(path)) return null;
                return { getFile: async () => ({ text: async () => files.get(path) }) };
            },
        },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(SRC(), ctx);
    return ctx.CompiledRunner;
}

const workflow = () => ({
    id: 12, name: 'Convert all', orchestration: 'workflow',
    created_at: '2026-12-01', updated_at: '2026-12-02',
    graph: {
        nodes: [{ id: 1, node_type: 'agent', pos_x: 10, pos_y: 20, config: { instructions: 'Convert.', position: { x: 1, y: 2 } } }],
        edges: [{ from: 1, to: 2 }],
    },
});

const API = 'python/scripts/convert_all_modular/api.py';
const VERSION = 'python/scripts/convert_all_modular/compiled_version.json';

test('frameworks', () => {
    assert.deepEqual([...load().FRAMEWORKS], ['langgraph', 'adk', 'maf', 'nooa']);
});

test('rootName follows the editor folder rule', () => {
    const r = load();
    assert.equal(r.rootName('Convert all', 'modular', 'langgraph'), 'convert_all_modular');
    assert.equal(r.rootName('Convert all', 'a2a', 'langgraph'), 'convert_all_a2a');
    assert.equal(r.rootName('Convert all', 'modular', 'adk'), 'convert_all_adk');
    assert.equal(r.rootName('Convert all', 'a2a', 'nooa'), 'convert_all_nooa_a2a');
    assert.equal(r.rootName('Convert all', 'modular', 'langgraph', true), 'convert_all_modular_swarm');
    assert.equal(r.rootName('Convert all', 'modular', 'maf', true), 'convert_all_maf');
    assert.equal(r.rootName('', 'modular', 'langgraph'), 'workflow_modular');
});

test('codegenMode reads the stored choice as the editor does', () => {
    const mode = (raw) => load({ stored: raw === null ? {} : { 'wf:12:codegen': raw } }).codegenMode(12);
    assert.equal(mode(null), 'modular');
    assert.equal(mode('{"mode":"a2a"}'), 'a2a');
    assert.equal(mode('{"a2a":true}'), 'a2a');
    assert.equal(mode('{"mode":"single"}'), 'modular');
    assert.equal(mode('{"mode":"modular","a2a":true}'), 'modular');
    assert.equal(mode('not json'), 'modular');
});

test('fingerprint ignores key order, positions and timestamps, not content', async () => {
    const r = load();
    const base = await r.fingerprint(workflow());
    assert.match(base, /^[0-9a-f]{64}$/);
    assert.equal(await r.fingerprint({ a: 1, b: { c: 2 } }), await r.fingerprint({ b: { c: 2 }, a: 1 }));

    const moved = workflow();
    moved.graph.nodes[0].pos_x = 999;
    moved.graph.nodes[0].pos_y = 998;
    moved.graph.nodes[0].config.position = { x: 50, y: 60 };
    moved.created_at = '2027-01-01';
    moved.updated_at = '2027-01-02';
    assert.equal(await r.fingerprint(moved), base);

    const edited = workflow();
    edited.graph.nodes[0].config.instructions = 'Convert to PDF.';
    assert.notEqual(await r.fingerprint(edited), base);

    assert.notEqual(await r.fingerprint({ a: [1, 2] }), await r.fingerprint({ a: [2, 1] }));
});

test('readVersion is null when the file is missing or unparsable', async () => {
    const root = 'convert_all_modular';
    assert.equal(await load().readVersion(root), null);
    assert.equal(await load({ files: new Map([[VERSION, '{oops']]) }).readVersion(root), null);
    const ok = await load({ files: new Map([[VERSION, '{"version":"abc"}']]) }).readVersion(root);
    assert.equal(ok.version, 'abc');
});

test('hasPackage looks for api.py', async () => {
    assert.equal(await load().hasPackage('convert_all_modular'), false);
    assert.equal(await load({ files: new Map([[API, '']]) }).hasPackage('convert_all_modular'), true);
});

test('status: missing, out of date, up to date', async () => {
    const files = new Map();
    const r = load({ files });
    const state = async () => (await r.status(12, 'langgraph', workflow())).state;

    assert.equal((await r.status(12, 'langgraph', workflow())).root, 'convert_all_modular');
    assert.equal(await state(), 'missing');
    files.set(API, '# api');
    assert.equal(await state(), 'out_of_date');   // no version file

    const current = { workflow_id: 12, framework: 'langgraph', version: await r.fingerprint(workflow()), compiled_at: '2026-12-28T00:00:00Z' };
    const put = (v) => files.set(VERSION, JSON.stringify(v));
    put(current);
    assert.equal(await state(), 'up_to_date');
    put({ ...current, version: 'f'.repeat(64) });
    assert.equal(await state(), 'out_of_date');
    put({ ...current, framework: 'adk' });
    assert.equal(await state(), 'out_of_date');
    put({ ...current, workflow_id: 13 });
    assert.equal(await state(), 'out_of_date');
});

test('status uses the stored codegen mode and the swarm folder', async () => {
    const a2a = load({ stored: { 'wf:12:codegen': '{"mode":"a2a"}' } });
    assert.equal((await a2a.status(12, 'adk', workflow())).root, 'convert_all_adk_a2a');
    const swarm = { ...workflow(), orchestration: 'swarm' };
    assert.equal((await load().status(12, 'langgraph', swarm)).root, 'convert_all_modular_swarm');
});
