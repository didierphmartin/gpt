/**
 * Port of backend/tests/Unit/MafPlaybookAndOutputTest.php: a workflow without an Output node is refused, and a
 * playbook's done / failed outcome routes as in the editor. Also differential: the bytes are PHP's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MAFGenerator } from '../src/AgentTeam/MAFGenerator';
import { PlaybookEmit } from '../src/AgentTeam/compiler/PlaybookEmit';
import { WorkflowView } from '../src/AgentTeam/compiler/WorkflowView';
import { phpBin, phpSkipReason } from './support/phpCompiler';
import { asPhpArg, cmpBatch } from './support/phpCmp';
import { emitAnalyzed } from './support/mafAnalyses';
import { lgDb } from './support/lgFixtures';   // sets the DB env vars the pools read

const RUNNER_PY = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
const NO_RUNNER = existsSync(RUNNER_PY) ? false : 'runner venv missing';
const REFUSAL = 'Workflow must have an Output node: add one, connect the last step to it and compile again.';
const OUTPUT = { id: '3', node_type: 'output', config: { type: 'output' } };

/** Start -> Playbook -> Output; with exits, the edge leaves output_1 ("done"). */
function graph(exits: boolean, output: any = OUTPUT): any {
  const pb: any = { type: 'playbook', name: 'Leave', playbook: 'Title: Leave\nInstructions:\n1. Resolve the request.', provider: 'claude', model: 'm' };
  if (exits) pb.exits = ['done', 'failed'];
  const nodes: any[] = [{ id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } }, { id: '2', node_type: 'playbook', config: pb }];
  const edges: any[] = [{ from: '1', to: '2', from_port: 'output_1' }];
  if (output !== null) {
    nodes.push(output);
    edges.push({ from: '2', to: '3', from_port: 'output_1' });
  }
  return { nodes, edges };
}

function generator(g: any): any {
  lgDb([
    'CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)',
    'CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)',
    'CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)',
  ]);
  const view = WorkflowView.fromRecord({ id: 9, name: 'Leave flow', user_id: '3' });
  return new MAFGenerator({ findById: async () => view }, { getGraph: async () => structuredClone(g) }, { findById: async () => null } as any);
}

function writeFiles(files: { path: string; code: string }[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mafpb_'));
  for (const f of files) {
    mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
    writeFileSync(path.join(dir, f.path), f.code);
  }
  return dir;
}

function python(dir: string): [number | null, string] {
  const r = spawnSync(RUNNER_PY, ['t.py'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: 'x' } });
  return [r.status, (r.stdout ?? '') + (r.stderr ?? '')];
}

/** The compiled program on the real MAF engine, its playbook interpreter replaced. */
async function run(exits: boolean, fake: string): Promise<[number | null, string]> {
  const code = (await generator(graph(exits)).generate(9, '3'))['code'];
  return python(writeFiles([{ path: 'wf.py', code }, { path: 't.py', code: `import asyncio, wf\n\nasync def fake(pb, request_text):\n    ${fake}\n\n`
    + "wf.run_playbook_node = fake\nprint('ANSWER=' + repr(asyncio.run(wf.run_workflow('go'))))\n" }]));
}

for (const method of ['generate', 'generatePackage', 'generateA2A']) {
  test(`testAWorkflowWithoutAnOutputNodeIsRefused (${method})`, async () => {
    await assert.rejects(generator(graph(false, null))[method](9, '3'), (e: any) => e instanceof Error && e.message === REFUSAL);
  });
}

test('testAnOutputNodeTypedByItsColumnOnlyIsTheOutput', async () => {
  const code = (await generator(graph(false, { id: '3', node_type: 'output', config: {} })).generate(9, '3'))['code'];
  assert.ok(code.includes('output_node = OutputNodeExecutor(parents=["2"], node_id="3")'));
});

test('testAResolvedPlaybookRunsItsDoneChild', { skip: NO_RUNNER }, async () => {
  const [rc, out] = await run(true, 'return "T\\n\\n[playbook run: resolved]"');
  assert.equal(rc, 0, out);
  assert.ok(out.includes("ANSWER='T\\n\\n[playbook run: resolved]'"), out);
});

test('testAFailedPlaybookDoesNotRunItsDoneChild', { skip: NO_RUNNER }, async () => {
  for (const fake of ['return "T\\n\\n[playbook run: handed_off]"', 'raise ValueError("boom")']) {
    const [rc, out] = await run(true, fake);
    assert.equal(rc, 0, out);
    assert.ok(out.includes("ANSWER=''"), out);
  }
});

