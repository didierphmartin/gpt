import './support/fakeDb';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphAnalyzer as A } from '../src/AgentTeam/compiler/GraphAnalyzer';
import { WorkflowNodeGraph } from '../src/AgentTeam/WorkflowNodeGraph';
import { WorkflowView } from '../src/AgentTeam/compiler/WorkflowView';
import { LangGraphGenerator } from '../src/AgentTeam/LangGraphGenerator';
import { ADKGenerator } from '../src/AgentTeam/ADKGenerator';
import { MAFGenerator } from '../src/AgentTeam/MAFGenerator';
import { NOOAGenerator } from '../src/AgentTeam/NOOAGenerator';
import { g, loader, simpleB } from './support/workflowNodeFixtures';
import { installSqliteDb } from './support/sqliteDb';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

/**
 * Twin of backend/tests/Unit/CompiledWorkflowNodeRefusalTest.php (Workflow-node, twin-pause and link-tag cases). Until each target compiles Workflow nodes, it names the node and says where it runs.
 */
const MESSAGE = (target: string) => `This workflow uses workflow "B" (node "W"). ${target} programs cannot run Workflow nodes yet: run it in the editor or on the server.`;
const TARGETS = ['LangGraph', 'Google ADK', 'Microsoft Agent Framework', 'NVIDIA OO Agents'];

const aGraph = () => g([[1, 'start', 'Start'], [2, 'workflow', 'W', { workflow_id: 20 }], [4, 'output', 'Out']], [[1, 2], [2, 4]]);

for (const target of TARGETS) {
  test(`testAnExpandedGraphIsRefusedWithTheNodeNamed (${target})`, async () => {
    const graph = await WorkflowNodeGraph.expand(aGraph(), { id: 1, name: 'A', user_id: 7 }, loader([simpleB()]));
    assert.throws(() => A.refuseWorkflowNodes(graph, target), (e: any) => e instanceof Error && e.message === MESSAGE(target));
  });
}

test('testAGraphWithoutWorkflowNodesPasses', () => {
  A.refuseWorkflowNodes(g([[1, 'start', 'Start'], [2, 'output', 'Out']], [[1, 2]]), 'LangGraph');
});

/** A twin's documentation steps (lowered to twin-pause) are done by a person: every target refuses, naming them. */
test('testDocumentationStepsAreRefusedByName', () => {
  const gr = g([[1, 'start', 'Start'], [2, 'twin-pause', 'Review'], [3, 'code', 'Load'], [4, 'twin-pause', 'Sign off'], [5, 'output', 'Out']],
    [[1, 2], [2, 3], [3, 4], [4, 5]]);
  for (const target of TARGETS) {
    assert.throws(() => A.refuseWorkflowNodes(gr, target), (e: any) => e instanceof Error && e.message === 'Not automated yet: Review, Sign off');
  }
});

/** A checked (optional) skill has no compiled form: every target refuses, naming the node and its skills. */
test('testCheckedSkillsAreRefusedByName', () => {
  const gr: any = g([[1, 'start', 'Start'], [2, 'agent', 'Writer'], [3, 'agent', 'Plain'], [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
  gr.nodes[1].config.skills = [{ dir_name: 'html', order: 1 }, { dir_name: 'pdf', order: null }, { dir_name: 'docx', order: null }];
  gr.nodes[2].config.skills = [{ dir_name: 'html', order: 1 }];
  for (const target of TARGETS) {
    assert.throws(() => A.refuseWorkflowNodes(gr, target), (e: any) => e instanceof Error && e.message
      === 'Optional (checked) skills are not compiled yet: Writer (pdf, docx). Give them a step number to run them in order, or run the workflow in the editor.');
  }
});

/** A twin link tagged File or Trigger: no target reads the tags yet, so each refuses, naming the links. */
test('testFileAndTriggerLinksAreRefusedByName', () => {
  const gr: any = g([[1, 'start', 'Start'], [2, 'code', 'Load'], [3, 'code', 'Store'], [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
  gr.edges[0].meta = { tag: 'data' };
  gr.edges[1].meta = { tag: 'file' };
  gr.edges[2].meta = '{"tag":"trigger"}'; // a row as stored: JSON text
  for (const target of TARGETS) {
    assert.throws(() => A.refuseWorkflowNodes(gr, target),
      (e: any) => e instanceof Error && e.message === 'Link tags are not compiled yet: Load \u2192 Store (file), Store \u2192 Out (trigger)');
  }
  gr.edges[1].meta = gr.edges[2].meta = { tag: 'data' };
  A.refuseWorkflowNodes(gr, 'LangGraph'); // Data links pass whole: they compile
});

/** Each generator reads getGraph (expanded as the repository does) and refuses before it analyzes anything else. */
async function generate(target: string): Promise<any> {
  const graph = await WorkflowNodeGraph.expand(aGraph(), { id: 1, name: 'A', user_id: 7 }, loader([simpleB()]));
  const view = WorkflowView.fromRecord({ id: 44, name: 'A' });
  const wfRepo = { findById: async () => view };
  const graphRepo = { getGraph: async () => graph };
  const agentRepo = { findById: async () => null };
  switch (target) {
    case 'LangGraph': return new LangGraphGenerator(wfRepo, graphRepo, agentRepo, '/nonexistent/skills', null).generate(44, '3');
    case 'Google ADK': return new ADKGenerator(wfRepo, graphRepo, agentRepo as any).generate(44, '3');
    case 'Microsoft Agent Framework': return new MAFGenerator(wfRepo, graphRepo, agentRepo as any).generate(44, '3');
    default: return new NOOAGenerator(wfRepo, graphRepo, agentRepo as any).generate(44, '3');
  }
}

// LangGraph, MAF and NOOA compile Workflow nodes: they no longer refuse them (MafWorkflowNode.test.ts, NooaWorkflowNode.test.ts).
for (const target of TARGETS.filter((t) => !['LangGraph', 'Microsoft Agent Framework', 'NVIDIA OO Agents'].includes(t))) {
  test(`testEachGeneratorRefuses (${target})`, async () => {
    if (target === 'Google ADK') {   // compiles them (ADKWorkflowNodes; AdkWorkflowNodesParity compares the bytes)
      const sqlite = installSqliteDb();
      for (const stmt of JSON.parse(readFileSync(path.join(__dirname, 'fixtures/compiler/schema.json'), 'utf8'))) sqlite.exec(stmt);
      await generate(target);
      return;
    }
    await assert.rejects(generate(target), (e: any) => e instanceof Error && e.message === MESSAGE(target));
  });
}
