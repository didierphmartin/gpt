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

/**
 * Twin of backend/tests/Unit/CompiledWorkflowNodeRefusalTest.php (its Workflow-node cases; the twin-pause and link-tag
 * cases come with Task 7). Until each target compiles Workflow nodes, it names the node and says where it runs.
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

for (const target of TARGETS) {
  test(`testEachGeneratorRefuses (${target})`, async () => {
    await assert.rejects(generate(target), (e: any) => e instanceof Error && e.message === MESSAGE(target));
  });
}
