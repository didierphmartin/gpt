import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

// A run that needs the synergyAI folder checks its write permission on Run / Send, while Chrome can still ask
// (docs/superpowers/plans/2026-11-29-run-folder-check.md). The pure decision, then the editor's check per
// localFs state, the call order on each click path, and the headless path that never asks.
const require = createRequire(import.meta.url);
const { needsFolder } = require('../assets/js/run-folder-check.js');

const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-pick.js', 'run-folder-check.js'];
const editorSrc = read('workflow-editor.js');

// Start(1) -> Writer(2) -> Output(3); Spare(4) is on the canvas but not connected.
function graph({ writer = {}, spare = {} } = {}) {
    const link = (to) => ({ output_1: { connections: [{ node: String(to), output: 'input_1' }] } });
    return {
        1: { id: 1, name: 'start', class: 'start-node', data: { type: 'start' }, inputs: {}, outputs: link(2) },
        2: { id: 2, name: 'agent', data: { agent_name: 'Writer', ...writer }, inputs: {}, outputs: link(3) },
        3: { id: 3, name: 'output', class: 'output-node', data: { type: 'output' }, inputs: {}, outputs: {} },
        4: { id: 4, name: 'agent', data: { agent_name: 'Spare', ...spare }, inputs: {}, outputs: {} },
    };
}

test('needsFolder: no skills and no debug mode -> false', () => {
    assert.equal(needsFolder(graph(), { debugMode: false }), false);
});

test('needsFolder: a numbered skill -> true', () => {
    assert.equal(needsFolder(graph({ writer: { skills: [{ dir_name: 'html', order: 1 }] } })), true);
});

test('needsFolder: a checked skill -> true', () => {
    assert.equal(needsFolder(graph({ writer: { skills: [{ dir_name: 'html', order: null }] } })), true);
});

test('needsFolder: the old bound_skill -> true', () => {
    assert.equal(needsFolder(graph({ writer: { bound_skill: { dir_name: 'html' } } })), true);
});

test('needsFolder: debug mode -> true', () => {
    assert.equal(needsFolder(graph(), { debugMode: true }), true);
});

test('needsFolder: an unreached node with a skill -> false (a swarm counts it)', () => {
    const g = graph({ spare: { skills: [{ dir_name: 'html', order: 1 }] } });
    assert.equal(needsFolder(g), false);
    assert.equal(needsFolder(g, { wholeGraph: true }), true);
});

test('needsFolder: an empty skills list ignores a stale bound_skill', () => {
    assert.equal(needsFolder(graph({ writer: { skills: [], bound_skill: { dir_name: 'html' } } })), false);
});

// ---- the editor ----

function makeEditor({ state = 'granted', regrant = true, nodes = graph({ writer: { skills: [{ dir_name: 'html', order: 1 }] } }), debugMode = false } = {}) {
    const log = [];
    const notes = [];
    const bubbles = [];
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.self = ctx;
    vm.createContext(ctx);
    for (const f of LIBS) vm.runInContext(read(f), ctx);
    vm.runInContext(editorSrc, ctx);
    ctx.i18n = { t: (key, params = {}) => `${key}${params.name ? ` [${params.name}]` : ''}` };
    ctx.localFs = {
        getStatus: async () => { log.push('getStatus'); return state === 'unsupported' || state === 'not_picked' ? { state } : { state, name: 'synergyAI' }; },
        regrantAccess: async () => { log.push('regrant'); return { ok: regrant, name: 'synergyAI' }; },
        requestRootAccess: async () => { log.push('picker'); return { ok: false }; },
    };
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    Object.assign(ed, {
        editor: { drawflow: { drawflow: { Home: { data: nodes } } } },
        debugMode, currentWorkflowId: 5, orchestration: 'workflow', nodeExecutionData: {},
        showNotification: (m, type) => notes.push({ m, type }),
        showToast: (m, type) => notes.push({ m, type }),
        _pbBubble: (who, text) => bubbles.push({ who, text }),
        _pbClearFeed() {}, _pbPending() {}, _pbPendingClear() {},
        _refuseCollabGuestRun: () => false,
        _refuseIfLocked: () => false,
        exportWorkflow: () => ({ nodes: [] }),
        validateWorkflow: () => ({ valid: true, errors: [] }),
        _isIngestionWorkflow: () => false,
        _persistIfDirty: async () => { log.push('save'); },
        _openBatchSession: async () => { log.push('openBatch'); },
        _openSwarmSession: async () => { log.push('openSwarm'); },
        _batchTurn: async () => { log.push('batchTurn'); return { success: true }; },
        _swarmTurn: async () => { log.push('swarmTurn'); return { success: true }; },
        loadWorkflow: async () => { log.push('load'); },
        executeWorkflowInBrowser: async () => { log.push('run'); return { success: true, node_outputs: {} }; },
    });
    return { ed, log, notes, bubbles };
}

test('_ensureRunFolder: granted -> runs without asking', async () => {
    const { ed, log, notes } = makeEditor({ state: 'granted' });
    assert.equal(await ed._ensureRunFolder(), true);
    assert.deepEqual(log, ['getStatus']);
    assert.equal(notes.length, 0);
});

test('_ensureRunFolder: prompt and granted -> Chrome asks, then runs', async () => {
    const { ed, log, notes } = makeEditor({ state: 'prompt', regrant: true });
    assert.equal(await ed._ensureRunFolder(), true);
    assert.deepEqual(log, ['getStatus', 'regrant']);
    assert.equal(notes.length, 0);
});

