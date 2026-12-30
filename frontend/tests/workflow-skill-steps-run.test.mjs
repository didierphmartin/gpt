import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The editor run of an agent node (_runNodeAsChatUnit) with a fake /chat and a fake skill runner:
// the /chat bodies each step sends, the local discover_skill answer, the step order and the step error.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');
const LIBS = ['skill-frontmatter.js', 'agent-turn.js', 'skill-pick.js', 'node-output.js', 'node-envelope.js', 'skill-steps.js', 'decision-routing.js'];

export function makeRunner(editorSrc, { replies, scriptExit = () => 0, skills }) {
    const bodies = [];
    const runs = [];
    const ctx = { console: { log() {}, warn() {}, error() {} }, document: { getElementById: () => null, querySelector: () => null } };
    ctx.window = ctx;
    ctx.self = ctx;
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
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    Object.assign(ed, {
        apiBase: '/api', nodeExecutionData: {}, currentWorkflowId: 5, currentWorkflowIsRobot: false,
        getAuthHeaders: () => ({}), startNodeTimer() {}, stopNodeTimer() {}, highlightNode() {}, updateModalInputOutput() {},
        _wfDeclaredFrom: () => [], _wfStagedFor: () => ({}), _wfDecisionList: { default: null, providers: [] },
        _runSkillPooledOrMain: async (a) => { runs.push(a); const exitCode = scriptExit(a, runs.length); return { exitCode, stdout: 'ok', stderr: exitCode ? 'bad input' : '', outputs: {} }; },
    });
    return { ed, bodies, runs, ctx };
}

const md = (dir, extra = '') => `---\nname: ${dir}\ndescription: Makes ${dir} files\n${extra}---\nBODY ${dir}`;
const SKILLS = {
    html: { body: 'BODY html', scripts: ['create.py'], md: md('html') },
    docx: { body: 'BODY docx', scripts: ['make.py'], md: md('docx') },
    pdf: { body: 'BODY pdf', scripts: ['pdf.py'], md: md('pdf') },
};
const call = (id, name, input) => ({ pending_client_tool_call: true, pending_tool_calls: [{ id, name, input }], assistant_text: '' });
const done = (text) => ({ text, usage: { input_tokens: 1, output_tokens: 1 } });
const node = (skills) => ({ id: 3, data: { agent_name: 'Writer', instructions: 'Be brief.', provider: 'openai', skills } });
const editorSrc = read('workflow-editor.js');

test('two numbered skills run in order in one conversation; step 2 gets step 1\'s result', async () => {
    const { ed, bodies, runs } = makeRunner(editorSrc, { skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made'),
        call('b', 'run_skill_script', { script: 'make.py' }), done('DOCX made'),
    ] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'docx', order: 2 }, { dir_name: 'html', order: 1 }]), 'a memo');
    assert.equal(res.success, true);
    assert.equal(res.output, 'DOCX made');
    assert.deepEqual(runs.map(r => r.dirName), ['html', 'docx']);
    assert.deepEqual(bodies.map(b => [b.skill_metadata.dir_name, b.skill_step_done, b.message]),
        [['html', false, 'a memo'], ['html', true, ''], ['docx', false, 'HTML made'], ['docx', true, '']]);
    assert.equal(bodies[0].skill_catalogue, undefined);
    const h = bodies[2].conversation_history;
    assert.deepEqual([h[0].role, h[0].content], ['user', 'a memo']);
    assert.deepEqual([h[h.length - 1].role, h[h.length - 1].content], ['assistant', 'HTML made']);
    const acts = ed.nodeExecutionData['3'].activity.map(a => a.message);
    assert.ok(acts.includes('step 1/2 html') && acts.includes('step 2/2 docx'));
});

