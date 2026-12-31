import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The editor passes typed envelopes between nodes (docs/superpowers/specs/2026-11-27-workflow-explicit-handoff-design.md):
// pass_on is offered on every round, answered in the browser, and the receiver reads the sender's envelope as an
// explicit "Input from node" block; its scripts get the files and data.json. Same harness as
// workflow-skill-steps-run.test.mjs (fake /chat, fake skill runner), plus a fake MCP client and a graph.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-frontmatter.js', 'agent-turn.js', 'skill-pick.js', 'node-output.js', 'node-envelope.js', 'skill-steps.js', 'decision-routing.js', 'code-node.js', 'last-run.js'];
const editorSrc = read('workflow-editor.js');

function makeRunner({ replies, skills = {}, nodeOutput = () => null, servers = [], resources = {}, stdout = () => 'ok' }) {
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
            return { exitCode: 0, stdout: stdout(a, runs.length), stderr: '', outputs: {}, nodeOutput: nodeOutput(a, runs.length) };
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

// A failed node stops the chain (spec goal A). highlightNode is recorded to see which nodes were skipped.
const skippedIn = (r) => r.lit.filter(([, state]) => state === 'skipped').map(([id]) => String(id));
const recording = (r) => { r.lit = []; r.ed.highlightNode = (id, state) => r.lit.push([id, state]); return r; };

test('a failed node skips the nodes after it and the run names it', async () => {
    const r = recording(makeRunner({ servers: [], replies: [
        call('p', 'pass_on', { files: [{ name: 'm.json', ref: 'mcp-resource://codemap/codemap://x/m.json', type: 'application/json' }] }),
    ] }));
    const out = await runGraph(r, graph({}));
    assert.equal(r.bodies.length, 1);                          // B never asked the model
    assert.deepEqual(skippedIn(r).sort(), ['3', '4']);
    assert.equal(r.ed.nodeExecutionData['3'].output, undefined);
    assert.equal(out.node_outputs['3'], '');
    assert.match(out.output, /^A failed: .*unknown MCP server/);
    assert.equal(out.success, false);
});

test('a STOP: last line fails the node', async () => {
    const r = recording(makeRunner({ replies: [done('Looked everywhere.\nSTOP: no index found\n'), done('never')] }));
    const out = await runGraph(r, graph({}));
    assert.equal(r.bodies.length, 1);
    assert.ok(r.lit.some(([id, state]) => String(id) === '2' && state === 'error'));
    assert.deepEqual(skippedIn(r).sort(), ['3', '4']);
    assert.equal(r.ed.nodeExecutionData['2'].success, false);
    assert.equal(r.ed._wfEnvelopes['2'], null);                // a failed node passes nothing on
    assert.equal(out.output, 'A failed: STOP: no index found');
    assert.equal(out.success, false);
});

test('a node with two parents is skipped when one failed', async () => {
    // Start -> A, Start -> C; A -> B, C -> B; B -> Output. A stops, C succeeds: B is skipped.
    const two = (id1, id2) => ({ connections: [{ node: String(id1) }, { node: String(id2) }] });
    const nodes = {
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: two(2, 5) } },
        2: { id: 2, name: 'agent', data: { agent_name: 'A', instructions: 'INSTR_A', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(3) } },
        5: { id: 5, name: 'agent', data: { agent_name: 'C', instructions: 'INSTR_C', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(3) } },
        3: { id: 3, name: 'agent', data: { agent_name: 'B', instructions: 'INSTR_B', provider: 'openai' }, inputs: { input_1: two(2, 5) }, outputs: { output_1: conn(4) } },
        4: { id: 4, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(3) }, outputs: {} },
    };
    const reply = (b) => (b.system_prompt.includes('INSTR_A') ? done('STOP: bad input') : done('C ok'));
    const r = recording(makeRunner({ replies: [reply, reply, reply] }));
    const out = await runGraph(r, nodes);
    assert.equal(r.bodies.length, 2);                          // A and C ran, B did not
    assert.ok(!r.bodies.some(b => b.system_prompt.includes('INSTR_B')));
    assert.deepEqual(skippedIn(r).sort(), ['3', '4']);
    assert.equal(out.node_outputs['5'], 'C ok');
    assert.equal(out.output, 'A failed: STOP: bad input');
    assert.equal(out.success, false);
});

// Code and playbook nodes pass envelopes too (spec: they map their existing output to the same shape).
const withMiddle = (data) => {
    const nodes = graph({});
    nodes[2] = { ...nodes[2], name: data.type, data };
    return nodes;
};

test('a code node whose result is a JSON object passes it on as data', async () => {
    const r = makeRunner({ replies: [done('B done')] });
    r.ed._runNodeAsCodeUnit = async () => ({ ok: true, route: 'next', output_text: '{"n":2}', stdout: '', tool_calls: [] });
    const out = await runGraph(r, withMiddle({ type: 'code', name: 'C', exits: ['next'] }));
    assert.deepEqual(plain(r.ed._wfEnvelopes['2']), { data: { n: 2 } });
    assert.equal(r.bodies[0].message, 'Input from node "C":\ndata: {"n":2} (also in /scratch/input/C/data.json)');
    assert.equal(out.node_outputs['2'], '{"n":2}');            // what the node shows is unchanged
    assert.equal(out.output, 'B done');
});

test('a code node whose result is text passes it on as text: the receiver\'s input is today\'s', async () => {
    const r = makeRunner({ replies: [done('B done')] });
    r.ed._runNodeAsCodeUnit = async () => ({ ok: true, route: 'next', output_text: 'plain result', stdout: '', tool_calls: [] });
    await runGraph(r, withMiddle({ type: 'code', name: 'C', exits: ['next'] }));
    assert.deepEqual(plain(r.ed._wfEnvelopes['2']), { text: 'plain result' });
    assert.equal(r.bodies[0].message, '## C\nplain result');
});

test('a playbook node passes its text on as text', async () => {
    const r = makeRunner({ replies: [done('B done')] });
    r.ed._runNodeAsPlaybookUnit = async () => ({ success: true, output: 'pb text', exit: null });
    await runGraph(r, withMiddle({ type: 'playbook', name: 'P' }));
    assert.deepEqual(plain(r.ed._wfEnvelopes['2']), { text: 'pb text' });
    assert.equal(r.bodies[0].message, '## P\npb text');
});

test('the start node passes the prompt, with no envelope', async () => {
    const r = makeRunner({ replies: [done('A'), done('B')] });
    await runGraph(r, graph({}));
    assert.equal(r.ed._wfEnvelopes['1'], undefined);
    assert.equal(r.bodies[0].message, 'the prompt');
});

test('every node reachable from a failed node is skipped, even one a live node also feeds', async () => {
    // Start -> A -> B -> D -> Output, Start -> E -> D. A stops: B and D are skipped, D never answers from E alone.
    const two = (id1, id2) => ({ connections: [{ node: String(id1) }, { node: String(id2) }] });
    const nodes = {
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: two(2, 6) } },
        2: { id: 2, name: 'agent', data: { agent_name: 'A', instructions: 'INSTR_A', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(3) } },
        3: { id: 3, name: 'agent', data: { agent_name: 'B', instructions: 'INSTR_B', provider: 'openai' }, inputs: { input_1: conn(2) }, outputs: { output_1: conn(5) } },
        6: { id: 6, name: 'agent', data: { agent_name: 'E', instructions: 'INSTR_E', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(5) } },
        5: { id: 5, name: 'agent', data: { agent_name: 'D', instructions: 'INSTR_D', provider: 'openai' }, inputs: { input_1: two(3, 6) }, outputs: { output_1: conn(4) } },
        4: { id: 4, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(5) }, outputs: {} },
    };
    const reply = (b) => (b.system_prompt.includes('INSTR_A') ? done('STOP: no index') : done('other ok'));
    const r = recording(makeRunner({ replies: [reply, reply, reply, reply] }));
    const out = await runGraph(r, nodes);
    assert.ok(!r.bodies.some(b => b.system_prompt.includes('INSTR_D') || b.system_prompt.includes('INSTR_B')));
    assert.deepEqual(skippedIn(r).sort(), ['3', '4', '5']);
    assert.equal(out.node_outputs['6'], 'other ok');
    assert.equal(out.output, 'A failed: STOP: no index');
    assert.equal(out.success, false);
});