test('_ensureRunFolder: prompt and refused -> stops with a message naming the folder', async () => {
    const { ed, log, notes } = makeEditor({ state: 'prompt', regrant: false });
    assert.equal(await ed._ensureRunFolder(), false);
    assert.deepEqual(log, ['getStatus', 'regrant']);
    assert.equal(notes.length, 1);
    assert.match(notes[0].m, /workflow\.runFolder\.refused \[synergyAI\]/);
});

test('_ensureRunFolder: not_picked -> stops pointing to the setting, no picker', async () => {
    const { ed, log, notes } = makeEditor({ state: 'not_picked' });
    assert.equal(await ed._ensureRunFolder(), false);
    assert.deepEqual(log, ['getStatus']);
    assert.match(notes[0].m, /workflow\.runFolder\.notPicked/);
});

test('_ensureRunFolder: denied -> stops with a message', async () => {
    const { ed, log, notes } = makeEditor({ state: 'denied' });
    assert.equal(await ed._ensureRunFolder(), false);
    assert.deepEqual(log, ['getStatus']);
    assert.match(notes[0].m, /workflow\.runFolder\.denied \[synergyAI\]/);
});

test('_ensureRunFolder: unsupported -> stops with a message', async () => {
    const { ed, log, notes } = makeEditor({ state: 'unsupported' });
    assert.equal(await ed._ensureRunFolder(), false);
    assert.deepEqual(log, ['getStatus']);
    assert.match(notes[0].m, /workflow\.runFolder\.unsupported/);
});

test('a workflow without skills and not in debug mode never reads the folder state', async () => {
    const { ed, log } = makeEditor({ state: 'prompt', nodes: graph() });
    assert.equal(await ed._ensureRunFolder(), true);
    await ed.runWorkflow();
    ed._pbSessionMode = 'batch';
    await ed._pbSendTurn('hi');
    assert.deepEqual(log, ['openBatch', 'batchTurn']);
});

test('debug mode alone needs the folder', async () => {
    const { ed, log } = makeEditor({ state: 'granted', nodes: graph(), debugMode: true });
    assert.equal(await ed._ensureRunFolder(), true);
    assert.deepEqual(log, ['getStatus']);
});

test('Run: the folder is asked for before any other await (the conversation opens after)', async () => {
    const { ed, log } = makeEditor({ state: 'prompt', regrant: true });
    await ed.runWorkflow();
    assert.deepEqual(log, ['getStatus', 'regrant', 'openBatch']);
});

test('Run: refused -> the conversation does not open and the message names the folder', async () => {
    const { ed, log, notes } = makeEditor({ state: 'prompt', regrant: false });
    await ed.runWorkflow();
    assert.deepEqual(log, ['getStatus', 'regrant']);
    assert.match(notes[0].m, /synergyAI/);
});

test('Run (swarm): asked before the session save, and a swarm agent off Start counts', async () => {
    const { ed, log } = makeEditor({ state: 'prompt', regrant: true, nodes: graph({ spare: { skills: [{ dir_name: 'html', order: 1 }] } }) });
    ed.orchestration = 'swarm';
    await ed.runWorkflow();
    assert.deepEqual(log, ['getStatus', 'regrant', 'openSwarm']);
});

test('Send (batch): asked before the turn (which awaits the session save first)', async () => {
    const { ed, log } = makeEditor({ state: 'prompt', regrant: true });
    ed._pbSessionMode = 'batch';
    assert.equal(await ed._pbSendTurn('hi'), true);
    assert.deepEqual(log, ['getStatus', 'regrant', 'batchTurn']);
});

test('Send (batch): refused -> no turn, the message is an agent bubble naming the folder', async () => {
    const { ed, log, bubbles, notes } = makeEditor({ state: 'prompt', regrant: false });
    ed._pbSessionMode = 'batch';
    assert.equal(await ed._pbSendTurn('hi'), false);
    assert.deepEqual(log, ['getStatus', 'regrant']);
    assert.equal(notes.length, 0);
    const agent = bubbles.filter(b => b.who === 'agent');
    assert.equal(agent.length, 1);
    assert.match(agent[0].text, /workflow\.runFolder\.refused \[synergyAI\]/);
    assert.deepEqual(bubbles[0], { who: 'you', text: 'hi' });
});

test('Send (swarm): asked before the turn', async () => {
    const { ed, log } = makeEditor({ state: 'prompt', regrant: true });
    ed.orchestration = 'swarm';
    ed._pbSessionMode = 'swarm';
    await ed._pbSendTurn('hi');
    assert.deepEqual(log, ['getStatus', 'regrant', 'swarmTurn']);
});

test('Send (compiled): the run server writes its own files, no check', async () => {
    const { ed, log } = makeEditor({ state: 'prompt' });
    ed._pbSessionMode = 'batch';
    ed._compiledSession = { target: 'langgraph', session: 's1', transcript: [] };
    ed._compiledTurn = async () => { log.push('compiledTurn'); };
    await ed._pbSendTurn('hi');
    assert.deepEqual(log, ['compiledTurn']);
});

test('headless: prompt -> stops with the message, never asks Chrome, never runs', async () => {
    const { ed, log } = makeEditor({ state: 'prompt' });
    await assert.rejects(ed.runHeadless(5, 'go'), /workflow\.runFolder\.headless \[synergyAI\]/);
    assert.deepEqual(log, ['load', 'getStatus']);
});

test('headless: granted -> runs', async () => {
    const { ed, log } = makeEditor({ state: 'granted' });
    const r = await ed.runHeadless(5, 'go');
    assert.equal(r.result.success, true);
    assert.deepEqual(log, ['load', 'getStatus', 'run']);
});
