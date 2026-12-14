/**
 * GET /workflows/{id}/generate-adk | generate-maf | generate-nooa (WorkflowController.compiledTargetResponse), as
 * PHP's controller answers them: the code structure the query names (?modular=1 or ?package=1, ?a2a=1, a2a
 * winning), ?download=1 for the single file only, ?format=zip for every structure ("<workflow>_<target>_<mode>.zip",
 * entries under one folder), and the auth / id / access errors. Includes the port of
 * backend/tests/Unit/Controllers/CompiledTargetZipExportTest.php.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fixtureGenerator, loadFixture } from './support/compilerFixture';
import { phpSkipReason, phpTargets } from './support/phpCompiler';
import { WorkflowController } from '../src/Controllers/WorkflowController';
import { WorkflowView } from '../src/AgentTeam/compiler/WorkflowView';
import { StartOptionGraph } from '../src/AgentTeam/StartOptionGraph';

const TARGETS: Array<[string, string]> = [['adk', 'generateAdk'], ['maf', 'generateMaf'], ['nooa', 'generateNooa']];
const NO_PY = (() => {
  try {
    execFileSync('python3', ['-c', 'pass']);
    return false;
  } catch {
    return 'python3 not available';
  }
})();

/** The tables CopilotCompile.mode() reads (the workflow's owner, the robot, the Copilot choice), user 3's workflow 44. */
const COPILOT_MODE_TABLES = [
  'CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY, user_id INTEGER)',
  'INSERT INTO agent_workflows VALUES (44, 3)',
  'CREATE TABLE user_api_keys (user_id INTEGER, provider TEXT, api_key TEXT, enabled INTEGER)',
];

function controllerFor(fixture: string, access = true, copilot = false): { c: any; sqlite: any; cleanup: () => void } {
  const { cleanup: dropSkills, sqlite } = fixtureGenerator(fixture); // installs the fixture's database
  for (const s of COPILOT_MODE_TABLES) sqlite.exec(s);
  if (copilot) sqlite.exec("INSERT INTO user_api_keys VALUES (3, 'copilot', '', 1)");   // user 3 chose GitHub Copilot
  const fx = loadFixture(fixture);
  // The controller reads skills from the default root (~/Documents/synergyAI/skills): point HOME at a
  // temporary one holding the fixture's skills, never the developer's own.
  const home = mkdtempSync(path.join(tmpdir(), 'cthome_'));
  for (const [dir, files] of Object.entries<any>(fx.skills ?? {})) {
    for (const [rel, text] of Object.entries<any>(files)) {
      const p = path.join(home, 'Documents/synergyAI/skills', dir, rel);
      mkdirSync(path.dirname(p), { recursive: true });
      writeFileSync(p, String(text));
    }
  }
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  const c: any = new WorkflowController();
  c.workflowRepository = {
    canUserAccess: async () => access,
    findById: async () => WorkflowView.fromRecord(fx.workflow),
  };
  const components = fx.code_components ?? {};
  c.graphRepository = { getGraph: async () => StartOptionGraph.expand(fx.graph, (id: number) => components[String(id)] ?? null) };
  c.getUserStorageFolder = async () => 'user_3';
  // No robot on this install (RobotOwnership and the robot's skill rule answer without a query); skills from the folder.
  c.ownership = () => ({ robotFor: async () => null });
  c.robotPrivateSkills = async () => [];
  c.compileSkillsRoot = async () => null;
  return {
    c,
    sqlite,
    cleanup: () => {
      process.env.HOME = oldHome;
      rmSync(home, { recursive: true, force: true });
      dropSkills();
    },
  };
}

const ctx = (query: Record<string, string>, userId: number | null = 3, id = '44'): any => ({
  method: 'GET', uri: '', headers: {}, query, body: {}, user_id: userId, auth_type: 'jwt', params: { id }, remote_addr: '',
});

