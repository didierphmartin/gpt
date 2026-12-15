"""Twin of backend/tests/Unit/TwinStepTest.php."""
from __future__ import annotations

from app.agent_team.services.twin_step import TwinStep

TOOL_CODE = 'def run(input, call_tool):\n    return call_tool("sql_server", "call_proc", ARGS)\n'


def step(config: dict) -> dict:
    return {'id': 1, 'node_type': 'step', 'config': config}


def test_null_run_lowers_to_pause():
    n = TwinStep.lower(step({'name': 'A', 'doc': 'x', 'run': None}))
    assert n['node_type'] == 'twin-pause'
    assert n['config']['type'] == 'twin-pause'
    assert n['config']['doc'] == 'x'


def test_non_step_untouched():
    row = {'id': 2, 'node_type': 'agent', 'config': {'a': 1}}
    assert TwinStep.lower(row) == row


def test_unknown_kind_lowers_to_pause():
    assert TwinStep.lower(step({'run': {'kind': 'zzz'}}))['node_type'] == 'twin-pause'


def test_code_kind():
    n = TwinStep.lower(step({'name': 'C', 'run': {'kind': 'code', 'code': 'x', 'exits': ['a', 'b']}}))
    assert n['node_type'] == 'code'
    assert n['config']['type'] == 'code'
    assert n['config']['code'] == 'x'
    # A Step has one output port: one exit, whatever run.exits says.
    assert n['config']['exits'] == ['done']
    assert 'kind' not in n['config']
    d = TwinStep.lower(step({'run': {'kind': 'code', 'code': 'x'}}))
    assert d['config']['exits'] == ['done']


def test_component_kind():
    n = TwinStep.lower(step({'run': {'kind': 'component', 'code_component_id': 7, 'args': {'a': 1}}}))
    assert n['node_type'] == 'code'
    assert n['config']['code_component_id'] == 7
    assert n['config']['args'] == {'a': 1}


def test_tool_kind():
    n = TwinStep.lower(step({'run': {'kind': 'tool', 'server': 'SQL Server', 'tool': 'call_proc', 'args': {'p': 1}}}))
    assert n['node_type'] == 'code'
    assert n['config']['code'] == TOOL_CODE
    assert n['config']['mcp_servers'] == ['SQL Server']
    assert n['config']['args'] == {'p': 1}
    assert n['config']['exits'] == ['done']


def test_workflow_and_process():
    for k in ('workflow', 'process'):
        n = TwinStep.lower(step({'run': {'kind': k, 'workflow_id': 9}}))
        assert n['node_type'] == 'workflow'
        assert n['config']['workflow_id'] == 9


def test_lower_graph():
    g = TwinStep.lowerGraph({'nodes': [step({'run': None}), {'id': 3, 'node_type': 'agent', 'config': {}}], 'edges': [1]})
    assert g['nodes'][0]['node_type'] == 'twin-pause'
    assert g['nodes'][1]['node_type'] == 'agent'
    assert g['edges'] == [1]


def test_tool_code_parity():
    assert TwinStep.toolCode({'server': 'SQL Server', 'tool': 'call_proc'}) == TOOL_CODE


def test_tool_code_keeps_unicode_and_slashes():
    assert TwinStep.toolCode({'server': 'x', 'tool': 'a/bé'}) == 'def run(input, call_tool):\n    return call_tool("x", "a/bé", ARGS)\n'


def test_lower_does_not_change_the_callers_row():
    row = step({'run': None})
    TwinStep.lower(row)
    assert row['node_type'] == 'step'


def test_undocumented_steps():
    g = {'nodes': [step({'name': ' A ', 'run': None}), {'id': 5, 'node_type': 'step', 'config': {'run': None}},
                   {'id': 6, 'node_type': 'step', 'config': {'name': 'Z', 'run': {'kind': 'code'}}},
                   {'id': 7, 'node_type': 'agent', 'config': {}}]}
    assert TwinStep.undocumentedSteps(g) == ['A', 'node 5']


def test_tag_envelope():
    e = {'text': 't', 'data': 1, 'files': [1]}
    empty = {'text': '', 'data': None, 'files': []}
    assert TwinStep.tagEnvelope(e, 'file') == {'text': '', 'data': None, 'files': [1]}
    assert TwinStep.tagEnvelope({'text': 't'}, 'file')['files'] == []
    assert TwinStep.tagEnvelope(e, 'data') == {'text': 't', 'data': 1, 'files': []}
    assert TwinStep.tagEnvelope({'text': 't'}, 'data') == {'text': 't', 'data': None, 'files': []}
    assert TwinStep.tagEnvelope({'text': 't'}, 'trigger') == empty
    assert TwinStep.tagEnvelope(None, 'file') == empty
    assert TwinStep.tagEnvelope(e, 'bogus') == empty
