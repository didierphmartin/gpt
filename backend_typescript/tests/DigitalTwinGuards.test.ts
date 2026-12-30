import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import './support/fakeDb';
import { WorkflowController } from '../src/Controllers/WorkflowController';
import { CodeNodeExecutor } from '../src/AgentTeam/CodeNodeExecutor';
import { TwinStep } from '../src/AgentTeam/TwinStep';
import { WorkflowNodeError } from '../src/AgentTeam/WorkflowNodeError';
import { WorkflowNodeGraph, type WorkflowRow } from '../src/AgentTeam/WorkflowNodeGraph';
import { g, wf, loader } from './support/workflowNodeFixtures';

/** Twin of backend/tests/Unit/DigitalTwinGuardsTest.php: server file refs, the sub-process cycle guard, undocumented steps. */

test('testResolveFileRefUnderTheRunFolder', () => {
  assert.equal(CodeNodeExecutor.resolveFileRef('node-output:/r1/a.csv', '/tmp/x'), '/tmp/x/r1/a.csv');
});

test('testOtherRefsPassThrough', () => {
  assert.equal(CodeNodeExecutor.resolveFileRef('mcp-resource://s/u', '/tmp/x'), null);
});

test('testPathEscapesAreRefused', () => {
  assert.equal(CodeNodeExecutor.resolveFileRef('node-output:/../etc/passwd', '/tmp/x'), null);
  assert.equal(CodeNodeExecutor.resolveFileRef('node-output:/r1/../../etc/passwd', '/tmp/x'), null);
  assert.equal(CodeNodeExecutor.resolveFileRef('node-output://etc/passwd', '/tmp/x'), null);
});

test('testBackslashesAndNulBytesAreRefused', () => {
  assert.equal(CodeNodeExecutor.resolveFileRef('node-output:/r1\\..\\..\\etc\\passwd', '/tmp/x'), null);
  assert.equal(CodeNodeExecutor.resolveFileRef('node-output:/r1\\a.csv', '/tmp/x'), null);
  assert.equal(CodeNodeExecutor.resolveFileRef('node-output:/r1/a.csv\0.png', '/tmp/x'), null);
});

test('testRunStreamIsUnattendedUnlessTheBodyOptsIn', () => {
  assert.equal(WorkflowController.runIsAttended({}), false);
  assert.equal(WorkflowController.runIsAttended({ attended: 'true' }), false);
  assert.equal(WorkflowController.runIsAttended({ attended: 1 }), false);
  assert.equal(WorkflowController.runIsAttended({ attended: true }), true);
});

test('testParentFilesGetAnAbsolutePath', () => {
  const parents = [{ name: 'p', text: '', start: false, files: [
    { name: 'a.csv', ref: 'node-output:/r1/a.csv', type: 'text/csv' },
    { name: 'b', ref: 'mcp-resource://s/u', type: 'x' }] }];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'twin_wfp_'));
  fs.mkdirSync(path.join(dir, 'r1'));
  fs.writeFileSync(path.join(dir, 'r1', 'a.csv'), 'x');
  try {
    const out = CodeNodeExecutor.withFilePaths(parents, dir);
    assert.equal(out[0].files![0].path, fs.realpathSync(path.join(dir, 'r1', 'a.csv')));
    assert.ok(!('path' in out[0].files![1]));
    assert.equal(out[0].files![0].ref, 'node-output:/r1/a.csv');
    // A ref to a file that is not there gives no path.
    assert.ok(!('path' in CodeNodeExecutor.withFilePaths(parents, path.join(dir, 'r1'))[0].files![0]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The run folder is the backend's own, per run: the workflow's output_folder (the user's text) is not used.
test('testRunFolderIsTheRunsOwnTempFolder', () => {
  assert.equal(CodeNodeExecutor.runFolder('abc'), os.tmpdir() + '/synergyai-runs/abc');
});

test('testUndocumentedSteps', () => {
  const graph = { nodes: [
    { id: 1, node_type: 'step', config: { name: 'Fetch', run: { kind: 'code', code: 'x' } } },
    { id: 2, node_type: 'step', config: { name: 'Review', run: null } },
    { id: 3, node_type: 'agent', config: { name: 'Ag' } },
  ], edges: [] };
  assert.deepEqual(TwinStep.undocumentedSteps(graph), ['Review']);
});

function twin(id: number, name: string, attaches: number): WorkflowRow {
  const graph = g([[1, 'start', 'Start'],
    [2, 'step', `Attach ${attaches}`, { run: { kind: 'process', workflow_id: attaches } }],
    [3, 'output', 'Out']], [[1, 2], [2, 3]], id);
  return wf(id, name, TwinStep.lowerGraph(graph));
}

test('testProcessCycleNamesBothTwins', async () => {
  const p = twin(1, 'Twin P', 2);
  const q = twin(2, 'Twin Q', 1);
  await assert.rejects(
    WorkflowNodeGraph.expand(p.graph, { id: 1, name: 'Twin P', user_id: 7 }, loader([p, q])),
    (e: any) => {
      assert.ok(e instanceof WorkflowNodeError, 'a cycle through process steps must be refused');
      assert.ok(e.message.includes('Twin P'), e.message);
      assert.ok(e.message.includes('Twin Q'), e.message);
      return true;
    },
  );
});

test('Review Focus 5: the schedule runner is built unattended, so a documentation step fails at once', async () => {
  const { config } = await import('../src/config/env');
  const { GraphWorkflowRunner } = await import('../src/AgentTeam/GraphWorkflowRunner');
  const { makeRunnerHarness } = await import('./support/runnerHarness');
  // The scheduler builds `new GraphWorkflowRunner(config)` (bin/scheduler.ts, SchedulerController): never attended.
  assert.ok(!(config as any).attended);
  assert.ok(!((new GraphWorkflowRunner(config) as any).config.attended));
  // And a runner so configured stops a twin's documentation step without asking anyone.
  const lowered = TwinStep.lowerGraph({ nodes: [{ id: 1, node_type: 'start', config: {} },
    { id: 2, node_type: 'step', config: { type: 'step', name: 'Review', doc: '', run: null } }, { id: 3, node_type: 'output', config: {} }],
  edges: [{ from_node_id: 1, to_node_id: 2, from_port: 'output_1' }, { from_node_id: 2, to_node_id: 3, from_port: 'output_1' }] });
  const h = makeRunnerHarness({ nodes: lowered.nodes, edges: lowered.edges, config: { twin_pause_timeout_ms: 60000 } });
  h.runner.archiveRunToConversationContexts = async () => {};
  const events: any[] = [];
  h.runner.setStreamContext({ emit: (e: any) => events.push(e) } as any);
  try {
    const out = await h.runner.run({ id: 71, name: 'T' }, 3, { prompt: 'go' });
    assert.equal(out.success, false);
    assert.equal(out.error, "Step 'Review' is not automated yet");
    assert.deepEqual(events.filter((e) => e.type === 'client_tool_call'), []);
  } finally {
    h.cleanup();
  }
});
