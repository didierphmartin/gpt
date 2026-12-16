import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

// The editor's Run refuses a workflow whose models can't be reached (spec 2026-12-15-model-preflight-design).
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-frontmatter.js', 'agent-turn.js', 'skill-pick.js', 'node-output.js', 'node-envelope.js', 'skill-steps.js',
    'decision-routing.js', 'code-node.js', 'last-run.js', 'workflow-loops.js', 'workflow-node.js', 'model-check.js'];
const editorSrc = read('workflow-editor.js');
const WN = createRequire(import.meta.url)('../assets/js/workflow-node.js');

const conn = (...ids) => ({ connections: ids.map((id) => ({ node: String(id), output: 'input_1' })) });
const ins = (...ids) => ({ input_1: { connections: ids.map((id) => ({ node: String(id), input: 'output_1' })) } });
// A = Start(1) -> Writer(2) -> Use B(3) -> Output(4); B = Start -> Translator -> Output
const A = () => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
    2: { id: 2, name: 'agent', data: { agent_name: 'Writer', provider: 'openai', model: 'gpt-4o' }, inputs: ins(1), outputs: { output_1: conn(3) } },
    3: { id: 3, name: 'workflow', data: { type: 'workflow', name: 'Use B', workflow_id: 9 }, inputs: ins(2), outputs: { output_1: conn(4) } },
    4: { id: 4, name: 'output', data: { type: 'output' }, inputs: ins(3), outputs: {} },
});
const B = { id: 9, name: 'B', user_id: 7, orchestration: 'workflow', nodes: WN.toNodes({
    nodes: [{ id: '10', type: 'start', config: { type: 'start' } },
        { id: '11', type: 'agent', config: { type: 'agent', agent_name: 'Translator', provider: 'claude', model: 'claude-opus-4' } },
        { id: '12', type: 'output', config: { type: 'output' } }],
    edges: [{ id: '1', from: '10', to: '11' }, { id: '2', from: '11', to: '12' }] }) };

async function run(providers) {
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx; ctx.self = ctx;
    vm.createContext(ctx);
    for (const f of LIBS) vm.runInContext(read(f), ctx);
    vm.runInContext(editorSrc, ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    const calls = [];
    const nodes = A();
    Object.assign(ed, {
        apiBase: '/api', nodeExecutionData: {}, currentWorkflowId: 5, currentWorkflowName: 'A', currentWorkflowUserId: 7,
        currentWorkflowIsRobot: false, orchestration: 'workflow',
        getAuthHeaders: () => ({}), updateModalInputOutput() {}, startNodeTimer() {}, stopNodeTimer() {}, highlightNode() {},
        updateStartNodeIndicator() {}, updateOutputNodeIndicator() {}, _clearDispatchEdges() {},
        _wfDecisionList: { default: null, providers: [] },
        _wfNodeB: async (id) => (Number(id) === 9 ? B : null),
        _wfRunProviders: async () => providers,
        _runNodeAsChatUnit: async (node, c) => { calls.push(String(node.id)); return { success: true, output: `ok:${c}`, envelope: { text: `ok:${c}` } }; },
        editor: { drawflow: { drawflow: { Home: { data: nodes } } }, getNodeFromId: (id) => nodes[id] },
    });
    const res = await ed.executeWorkflowInBrowser('the prompt', { conversation: true });
    return { res, calls };
}

test('a Copilot plan without the models refuses the run, naming each model and its provider', async () => {
    const { res, calls } = await run([{ name: 'copilot', available: true, supported_models: ['gpt-5.2'], model: 'gpt-5.2' }]);
    assert.deepEqual(calls, []);
    assert.equal(res.success, false);
    assert.equal(res.output, [
        "This workflow can't run yet:",
        '- Writer: model "gpt-4o" from openai is not in your GitHub Copilot plan.',
        '- Use B › Translator: model "claude-opus-4" from claude is not in your GitHub Copilot plan.',
    ].join('\n'));
});

test('a provider list that cannot be read runs the workflow as before', async () => {
    const { res, calls } = await run(null);
    assert.deepEqual(calls, ['2', '500000001']);
    assert.equal(res.success, true);
});