test('testAFailedPlaybookWithoutExitsFailsTheRun', { skip: NO_RUNNER }, async () => {
  const [rc, out] = await run(false, 'return "T\\n\\n[playbook run: failed]"');
  assert.notEqual(rc, 0, out);
  assert.ok(out.includes('RuntimeError: playbook node failed: status:failed'), out);
  assert.ok(!out.includes("ANSWER='T"), out);
});

test('testA2ARoutesAPlaybooksExit', { skip: NO_RUNNER }, async () => {
  const files = (await generator(graph(true)).generateA2A(9, '3'))['files'];
  const server = Object.values<any>(files).find((f) => f.path === 'servers/2_leave.py');
  assert.ok(server.code.includes('text, taken = await playbook_outcome(PLAYBOOKS[nid], request_text)'));
  const dir = writeFiles([...Object.values<any>(files), { path: 't.py', code: "import asyncio, orchestrator as o\n\nfor route in ('done', 'failed'):\n"
    + "    async def fake(nid, request, route=route):\n        return {'text': 'T', 'route': route, 'notes': '', 'status': 'ok'}\n"
    + "    o._run_remote_node = fake\n    print(route + '=' + repr(asyncio.run(o.run('go'))))\n" }]);
  const [rc, out] = python(dir);
  assert.equal(rc, 0, out);
  assert.ok(out.includes("done='T'"), out);
  assert.ok(out.includes("failed=''"), out);
});

test('the playbook exit bytes are PHP\'s (single file, separate files, A2A)', { skip: phpSkipReason() || false }, async () => {
  const a: any = emitAnalyzed();
  const node = graph(true).nodes[1];
  a.byId['2'] = node;
  a.agents = {};
  a.order = ['1', '2', '3'];
  a.playbooks = { '2': { ...PlaybookEmit.nodeData(asPhpArg(node), [], {}, '3'), exit_targets: { done: ['3'], failed: [] } } };
  const calls = ['emitMaf', 'packageFiles', 'a2aPackage'];
  const php = cmpBatch(calls.map((method) => ({ class: 'MAFGenerator', method, args: [a] })));
  const ts = [MAFGenerator.emitMaf(asPhpArg(a)), MAFGenerator.packageFiles(asPhpArg(a)), await MAFGenerator.a2aPackage(asPhpArg(a))];
  for (const [i, r] of php.entries()) assert.ok(r.ok, r.error);
  const plain = (v: any): any => JSON.parse(JSON.stringify(v));
  // The header's compile time is the only thing that may differ.
  const same = (v: any): string => JSON.stringify(v).replace(/Generated:  [^\\]*?by the/g, 'Generated:  <time> by the');
  assert.equal(same(ts[0]), same(php[0].result));
  assert.equal(same(ts[1]), same(php[1].result));
  const code = (p: any, name: string): string => (Object.values<any>(plain(p).files).find((f) => f.path === name) ?? {}).code;
  for (const name of ['orchestrator.py', 'common.py', 'workflow.py', 'servers/2_leave.py']) {
    assert.ok(code(ts[2], name), name);
    assert.equal(same(code(ts[2], name)), same(code(php[2].result, name)), name);
  }
  assert.ok(code(ts[2], 'orchestrator.py').includes('if "exit_targets" in node:'));
});

// ---- several Output nodes: the first by id that ran and answered ----

/** Start -> A -> Output 9 and Start -> B -> Output 10; with a dispatcher D, only the one it names runs. */
function twoOutputs(dispatched: boolean): any {
  const agent = (id: string, name: string, extra: any = {}) => ({ id, node_type: 'agent', config: { type: 'agent',
    agent_name: name, name, systemPrompt: `PROMPT-${name}`, provider: 'claude', model: 'm', selectedTools: [], ...extra } });
  const edge = (f: string, t: string) => ({ from: f, to: t, from_port: 'output_1' });
  const out = (id: string) => ({ id, node_type: 'output', config: { type: 'output' } });
  const nodes: any[] = [{ id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } }, out('10'), agent('3', 'A'), agent('4', 'B'), out('9')];
  const edges: any[] = [edge('3', '9'), edge('4', '10')];
  if (dispatched) {
    nodes.push(agent('2', 'D', { agent_type: 'dispatcher' }));
    edges.push(edge('1', '2'), edge('2', '3'), edge('2', '4'));
  } else {
    edges.push(edge('1', '3'), edge('1', '4'));
  }
  return { nodes, edges };
}

