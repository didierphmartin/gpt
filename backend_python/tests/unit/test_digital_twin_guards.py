"""Twin of backend/tests/Unit/DigitalTwinGuardsTest.php: server file refs, the sub-process cycle guard,
undocumented steps, and run-stream's attended opt-in.

Plus Review Focus 5 through the controller: POST run-stream without `attended: true` runs a twin's documentation
step unattended (it fails at once); with it, the step asks the browser.
"""
from __future__ import annotations

import os
import tempfile
import time

import pytest

from app.agent_team.controllers.workflow_controller import WorkflowController
from app.agent_team.services.code_node_executor import CodeNodeExecutor
from app.agent_team.services.skill_tool_bridge import SkillToolBridge
from app.agent_team.services.twin_step import TwinStep
from app.agent_team.services.workflow_node_error import WorkflowNodeError
from app.agent_team.services.workflow_node_graph import WorkflowNodeGraph
from tests.unit.test_graph_workflow_runner_twin import doc_twin, env, make_runner  # noqa: F401 -- env is a fixture
from tests.unit.test_workflow_run_routes import FakeSse, controller, ctx
from tests.unit.workflow_node_fixtures import g, loader, wf


def test_resolve_file_ref_under_the_run_folder():
    assert CodeNodeExecutor.resolveFileRef('node-output:/r1/a.csv', '/tmp/x') == '/tmp/x/r1/a.csv'


def test_other_refs_pass_through():
    assert CodeNodeExecutor.resolveFileRef('mcp-resource://s/u', '/tmp/x') is None


def test_path_escapes_are_refused():
    assert CodeNodeExecutor.resolveFileRef('node-output:/../etc/passwd', '/tmp/x') is None
    assert CodeNodeExecutor.resolveFileRef('node-output:/r1/../../etc/passwd', '/tmp/x') is None
    assert CodeNodeExecutor.resolveFileRef('node-output://etc/passwd', '/tmp/x') is None


def test_backslashes_and_nul_bytes_are_refused():
    assert CodeNodeExecutor.resolveFileRef('node-output:/r1\\..\\..\\etc\\passwd', '/tmp/x') is None
    assert CodeNodeExecutor.resolveFileRef('node-output:/r1\\a.csv', '/tmp/x') is None
    assert CodeNodeExecutor.resolveFileRef('node-output:/r1/a.csv\0.png', '/tmp/x') is None


def test_run_stream_is_unattended_unless_the_body_opts_in():
    assert WorkflowController.runIsAttended({}) is False
    assert WorkflowController.runIsAttended({'attended': 'true'}) is False
    assert WorkflowController.runIsAttended({'attended': 1}) is False
    assert WorkflowController.runIsAttended({'attended': True}) is True


def test_parent_files_get_an_absolute_path(tmp_path):
    (tmp_path / 'r1').mkdir()
    (tmp_path / 'r1' / 'a.csv').write_text('x')
    parents = [{'name': 'p', 'text': '', 'files': [
        {'name': 'a.csv', 'ref': 'node-output:/r1/a.csv', 'type': 'text/csv'},
        {'name': 'b', 'ref': 'mcp-resource://s/u', 'type': 'x'}]}]
    out = CodeNodeExecutor.withFilePaths(parents, str(tmp_path))
    assert out[0]['files'][0]['path'] == os.path.realpath(tmp_path / 'r1' / 'a.csv')
    assert 'path' not in out[0]['files'][1]
    assert out[0]['files'][0]['ref'] == 'node-output:/r1/a.csv'
    assert 'path' not in parents[0]['files'][0], 'the input is not changed (PHP arrays are values)'
    # A ref to a file that is not there gives no path.
    assert 'path' not in CodeNodeExecutor.withFilePaths(parents, str(tmp_path / 'r1'))[0]['files'][0]


