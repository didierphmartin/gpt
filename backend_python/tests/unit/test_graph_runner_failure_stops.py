"""Twin of backend/tests/Unit/AgentTeam/GraphRunnerFailureStopsTest.php: a failed or STOPped node stops what follows
it; the run fails and names that node (PHP 4c2b72ea + 279c300d).
Graph: Start(1) -> A(2) -> B(3) -> Output(4); A also feeds Output through a second parent C(5) in one case."""
from __future__ import annotations

import pytest

from app.agent_team.models.workflow import Workflow
from app.agent_team.services import graph_workflow_runner as _gwr_module
from app.agent_team.services.graph_workflow_runner import GraphWorkflowRunner
from tests.unit.test_graph_workflow_runner_core import FakeAgentRepository, FakeDb, FakeGraphRepository


@pytest.fixture(autouse=True)
def _no_glow_delay(monkeypatch):
    monkeypatch.setattr(_gwr_module, '_sleep', lambda seconds: None)


def test_stop_line():
    assert GraphWorkflowRunner.stopLine("done\nSTOP: index: folder not found\n") == 'STOP: index: folder not found'
    assert GraphWorkflowRunner.stopLine("  STOP: x  \n\n") == 'STOP: x'
    assert GraphWorkflowRunner.stopLine("STOP: x\nmore") is None
    assert GraphWorkflowRunner.stopLine('all fine') is None
    assert GraphWorkflowRunner.stopLine('') is None
    assert GraphWorkflowRunner.stopLine(None) is None


class _StubAgentRunner:
    """Records the agent names that ran; replies by name ({'throw': msg} raises)."""

    def __init__(self, replies: dict):
        self.replies = replies
        self.ran: list = []

    def run(self, agent, task, conversation_history, user_id, context):
        self.ran.append(agent.getName())
        r = self.replies.get(agent.getName(), {'success': True, 'output': 'fine'})
        if 'throw' in r:
            raise RuntimeError(r['throw'])
        return {**r, 'usage': {'input_tokens': 1, 'output_tokens': 1}}


def _run(tmp_path, replies: dict, extraParent: bool = False) -> dict:
    def agent(id_, name):
        return {'id': id_, 'node_type': 'agent', 'agent_id': None, 'drawflow_node_id': None,
                'config': {'name': name, 'agent_name': name, 'instructions': f'do {name}', 'provider': 'openai', 'model': 'x'}}
    nodes = [{'id': 1, 'node_type': 'start', 'config': {}, 'agent_id': None, 'drawflow_node_id': None},
             agent(2, 'A'), agent(3, 'B'),
             {'id': 4, 'node_type': 'output', 'config': {}, 'agent_id': None, 'drawflow_node_id': None}]
    edges = [{'from_node_id': 1, 'to_node_id': 2, 'from_port': 'output_1'},
             {'from_node_id': 2, 'to_node_id': 3, 'from_port': 'output_1'},
             {'from_node_id': 3, 'to_node_id': 4, 'from_port': 'output_1'}]
    if extraParent:   # C is a live parent of B, fed by Start
        nodes.append(agent(5, 'C'))
        edges.append({'from_node_id': 1, 'to_node_id': 5, 'from_port': 'output_1'})
        edges.append({'from_node_id': 5, 'to_node_id': 3, 'from_port': 'output_1'})
    agentRunner = _StubAgentRunner(replies)
    runner = GraphWorkflowRunner(FakeDb(), FakeAgentRepository(), agentRunner, FakeGraphRepository(nodes, edges),
                                 {'workflow_runs_dir': str(tmp_path)})
    result = runner.run(Workflow({'id': 44, 'name': 'Fail test'}), 3, {'prompt': 'go'})
    result['ran'] = agentRunner.ran
    return result


def test_a_failed_agent_skips_the_nodes_after_it(tmp_path):
    r = _run(tmp_path, {'A': {'success': False, 'error': 'model exploded', 'output': ''}})
    assert r['ran'] == ['A']
    assert r['success'] is False
    assert str(r['output']).startswith('A failed:')
    assert 'model exploded' in str(r['output'])


def test_a_stop_line_stops_the_run_and_is_named(tmp_path):
    r = _run(tmp_path, {'A': {'success': True, 'output': "looked around\nSTOP: index: folder not found"}})
    assert r['ran'] == ['A']
    assert r['success'] is False
    assert r['output'] == 'A failed: STOP: index: folder not found'


def test_a_node_that_throws_is_named_and_skips_what_follows(tmp_path):
    r = _run(tmp_path, {'A': {'throw': 'boom'}})
    assert r['ran'] == ['A']
    assert r['success'] is False
    assert r['output'] == 'A failed: boom'


def test_a_successful_run_is_unchanged(tmp_path):
    r = _run(tmp_path, {})
    assert r['ran'] == ['A', 'B']
    assert r['success'] is True


def test_every_node_reachable_from_the_failed_node_is_skipped():
    """The browser skips everything reachable from the failed node, even a node another live parent feeds."""
    # 1 -> 2(fails) -> 3 -> 5 ; 1 -> 4(live) -> 5 ; 3 -> 6
    edges = [{'from_node_id': f, 'to_node_id': t, 'from_port': 'output_1'}
             for f, t in [(1, 2), (2, 3), (3, 5), (1, 4), (4, 5), (3, 6)]]
    runner = GraphWorkflowRunner.__new__(GraphWorkflowRunner)
    executed = [1, 2, 4]
    runner._skipAfterFailure(2, edges, executed)
    assert sorted(executed) == [1, 2, 3, 4, 5, 6]
