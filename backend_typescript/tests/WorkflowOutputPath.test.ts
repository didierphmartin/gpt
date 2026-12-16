/**
 * Port of backend/tests/Unit/AgentTeam/WorkflowOutputPathTest.php. A workflow's output_folder is the user's own
 * text: with `..` segments it reached any file the server can read (GET /workflows/{id}/outputs/.env returned the
 * secrets file) and wrote anywhere it can write.
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WorkflowOutputStorage } from '../src/AgentTeam/WorkflowOutputStorage';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** A root holding outputs/7/synergyaichatroot/synergyAI (as after a first saved run) and secret.env beside it. */
function setup(): { root: string; base: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'wf_out_test_'));
  roots.push(root);
  const base = path.join(root, 'outputs');
  mkdirSync(path.join(base, '7', 'synergyaichatroot', 'synergyAI'), { recursive: true });
  writeFileSync(path.join(root, 'secret.env'), 'JWT_SECRET=top');
  return { root, base };
}

/** The storage with its two DB reads replaced: workflow 1 of user 7, with this output folder. */
function storage(base: string, folder: string | null): any {
  const s: any = new WorkflowOutputStorage({ workflow_outputs_path: base });
  s.getWorkflow = async () => ({ id: 1, name: 'Flow', user_id: 7, output_storage_enabled: 1, output_folder: folder });
  s.getStorageConfig = async () => ({ provider: 'local', folder: folder ?? 'synergyAI' });
  return s;
}

test('a .. folder cannot read outside the outputs', async () => {
  const { base } = setup();
  const res = await storage(base, '../../..').getOutput(1, 7, 'secret.env');
  assert.equal(res.success, false);
  assert.equal('content' in res, false);
});

test('a .. file name, a backslash or a NUL is refused', async () => {
  const { base } = setup();
  assert.equal((await storage(base, null).getOutput(1, 7, '..')).success, false);
  for (const folder of ['synergyAI/../../../..', 'a/..\\..', 'a\0b']) {
    assert.equal((await storage(base, folder).getOutput(1, 7, 'secret.env')).success, false, folder);
  }
});

test('a .. folder cannot write or list', async () => {
  const { root, base } = setup();
  assert.equal((await storage(base, '../../..').saveOutput(1, 7, { x: 1 })).success, false);
  assert.equal((await storage(base, '../../..').listOutputs(1, 7)).success, false);
  assert.deepEqual(readdirSync(root).sort(), ['outputs', 'secret.env']);
});

test('normal folders still work', async () => {
  for (const folder of ['synergyAI/outputs/workflow/', '/abs/looking/folder', 'my..notes']) {
    const { base } = setup();
    const saved = await storage(base, folder).saveOutput(1, 7, { answer: 42 });
    assert.equal(saved.success, true, folder);
    const read = await storage(base, folder).getOutput(1, 7, saved.filename);
    assert.equal(read.success, true, folder);
    assert.match(read.content, /42/);
    const listed = await storage(base, folder).listOutputs(1, 7);
    assert.deepEqual(listed.files.map((f: any) => f.name), [saved.filename]);
  }
});