test('an Output with a live second parent is skipped when the other failed: the run names the failed node', async () => {
    // Start -> A -> Output, Start -> E -> Output.
    const two = (id1, id2) => ({ connections: [{ node: String(id1) }, { node: String(id2) }] });
    const nodes = {
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: two(2, 6) } },
        2: { id: 2, name: 'agent', data: { agent_name: 'A', instructions: 'INSTR_A', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(4) } },
        6: { id: 6, name: 'agent', data: { agent_name: 'E', instructions: 'INSTR_E', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(4) } },
        4: { id: 4, name: 'output', data: { type: 'output' }, inputs: { input_1: two(2, 6) }, outputs: {} },
    };
    const reply = (b) => (b.system_prompt.includes('INSTR_A') ? done('STOP: no index') : done('E ok'));
    const r = makeRunner({ replies: [reply, reply] });
    const out = await runGraph(r, nodes);
    assert.equal(out.output, 'A failed: STOP: no index');
    assert.equal(out.success, false);
});

test('a failed code node stops the chain and the run names it', async () => {
    const r = recording(makeRunner({ replies: [done('never')] }));
    r.ed._runNodeAsCodeUnit = async () => ({ ok: false, error: 'ValueError: bad row', stdout: '', tool_calls: [] });
    const out = await runGraph(r, withMiddle({ type: 'code', name: 'C', exits: ['next'] }));
    assert.equal(r.bodies.length, 0);
    assert.deepEqual(skippedIn(r).sort(), ['3', '4']);
    assert.equal(r.ed._wfEnvelopes['2'], null);
    assert.equal(out.output, 'C failed: ValueError: bad row');
    assert.equal(out.success, false);
});

test('a code node taking an unwired exit still ends the branch: not a failure, no failure text', async () => {
    const r = recording(makeRunner({ replies: [done('never')] }));
    r.ed._runNodeAsCodeUnit = async () => ({ ok: true, route: 'none', output_text: 'nothing to do', stdout: '', tool_calls: [] });
    const nodes = withMiddle({ type: 'code', name: 'C', exits: ['next', 'none'] });
    const out = await runGraph(r, nodes);
    assert.equal(r.bodies.length, 0);
    assert.equal(out.output, '');
    assert.equal(out.success, true);
});

test('a swarm turn that answers without handing off succeeds, though it holds handoff targets', async () => {
    const { ed } = makeRunner({ replies: [done('Here is your answer.')] });
    const res = await ed._runNodeAsChatUnit(node(undefined), 'hi', { handoffStyle: 'swarm', dispatchTargets: [{ id: '7', name: 'Billing' }] });
    assert.equal(res.success, true, res.output);
    assert.equal(res.output, 'Here is your answer.');
});

test('the Input tab model says plainly when a sender passed nothing', async () => {
    const r = makeRunner({ replies: [call('p', 'pass_on', {}), done('A reply'), done('B done')] });
    await runGraph(r, graph({}));
    const model = r.ed._wfInputTabModel(3);
    assert.equal(model.length, 1);
    assert.equal(model[0].title, 'Received from A');
    assert.equal(model[0].message, 'Nothing received from A');
    assert.deepEqual(plain(model[0].parts), []);
});

test('the Input tab model lists what a sender passed', async () => {
    const r = makeRunner({ replies: [call('p', 'pass_on', { text: 'hello', data: { k: 1 } }), done('A'), done('B')] });
    await runGraph(r, graph({}));
    const model = r.ed._wfInputTabModel(3);
    assert.deepEqual(plain(model[0].parts.map(p => p.kind)), ['text', 'json']);
    assert.equal(model[0].message, null);
});

// ---- Final-review fixes ----

test('a file link downloads as application/octet-stream, never the type the model passed', () => {
    const { ed, ctx } = makeRunner({ replies: [] });
    const blobs = [];
    const el = () => ({ style: {}, children: [], appendChild(c) { this.children.push(c); }, setAttribute() {}, insertAdjacentElement() {}, textContent: '' });
    ctx.document = { getElementById: () => null, createElement: el, createTextNode: (t) => ({ t }) };
    ctx.Blob = class { constructor(parts, opts) { blobs.push(opts); } };
    ctx.URL = { createObjectURL: () => 'blob:x' };
    ed.t = (k) => k;
    const anchor = el();
    ed._renderFilesBox('box', anchor, [{ title: null, parts: [{ kind: 'files', title: 'Files', value: [
        { name: 'evil.html', type: 'text/html', size: 20, ref: 'node-output:/evil.html', content: '<script>x()</script>' },
    ] }] }], null);
    assert.equal(blobs.length, 1);
    assert.equal(blobs[0].type, 'application/octet-stream');
});

// Start -> D (LLM dispatcher) -> X, Y
const dispGraph = () => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: { connections: [{ node: '2' }] } } },
    2: { id: 2, name: 'agent', data: { agent_name: 'D', instructions: 'INSTR_D', provider: 'openai', agent_type: 'dispatcher', settings: { routing_mode: 'llm' } },
        inputs: { input_1: conn(1) }, outputs: { output_1: { connections: [{ node: '3' }, { node: '4' }] } } },
    3: { id: 3, name: 'agent', data: { agent_name: 'X', instructions: 'INSTR_X', provider: 'openai' }, inputs: { input_1: conn(2) }, outputs: {} },
    4: { id: 4, name: 'agent', data: { agent_name: 'Y', instructions: 'INSTR_Y', provider: 'openai' }, inputs: { input_1: conn(2) }, outputs: {} },
});
const byNode = (map) => (b) => { for (const [k, v] of Object.entries(map)) if (b.system_prompt.includes(k)) return typeof v === 'function' ? v(b) : v; throw new Error('unexpected'); };

const NO_ROUTE = 'Error: dispatcher "D" did not route the request. Expected a route_to call with target in [X, Y].';
const stopsBranches = async (dispatcherReply) => {
    const reply = byNode({ INSTR_D: dispatcherReply, INSTR_X: done('X ok'), INSTR_Y: done('Y ok') });
    const r = recording(makeRunner({ replies: [reply, reply, reply] }));
    const events = [];
    r.ed.editor = { drawflow: { drawflow: { Home: { data: dispGraph() } } } };
    const out = await r.ed.executeWorkflowInBrowser('the prompt', { conversation: true, onProgress: (e) => events.push(e) });
    assert.ok(!r.bodies.some(b => b.system_prompt.includes('INSTR_X')));
    assert.ok(!r.bodies.some(b => b.system_prompt.includes('INSTR_Y')));
    assert.deepEqual(skippedIn(r).map(String).sort(), ['3', '4']);
    assert.equal(r.ed.nodeExecutionData['2'].success, false);
    assert.equal(r.ed.nodeExecutionData['2'].output, NO_ROUTE);
    assert.ok(r.lit.some(([id, state]) => String(id) === '2' && state === 'error'));
    assert.equal(events.find(e => e.type === 'node_complete').success, false);
    assert.equal(out.success, false);
};

test('an LLM dispatcher that does not route stops its branches: neither runs, the node and the run fail', async () => {
    await stopsBranches(call('r', 'route_to', { target: 'Nobody' }));
});

