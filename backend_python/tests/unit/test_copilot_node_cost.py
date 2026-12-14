"""Port of backend/tests/Unit/AgentTeam/CopilotNodeCostTest.php (review I2).

A node run through GitHub Copilot is paid by the Copilot plan: its cost is None (never the named provider's price,
never "$0.00") with billing 'copilot_plan' in node_complete and the trace, whose provider is 'copilot'. With
provider keys the same node is priced as before, with no billing key. The node names 'claude', and claude has a price.
"""
from __future__ import annotations

import pytest

from app.agent_team.models.agent import Agent
from app.agent_team.services import graph_workflow_runner as _gwr_module
from app.agent_team.services.graph_workflow_runner import NodeLogFormat
from tests.unit.test_graph_workflow_runner_core import (
    FakeDb, FakeTraceStore, RecordingStreamContext, _edge, _make_runner, _node, _wf,
)

COPILOT = {'llm_access': 'copilot', 'providers': {'copilot': {'base_url': 'http://127.0.0.1:8792/v1'}}}


@pytest.fixture(autouse=True)
def _no_sleep(monkeypatch):
    monkeypatch.setattr(_gwr_module, '_sleep', lambda seconds: None)


class ClaudePricedDb(FakeDb):
    """claude costs $3 in / $15 out per million tokens; nothing else has a price."""

    def fetch_one(self, sql, params=None):
        if 'price_input_per_1m' in sql and 'claude' in list(params.values() if isinstance(params, dict) else params or []):
            return {'price_input_per_1m': '3.0', 'price_output_per_1m': '15.0'}
        return None


def run_sequential(config):
    """Start(1) -> Writer(2, names claude) -> Output(3): its node_complete and traces."""
    nodes = [_node(1, 'start'),
             _node(2, 'agent', config={'agent_name': 'Writer', 'instructions': 'write', 'provider': 'claude',
                                       'agent_provider': 'claude', 'model': 'claude-sonnet-5.5'}),
             _node(3, 'output')]
    responses = {'Writer': {'text': 'done', 'success': True, 'usage': {'input_tokens': 1000, 'output_tokens': 1000}}}
    runner, _db, _ = _make_runner(nodes, [_edge(1, 2), _edge(2, 3)], responses=responses, config=config,
                                  db=ClaudePricedDb())
    stream = RecordingStreamContext()
    runner.setStreamContext(stream)
    traces = FakeTraceStore()
    runner.traceStore = traces
    runner.run(_wf(), userId=7, inputVariables={'prompt': 'go'})
    complete = [e for e in stream.events if e.get('type') == 'node_complete' and int(e['node_id']) == 2][0]
    return complete, traces.inserted


def finalize_parallel(config):
    """One parallel node finalized (_finalizeParallelNode): its node_complete, node_log and trace."""
    runner, _db, _ = _make_runner([], [], config=config, db=ClaudePricedDb())
    stream = RecordingStreamContext()
    runner.setStreamContext(stream)
    traces = FakeTraceStore()
    runner.traceStore = traces
    agent = Agent({'id': 9, 'name': 'Writer', 'provider': 'claude', 'model': 'claude-sonnet-5.5'})
    state = {'agent': agent, 'node': _node(2, 'agent'), 'success': True, 'output': 'done',
             'usage': {'input_tokens': 1000, 'output_tokens': 1000}}
    runner._finalizeParallelNode(2, state, {})
    complete = [e for e in stream.events if e.get('type') == 'node_complete'][0]
    logs = [e for e in stream.events if e.get('type') == 'node_log']
    return complete, logs, traces.inserted


def test_sequential_node_under_copilot_has_no_price():
    complete, traces = run_sequential(COPILOT)
    assert complete['cost_usd'] is None
    assert complete['billing'] == 'copilot_plan'
    assert len(traces) == 1
    assert traces[0]['cost_usd'] is None
    assert traces[0]['provider'] == 'copilot'
    assert traces[0]['billing'] == 'copilot_plan'


def test_sequential_node_with_keys_is_priced_as_before():
    complete, traces = run_sequential({})
    assert complete['cost_usd'] == pytest.approx(0.018)
    assert 'billing' not in complete
    assert traces[0]['provider'] == 'claude'
    assert 'billing' not in traces[0]


def test_parallel_node_under_copilot_has_no_price():
    complete, logs, traces = finalize_parallel(COPILOT)
    assert complete['cost_usd'] is None
    assert complete['billing'] == 'copilot_plan'
    assert logs[-1]['message'] == 'completed (2000 tok, Copilot plan)'
    assert traces[0]['cost_usd'] is None
    assert traces[0]['provider'] == 'copilot'


def test_parallel_node_with_keys_is_priced_as_before():
    complete, logs, traces = finalize_parallel({})
    assert complete['cost_usd'] == pytest.approx(0.018)
    assert 'billing' not in complete
    assert logs[-1]['message'] == 'completed (2000 tok, $0.0180)'
    assert traces[0]['provider'] == 'claude'


def test_node_log_format():
    assert NodeLogFormat.completed(12, None, 'copilot_plan') == 'completed (12 tok, Copilot plan)'
    assert NodeLogFormat.completed(12, None) == 'completed (12 tok)'
    assert NodeLogFormat.completed(12, 0.001) == 'completed (12 tok, $0.0010)'
