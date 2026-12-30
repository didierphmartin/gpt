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
from tests.unit import compiler_fixtures as cf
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


# LangGraph, MAF and NOOA compile Workflow nodes: they no longer refuse them
# (test_maf_workflow_node_differential, test_nooa_workflow_node.py).
REFUSING = [(t, c) for t, c in TARGETS if t != 'LangGraph' and c is not MAFGenerator and c is not NOOAGenerator]


@pytest.mark.parametrize('target,cls', REFUSING, ids=[t for t, _ in REFUSING])
def test_each_generator_refuses(target, cls):
    """Each generator reads getGraph (expanded as the repository does) and refuses before it analyzes anything else."""
    gen = cls(None, WfRepo(), GraphRepo(), AgentRepo(), '/nonexistent/skills')
    if target == 'Google ADK':   # compiles them (ADKWorkflowNodes; test_adk_workflow_node_differential)
        gen.db = cf.fixture_db([])
        assert gen.generate(44, '3')['code']
        return
    with pytest.raises(RuntimeError) as e:
        gen.generate(44, '3')
    assert str(e.value) == message(target)


def test_documentation_steps_are_refused_by_name():
    """A twin's documentation steps (lowered to twin-pause) are done by a person: every target refuses, naming them."""
    gr = g([(1, 'start', 'Start'), (2, 'twin-pause', 'Review'), (3, 'code', 'Load'), (4, 'twin-pause', 'Sign off'),
            (5, 'output', 'Out')], [(1, 2), (2, 3), (3, 4), (4, 5)])
    for target, _ in TARGETS:
        with pytest.raises(RuntimeError) as e:
            A.refuseWorkflowNodes(gr, target)
        assert str(e.value) == 'Not automated yet: Review, Sign off'


def test_checked_skills_are_refused_by_name():
    """A checked (optional) skill has no compiled form: every target refuses, naming the node and its skills."""
    gr = g([(1, 'start', 'Start'), (2, 'agent', 'Writer'), (3, 'agent', 'Plain'), (4, 'output', 'Out')], [(1, 2), (2, 3), (3, 4)])
    gr['nodes'][1]['config']['skills'] = [{'dir_name': 'html', 'order': 1}, {'dir_name': 'pdf', 'order': None},
                                          {'dir_name': 'docx', 'order': None}]
    gr['nodes'][2]['config']['skills'] = [{'dir_name': 'html', 'order': 1}]
    for target, _ in TARGETS:
        with pytest.raises(RuntimeError) as e:
            A.refuseWorkflowNodes(gr, target)
        assert str(e.value) == ('Optional (checked) skills are not compiled yet: Writer (pdf, docx). '
                                'Give them a step number to run them in order, or run the workflow in the editor.')


def test_file_and_trigger_links_are_refused_by_name():
    """A twin link tagged File or Trigger: no target reads the tags yet, so each refuses, naming the links."""
    gr = g([(1, 'start', 'Start'), (2, 'code', 'Load'), (3, 'code', 'Store'), (4, 'output', 'Out')], [(1, 2), (2, 3), (3, 4)])
    gr['edges'][0]['meta'] = {'tag': 'data'}
    gr['edges'][1]['meta'] = {'tag': 'file'}
    gr['edges'][2]['meta'] = '{"tag":"trigger"}'   # a row as stored: JSON text
    for target, _ in TARGETS:
        with pytest.raises(RuntimeError) as e:
            A.refuseWorkflowNodes(gr, target)
        assert str(e.value) == 'Link tags are not compiled yet: Load → Store (file), Store → Out (trigger)'
    gr['edges'][1]['meta'] = gr['edges'][2]['meta'] = {'tag': 'data'}
    A.refuseWorkflowNodes(gr, 'LangGraph')   # Data links pass whole: they compile


def test_a_documentation_step_is_refused_before_a_workflow_node():
    gr = g([(1, 'start', 'Start'), (2, 'twin-pause', 'Review'), (3, 'passthrough', 'W', {'role': 'entry', 'workflow_name': 'B'})], [(1, 2), (2, 3)])
    with pytest.raises(RuntimeError, match='Not automated yet: Review'):
        A.refuseWorkflowNodes(gr, 'LangGraph')