test('an LLM dispatcher that answers in prose (no route_to call) stops its branches', async () => {
    await stopsBranches(done('I think X or Y.'));
});

test('a node run starts without the previous run\'s envelope and reply (route path)', async () => {
    // The previous run of the same dispatcher ended with a STOP: reply; this run routes.
    const nodes = dispGraph();
    const targets = [{ id: 3, name: 'X' }, { id: 4, name: 'Y' }];
    const { ed } = makeRunner({ replies: [done('Nothing fits.\nSTOP: no branch'), call('r', 'route_to', { target: 'X' })] });
    await ed._runNodeAsChatUnit(nodes[2], 'go', { dispatchTargets: targets });
    assert.ok(ed.nodeExecutionData['2'].llmResponse);
    const res = await ed._runNodeAsChatUnit(nodes[2], 'go', { dispatchTargets: targets });
    assert.equal(res.route.name, 'X');
    assert.equal(ed.nodeExecutionData['2'].envelope, null);
    assert.equal(ed.nodeExecutionData['2'].llmResponse, null);
});

test('a second graph run of a routing dispatcher is not failed by the first run\'s STOP: reply', async () => {
    const r = makeRunner({ replies: [byNode({ INSTR_D: done('Nothing fits.\nSTOP: no branch') })] });
    assert.equal((await runGraph(r, dispGraph())).success, false);
    const second = byNode({ INSTR_D: call('r', 'route_to', { target: 'X' }), INSTR_X: done('X ok') });
    const asked = [];
    r.ctx.fetch = async (url, opts) => { const b = JSON.parse(opts.body); asked.push(b.system_prompt.slice(0, 7)); return { ok: true, json: async () => second(b) }; };
    const out2 = await runGraph(r, dispGraph());
    assert.equal(r.ed.nodeExecutionData['2'].success, true);
    assert.equal(out2.node_outputs['3'], 'X ok');
    assert.ok(!/failed/.test(out2.output));
    assert.deepEqual(asked, ['INSTR_D', 'INSTR_X']);
});

const declaring = (calls) => ({
    pending_client_tool_call: true, pending_tool_calls: calls, assistant_text: '',
    node_output: { server: 'codemap', summary: 'exported', files: [
        { path: 'm.json', uri: 'codemap://export/t/m.json', text: '{"m":1}' },
        { path: 'l.json', uri: 'codemap://export/t/l.json', text: '{"l":2}' },
    ] },
});
const relist = [
    { name: 'm.json', ref: 'mcp-resource://codemap/codemap://export/t/m.json', type: 'application/json' },
    { name: 'l.json', ref: 'mcp-resource://codemap/codemap://export/t/l.json', type: 'application/json' },
];

test('a pass_on re-listing declared files reuses their content: no MCP read', async () => {
    const { ed, proxied } = makeRunner({ servers: [{ id: 4, name: 'codemap' }], replies: [
        declaring([]), call('p', 'pass_on', { text: 'picked', files: relist }), done('ok'),
    ] });
    // The declaration arrives on a tool round; pass_on comes on the next one.
    const res = await ed._runNodeAsChatUnit(node(undefined), 'go');
    assert.equal(res.success, true, res.output);
    assert.equal(proxied.length, 0);
    assert.deepEqual(plain(res.envelope.files.map(f => [f.name, f.content])), [['m.json', '{"m":1}'], ['l.json', '{"l":2}']]);
});

test('a robot workflow (no user servers) re-listing a declared ref succeeds', async () => {
    const { ed, proxied } = makeRunner({ servers: [], replies: [
        declaring([{ id: 'p', name: 'pass_on', input: { files: [relist[0]] } }]), done('ok'),
    ] });
    const res = await ed._runNodeAsChatUnit(node(undefined), 'go');
    assert.equal(res.success, true, res.output);
    assert.equal(proxied.length, 0);
    assert.equal(res.envelope.files[0].content, '{"m":1}');
});

test('a pass_on in the same round as the script that writes its node-output file succeeds', async () => {
    const { ed, bodies } = makeRunner({ skills: SKILLS,
        nodeOutput: () => ({ 'r.json': '{"r":1}' }),
        replies: [
            { pending_client_tool_call: true, assistant_text: '', pending_tool_calls: [
                { id: 'p', name: 'pass_on', input: { files: [{ name: 'r.json', ref: 'node-output:/r.json', type: 'application/json' }] } },
                { id: 'a', name: 'run_skill_script', input: { script: 'create.py' } },
            ] },
            done('done'),
        ] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }]), 'go');
    assert.equal(res.success, true, res.output);
    assert.deepEqual(plain(res.envelope.files.map(f => [f.name, f.content])), [['r.json', '{"r":1}']]);
    // The tool results keep the order of the calls.
    const tools = bodies[1].conversation_history.filter(t => t.role === 'tool').map(t => t.name);
    assert.deepEqual(tools, ['pass_on', 'run_skill_script']);
});

test('a node sends older rounds shortened but keeps its own history whole', async () => {
    const stdout = 'y'.repeat(25000);                         // over the 20 KB a shortening pass must save
    const { ed, bodies } = makeRunner({ skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), call('b', 'run_skill_script', { script: 'create.py' }),
        call('c', 'run_skill_script', { script: 'create.py' }), call('d', 'run_skill_script', { script: 'create.py' }),
        call('e', 'run_skill_script', { script: 'create.py' }), done('done'),
    ] });
    ed._runSkillPooledOrMain = async () => ({ exitCode: 0, stdout, stderr: '', outputs: {} });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }]), 'go');
    assert.equal(res.success, true);
    const firstTool = (b) => b.conversation_history.find(t => t.role === 'tool').content;
    assert.match(firstTool(bodies[4]), /KB omitted: shown in an earlier round/);
    assert.ok(!/KB omitted/.test(firstTool(bodies[2])));       // 3 rounds so far: all whole
    const whole = res.history.find(t => t.role === 'tool').content;
    assert.ok(!/KB omitted/.test(whole));
    assert.ok(whole.includes(stdout));
});

// ---- Debug mode: a node runs (its output is kept) or reuses its last output ----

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
const debugRunner = (opts, { debug = true, root = fakeDir() } = {}) => {
    const r = recording(makeRunner(opts));
    r.ed.debugMode = debug;
    r.ctx.TextEncoder = TextEncoder;   // a browser has both; the vm context does not
    r.ctx.TextDecoder = TextDecoder;
    r.root = root;
    r.ctx.localFs = { getRootHandle: async () => root };
    return r;
};
// Node A (id 2) with a cache key; `flags` adds reuse / run_again.
const nodeA = (nodes, flags = {}) => { nodes[2].data = { ...nodes[2].data, uid: 'uA', ...flags }; return nodes; };
const reuseA = (nodes) => nodeA(nodes, { reuse: true });
const logOf = (r, id) => (r.ed.nodeExecutionData[id]?.activity || []).map(a => a.message);
const KEPT_AT = '2026-11-20T10:00:00.000Z';
// A kept output records its node's settings (config_hash): a fake cache carries the hash of the node as the test builds it.
const hashOf = (r, data) => r.ctx.LastRun.configHash(data);
const keepA = (r, env = { text: 'kept' }) => r.ctx.LastRun.save(r.root, 5, 'uA', env, new Date(KEPT_AT),
    { config_hash: hashOf(r, graph({})[2].data) });