test('a failing step 2 stops the node with the named step error', async () => {
    const { ed } = makeRunner(editorSrc, { skills: SKILLS, scriptExit: (a) => (a.dirName === 'docx' ? 1 : 0), replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made'),
        call('b', 'run_skill_script', { script: 'make.py' }), done('Sorry, the conversion did not work out.'),
    ] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }, { dir_name: 'docx', order: 2 }]), 'a memo');
    assert.equal(res.success, false);
    assert.equal(res.output, 'Error: step 2 (docx): script exited 1: bad input');
});

test('a checked skill is a catalogue: discover_skill is answered locally and never replaces the step', async () => {
    const { ed, bodies, runs } = makeRunner(editorSrc, { skills: SKILLS, replies: [
        call('a', 'run_skill_script', { dir_name: 'docx', script: 'make.py' }),
        call('b', 'discover_skill', { dir_name: 'pdf' }),
        call('c', 'run_skill_script', { dir_name: 'pdf', script: 'pdf.py' }),
        call('d', 'discover_skill', { dir_name: 'nope' }),
        done('both made'),
    ] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'docx', order: 1 }, { dir_name: 'pdf', order: null }]), 'memo + pdf');
    assert.equal(res.success, true);
    assert.deepEqual(runs.map(r => r.dirName), ['docx', 'pdf']);
    assert.deepEqual(bodies[0].skill_catalogue, [{ dir_name: 'pdf', description: 'Makes pdf files', scripts: ['pdf.py'], uses_mcp: false }]);
    assert.ok(bodies.every(b => b.skill_metadata.dir_name === 'docx' && b.skill_content === 'BODY docx'));
    const discoverTurn = bodies[2].conversation_history.find(t => t.role === 'tool' && t.name === 'discover_skill');
    assert.equal(JSON.parse(discoverTurn.content).skill_md, 'BODY pdf');
    const unknown = bodies[4].conversation_history.filter(t => t.role === 'tool' && t.name === 'discover_skill').pop();
    assert.equal(JSON.parse(unknown.content).success, false);
    const acts = ed.nodeExecutionData['3'].activity.map(a => a.message);
    assert.equal(acts.filter(m => m === 'used pdf').length, 1);
});

test('only checked skills: one plain turn with the catalogue, nothing forced', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('plain answer')] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'pdf', order: null }]), 'hi');
    assert.equal(res.output, 'plain answer');
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].skill_metadata, null);
    assert.equal('skill_step_done' in bodies[0], false);
    assert.equal(bodies[0].skill_catalogue[0].dir_name, 'pdf');
});

test('a node without skills sends no skill fields', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('plain')] });
    await ed._runNodeAsChatUnit(node(undefined), 'hi');
    assert.equal(bodies[0].skill_metadata, null);
    assert.equal(bodies[0].skill_content, null);
    assert.equal('skill_catalogue' in bodies[0], false);
    assert.equal('skill_step_done' in bodies[0], false);
    assert.deepEqual(bodies[0].client_tools.map(t => t.name), ['pass_on']);   // the handoff tool, nothing else
});

test('skipSkills (a swarm handoff turn) skips the numbered skills and keeps the catalogue', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('handoff text')] });
    await ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }, { dir_name: 'pdf', order: null }]), 'hi', { skipSkills: true });
    assert.equal(bodies[0].skill_metadata, null);
    assert.equal(bodies[0].skill_catalogue[0].dir_name, 'pdf');
});

