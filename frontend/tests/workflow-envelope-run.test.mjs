import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The editor passes typed envelopes between nodes (docs/superpowers/specs/2026-11-27-workflow-explicit-handoff-design.md):
// pass_on is offered on every round, answered in the browser, and the receiver reads the sender's envelope as an
// explicit "Input from node" block; its scripts get the files and data.json. Same harness as
// workflow-skill-steps-run.test.mjs (fake /chat, fake skill runner), plus a fake MCP client and a graph.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-frontmatter.js', 'agent-turn.js', 'skill-pick.js', 'node-output.js', 'node-envelope.js', 'skill-steps.js', 'decision-routing.js'];
const editorSrc = read('workflow-editor.js');

function makeRunner({ replies, skills = {}, nodeOutput = () => null, servers = [], resources = {} }) {
    const bodies = [];
    const runs = [];
    const proxied = [];
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.self = ctx;
    ctx.atob = (b) => Buffer.from(b, 'base64').toString('binary');
    vm.createContext(ctx);
    for (const f of LIBS) vm.runInContext(read(f), ctx);
    vm.runInContext(editorSrc, ctx);
    let i = 0;
    ctx.fetch = async (url, opts) => {
        const body = JSON.parse(opts.body);
        bodies.push(body);
        const r = replies[i++];
        if (!r) throw new Error('no more fake replies');
        return { ok: true, json: async () => (typeof r === 'function' ? r(body) : r) };
    };
    ctx.skillsFs = {
        getSkillContent: async (d) => { if (!skills[d]) throw new Error('missing'); return skills[d].body; },
        listSkillScripts: async (d) => skills[d].scripts,
        getSkillFile: async (d) => skills[d].md,
    };
    ctx.WorkflowPackageUI = { loadServers: async () => ({ servers, toolServers: new Map() }) };
    ctx.mcpClient = {
        getUserId: () => 'u1',
        request: async (endpoint, opts) => {
            const b = JSON.parse(opts.body);
            proxied.push({ endpoint, ...b });
            const r = resources[b.jsonrpc.params.uri];
            if (!r) return { success: true, response: { jsonrpc: '2.0', id: b.jsonrpc.id, error: { code: -32602, message: 'unknown resource' } } };
            return { success: true, response: { jsonrpc: '2.0', id: b.jsonrpc.id, result: { contents: [r] } } };
        },
    };
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    Object.assign(ed, {
        apiBase: '/api', nodeExecutionData: {}, currentWorkflowId: 5, currentWorkflowIsRobot: false, orchestration: 'workflow',
        getAuthHeaders: () => ({}), startNodeTimer() {}, stopNodeTimer() {}, highlightNode() {}, updateModalInputOutput() {},
        updateStartNodeIndicator() {}, updateOutputNodeIndicator() {}, _clearDispatchEdges() {},
        _wfDecisionList: { default: null, providers: [] },
        _runSkillPooledOrMain: async (a) => {
            runs.push(a);
            return { exitCode: 0, stdout: 'ok', stderr: '', outputs: {}, nodeOutput: nodeOutput(a, runs.length) };
        },
    });
    return { ed, bodies, runs, proxied, ctx };
}

const md = (dir) => `---\nname: ${dir}\ndescription: Makes ${dir} files\n---\nBODY ${dir}`;
const SKILLS = { html: { body: 'BODY html', scripts: ['create.py'], md: md('html') } };
const call = (id, name, input) => ({ pending_client_tool_call: true, pending_tool_calls: [{ id, name, input }], assistant_text: '' });
const done = (text) => ({ text, usage: { input_tokens: 1, output_tokens: 1 } });
const node = (skills) => ({ id: 3, data: { agent_name: 'Writer', instructions: 'Be brief.', provider: 'openai', skills } });
const toolResult = (body, name = 'pass_on') => JSON.parse(body.conversation_history.filter(t => t.role === 'tool' && t.name === name).pop().content);
const plain = (v) => JSON.parse(JSON.stringify(v));

test('pass_on is offered on every round and the instructions end with the line', async () => {
    const { ed, bodies, ctx } = makeRunner({ skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), call('p', 'pass_on', { text: 'hi' }), done('done'),
    ] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }]), 'go');
    assert.equal(res.success, true);
    assert.equal(bodies.length, 3);
    for (const b of bodies) {
        assert.ok(b.client_tools.map(t => t.name).includes('pass_on'));
        assert.ok(b.system_prompt.endsWith('\n\n' + ctx.NodeEnvelope.INSTRUCTION_LINE));
    }
});