test('debug mode on, a kept output and no Run again: the node is reused although Reuse is off, the next node reads the kept envelope', async () => {
    const r = debugRunner({ replies: [done('B done')] });
    await keepA(r, { text: 'kept', data: { k: 1 },
        files: [{ name: 'r.json', ref: 'node-output:/r.json', type: 'application/json', content: '{"r":1}' }] });
    const nodes = nodeA(graph({}));
    assert.equal(nodes[2].data.reuse, undefined);
    const out = await runGraph(r, nodes);
    assert.equal(r.bodies.length, 1);                          // only B asked the model
    const msg = r.bodies[0].message;
    assert.ok(msg.startsWith('Input from node "A":\nkept\ndata: {"k":1}'), msg);
    assert.match(msg, /files \(in \/scratch\/input\/A\/\): r\.json/);
    assert.deepEqual(plain(r.ed._wfEnvelopes['2']), { text: 'kept', data: { k: 1 },
        files: [{ name: 'r.json', ref: 'node-output:/r.json', type: 'application/json', content: '{"r":1}' }] });
    assert.equal(r.ed._wfStagedFor(3)['/scratch/input/A/r.json'], '{"r":1}');
    const nd = r.ed.nodeExecutionData['2'];
    assert.equal(nd.success, true);
    assert.equal(nd.envelope.text, 'kept');
    assert.equal(nd.reusedAt, KEPT_AT);
    const date = r.ed._wfReuseDate(KEPT_AT);
    assert.ok(logOf(r, '2').includes(`reused last output (${date}, 1 files)`), logOf(r, '2').join(' | '));
    assert.equal(r.ed._wfOutputTabMessage('2'), `Reused from the run of ${date}`);
    assert.ok(r.lit.some(([id, state]) => String(id) === '2' && state === 'completed'));
    assert.equal(out.node_outputs['2'], 'kept');
    assert.equal(out.output, 'B done');
    assert.equal(out.success, true);
});

test('a reused node is not kept again: its cache keeps the earlier date', async () => {
    const r = debugRunner({ replies: [done('B done')] });
    await keepA(r);
    await runGraph(r, nodeA(graph({})));
    assert.equal((await r.ctx.LastRun.load(r.root, 5, 'uA')).produced_at, KEPT_AT);
});

test('debug mode on, a reused node reads its kept output once', async () => {
    const r = debugRunner({ replies: [done('B done')] });
    await keepA(r);
    const load = r.ctx.LastRun.load;
    let loadsOfA = 0;
    r.ctx.LastRun.load = async (root, wf, key) => { if (key === 'uA') loadsOfA++; return load(root, wf, key); };
    await runGraph(r, nodeA(graph({})));
    assert.equal(loadsOfA, 1);
    assert.equal(r.ed._wfOutputs['2'], 'kept');
});

test('debug mode on, nothing kept: the node runs (no failure) and is kept; the next run reuses it', async () => {
    const root = fakeDir();
    const r1 = debugRunner({ replies: [done('A ran'), done('B done')] }, { root });
    const out1 = await runGraph(r1, nodeA(graph({})));
    assert.equal(out1.success, true);
    assert.equal(r1.bodies.length, 2);
    assert.equal(r1.ed.nodeExecutionData['2'].reusedAt, undefined);
    assert.equal((await r1.ctx.LastRun.load(root, 5, 'uA')).text, 'A ran');
    const r2 = debugRunner({ replies: [done('B again')] }, { root });
    const out2 = await runGraph(r2, nodeA(graph({ run_again: true })));   // B was kept too: Run again makes it run
    assert.equal(r2.bodies.length, 1, 'only B asked the model');
    assert.ok(r2.ed.nodeExecutionData['2'].reusedAt, 'A is reused on the second run');
    assert.equal(r2.ed._wfOutputs['2'], 'A ran');
    assert.equal(out2.output, 'B again');
});

test('debug mode on, Run again: the node runs although an output is kept, and its new output replaces it', async () => {
    const r = debugRunner({ replies: [done('A new'), done('B done')] });
    await keepA(r);
    const out = await runGraph(r, nodeA(graph({}), { run_again: true }));
    assert.equal(out.success, true);
    assert.equal(r.bodies.length, 2);
    assert.equal(out.node_outputs['2'], 'A new');
    assert.equal(r.ed.nodeExecutionData['2'].reusedAt, undefined);
    const kept = await r.ctx.LastRun.load(r.root, 5, 'uA');
    assert.equal(kept.text, 'A new');
    assert.notEqual(kept.produced_at, KEPT_AT);
});

test('debug mode on, Run again and the run fails: the good kept output is not replaced', async () => {
    const r = debugRunner({ replies: [done('Looked.\nSTOP: no index'), done('never')] });
    await keepA(r);
    const out = await runGraph(r, nodeA(graph({}), { run_again: true }));
    assert.equal(out.success, false);
    const kept = await r.ctx.LastRun.load(r.root, 5, 'uA');
    assert.equal(kept.text, 'kept');
    assert.equal(kept.produced_at, KEPT_AT);
});

test('debug mode on: Reuse last output is ignored (a node with nothing kept runs)', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B done')] });
    const out = await runGraph(r, reuseA(graph({})));
    assert.equal(out.success, true);
    assert.equal(out.node_outputs['2'], 'A ran');
});

test('debug mode off, Reuse on with a kept output: the node is reused', async () => {
    const r = debugRunner({ replies: [done('B done')] }, { debug: false });
    await keepA(r);
    const out = await runGraph(r, reuseA(graph({ uid: 'uB' })));
    assert.equal(r.bodies.length, 1);
    assert.equal(out.node_outputs['2'], 'kept');
    assert.equal(r.ed.nodeExecutionData['2'].reusedAt, KEPT_AT);
    assert.equal(out.output, 'B done');
    assert.equal(await r.ctx.LastRun.load(r.root, 5, 'uB'), null, 'nothing is kept outside debug mode');
});

test('debug mode off, Reuse on with nothing kept: the node fails with the message and the next node is skipped', async () => {
    const r = debugRunner({ replies: [done('never')] }, { debug: false });
    const out = await runGraph(r, reuseA(graph({})));
    assert.equal(r.bodies.length, 0);
    assert.deepEqual(skippedIn(r).sort(), ['3', '4']);
    assert.ok(r.lit.some(([id, state]) => String(id) === '2' && state === 'error'));
    assert.equal(r.ed._wfEnvelopes['2'], null);
    assert.equal(r.ed.nodeExecutionData['2'].success, false);
    assert.equal(out.output, 'A failed: no earlier output to reuse: run it once with Reuse off');
    assert.equal(out.success, false);
});

test('debug mode off, Reuse on and no folder granted: the node fails with the message', async () => {
    const r = debugRunner({ replies: [done('never')] }, { debug: false });
    r.ctx.localFs = { getRootHandle: async () => null };
    const out = await runGraph(r, reuseA(graph({})));
    assert.equal(r.bodies.length, 0);
    assert.equal(out.output, 'A failed: no earlier output to reuse: run it once with Reuse off');
});

test('debug mode off, Run again is ignored and Reuse off: the node runs over a kept output, and nothing is kept', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B done')] }, { debug: false });
    await keepA(r);
    const out = await runGraph(r, nodeA(graph({ uid: 'uB' }), { run_again: true }));
    assert.equal(r.bodies.length, 2);
    assert.equal(out.node_outputs['2'], 'A ran');
    const kept = await r.ctx.LastRun.load(r.root, 5, 'uA');
    assert.equal(kept.text, 'kept');
    assert.equal(kept.produced_at, KEPT_AT);
    assert.equal(await r.ctx.LastRun.load(r.root, 5, 'uB'), null);
});

test('debug mode off, Reuse off: the node runs and nothing is written to the folder', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B done')] }, { debug: false });
    const out = await runGraph(r, nodeA(graph({})));
    assert.equal(r.bodies.length, 2);
    assert.equal(out.node_outputs['2'], 'A ran');
    assert.equal(r.root.dirs.size, 0);
    assert.equal(r.root.files.size, 0);
});