test('step 2\'s later rounds keep its message: user turn after step 1\'s turns, no adjacent assistant turns', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made'),
        call('b', 'run_skill_script', { script: 'make.py' }), done('DOCX made'),
    ] });
    const res = await ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }, { dir_name: 'docx', order: 2 }]), 'a memo');
    assert.equal(res.success, true);
    // step 1 round 1: its message stays in the conversation, then the tool round
    assert.deepEqual(bodies[1].conversation_history.map(t => t.role), ['user', 'assistant', 'tool']);
    assert.equal(bodies[1].conversation_history[0].content, 'a memo');
    // step 2 round 0: the message goes as `message`, not duplicated in history
    assert.equal(bodies[2].message, 'HTML made');
    assert.equal(bodies[2].conversation_history.filter(t => t.role === 'user' && t.content === 'HTML made').length, 0);
    // step 2 round 1
    const h = bodies[3].conversation_history;
    assert.equal(bodies[3].message, '');
    assert.deepEqual(h.map(t => t.role), ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant', 'tool']);
    assert.deepEqual([h[3].content, h[4].content], ['HTML made', 'HTML made']);
    for (let i = 1; i < h.length; i++) assert.ok(!(h[i].role === 'assistant' && h[i - 1].role === 'assistant'), `adjacent assistant turns at ${i}`);
});

test('an HTTP error inside step 2 of 2 is named by the step; with one step it keeps today\'s text', async () => {
    const httpErr = (editor) => {
        const r = makeRunner(editorSrc, { skills: SKILLS, replies: [call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made')] });
        const realFetch = r.ctx.fetch;
        let n = 0;
        r.ctx.fetch = async (u, o) => (++n > 2 ? { ok: false, status: 500, text: async () => '{"error":"provider down"}' } : realFetch(u, o));
        return r;
    };
    const two = httpErr();
    const res2 = await two.ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }, { dir_name: 'docx', order: 2 }]), 'a memo');
    assert.equal(res2.output, 'Error: step 2 (docx): provider down (HTTP 500)');
    const one = makeRunner(editorSrc, { skills: SKILLS, replies: [] });
    one.ctx.fetch = async () => ({ ok: false, status: 500, text: async () => '{"error":"provider down"}' });
    const res1 = await one.ed._runNodeAsChatUnit(node([{ dir_name: 'html', order: 1 }]), 'a memo');
    assert.equal(res1.output, 'Error: provider down (HTTP 500)');
});

test('round budget exhausted in step 2 of 2 is named by the step', async () => {
    const { ed } = makeRunner(editorSrc, { skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made'),
        call('b', 'run_skill_script', { script: 'make.py' }), call('c', 'run_skill_script', { script: 'make.py' }),
    ] });
    const n = node([{ dir_name: 'html', order: 1 }, { dir_name: 'docx', order: 2 }]);
    n.data.settings = { max_rounds: 2 };
    const res = await ed._runNodeAsChatUnit(n, 'a memo');
    assert.equal(res.output, "Error: step 2 (docx): did not finish within 2 rounds (raise the node's max_rounds setting if it needs more)");
});

const withDocs = (n, documents) => ({ ...n, data: { ...n.data, documents } });
const bytesOf = (s) => new TextEncoder().encode(s).buffer;

test('attached documents: staged for every script call of every step, and the instructions end with the line', async () => {
    const { ed, bodies, runs, ctx } = makeRunner(editorSrc, { skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made'),
        call('b', 'run_skill_script', { script: 'make.py' }), done('DOCX made'),
    ] });
    ed.localFsAdapter = { readArrayBuffer: async (p) => bytesOf('DOC:' + p) };
    const n = withDocs(node([{ dir_name: 'html', order: 1 }, { dir_name: 'docx', order: 2 }]),
        [{ id: 'd1', name: 'example-layout.docx', path: 'd1_example-layout.docx', storage: 'local' }]);
    const res = await ed._runNodeAsChatUnit(n, 'a memo');
    assert.equal(res.success, true);
    assert.equal(runs.length, 2);
    for (const r of runs) {
        const f = r.inputFiles['/scratch/attachments/example-layout.docx'];
        assert.equal(new TextDecoder().decode(f), 'DOC:/d1_example-layout.docx');
    }
    for (const b of bodies) assert.ok(b.system_prompt.endsWith('\n\nAttached to this node: /scratch/attachments/example-layout.docx\n\n' + ctx.NodeEnvelope.INSTRUCTION_LINE));
});

