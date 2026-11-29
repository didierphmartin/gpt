import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The app ships a trimmed Pyodide (scripts/vendor-pyodide.sh downloads a fixed package list). A skill dependency that
// is in Pyodide's lock file but not in that list was "installed" silently and failed later at import (design-web-app:
// jsonschema). The lists must agree, and a package that cannot be loaded must fail the install, naming it.
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const runnerSrc = read('../assets/js/pyodide-runner.js');
const workerSrc = read('../assets/js/pyodide.worker.js');
const script = read('../../scripts/vendor-pyodide.sh');
const setOf = (src) => new Set([...src.match(/PREBUILT_PACKAGES = new Set\(\[([\s\S]*?)\]\)/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
const scriptPkgs = new Set(script.match(/^PACKAGES="([^"]+)"/m)[1].split(/\s+/).filter((p) => p !== 'micropip'));

test('the runner, the worker and vendor-pyodide.sh list the same prebuilt packages, jsonschema included', () => {
    assert.deepEqual([...setOf(runnerSrc)].sort(), [...scriptPkgs].sort());
    assert.deepEqual([...setOf(workerSrc)].sort(), [...scriptPkgs].sort());
    assert.ok(scriptPkgs.has('jsonschema'));
});

function runner() {
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { baseURI: 'http://x/' }, URL };
    ctx.window = ctx; ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext(runnerSrc, ctx);
    return ctx.pyodideRunner || ctx.PyodideRunner || Object.values(ctx).find((v) => v && v._planDeps);
}

test('a dependency name matches the prebuilt list whatever its case (PyYAML is pyyaml)', () => {
    const plan = runner()._planDeps(['PyYAML', 'jsonschema', 'fpdf2'], new Set(), []);
    assert.deepEqual([...plan.prebuilt].sort(), ['PyYAML', 'jsonschema']);
    assert.deepEqual([...plan.viaMicropip], ['fpdf2']);
});

test('a package Pyodide cannot load fails the install and names it', async () => {
    const r = runner();
    const py = { loadPackage: async (names, o) => { o.errorCallback('Failed to load attrs, jsonschema'); } };
    await assert.rejects(() => r._loadPackagesStrict(py, ['jsonschema']), /jsonschema/);
    const ok = { loadPackage: async (names, o) => { o.messageCallback('Loaded jsonschema'); } };
    await r._loadPackagesStrict(ok, ['jsonschema']);
});