test('debug mode on, a code node with a kept output is reused (not run)', async () => {
    const r = debugRunner({ replies: [done('B done')] });
    await r.ctx.LastRun.save(r.root, 5, 'uC', { data: { n: 7 } }, new Date(KEPT_AT),
        { config_hash: hashOf(r, { type: 'code', name: 'C', uid: 'uC', exits: ['next'] }) });
    let ran = 0;
    r.ed._runNodeAsCodeUnit = async () => { ran++; return { ok: true, route: 'next', output_text: '{"n":2}', stdout: '', tool_calls: [] }; };
    await runGraph(r, withMiddle({ type: 'code', name: 'C', uid: 'uC', exits: ['next'] }));
    assert.equal(ran, 0);
    assert.deepEqual(plain(r.ed._wfEnvelopes['2'].data), { n: 7 });
});

test('debug mode, a node that runs and succeeds keeps its envelope', async () => {
    const r = debugRunner({ replies: [call('p', 'pass_on', { text: 'hello', data: { k: 1 } }), done('A done'), done('B done')] });
    const nodes = graph({ uid: 'uB' });
    nodes[2].data.uid = 'uA';
    const out = await runGraph(r, nodes);
    assert.equal(out.success, true);
    const kept = await r.ctx.LastRun.load(r.root, 5, 'uA');
    assert.equal(kept.text, 'hello');
    assert.deepEqual(plain(kept.data), { k: 1 });
    assert.equal((await r.ctx.LastRun.load(r.root, 5, 'uB')).text, 'B done');
});

test('debug mode, a code node and a playbook node that succeed are kept', async () => {
    const r = debugRunner({ replies: [done('B done')] });
    r.ed._runNodeAsCodeUnit = async () => ({ ok: true, route: 'next', output_text: '{"n":2}', stdout: '', tool_calls: [] });
    await runGraph(r, withMiddle({ type: 'code', name: 'C', uid: 'uC', exits: ['next'] }));
    assert.deepEqual(plain((await r.ctx.LastRun.load(r.root, 5, 'uC')).data), { n: 2 });
    const p = debugRunner({ replies: [done('B done')] });
    p.ed._runNodeAsPlaybookUnit = async () => ({ success: true, output: 'pb text', exit: null });
    await runGraph(p, withMiddle({ type: 'playbook', name: 'P', uid: 'uP' }));
    assert.equal((await p.ctx.LastRun.load(p.root, 5, 'uP')).text, 'pb text');
});

test('debug mode, a failed node is not kept', async () => {
    const r = debugRunner({ replies: [done('Looked.\nSTOP: no index'), done('never')] });
    const nodes = graph({});
    nodes[2].data.uid = 'uA';
    await runGraph(r, nodes);
    assert.equal(await r.ctx.LastRun.load(r.root, 5, 'uA'), null);
});

test('a cache write that fails is a warning in the node\'s Activity, never a failure', async () => {
    const broken = { async getDirectoryHandle() { throw new Error('quota exceeded'); } };
    const r = debugRunner({ replies: [done('A ran'), done('B done')] }, { root: broken });
    const nodes = graph({});
    nodes[2].data.uid = 'uA';
    const out = await runGraph(r, nodes);
    assert.equal(out.success, true);
    assert.equal(out.output, 'B done');
    // The folder also failed the read before the run: that is a warning too ("last output unreadable").
    const warn = (r.ed.nodeExecutionData['2'].activity || []).find(a => /last output not kept/.test(a.message));
    assert.ok(warn && warn.level === 'warn' && /quota exceeded/.test(warn.message), logOf(r, '2').join(' | '));
    assert.ok(!(r.ed.nodeExecutionData['2'].activity || []).some(a => a.level === 'error'), 'no red line');
});

test('no folder granted: the run succeeds and the node\'s Activity says its output was not kept', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B done')] });
    r.ctx.localFs = { getRootHandle: async () => null };
    const out = await runGraph(r, graph({}));
    assert.equal(out.success, true);
    assert.ok((r.ed.nodeExecutionData['2'].activity || []).some(a => a.level === 'warn' && /last output not kept/.test(a.message)));
});

test('debug mode, a reused node that declared a view: its plain receiver gets the same message, its Input tab the declared files', async () => {
    const declaringA = () => {
        const nodes = graph({});
        nodes[2].data = { ...nodes[2].data, uid: 'uA', skills: [{ dir_name: 'html', order: 1 }] };
        return nodes;
    };
    const root = fakeDir();
    const r1 = debugRunner({ skills: SKILLS, nodeOutput: () => ({ 'index.md': '# Hi', 'm.json': '{}', '_summary.txt': 'two files' }),
        replies: [call('a', 'run_skill_script', { script: 'create.py' }), done('A done'), done('B done')] }, { root });
    await runGraph(r1, declaringA());
    const produced = r1.bodies[2].message;
    assert.ok(produced.endsWith('\n\nindex.md:\n# Hi'), produced);
    const r2 = debugRunner({ skills: SKILLS, replies: [done('B done')] }, { root });
    const nodes = declaringA();          // debug mode: A's kept output is reused by itself
    nodes[3].data.run_again = true;      // B was kept by the first run too: it runs again
    await runGraph(r2, nodes);
    assert.equal(r2.bodies.length, 1);
    assert.equal(r2.bodies[0].message, produced);
    const tab = (r) => plain(r.ed.nodeExecutionData['3'].inputDeclared.map(({ name, declared }) =>
        [name, declared.summary, declared.view, Object.keys(declared.files).sort()]));
    assert.deepEqual(tab(r2), tab(r1));
    assert.deepEqual(tab(r2), [['A', 'two files', 'index.md', ['index.md', 'm.json']]]);
});

test('debug mode, a reused agent that passed data only and replied "done": its output is "done", as produced', async () => {
    const aToOutput = () => ({
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
        2: { id: 2, name: 'agent', data: { agent_name: 'A', instructions: 'a', provider: 'openai', uid: 'uA' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(4) } },
        4: { id: 4, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(2) }, outputs: {} },
    });
    const root = fakeDir();
    const r1 = debugRunner({ replies: [call('p', 'pass_on', { data: { k: 1 } }), done('done')] }, { root });
    const out1 = await runGraph(r1, aToOutput());
    assert.equal(r1.ed._wfOutputs['2'], 'done');
    assert.equal(out1.output, 'done');
    const r2 = debugRunner({ replies: [] }, { root });
    const out2 = await runGraph(r2, aToOutput());
    assert.equal(r2.bodies.length, 0);
    assert.equal(r2.ed._wfOutputs['2'], 'done');
    assert.equal(r2.ed.nodeExecutionData['2'].output, 'done');
    assert.equal(out2.output, out1.output);
    assert.deepEqual(plain(r2.ed._wfEnvelopes['2'].data), { k: 1 });
});

// ---- Debug mode: a kept output is reused only when every reached parent was reused too (stale input otherwise) ----
const chainABC = (flags = {}) => ({
    1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
    2: { id: 2, name: 'agent', data: { agent_name: 'A', instructions: 'a', provider: 'openai', uid: 'uA', ...(flags.A || {}) }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(3) } },
    3: { id: 3, name: 'agent', data: { agent_name: 'B', instructions: 'b', provider: 'openai', uid: 'uB', ...(flags.B || {}) }, inputs: { input_1: conn(2) }, outputs: { output_1: conn(5) } },
    5: { id: 5, name: 'agent', data: { agent_name: 'C', instructions: 'c', provider: 'openai', uid: 'uC', ...(flags.C || {}) }, inputs: { input_1: conn(3) }, outputs: { output_1: conn(4) } },
    4: { id: 4, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(5) }, outputs: {} },
});
const keepABC = async (r, which = ['uA', 'uB', 'uC']) => {
    const byKey = Object.fromEntries(Object.values(chainABC()).map(n => [n.data.uid, n.data]));
    for (const k of which) await r.ctx.LastRun.save(r.root, 5, k, { text: `${k} kept` }, new Date(KEPT_AT),
        { config_hash: hashOf(r, byKey[k]) });
};