test('attached documents: a node with only checked skills gets the line; an unreadable one is skipped with a warn log', async () => {
    const { ed, bodies, ctx } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('plain')] });
    ed.localFsAdapter = { readArrayBuffer: async (p) => { if (p.includes('bad')) throw new Error('gone'); return bytesOf('x'); } };
    const n = withDocs(node([{ dir_name: 'pdf', order: null }]), [
        { id: 'd1', name: 'a.txt', path: 'd1_a.txt', storage: 'local' },
        { id: 'd2', name: 'bad.txt', path: 'd2_bad.txt', storage: 'local' },
    ]);
    await ed._runNodeAsChatUnit(n, 'hi');
    assert.ok(bodies[0].system_prompt.endsWith('\n\nAttached to this node: /scratch/attachments/a.txt\n\n' + ctx.NodeEnvelope.INSTRUCTION_LINE));
    const warn = ed.nodeExecutionData['3'].activity.find(a => a.level === 'warn');
    assert.ok(/bad\.txt skipped: gone/.test(warn.message));
});

test('attached documents: a server document is fetched from the content route with the node\'s db id', async () => {
    const { ed, ctx } = makeRunner(editorSrc, { skills: SKILLS, replies: [] });
    const urls = [];
    ctx.fetch = async (url) => { urls.push(url); return { ok: true, arrayBuffer: async () => bytesOf('SRV') }; };
    const r = await ed._wfNodeAttachments('3', { data: { db_node_id: 41, documents: [{ id: 'doc_9', name: 'm.docx', path: 'workflow_docs/5/doc_9_m.docx' }] } });
    assert.deepEqual(urls, ['/api/workflows/5/nodes/41/documents/doc_9/content']);
    assert.equal(new TextDecoder().decode(r.files['/scratch/attachments/m.docx']), 'SRV');
    assert.equal(r.line, 'Attached to this node: /scratch/attachments/m.docx');
});

test('no documents: no line, no files, bodies unchanged', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('plain')] });
    await ed._runNodeAsChatUnit(node(undefined), 'hi');
    assert.ok(!bodies[0].system_prompt.includes('Attached to this node'));
});

test('attached documents: a node without skills reads none and sends today\'s body', async () => {
    const plain = makeRunner(editorSrc, { skills: SKILLS, replies: [done('plain')] });
    await plain.ed._runNodeAsChatUnit(node(undefined), 'hi');
    const { ed, bodies, ctx } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('plain')] });
    let reads = 0;
    ed.localFsAdapter = { readArrayBuffer: async () => { reads++; return bytesOf('x'); } };
    ed.connectLocalStorage = async () => { throw new Error('must not connect'); };
    const n = withDocs(node(undefined), [{ id: 'd1', name: 'a.txt', path: 'd1_a.txt', storage: 'local' }, { id: 'd2', name: 'b.txt', path: 'd2_b.txt' }]);
    await ed._runNodeAsChatUnit(n, 'hi');
    assert.equal(reads, 0);
    assert.equal(bodies.length, 1);
    assert.deepEqual(bodies[0], plain.bodies[0]);
});

test('attached documents: two documents with the same name get distinct paths', async () => {
    const { ed } = makeRunner(editorSrc, { skills: SKILLS, replies: [] });
    ed.localFsAdapter = { readArrayBuffer: async (p) => bytesOf('DOC:' + p) };
    const r = await ed._wfNodeAttachments('3', { data: { documents: [
        { id: 'd1', name: 'm.docx', path: 'd1_m.docx', storage: 'local' },
        { id: 'd2', name: 'm.docx', path: 'd2_m.docx', storage: 'local' },
    ] } });
    assert.equal(new TextDecoder().decode(r.files['/scratch/attachments/m.docx']), 'DOC:/d1_m.docx');
    assert.equal(new TextDecoder().decode(r.files['/scratch/attachments/m (2).docx']), 'DOC:/d2_m.docx');
    assert.equal(r.line, 'Attached to this node: /scratch/attachments/m.docx, /scratch/attachments/m (2).docx');
});

