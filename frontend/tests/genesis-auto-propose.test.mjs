import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Every browser run of a saved workflow is recorded (POST /genesis/workflow-runs). When the server says the
// workflow now recurs, it returns a proposal once, and the promotion mode decides: Suggest = a note,
// Ask = the proposal dialog, Auto = built as an interpreted skill.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');

const PROMO = { id: 9, class: 2, status: 'proposed', source_ref: 'workflow:12', skill_name: 'convert-all',
    description: 'Converts every item.', eval_queries: [], parameter_schema: null, merge_target: null, is_merge: false };

function loadGenesis(runAnswer) {
    const appended = [];
    const el = (tag) => ({ tag, textContent: '', innerHTML: '', className: '', style: {},
        appendChild() {}, remove() {}, addEventListener() {}, querySelector: () => ({ addEventListener() {} }) });
    const ctx = {
        console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout,
        localStorage: { getItem: () => 'tok' },
        document: { createElement: el, head: el(), body: { appendChild: (n) => appended.push(n) },
            getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
        addEventListener() {},
        apiUrl: (p) => '/api' + p,
        calls: [], appended,
        async fetch(url, opts = {}) {
            ctx.calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
            if (url.endsWith('/genesis/workflow-runs')) return { json: async () => runAnswer };
            if (url.endsWith('/genesis/authorize')) return { json: async () => ({ success: true, allowed: true }) };
            return { json: async () => ({ success: true }) };
        },
        skillsFs: { written: [], mode: async () => 'volume', skillExists: async () => false,
            async writeSkillFiles(name, files) { this.written.push({ name, files }); } },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    for (const f of ['compiled-runner.js', 'genesis-panel.js']) vm.runInContext(read(f), ctx);
    return ctx;
}

const answer = (mode, promotion) => ({ success: true, recorded: true, runs: 3, threshold: 3, days: 30, mode, promotion });
const dialogs = (g) => g.appended.filter(n => n.className === 'gen-ov-backdrop').length;

test('the run is recorded with its workflow, input, output and outcome', async () => {
    const g = loadGenesis(answer('off', null));
    await g.genesisSystem.afterWorkflowRun({ workflowId: '12', input: 'convert all', output: 'done', success: true, response_time_ms: 40 });
    assert.equal(g.calls.length, 1);
    assert.equal(g.calls[0].url, '/api/genesis/workflow-runs');
    assert.equal(JSON.stringify(g.calls[0].body),
        JSON.stringify({ workflow_id: 12, input: 'convert all', output: 'done', success: true, response_time_ms: 40 }));
});

test('no proposal from the server: nothing else happens', async () => {
    const g = loadGenesis(answer('auto', null));
    await g.genesisSystem.afterWorkflowRun({ workflowId: 12, input: 'x', output: 'y', success: true });
    assert.equal(g.calls.length, 1);
    assert.equal(dialogs(g), 0);
    assert.equal(g.skillsFs.written.length, 0);
});

test('Suggest: a note only, no dialog and no skill', async () => {
    const g = loadGenesis(answer('suggest', { ...PROMO }));
    await g.genesisSystem.afterWorkflowRun({ workflowId: 12, input: 'x', output: 'y', success: true });
    assert.equal(dialogs(g), 0);
    assert.equal(g.skillsFs.written.length, 0);
    assert.equal(g.calls.length, 1);
});

test('Ask: the proposal dialog opens, nothing is built', async () => {
    const g = loadGenesis(answer('ask', { ...PROMO }));
    await g.genesisSystem.afterWorkflowRun({ workflowId: 12, input: 'x', output: 'y', success: true });
    assert.equal(dialogs(g), 1);
    assert.equal(g.skillsFs.written.length, 0);
});

test('Auto: built as an interpreted skill through the gate, and recorded as born', async () => {
    const g = loadGenesis(answer('auto', { ...PROMO }));
    await g.genesisSystem.afterWorkflowRun({ workflowId: 12, input: 'x', output: 'y', success: true });
    assert.deepEqual(g.calls.map(c => c.url), ['/api/genesis/workflow-runs', '/api/genesis/authorize', '/api/genesis/record']);
    assert.equal(g.calls[1].body.promotion_id, 9);
    assert.equal(g.calls[2].body.outcome, 'born');
    assert.equal(g.skillsFs.written.length, 1);
    const py = g.skillsFs.written[0].files['scripts/run.py'];
    assert.match(py, /starter\(WORKFLOW_ID, prompt\)/);   // by reference: later edits to the workflow apply
    assert.equal(dialogs(g), 0);
});

test('an unsaved workflow is not recorded', async () => {
    const g = loadGenesis(answer('auto', { ...PROMO }));
    assert.equal(await g.genesisSystem.afterWorkflowRun({ workflowId: null, input: 'x' }), null);
    assert.equal(g.calls.length, 0);
});