test('debug mode on, A→B→C all kept and none set to Run again: all three are reused', async () => {
    const r = debugRunner({ replies: [] });
    await keepABC(r);
    const out = await runGraph(r, chainABC());
    assert.equal(r.bodies.length, 0);
    for (const id of ['2', '3', '5']) assert.equal(r.ed.nodeExecutionData[id].reusedAt, KEPT_AT, id);
    assert.equal(out.output, 'uC kept');
});

test('debug mode on, A→B→C all kept and A set to Run again: A, B and C all run (B and C not reused) and are kept', async () => {
    const r = debugRunner({ replies: [done('A new'), done('B new'), done('C new')] });
    await keepABC(r);
    const out = await runGraph(r, chainABC({ A: { run_again: true } }));
    assert.equal(r.bodies.length, 3);
    for (const id of ['2', '3', '5']) assert.equal(r.ed.nodeExecutionData[id].reusedAt, undefined, id);
    assert.equal(out.output, 'C new');
    assert.ok(logOf(r, '3').includes('runs again: A ran in this run'), logOf(r, '3').join(' | '));
    assert.ok(logOf(r, '5').includes('runs again: B ran in this run'), logOf(r, '5').join(' | '));
    assert.equal((await r.ctx.LastRun.load(r.root, 5, 'uC')).text, 'C new');
});

test('debug mode on, A→B→C with nothing kept for A: A runs, then B and C run although they are kept', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B ran'), done('C ran')] });
    await keepABC(r, ['uB', 'uC']);
    const out = await runGraph(r, chainABC());
    assert.equal(r.bodies.length, 3);
    assert.equal(r.ed.nodeExecutionData['3'].reusedAt, undefined);
    assert.equal(r.ed.nodeExecutionData['5'].reusedAt, undefined);
    assert.equal(out.output, 'C ran');
});

test('debug mode off, Reuse last output on B: B is reused although A ran (the user asked for it)', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('C ran')] }, { debug: false });
    await keepABC(r);
    const out = await runGraph(r, chainABC({ B: { reuse: true } }));
    assert.equal(r.bodies.length, 2);
    assert.equal(r.ed.nodeExecutionData['3'].reusedAt, KEPT_AT);
    assert.equal(out.output, 'C ran');
});

test('debug mode on, a kept output that cannot be read is a warning and the node runs', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B done')] });
    r.ctx.LastRun.load = async () => { throw new Error('bad json'); };
    const out = await runGraph(r, nodeA(graph({})));
    assert.equal(out.success, true);
    assert.equal(out.node_outputs['2'], 'A ran');
    const line = (r.ed.nodeExecutionData['2'].activity || []).find(a => /last output unreadable: bad json/.test(a.message));
    assert.ok(line, logOf(r, '2').join(' | '));
    assert.equal(line.level, 'warn');
});

// ---- Debug mode: a reused routing node replays the route it kept (never fans out) ----
const dispGraphU = (flags = {}) => {
    const n = dispGraph();
    n[2].data.uid = 'uD'; n[3].data.uid = 'uX'; n[4].data.uid = 'uY';
    for (const [id, f] of Object.entries(flags)) Object.assign(n[id].data, f);
    return n;
};
const dispReply = byNode({ INSTR_D: call('r', 'route_to', { target: 'X' }), INSTR_X: done('X ok'), INSTR_Y: done('Y ok') });
const asks = (r, k) => r.bodies.filter(b => b.system_prompt.includes(k)).length;

test('debug mode on, a reused dispatcher replays its kept route: only the chosen branch runs, the other is skipped', async () => {
    const root = fakeDir();
    const r1 = recording(debugRunner({ replies: [dispReply, dispReply] }, { root }));
    await runGraph(r1, dispGraphU());
    assert.deepEqual(plain((await r1.ctx.LastRun.load(root, 5, 'uD')).route.to), ['uX']);
    const r2 = recording(debugRunner({ replies: [dispReply] }, { root }));
    const out = await runGraph(r2, dispGraphU({ 3: { run_again: true } }));
    assert.equal(r2.ed.nodeExecutionData['2'].reusedAt !== undefined, true, 'D reused');
    assert.equal(asks(r2, 'INSTR_D'), 0);
    assert.equal(asks(r2, 'INSTR_X'), 1, 'X (Run again) runs');
    assert.equal(asks(r2, 'INSTR_Y'), 0, 'Y is never asked');
    assert.ok(skippedIn(r2).includes('4'));
    assert.equal(out.node_outputs['3'], 'X ok');
});

test('debug mode on, a dispatcher whose cache has no route (kept before routes were saved) runs', async () => {
    const r = recording(debugRunner({ replies: [dispReply, dispReply] }));
    const byKey = Object.fromEntries(Object.values(dispGraphU()).map(n => [n.data.uid, n.data]));
    for (const k of ['uD', 'uX', 'uY']) await r.ctx.LastRun.save(r.root, 5, k, { text: `${k} kept` }, new Date(KEPT_AT),
        { config_hash: hashOf(r, byKey[k]) });
    await runGraph(r, dispGraphU());
    assert.equal(asks(r, 'INSTR_D'), 1, 'D runs');
    assert.equal(r.ed.nodeExecutionData['2'].reusedAt, undefined);
    assert.ok(logOf(r, '2').includes('runs again: its kept output has no route'), logOf(r, '2').join(' | '));
    assert.ok(skippedIn(r).includes('4'), 'its new route is taken, no fan-out');
});

test('debug mode on, a dispatcher whose kept route points to a node that is gone runs', async () => {
    const r = recording(debugRunner({ replies: [dispReply, dispReply] }));
    await r.ctx.LastRun.save(r.root, 5, 'uD', { text: 'D kept' }, new Date(KEPT_AT),
        { route: { to: ['uGone'] }, config_hash: hashOf(r, dispGraphU()[2].data) });
    await runGraph(r, dispGraphU());
    assert.equal(asks(r, 'INSTR_D'), 1);
    assert.ok(logOf(r, '2').includes('runs again: its kept route points to a node that is gone'), logOf(r, '2').join(' | '));
});

// Start -> C (code, exits a, b) -> X (exit a), Y (exit b)
const exitGraph = (flags = {}) => {
    const n = {
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: conn(2) } },
        2: { id: 2, name: 'code', data: { type: 'code', name: 'C', uid: 'uC', exits: ['a', 'b'] }, inputs: { input_1: conn(1) },
            outputs: { output_1: { connections: [{ node: '3' }] }, output_2: { connections: [{ node: '4' }] } } },
        3: { id: 3, name: 'agent', data: { agent_name: 'X', instructions: 'INSTR_X', provider: 'openai', uid: 'uX' }, inputs: { input_1: conn(2) }, outputs: {} },
        4: { id: 4, name: 'agent', data: { agent_name: 'Y', instructions: 'INSTR_Y', provider: 'openai', uid: 'uY' }, inputs: { input_1: conn(2) }, outputs: {} },
    };
    for (const [id, f] of Object.entries(flags)) Object.assign(n[id].data, f);
    return n;
};