/** The answer of the compiled program, its models replaced by `replies`. */
async function answer(method: string, dispatched: boolean, replies: any): Promise<string> {
  const result = await generator(twoOutputs(dispatched))[method](9, '3');
  const data = JSON.stringify(JSON.stringify(replies));
  let probe: string;
  if (method === 'generateA2A') {
    probe = `import asyncio, json, orchestrator as o\nR = json.loads(${data})\n\nasync def fake(nid, request):\n`
      + "    name = {'2': 'D', '3': 'A', '4': 'B'}[nid]\n"
      + "    route = {'A': '3', 'B': '4'}.get(R[name], '') if name == 'D' else ''\n"
      + "    return {'text': 'Error: dispatcher \"D\" did not route the request. Expected a route_to call with target in [A, B].' if name == 'D' and not route else R[name], 'route': route, 'notes': '',\n"
      + "            'status': 'error' if name == 'D' and not route else 'ok'}\n\n"
      + "o._run_remote_node = fake\ntry:\n    print('ANSWER=' + json.dumps(asyncio.run(o.run('go'))))\n"
      + "except o.DispatcherFailed as e:\n    print('ANSWER=' + json.dumps(str(e)))\n";
  } else {
    const patched = method === 'generate' ? 'workflow' : 'common';
    probe = `import asyncio, json, types, workflow, ${patched} as M\nfrom agent_framework import Content, Message\nR = json.loads(${data})\n\nclass Fake:\n`
      + "    def __init__(self, client, instructions='', **kw):\n        self.i = instructions\n\n"
      + "    async def run(self, text, **kw):\n"
      + "        name, reply = next((k, v) for k, v in R.items() if 'PROMPT-' + k in self.i)\n"
      + "        calls = [Content.from_function_call(call_id='c', name='route_to', arguments={'target': reply})] if name == 'D' else []\n"
      + "        return types.SimpleNamespace(text=reply, messages=[Message(role='assistant', contents=calls)])\n\n"
      + "M.Agent = Fake\ntry:\n    print('ANSWER=' + json.dumps(asyncio.run(workflow.run_workflow('go'))))\n"
      + "except M.DispatcherFailed as e:\n    print('ANSWER=' + json.dumps(str(e)))\n";
  }
  const files = method === 'generate' ? [{ path: 'workflow.py', code: result['code'] }] : Object.values<any>(result['files']);
  const [rc, out] = python(writeFiles([...files, { path: 't.py', code: probe }]));
  assert.equal(rc, 0, out);
  return JSON.parse(out.split('\n').find((l) => l.startsWith('ANSWER='))!.slice(7));
}

for (const method of ['generate', 'generatePackage', 'generateA2A']) {
  test(`testOfTwoOutputsReachedTheLowestIdThatAnsweredWins (${method})`, { skip: NO_RUNNER }, async () => {
    assert.equal(await answer(method, false, { A: 'a', B: 'b' }), 'a', '9 is before 10');
    assert.equal(await answer(method, false, { A: '', B: 'b' }), 'b');
    assert.equal(await answer(method, false, { A: '', B: '' }), '');
  });

  test(`testAnOutputOnABranchNotTakenDoesNotCount (${method})`, { skip: NO_RUNNER }, async () => {
    assert.equal(await answer(method, true, { D: 'B', A: 'a', B: 'b' }), 'b');
    assert.equal(await answer(method, true, { D: 'A', A: 'a', B: 'b' }), 'a');
    assert.equal(await answer(method, true, { D: 'B', A: 'a', B: '' }), '');
    assert.equal(await answer(method, true, { D: '???', A: 'a', B: 'b' }),
      'Error: dispatcher "D" did not route the request. Expected a route_to call with target in [A, B].', 'the run fails');
  });

  test(`the two-Output bytes are PHP's (${method})`, { skip: phpSkipReason() || false }, async () => {
    const php = 'require "vendor/autoload.php"; require "tests/Unit/MafPlaybookAndOutputTest.php";'
      + ' $c = new ReflectionClass("Quantis\\\\AIPortfolioAssistant\\\\Tests\\\\Unit\\\\MafPlaybookAndOutputTest");'
      + ' $t = $c->newInstance("x"); $m = $c->getMethod("generator"); $m->setAccessible(true);'
      + ' $method = $argv[1]; echo json_encode($m->invoke($t, json_decode(stream_get_contents(STDIN), true))->$method(9, "3"));';
    const r = spawnSync(phpBin()!, ['-r', php, '--', method], { input: JSON.stringify(twoOutputs(true)), encoding: 'utf8',
      maxBuffer: 1024 * 1024 * 64, cwd: path.join(__dirname, '../../backend'), env: { ...process.env, XDEBUG_MODE: 'off' } });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const files = (p: any): Record<string, string> => Object.fromEntries((method === 'generate' ? [{ path: 'code', code: p['code'] }] : Object.values<any>(p['files']))
      .filter((f) => f.path === 'code' || f.path.endsWith('.py'))
      .map((f) => [f.path, f.code.replace(/Generated:  [^\n]*?by the/g, 'Generated:  <time> by the')]));
    assert.deepEqual(files(await generator(twoOutputs(true))[method](9, '3')), files(JSON.parse(r.stdout)));
  });
}