test('a pass_on with data and a node-output file becomes the envelope', async () => {
    const { ed, bodies } = makeRunner({ skills: SKILLS,
        nodeOutput: () => ({ 'r.json': '{"r":1}' }),
        replies: [
            call('a', 'run_skill_script', { script: 'create.py' }),
            call('p', 'pass_on', { data: { a: 1 }, files: [{ name: 'r.json', ref: 'node-output:/r.json', type: 'application/json' }] }),
            done('done'),
        ] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }]), 'go');
    assert.equal(res.success, true);
    assert.equal(res.envelope.data.a, 1);
    assert.equal(res.envelope.files.length, 1);
    assert.deepEqual([res.envelope.files[0].name, res.envelope.files[0].content], ['r.json', '{"r":1}']);
    assert.deepEqual(plain(toolResult(bodies[2])), { success: true, passed: { data: ['a'], files: ['r.json'] } });
    assert.equal(res.output, 'done');                         // no text passed: the reply is shown...
    assert.ok(!res.envelope.text);                            // ...but never passed on
    assert.equal(ed.nodeExecutionData['3'].envelope, res.envelope);
});

test('an unknown protocol is refused to the model and the node can retry', async () => {
    const { ed, bodies } = makeRunner({ replies: [
        call('p', 'pass_on', { files: [{ name: 'a.json', ref: 'https://x/a.json', type: 'application/json' }] }),
        call('q', 'pass_on', { text: 'fixed' }),
        done('final'),
    ] });
    const res = await ed._runNodeAsChatUnit(node(undefined), 'go');
    const refused = toolResult(bodies[1]);
    assert.equal(refused.success, false);
    assert.match(refused.error, /unsupported protocol "https"/);
    assert.equal(res.success, true);
    assert.equal(res.output, 'fixed');
    assert.deepEqual(plain(res.envelope), { text: 'fixed' });
});

test('an mcp-resource ref of an unknown server fails the node', async () => {
    const { ed, proxied } = makeRunner({ servers: [], replies: [
        call('p', 'pass_on', { files: [{ name: 'm.json', ref: 'mcp-resource://codemap/codemap://export/t/m.json', type: 'application/json' }] }),
        done('never'),
    ] });
    const res = await ed._runNodeAsChatUnit(node(undefined), 'go');
    assert.equal(res.success, false);
    assert.match(res.output, /codemap/);
    assert.match(res.output, /unknown MCP server/);
    assert.equal(proxied.length, 0);
});

test('an mcp-resource ref is read through the proxy with the user\'s server id', async () => {
    const { ed, proxied } = makeRunner({ servers: [{ id: 4, name: 'CodeMap' }],
        resources: {
            'codemap://export/t/m.json': { uri: 'codemap://export/t/m.json', mimeType: 'application/json', text: '{"m":1}' },
            'codemap://export/t/l.png': { uri: 'codemap://export/t/l.png', mimeType: 'image/png', blob: Buffer.from([0x89, 0x50]).toString('base64') },
        },
        replies: [
            call('p', 'pass_on', { files: [
                { name: 'm.json', ref: 'mcp-resource://codemap/codemap://export/t/m.json', type: 'application/json' },
                { name: 'l.png', ref: 'mcp-resource://codemap/codemap://export/t/l.png', type: 'image/png' },
            ] }),
            done('ok'),
        ] });
    const res = await ed._runNodeAsChatUnit(node(undefined), 'go');
    assert.equal(res.success, true);
    assert.deepEqual(proxied.map(p => [p.endpoint, p.action, p.server_id, p.user_id, p.jsonrpc.method, p.jsonrpc.params.uri]), [
        ['/mcp/proxy', 'proxy', 4, 'u1', 'resources/read', 'codemap://export/t/m.json'],
        ['/mcp/proxy', 'proxy', 4, 'u1', 'resources/read', 'codemap://export/t/l.png'],
    ]);
    assert.equal(res.envelope.files[0].content, '{"m":1}');
    assert.deepEqual([...res.envelope.files[1].content], [0x89, 0x50]);
});

test('an mcp-resource ref the server cannot read fails the node', async () => {
    const { ed } = makeRunner({ servers: [{ id: 4, name: 'codemap' }], replies: [
        call('p', 'pass_on', { files: [{ name: 'm.json', ref: 'mcp-resource://codemap/codemap://gone', type: 'application/json' }] }),
    ] });
    const res = await ed._runNodeAsChatUnit(node(undefined), 'go');
    assert.equal(res.success, false);
    assert.match(res.output, /m\.json.*unknown resource/);
});