const TARGETS = [{ id: '7', name: 'Billing' }, { id: '8', name: 'Support' }];
const dispatcher = (skills) => ({ id: 3, data: { agent_name: 'Router', instructions: 'Route it.', provider: 'openai', agent_type: 'dispatcher', settings: { routing_mode: 'llm' }, skills } });
const route = (target) => ({ pending_client_tool_call: true, pending_tool_calls: [{ id: 'r', name: 'route_to', input: { target } }], assistant_text: '' });

test('dispatcher with two numbered skills: route_to is offered only on the last step, so step 1 cannot skip step 2', async () => {
    const { ed, bodies, runs } = makeRunner(editorSrc, { skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made'),
        call('b', 'run_skill_script', { script: 'make.py' }), route('Billing'),
    ] });
    const res = await ed._runNodeAsChatUnit(dispatcher([{ dir_name: 'html', order: 1 }, { dir_name: 'docx', order: 2 }]), 'a memo', { dispatchTargets: TARGETS });
    assert.equal(res.success, true);
    assert.equal(res.route.name, 'Billing');
    assert.deepEqual(runs.map(r => r.dirName), ['html', 'docx']);
    assert.deepEqual(bodies.map(b => [b.skill_metadata.dir_name, b.client_tools.map(t => t.name).join()]),
        [['html', 'pass_on'], ['html', 'pass_on'], ['docx', 'route_to,pass_on'], ['docx', 'route_to,pass_on']]);
});

test('dispatcher with one numbered skill or none: route_to on every round, as today', async () => {
    const one = makeRunner(editorSrc, { skills: SKILLS, replies: [call('a', 'run_skill_script', { script: 'create.py' }), route('Support')] });
    const r1 = await one.ed._runNodeAsChatUnit(dispatcher([{ dir_name: 'html', order: 1 }]), 'q', { dispatchTargets: TARGETS });
    assert.equal(r1.route.name, 'Support');
    assert.ok(one.bodies.every(b => b.client_tools?.[0]?.name === 'route_to'));
    const none = makeRunner(editorSrc, { skills: SKILLS, replies: [route('Billing')] });
    const r0 = await none.ed._runNodeAsChatUnit(dispatcher(undefined), 'q', { dispatchTargets: TARGETS });
    assert.equal(r0.route.name, 'Billing');
    assert.equal(JSON.stringify(none.bodies[0].client_tools),
        JSON.stringify([none.ed._wfDispatchTool(TARGETS, 'dispatch'), none.ctx.NodeEnvelope.passOnTool()]));
});

// ---- output schema: the node's schema shapes its final answer (the backend forces it or refuses) ----
const SCHEMA = { name: 'memo', strict: true, schema: { type: 'object', properties: { title: { type: 'string' } } } };

test('a plain node sends its output schema; the JSON answer is its output', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('{"title":"Hi"}')] });
    const n = node(undefined);
    n.data.output_schema = SCHEMA;
    const res = await ed._runNodeAsChatUnit(n, 'a memo');
    assert.deepEqual(JSON.parse(JSON.stringify(bodies[0].output_schema)), SCHEMA);
    assert.equal(res.output, '{"title":"Hi"}');
});

test('with numbered skills only the last step carries the schema', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [
        call('a', 'run_skill_script', { script: 'create.py' }), done('HTML made'),
        call('b', 'run_skill_script', { script: 'make.py' }), done('{"title":"Hi"}'),
    ] });
    const n = node([{ dir_name: 'html', order: 1 }, { dir_name: 'docx', order: 2 }]);
    n.data.output_schema = SCHEMA;
    await ed._runNodeAsChatUnit(n, 'a memo');
    assert.deepEqual(bodies.map((b) => !!b.output_schema), [false, false, true, true]);
});