function zipNames(bytes: Buffer): string[] {
  const dir = mkdtempSync(path.join(tmpdir(), 'ctzip_'));
  try {
    const f = path.join(dir, 'x.zip');
    writeFileSync(f, bytes);
    const out = execFileSync('python3', ['-c', 'import sys, zipfile; z = zipfile.ZipFile(sys.argv[1]); z.testzip(); print("\\n".join(z.namelist()))', f], { encoding: 'utf8' });
    return out.trim().split('\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const [target, method] of TARGETS) {
  test(`${target}: single file JSON {filename, code, architecture}; ?download=1 the raw script`, async () => {
    const { c, cleanup } = controllerFor('dispatcher_demo');
    try {
      const r: any = await c[method](ctx({}));
      assert.equal(r.status_code, 200);
      assert.equal(r.success, true);
      assert.deepEqual(Object.keys(r.data), ['filename', 'code', 'package_files', 'architecture', 'llm_access']);
      assert.equal(r.data.filename, `dispatcher_demo_${target}.py`);
      assert.ok(r.data.architecture.length > 0);
      const d: any = await c[method](ctx({ download: '1' }));
      assert.equal(typeof d.raw_body, 'string');
      assert.equal(d.headers['Content-Type'], 'text/x-python; charset=utf-8');
      assert.equal(d.headers['Content-Disposition'], `attachment; filename="dispatcher_demo_${target}.py"`);
    } finally {
      cleanup();
    }
  });

  test(`${target}: ?modular=1 / ?package=1 a package, ?a2a=1 the A2A folder (a2a wins); download=1 ignored`, async () => {
    const { c, cleanup } = controllerFor('dispatcher_demo');
    try {
      const m: any = await c[method](ctx({ modular: '1', download: '1' }));
      assert.equal(m.status_code, 200);
      assert.deepEqual(Object.keys(m.data), ['root', 'files', 'architecture', 'llm_access']);
      assert.equal(m.data.root, `dispatcher_demo_${target}`);
      assert.ok(m.data.files.some((f: any) => f.path === 'workflow.py'));
      const p: any = await c[method](ctx({ package: '1' }));
      assert.equal(p.data.root, `dispatcher_demo_${target}`);
      const notPackage: any = await c[method](ctx({ package: '0' }));   // PHP's empty('0'): the single file
      assert.equal(notPackage.data.filename, `dispatcher_demo_${target}.py`);
      const a: any = await c[method](ctx({ modular: '1', a2a: '1' }));
      assert.equal(a.data.root, `dispatcher_demo_${target}_a2a`);
      assert.ok(a.data.files.some((f: any) => f.path === 'orchestrator.py'));
    } finally {
      cleanup();
    }
  });

  test(`${target}: the response data are PHP's generation results`, { skip: phpSkipReason() || false }, async () => {
    const php = phpTargets('dispatcher_demo');
    const { c, cleanup } = controllerFor('dispatcher_demo');
    try {
      for (const [mode, q] of [['single', {}], ['modular', { modular: '1' }], ['a2a', { a2a: '1' }]] as const) {
        const r: any = await c[method](ctx(q));
        const want = php[target][mode].result;
        assert.deepEqual(Object.keys(r.data), [...Object.keys(want), 'llm_access'], `${mode} keys`);   // + the controller's llm_access
        if (mode === 'single') assert.equal(r.data.filename, want.filename);
        else assert.deepEqual(r.data.files.map((f: any) => f.path), want.files.map((f: any) => f.path), `${mode} files`);
      }
    } finally {
      cleanup();
    }
  });

  // CompiledTargetZipExportTest
  test(`testSingleFileZip (${target})`, { skip: NO_PY }, async () => {
    const { c, cleanup } = controllerFor('dispatcher_demo');
    try {
      const r: any = await c[method](ctx({ format: 'zip', download: '1' }));
      assert.equal(r.headers['Content-Type'], 'application/zip');
      assert.equal(r.headers['Content-Disposition'], `attachment; filename="dispatcher_demo_${target}_single.zip"`);
      assert.equal(r.headers['Content-Length'], String(r.raw_body.length));
      // the script and its ARCHITECTURE.md, as LangGraph's single-file zip
      assert.deepEqual(zipNames(r.raw_body), [`dispatcher_demo_${target}.py`, 'ARCHITECTURE.md', 'requirements.txt', '.env.example', 'README.md']
        .map((p) => `dispatcher_demo_${target}/${p}`));
    } finally {
      cleanup();
    }
  });

  test(`testModularZipHoldsThePackage (${target})`, { skip: NO_PY }, async () => {
    const { c, cleanup } = controllerFor('dispatcher_demo');
    try {
      const pkg: any = await c[method](ctx({ modular: '1' }));
      const r: any = await c[method](ctx({ modular: '1', format: 'zip' }));
      assert.equal(r.headers['Content-Disposition'], `attachment; filename="dispatcher_demo_${target}_modular.zip"`);
      assert.deepEqual(zipNames(r.raw_body), pkg.data.files.map((f: any) => `dispatcher_demo_${target}/${f.path}`));
      const a: any = await c[method](ctx({ a2a: '1', format: 'zip' }));
      assert.equal(a.headers['Content-Disposition'], `attachment; filename="dispatcher_demo_${target}_a2a.zip"`);
      assert.ok(zipNames(a.raw_body).includes(`dispatcher_demo_${target}_a2a/orchestrator.py`));
    } finally {
      cleanup();
    }
  });

  test(`${target}: auth, id and access errors; a generator refusal is a 500 with its message`, async () => {
    const { c, cleanup } = controllerFor('code_nodes', true);
    try {
      assert.deepEqual(await c[method](ctx({}, null)), { success: false, error: 'Authentication required', status_code: 401 });
      assert.deepEqual(await c[method](ctx({}, 3, '0')), { success: false, error: 'Workflow ID is required', status_code: 400 });
      const refused: any = await c[method](ctx({ a2a: '1' }));
      assert.equal(refused.status_code, 500);
      assert.equal(refused.success, false);
      assert.match(refused.error, /^Code nodes are not supported by the A2A packaging yet\./);
    } finally {
      cleanup();
    }
    const denied = controllerFor('dispatcher_demo', false);
    try {
      assert.deepEqual(await denied.c[method](ctx({})), { success: false, error: 'Workflow not found or access denied', status_code: 404 });
    } finally {
      denied.cleanup();
    }
  });
}

// Copilot (WorkflowController.php: llm_access in the JSON, X-LLM-Access on the raw download, from CopilotCompile::mode)
for (const [target, method] of TARGETS) {
  test(`${target}: llm_access and X-LLM-Access follow the compiling user's choice`, async () => {
    const prev = process.env.COPILOT_DEV_SHARED_SIGNIN;
    process.env.COPILOT_DEV_SHARED_SIGNIN = '1';   // Copilot offered on this install, whatever the edition
    try {
      for (const chosen of [false, true]) {
        const want = chosen ? 'copilot' : 'keys';
        const { c, cleanup } = controllerFor('dispatcher_demo', true, chosen);
        try {
          const r: any = await c[method](ctx({}));
          assert.equal(r.data.llm_access, want);
          assert.equal(r.data.package_files.some((f: any) => f.path === 'copilot_bridge.py'), chosen);
          const m: any = await c[method](ctx({ modular: '1' }));
          assert.equal(m.data.llm_access, want);
          assert.equal(m.data.files.some((f: any) => f.path === 'copilot_bridge.py'), chosen);
          const d: any = await c[method](ctx({ download: '1' }));
          assert.equal(d.headers['X-LLM-Access'], want);
        } finally {
          cleanup();
        }
      }
    } finally {
      if (prev === undefined) delete process.env.COPILOT_DEV_SHARED_SIGNIN;
      else process.env.COPILOT_DEV_SHARED_SIGNIN = prev;
    }
  });
}

// The compiling user's Copilot choice cannot be read: 503 with the message, no package (fail closed, never keys).
for (const [target, method] of [...TARGETS, ['langgraph', 'generatePython']] as Array<[string, string]>) {
  test(`${target}: an unreadable Copilot choice is a 503 and no package`, async () => {
    const prev = process.env.COPILOT_DEV_SHARED_SIGNIN;
    process.env.COPILOT_DEV_SHARED_SIGNIN = '1';   // Copilot offered: the choice is read
    const { c, sqlite, cleanup } = controllerFor('dispatcher_demo', true, false);
    try {
      sqlite.exec('DROP TABLE user_api_keys');   // every read of the choice fails
      const r: any = await c[method](ctx({}));
      assert.deepEqual(r, {
        success: false, error: "Couldn't read your AI-model choice (GitHub Copilot or provider keys). Try again in a moment.",
        code: 'COPILOT_CHOICE_UNKNOWN', status_code: 503,
      });
    } finally {
      cleanup();
      if (prev === undefined) delete process.env.COPILOT_DEV_SHARED_SIGNIN;
      else process.env.COPILOT_DEV_SHARED_SIGNIN = prev;
    }
  });
}