def test_run_folder_is_the_runs_own_temp_folder():
    """The run folder is the backend's own, per run: the workflow's output_folder (the user's text) is not used."""
    assert CodeNodeExecutor.runFolder('abc') == tempfile.gettempdir() + '/synergyai-runs/abc'


def test_undocumented_steps():
    graph = {'nodes': [
        {'id': 1, 'node_type': 'step', 'config': {'name': 'Fetch', 'run': {'kind': 'code', 'code': 'x'}}},
        {'id': 2, 'node_type': 'step', 'config': {'name': 'Review', 'run': None}},
        {'id': 3, 'node_type': 'agent', 'config': {'name': 'Ag'}},
    ], 'edges': []}
    assert TwinStep.undocumentedSteps(graph) == ['Review']


def _twin(id_: int, name: str, attaches: int) -> dict:
    gr = g([(1, 'start', 'Start'), (2, 'step', f'Attach {attaches}', {'run': {'kind': 'process', 'workflow_id': attaches}}),
            (3, 'output', 'Out')], [(1, 2), (2, 3)], id_)
    return wf(id_, name, TwinStep.lowerGraph(gr))


def test_process_cycle_names_both_twins():
    p = _twin(1, 'Twin P', 2)
    q = _twin(2, 'Twin Q', 1)
    with pytest.raises(WorkflowNodeError) as e:
        WorkflowNodeGraph.expand(p['graph'], {'id': 1, 'name': 'Twin P', 'user_id': 7}, loader([p, q]))
    assert 'Twin P' in str(e.value)
    assert 'Twin Q' in str(e.value)


# ---- Review Focus 5 through the controller: runStream builds the runner's attended flag from the body.

def _stream(env, body: dict, answer=None):
    """POST run-stream on the doc twin with a real GraphWorkflowRunner; the SSE client answers a twin_pause
    with `answer` (None: a passive client that never answers)."""
    nodes, edges = doc_twin()
    c = controller(nodes=nodes)
    c.graphRepository.validateGraph = lambda wid: []
    c.graphWorkflowRunner = make_runner(env, nodes, edges, {'twin_pause_timeout_ms': 60000})
    sse = FakeSse()
    sent = sse.send_data

    def send_data(data):
        sent(data)
        if isinstance(data, dict) and data.get('type') == 'client_tool_call' and answer is not None:
            SkillToolBridge().writeResult(str(data['tool_call_id']), {'tool_call_id': data['tool_call_id'], **answer})
    sse.send_data = send_data
    request = ctx(body={'variables': {'prompt': 'go'}, **body})
    request['sse'] = sse
    t0 = time.time()
    c.runStream(request, 1)
    events = [e for e in sse.sent_data if isinstance(e, dict)]
    return events, time.time() - t0


def _calls(events):
    return [e for e in events if e.get('type') == 'client_tool_call']


def _errors(events):
    return [e.get('error') for e in events if e.get('error')]


@pytest.mark.usefixtures('no_robot')
@pytest.mark.parametrize('body', [{}, {'attended': 'true'}, {'attended': 1}, {'attended': False}])
def test_run_stream_without_attended_true_fails_the_documentation_step_at_once(env, body):
    events, took = _stream(env, body, answer={'cancelled': False, 'envelope': {'text': 'x'}})
    assert _calls(events) == [], 'nobody is asked'
    assert "Step 'Review' is not automated yet" in _errors(events)
    assert took < 10, 'no wait on the bridge'


@pytest.mark.usefixtures('no_robot')
def test_run_stream_with_attended_true_asks_the_browser(env):
    events, _ = _stream(env, {'attended': True}, answer={'cancelled': False, 'envelope': {'text': 'checked'}})
    calls = _calls(events)
    assert len(calls) == 1
    assert calls[0]['tool_calls'][0]['function']['name'] == 'twin_pause'
    assert "Step 'Review' is not automated yet" not in _errors(events)
    done = [e for e in events if e.get('type') == 'node_complete' and e.get('node_id') == 2]
    assert done and done[0]['output'] == 'checked'