test('debug mode on, a reused code node with exits replays the exit it took: only that exit\'s children run', async () => {
    const root = fakeDir();
    const r1 = recording(debugRunner({ replies: [dispReply] }, { root }));
    r1.ed._runNodeAsCodeUnit = async () => ({ ok: true, route: 'b', output_text: 'picked b', stdout: '', tool_calls: [] });
    await runGraph(r1, exitGraph());
    assert.equal((await r1.ctx.LastRun.load(root, 5, 'uC')).route.exit, 'b');
    const r2 = recording(debugRunner({ replies: [dispReply] }, { root }));
    let ran = 0;
    r2.ed._runNodeAsCodeUnit = async () => { ran++; return { ok: true, route: 'a', output_text: 'picked a', stdout: '', tool_calls: [] }; };
    const out = await runGraph(r2, exitGraph({ 4: { run_again: true } }));
    assert.equal(ran, 0, 'C reused');
    assert.equal(asks(r2, 'INSTR_X'), 0, 'X (exit a) never asked');
    assert.equal(asks(r2, 'INSTR_Y'), 1, 'Y (exit b) runs');
    assert.ok(skippedIn(r2).includes('3'));
    assert.deepEqual(plain(r2.ed._wfRoutedTo['2']), ['4']);
    assert.equal(out.node_outputs['4'], 'Y ok');
});

test('debug mode on, a node that is never reused (an ingestion step) does not make the node after it run again', async () => {
    const r = debugRunner({ replies: [] });
    const nodes = graph({ uid: 'uB' });
    nodes[2].data = { type: 'text_splitter', name: 'Split' };   // Start -> Split (not reusable) -> B (kept)
    await r.ctx.LastRun.save(r.root, 5, 'uB', { text: 'B kept' }, new Date(KEPT_AT), { config_hash: hashOf(r, nodes[3].data) });
    const orig = r.ed._runNodeAsChatUnit.bind(r.ed);
    r.ed._runNodeAsChatUnit = async (node, ...a) => node.data.type === 'text_splitter' ? { success: true, output: 'chunks' } : orig(node, ...a);
    const out = await runGraph(r, nodes);
    assert.equal(r.ed.nodeExecutionData['3'].reusedAt, KEPT_AT);
    assert.equal(out.output, 'B kept');
});

// ---- Debug mode: a kept output is stale when its node's settings changed (config_hash) ----

test('a node that runs in debug mode keeps the hash of its settings with its output', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B done')] });
    const nodes = nodeA(graph({}));
    await runGraph(r, nodes);
    const kept = await r.ctx.LastRun.load(r.root, 5, 'uA');
    assert.match(kept.config_hash, /^[0-9a-f]{16}$/);
    assert.equal(kept.config_hash, hashOf(r, nodes[2].data));
});

test('debug mode on, A\'s settings changed since its output was kept: A runs, B (kept, unchanged) runs too, the Activity says why', async () => {
    const r = debugRunner({ replies: [done('A new'), done('B new')] });
    await keepABC(r, ['uA', 'uB']);
    const nodes = chainABC({ A: { instructions: 'a, now with paths' } });
    delete nodes[5]; nodes[3].outputs = { output_1: conn(4) }; nodes[4].inputs = { input_1: conn(3) };   // Start -> A -> B -> Output
    const out = await runGraph(r, nodes);
    assert.equal(r.bodies.length, 2);
    assert.equal(r.ed.nodeExecutionData['2'].reusedAt, undefined);
    assert.equal(r.ed.nodeExecutionData['3'].reusedAt, undefined);
    const date = r.ed._wfReuseDate(KEPT_AT);
    assert.ok(logOf(r, '2').includes(`runs again: its settings changed since the kept output (${date})`), logOf(r, '2').join(' | '));
    assert.ok(logOf(r, '3').includes('runs again: A ran in this run'), logOf(r, '3').join(' | '));
    assert.equal(out.output, 'B new');
    assert.equal((await r.ctx.LastRun.load(r.root, 5, 'uA')).config_hash, hashOf(r, nodes[2].data), 'kept again with its new settings');
});

test('debug mode on, changing only a node\'s name, Reuse or position keeps its output reusable', async () => {
    const r = debugRunner({ replies: [] });
    await keepABC(r);
    const out = await runGraph(r, chainABC({ A: { agent_name: 'A renamed', reuse: true, pos_x: 300 } }));
    assert.equal(r.bodies.length, 0);
    for (const id of ['2', '3', '5']) assert.equal(r.ed.nodeExecutionData[id].reusedAt, KEPT_AT, id);
    assert.equal(out.output, 'uC kept');
});

test('debug mode on, a cache kept before settings were recorded (no config_hash) runs', async () => {
    const r = debugRunner({ replies: [done('A ran'), done('B done')] });
    await r.ctx.LastRun.save(r.root, 5, 'uA', { text: 'old' }, new Date(KEPT_AT));
    const out = await runGraph(r, nodeA(graph({})));
    assert.equal(r.bodies.length, 2);
    assert.equal(out.node_outputs['2'], 'A ran');
    assert.equal(r.ed.nodeExecutionData['2'].reusedAt, undefined);
    const date = r.ed._wfReuseDate(KEPT_AT);
    assert.ok(logOf(r, '2').includes(`runs again: its kept output (${date}) does not record its settings`), logOf(r, '2').join(' | '));
});

test('debug mode off, Reuse on and the settings changed: the node is reused anyway (the user asked) with a warning', async () => {
    const r = debugRunner({ replies: [done('B done')] }, { debug: false });
    await keepA(r);
    const nodes = reuseA(graph({ uid: 'uB' }));
    nodes[2].data.instructions = 'a, now with paths';
    const out = await runGraph(r, nodes);
    assert.equal(r.bodies.length, 1);
    assert.equal(out.node_outputs['2'], 'kept');
    assert.equal(r.ed.nodeExecutionData['2'].reusedAt, KEPT_AT);
    const date = r.ed._wfReuseDate(KEPT_AT);
    const line = (r.ed.nodeExecutionData['2'].activity || []).find(a => a.message === `kept output is from older settings (${date})`);
    assert.ok(line && line.level === 'warn', logOf(r, '2').join(' | '));
});

test('debug mode off, Reuse on and the settings unchanged: reused with no warning', async () => {
    const r = debugRunner({ replies: [done('B done')] }, { debug: false });
    await keepA(r);
    await runGraph(r, reuseA(graph({ uid: 'uB' })));
    assert.equal(r.ed.nodeExecutionData['2'].reusedAt, KEPT_AT);
    assert.ok(!logOf(r, '2').some(m => /older settings/.test(m)), logOf(r, '2').join(' | '));
});

// ---- The settings hash survives a save and a reload ----
// PHP's json_decode(..., true) + json_encode: an empty object comes back as [].
const phpRoundTrip = (v) => JSON.parse(JSON.stringify(v),
    (k, x) => (x && typeof x === 'object' && !Array.isArray(x) && !Object.keys(x).length ? [] : x));
function fakeDrawflow() {
    const data = {};
    let next = 1;
    return {
        drawflow: { drawflow: { Home: { data } } },
        addNode(name, ins, outs, x, y, cls, d) {
            const id = next++;
            data[id] = { id, name, data: d, pos_x: x, pos_y: y, inputs: ins ? { input_1: { connections: [] } } : {},
                outputs: Object.fromEntries(Array.from({ length: outs }, (_, i) => [`output_${i + 1}`, { connections: [] }])) };
            return id;
        },
        export() { return { drawflow: { Home: { data: JSON.parse(JSON.stringify(data)) } } }; },
        addConnection() {},
        getNodeFromId: (id) => data[id],
    };
}

