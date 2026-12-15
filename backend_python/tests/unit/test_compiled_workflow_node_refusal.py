"""Twin of backend/tests/Unit/CompiledWorkflowNodeRefusalTest.php (its Workflow-node cases; the twin-pause and link-tag
cases come with Task 8). Until each target compiles Workflow nodes, it names the node and says where it runs."""
from __future__ import annotations

import pytest

from app.agent_team.models.workflow import Workflow
from app.agent_team.services.adk_generator import ADKGenerator
from app.agent_team.services.lang_graph_generator import LangGraphGenerator
from app.agent_team.services.maf_generator import MAFGenerator
from app.agent_team.services.nooa_generator import NOOAGenerator
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer as A
from app.agent_team.services.workflow_node_graph import WorkflowNodeGraph
from tests.unit.workflow_node_fixtures import g, loader, simpleB

TARGETS = [('LangGraph', LangGraphGenerator), ('Google ADK', ADKGenerator),
           ('Microsoft Agent Framework', MAFGenerator), ('NVIDIA OO Agents', NOOAGenerator)]


def message(target):
    return (f'This workflow uses workflow "B" (node "W"). {target} programs cannot run Workflow nodes yet: '
            'run it in the editor or on the server.')


def a_graph():
    return g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), (4, 'output', 'Out')], [(1, 2), (2, 4)])


def expanded():
    return WorkflowNodeGraph.expand(a_graph(), {'id': 1, 'name': 'A', 'user_id': 7}, loader([simpleB()]))


@pytest.mark.parametrize('target', [t for t, _ in TARGETS])
def test_an_expanded_graph_is_refused_with_the_node_named(target):
    with pytest.raises(RuntimeError) as e:
        A.refuseWorkflowNodes(expanded(), target)
    assert str(e.value) == message(target)


def test_a_graph_without_workflow_nodes_passes():
    A.refuseWorkflowNodes(g([(1, 'start', 'Start'), (2, 'output', 'Out')], [(1, 2)]), 'LangGraph')


class WfRepo:
    def findById(self, id_, include_graph=False):
        return Workflow({'id': 44, 'name': 'A', 'user_id': 3, 'orchestration': 'workflow'})


class GraphRepo:
    """getGraph as the repository returns it: expanded."""
    def getGraph(self, workflowId):
        return expanded()


class AgentRepo:
    def findById(self, id_):
        return None


@pytest.mark.parametrize('target,cls', TARGETS, ids=[t for t, _ in TARGETS])
def test_each_generator_refuses(target, cls):
    """Each generator reads getGraph (expanded as the repository does) and refuses before it analyzes anything else."""
    gen = cls(None, WfRepo(), GraphRepo(), AgentRepo(), '/nonexistent/skills')
    with pytest.raises(RuntimeError) as e:
        gen.generate(44, '3')
    assert str(e.value) == message(target)