// Start -> A -> B -> Output
const conn = (id) => ({ connections: [{ node: String(id) }] });
const graph = (bData) => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
    2: { id: 2, name: 'agent', data: { agent_name: 'A', instructions: 'a', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(3) } },
    3: { id: 3, name: 'agent', data: { agent_name: 'B', instructions: 'b', provider: 'openai', ...bData }, inputs: { input_1: conn(2) }, outputs: { output_1: conn(4) } },
    4: { id: 4, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(3) }, outputs: {} },
});
const runGraph = async (r, nodes) => {
    r.ed.editor = { drawflow: { drawflow: { Home: { data: nodes } } } };
    return r.ed.executeWorkflowInBrowser('the prompt', { conversation: true });
};

test('the receiver\'s input is the block; scripts get files and data.json', async () => {
    const r = makeRunner({ skills: SKILLS, replies: [
        call('p', 'pass_on', { text: 'hello', data: { k: 1 } }), done('A done'),
        call('a', 'run_skill_script', { script: 'create.py' }), done('B done'),
    ] });
    const out = await runGraph(r, graph({ skills: [{ dir_name: 'html', order: 1 }] }));
    assert.equal(r.bodies[0].message, 'the prompt');
    assert.ok(r.bodies[2].message.startsWith('Input from node "A":'), r.bodies[2].message);
    assert.match(r.bodies[2].message, /hello/);
    assert.match(r.bodies[2].message, /data: \{"k":1\}/);
    assert.equal(r.runs[0].inputFiles['/scratch/input/A/data.json'], '{"k":1}');
    assert.equal(r.ed.nodeExecutionData['2'].envelope.text, 'hello');
    assert.deepEqual(plain(r.ed.nodeExecutionData['3'].inputEnvelopes.map(e => [e.name, e.envelope.data])), [['A', { k: 1 }]]);
    assert.equal(out.node_outputs['2'], 'hello');             // the text passed on is what A shows
    assert.equal(out.output, 'B done');
});

test('no pass_on and no declaration: the receiver gets today\'s text', async () => {
    const r = makeRunner({ replies: [done('plain A'), done('plain B')] });
    const out = await runGraph(r, graph({}));
    assert.equal(r.bodies[1].message, '## A\nplain A');
    assert.deepEqual(plain(r.ed.nodeExecutionData['2'].envelope), { text: 'plain A' });
    assert.equal(out.output, 'plain B');
});

test('a declared result reaches a plain agent as the block, with its view inline', async () => {
    const r = makeRunner({ skills: SKILLS, nodeOutput: () => ({ 'index.md': '# Hi', 'm.json': '{}', '_summary.txt': 'two files' }),
        replies: [call('a', 'run_skill_script', { script: 'create.py' }), done('A done'), done('B done')] });
    const nodes = graph({});
    nodes[2].data.skills = [{ dir_name: 'html', order: 1 }];
    const out = await runGraph(r, nodes);
    const msg = r.bodies[2].message;
    assert.ok(msg.startsWith('Input from node "A":\ntwo files\nfiles (in /scratch/input/A/): '), msg);
    assert.ok(msg.endsWith('\n\nindex.md:\n# Hi'), msg);
    assert.equal(out.node_outputs['2'], 'two files');           // the declared summary is A's text
});

test('a swarm turn hands off in its conversation: no pass_on, no handoff line', async () => {
    const { ed, bodies, ctx } = makeRunner({ replies: [done('answer')] });
    await ed._runNodeAsChatUnit(node(undefined), 'hi', { handoffStyle: 'swarm' });
    assert.equal('client_tools' in bodies[0], false);
    assert.ok(!bodies[0].system_prompt.includes(ctx.NodeEnvelope.INSTRUCTION_LINE));
});

test('an empty reply after a pass_on is not a failure: the passed text is the output', async () => {
    const { ed } = makeRunner({ replies: [call('p', 'pass_on', { text: 'the result' }), done('')] });
    const res = await ed._runNodeAsChatUnit(node(undefined), 'go');
    assert.equal(res.success, true);
    assert.equal(res.output, 'the result');
});

test('a sender that passed only data: the receiver\'s block has no text line and never the reply', async () => {
    const r = makeRunner({ replies: [call('p', 'pass_on', { data: { k: 1 } }), done('A reply'), done('B done')] });
    const out = await runGraph(r, graph({}));
    assert.equal(r.bodies[2].message, 'Input from node "A":\ndata: {"k":1} (also in /scratch/input/A/data.json)');
    assert.equal(out.node_outputs['2'], 'A reply');            // shown on A, not passed on
});

test('an empty pass_on: the receiver gets nothing from the sender, not its reply', async () => {
    const r = makeRunner({ replies: [call('p', 'pass_on', {}), done('A reply'), done('B done')] });
    await runGraph(r, graph({}));
    assert.ok(!r.bodies[2].message.includes('A reply'), r.bodies[2].message);
});