test('a node without a schema sends none', async () => {
    const { ed, bodies } = makeRunner(editorSrc, { skills: SKILLS, replies: [done('hi')] });
    await ed._runNodeAsChatUnit(node(undefined), 'a memo');
    assert.equal('output_schema' in bodies[0], false);
});

test('a provider that cannot force the schema fails the node with the backend\'s words', async () => {
    const r = makeRunner(editorSrc, { skills: SKILLS, replies: [] });
    r.ctx.fetch = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ success: false,
        error: "Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema." }) });
    const n = node(undefined);
    n.data.provider = 'kimi';
    n.data.output_schema = SCHEMA;
    const res = await r.ed._runNodeAsChatUnit(n, 'a memo');
    assert.equal(res.success, false);
    assert.match(res.output, /^Error: Kimi can't apply an output schema\. Pick Claude, OpenAI or Gemini for this node, or remove its output schema\. \(HTTP 400\)$/);
});

// ---- a saved output schema named by number (output_schema_id), as a server run and the compilers read it ----
const withSchemaRoute = (r, answer) => {
    const chat = r.ctx.fetch;
    const gets = [];
    r.ctx.fetch = async (url, opts) => {
        if (String(url).includes('/workflow-schemas/')) { gets.push(String(url)); return answer(url); }
        return chat(url, opts);
    };
    return gets;
};

test('a node naming a saved schema by number sends that schema', async () => {
    const r = makeRunner(editorSrc, { skills: SKILLS, replies: [done('{"title":"Hi"}')] });
    const gets = withSchemaRoute(r, async () => ({ ok: true, status: 200, json: async () => ({ success: true,
        data: { id: 7, name: 'memo', description: 'A memo', strict: true, schema_json: SCHEMA.schema } }) }));
    const n = node(undefined);
    n.data.output_schema_id = 7;
    const res = await r.ed._runNodeAsChatUnit(n, 'a memo');
    assert.deepEqual(gets, ['/api/workflow-schemas/7']);
    assert.deepEqual(JSON.parse(JSON.stringify(r.bodies[0].output_schema)),
        { name: 'memo', description: 'A memo', strict: true, schema: SCHEMA.schema });
    assert.equal(res.success, true);
});

test('the schema stored in the node wins over a saved one', async () => {
    const r = makeRunner(editorSrc, { skills: SKILLS, replies: [done('{"title":"Hi"}')] });
    const gets = withSchemaRoute(r, async () => { throw new Error('must not be read'); });
    const n = node(undefined);
    n.data.output_schema = SCHEMA;
    n.data.output_schema_id = 7;
    await r.ed._runNodeAsChatUnit(n, 'a memo');
    assert.deepEqual(gets, []);
    assert.deepEqual(JSON.parse(JSON.stringify(r.bodies[0].output_schema)), SCHEMA);
});

test('a saved schema that is not found fails the node before any LLM call', async () => {
    const r = makeRunner(editorSrc, { skills: SKILLS, replies: [] });
    withSchemaRoute(r, async () => ({ ok: false, status: 404, json: async () => ({ success: false }) }));
    const n = node(undefined);
    n.data.output_schema_id = 42;
    const res = await r.ed._runNodeAsChatUnit(n, 'a memo');
    assert.equal(res.success, false);
    assert.equal(res.output, "Error: saved output schema #42 was not found among your schemas. Pick another one in the node's form, or remove it.");
    assert.equal(r.bodies.length, 0);
});

test('a dispatcher never reads a saved schema', async () => {
    const r = makeRunner(editorSrc, { skills: SKILLS, replies: [done('hi')] });
    const gets = withSchemaRoute(r, async () => { throw new Error('must not be read'); });
    const n = node(undefined);
    n.data.agent_type = 'dispatcher';
    n.data.output_schema_id = 7;
    await r.ed._runNodeAsChatUnit(n, 'a memo');
    assert.deepEqual(gets, []);
    assert.equal('output_schema' in r.bodies[0], false);
});
