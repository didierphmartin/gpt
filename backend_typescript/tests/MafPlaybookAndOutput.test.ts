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
import { phpSkipReason } from './support/phpCompiler';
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