test('a node\'s settings hash is the same after a save and a reload ({} saved as [], the rebuild drops linked copies)', () => {
    const r = makeRunner({ replies: [] });
    r.ctx.setTimeout = () => {};
    Object.assign(r.ed, { createAgentNodeHtml: () => '', hideHelpOverlay() {}, _refreshNodeSkills() {}, _updateForkBadges() {},
        _refreshReuseSwitches() {}, showNotification() {}, t: (k) => k, escapeHtml: String });
    const before = [
        { type: 'agent', agent_name: 'A', agent_type: '', agent_provider: 'openai', model: 'm', instructions: 'x',
            settings: {}, tools: [], merge_strategy: 'labeled', uid: 'uA' },
        { type: 'code', node_type: 'code', name: 'C', code: 'print(1)', exits: ['next'], mcp_servers: [], timeout_s: 30,
            code_component_id: null, code_component_missing: false, args: {}, uid: 'uC' },
        { type: 'code', node_type: 'code', name: 'L', code: 'print(2)', exits: ['a', 'b'], mcp_servers: [], timeout_s: 30,
            code_component_id: 7, code_component_missing: false, args: { group: 'g' }, arg_decls: [{ name: 'group' }],
            provides: ['x'], uid: 'uL' },
    ];
    r.ed.editor = fakeDrawflow();
    before.forEach((d, i) => r.ed.editor.addNode(d.type, 1, (d.exits || [0]).length, 100 * i, 0, d.type, JSON.parse(JSON.stringify(d))));
    const saved = phpRoundTrip(r.ed.exportWorkflow());
    r.ed.editor = fakeDrawflow();
    r.ed.importGraphFromBackend({ nodes: saved.nodes.map(n => ({ ...n, db_id: 100 + Number(n.id) })), edges: saved.edges });
    const after = Object.values(r.ed.editor.drawflow.drawflow.Home.data);
    assert.equal(after.length, 3);
    for (const d of before) {
        const n = after.find(a => a.data.uid === d.uid);
        assert.ok(n, d.uid);
        assert.equal(hashOf(r, n.data), hashOf(r, d), `${d.uid}: ${JSON.stringify(n.data)}`);
    }
});

test('a node told to call pass_on that ends without it is reminded once, then passes on', async () => {
    const r = makeRunner({ replies: [done('## Model exported'), call('p', 'pass_on', { text: 'exported', data: { k: 1 } }), done(''), done('B done')] });
    const nodes = graph({});
    nodes[2].data.instructions = 'On success call pass_on(text, data).';
    const out = await runGraph(r, nodes);
    assert.match(r.bodies[1].message, /without calling pass_on/);
    const asked = r.bodies[1].conversation_history;
    assert.equal(asked[asked.length - 1].role, 'assistant');
    assert.equal(asked[asked.length - 1].content, '## Model exported');
    assert.deepEqual(plain(r.ed.nodeExecutionData['2'].envelope), { text: 'exported', data: { k: 1 } });
    assert.equal(out.output, 'B done');
});

test('a STOP reply, or a node whose instructions never name pass_on, is not reminded', async () => {
    const stop = makeRunner({ replies: [done('STOP: settings: source_folder is missing')] });
    const n1 = graph({});
    n1[2].data.instructions = 'On success call pass_on(text, data).';
    await runGraph(stop, n1);
    assert.equal(stop.bodies.length, 1);
    const plainNode = makeRunner({ replies: [done('plain A'), done('plain B')] });
    await runGraph(plainNode, graph({}));
    assert.equal(plainNode.bodies.length, 2);
});

test('a node that stops while its script says more work is handed out is sent back to it, at most 3 times', async () => {
    const item = JSON.stringify({ status: 'ITEM', then: 'answer it, place it, call next.py again' });
    const r = makeRunner({ skills: SKILLS, stdout: () => item, replies: [
        done('A done'),
        call('a', 'run_skill_script', { script: 'create.py' }),
        done('I have reached a practical stopping point.\nSTOP: translate: not finished'),
        done('STOP: again'), done('STOP: again'), done('STOP: final'),
    ] });
    const out = await runGraph(r, graph({ skills: [{ dir_name: 'html', order: 1 }] }));
    const sentBack = r.bodies.filter(b => /not done, so do not stop[\s\S]*call next\.py again/.test(b.message));
    assert.equal(sentBack.length, 3);
    assert.equal(r.bodies.length, 6);
    assert.match(out.output, /STOP: final/);
});

test('a JSON status without then (ALL_DONE) ends it: the stop is accepted', async () => {
    const r = makeRunner({ skills: SKILLS, stdout: () => JSON.stringify({ status: 'ALL_DONE' }), replies: [
        done('A done'), call('a', 'run_skill_script', { script: 'create.py' }), done('B done'),
    ] });
    const out = await runGraph(r, graph({ skills: [{ dir_name: 'html', order: 1 }] }));
    assert.equal(r.bodies.length, 3);
    assert.equal(out.output, 'B done');
});

test('a code node passes on a file its MCP call declared; one that cannot be read fails the node', async () => {
    const file = (uri) => ({ name: 'cases.json', ref: `mcp-resource://my_map/${uri}`, type: 'application/json' });
    const { ed, ctx } = makeRunner({ replies: [], servers: [{ id: 7, name: 'My Map' }],
        resources: { 'x://1/cases.json': { uri: 'x://1/cases.json', mimeType: 'application/json', text: '{"a":1}' } } });
    const nodes = { 2: { id: 2, data: { type: 'code', name: 'C', exits: ['next'], code: '' }, inputs: {}, outputs: {} } };
    Object.assign(ed, { _wfOutputs: {}, _wfEnvelopes: {} });
    const run = (uri) => {
        ed._codeNodeExecute = async () => ({ ok: true, route: 'next', output_text: '', stdout: '', tool_calls: [],
            envelope: { files: [file(uri)] }, tool_files: [file(uri)] });
        return ed._runNodeAsCodeUnit('2', nodes, 'p');
    };
    const r = await run('x://1/cases.json');
    assert.equal(ctx.CodeNode.envelopeFromRun(r, r.received).envelope.files[0].content, '{"a":1}');
    const bad = await run('x://1/nope.json');
    assert.equal(bad.ok, false);
    assert.match(bad.error, /cases\.json.*my_map.*unknown resource/);
});

// The run's answer is the first Output node, by id, that ran (the server's and every compile target's rule).
test('a dispatcher that routes to the later Output answers with it: the Output of the branch not taken does not count', async () => {
    const nodes = dispGraph();
    nodes[3].outputs = { output_1: conn(5) };
    nodes[4].outputs = { output_1: conn(6) };
    nodes[5] = { id: 5, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(3) }, outputs: {} };
    nodes[6] = { id: 6, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(4) }, outputs: {} };
    const reply = byNode({ INSTR_D: call('r', 'route_to', { target: 'Y' }), INSTR_Y: done('Y ok') });
    const r = makeRunner({ replies: [reply, reply] });
    const out = await runGraph(r, nodes);
    assert.match(out.output, /Y ok/);
});

test('two Outputs that both ran: the first by id answers, whichever finished last', async () => {
    const nodes = {
        1: { id: 1, name: 'start', data: { type: 'start' }, inputs: {}, outputs: { output_1: { connections: [{ node: '2' }, { node: '3' }] } } },
        2: { id: 2, name: 'agent', data: { agent_name: 'A', instructions: 'INSTR_A', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(5) } },
        3: { id: 3, name: 'agent', data: { agent_name: 'B', instructions: 'INSTR_B', provider: 'openai' }, inputs: { input_1: conn(1) }, outputs: { output_1: conn(4) } },
        4: { id: 4, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(3) }, outputs: {} },
        5: { id: 5, name: 'output', data: { type: 'output' }, inputs: { input_1: conn(2) }, outputs: {} },
    };
    const reply = byNode({ INSTR_A: done('from A'), INSTR_B: done('from B') });
    const out = await runGraph(makeRunner({ replies: [reply, reply] }), nodes);
    assert.match(out.output, /from B/);
    assert.doesNotMatch(out.output, /from A/);
});
