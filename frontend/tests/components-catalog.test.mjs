/**
 * The workflow-compile skill's components-catalog.md, written at start-up (startup-tasks.js).
 * compile.py reads it, so the headings and item shapes are a contract.
 * Run: node --test tests/components-catalog.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../assets/js/startup-tasks.js', import.meta.url), 'utf8');

// A fresh runner in its own context; `globals` adds what a case needs (fetch, skillsFs).
function load(globals = {}) {
    const window = globals.window || {};
    vm.runInNewContext(source, { console: { log() {}, warn() {} }, ...globals, window });
    return window.startupTasks;
}

const workflowsSection = (md) => md.slice(md.indexOf('## Workflows'));
const HEAD = '## Workflows\n\n> For `{"kind": "workflow", "workflow": "<name>"}`.\n\n';

test('saved workflows are listed after the playbooks, the description on one line and optional', () => {
    const md = load()._formatComponentsCatalog([], [{ pkey: 'p1', title: 'P' }], [
        { name: 'Daily digest', description: '  Sends the\n  digest.  ' },
        { name: 'Bare one', description: '' },
    ]);
    assert.ok(md.indexOf('## Workflows') > md.indexOf('## Playbooks'));
    assert.equal(workflowsSection(md), HEAD + '- `Daily digest` — Sends the digest.\n- `Bare one`\n');
});

test('no saved workflows', () => {
    const md = load()._formatComponentsCatalog([], [], []);
    assert.equal(workflowsSection(md), HEAD + '_No saved workflows._\n');
});

test('a backtick in a name cannot break the item', () => {
    const md = load()._formatComponentsCatalog([], [], [{ name: 'The `x` run' }]);
    assert.equal(workflowsSection(md), HEAD + "- `The 'x' run`\n");
});

test("the robot's workflows are left out: a step can only name the user's own", () => {
    const runner = load();
    const md = runner._formatComponentsCatalog([], [], [
        { name: 'Mine', is_robot: false },
        { name: 'Robot one', is_robot: true },
    ]);
    assert.equal(workflowsSection(md), HEAD + '- `Mine`\n');
    const only = runner._formatComponentsCatalog([], [], [{ name: 'Robot one', is_robot: true }]);
    assert.equal(workflowsSection(only), HEAD + '_No saved workflows._\n');
});

test('swarm and voice workflows are left out: the engine refuses them as a step', () => {
    const md = load()._formatComponentsCatalog([], [], [
        { name: 'Plain', orchestration: 'workflow', runtime_mode: 'batch' },
        { name: 'A swarm', orchestration: 'swarm', runtime_mode: 'batch' },
        { name: 'A voice one', orchestration: 'workflow', runtime_mode: 'realtime' },
    ]);
    assert.equal(workflowsSection(md), HEAD + '- `Plain`\n');
});

// The whole refresh, with the server and the skill files faked.
async function refresh(workflowsAnswer) {
    const written = {};
    const answers = {
        '/code-components': { success: true, data: [] },
        '/playbooks': { success: true, data: [] },
        '/workflows': workflowsAnswer,
    };
    const skillsFs = {
        mode: async () => 'volume',
        listSkills: async () => [{ path: 'workflow-compile', mine: true }],
        getSkillFile: async () => { throw new Error('missing'); },
        writeSkillFile: async (skill, rel, content) => { written[rel] = content; },
    };
    const fetch = async (url) => ({ json: async () => answers[url.replace('/api', '').split('?')[0]] || {} });
    await load({ window: { skillsFs }, fetch })._refreshWorkflowCompileCatalog({ apiBase: '/api' });
    return written['references/components-catalog.md'];
}

test('the refresh fetches the saved workflows into the catalog', async () => {
    const md = await refresh({ success: true, data: [{ name: 'Daily digest' }] });
    assert.equal(workflowsSection(md), HEAD + '- `Daily digest`\n');
});

test('a failed workflows fetch keeps the old catalog file', async () => {
    assert.equal(await refresh({ success: false, error: 'nope' }), undefined);
});
