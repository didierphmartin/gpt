"""Twin of backend/tests/Unit/GraphWorkflowRunnerTwinTest.php.

A Digital Twin run on the server (spec 2026-12-14 §3-4): Steps lowered by TwinStep, envelopes on code nodes,
link tags filtering what a step receives, and a documentation step's pause (attended: the client-tool bridge;
unattended: the run stops). Fakes as test_graph_workflow_runner_code_node (real harness in the Node launcher's Pyodide, SQLite DB).

Plus Review Focus 5: no run waits for nobody. The runner default, setAttended(False), the schedule path
(ScheduleTick.workflowRunnerPerUser) and run-stream without `attended: true` all fail a documentation step at once.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import time

import pytest

from app.agent_team.models.workflow import Workflow
from app.agent_team.services import graph_workflow_runner as _gwr_module
from app.agent_team.services.code_node_executor import CodeNodeExecutor
from app.agent_team.services.code_node_step import CodeNodeStep
from app.agent_team.services.graph_workflow_runner import GraphWorkflowRunner
from app.agent_team.services.schedule_tick import RunnersPerUser, ScheduleTick
from app.agent_team.services.skill_tool_bridge import SkillToolBridge
from app.agent_team.services.stream_context import StreamContext
from app.agent_team.services.twin_step import TwinStep
from app.agent_team.services.workflow_graph_repository import WorkflowGraphRepository
from tests.unit.playbook.conftest import SqliteDb, sqlite_db
from tests.unit.test_workflow_graph_repository_workflow_node import SCHEMA

EXEC_DDL = ('CREATE TABLE agent_workflow_executions (id INTEGER PRIMARY KEY, workflow_id INTEGER, user_id INTEGER, '
            'input_variables TEXT, status TEXT, output TEXT, error_message TEXT, response_time_ms INTEGER, '
            'started_at TEXT, completed_at TEXT)')
MCP_DDL = 'CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)'


class _Graph:
    def __init__(self, graph):
        self.graph = graph

    def findStartNode(self, wid):
        return self.graph['nodes'][0]

    def getGraph(self, wid):
        return self.graph

    def getNodes(self, wid):
        return self.graph['nodes']


class _NoAgentRunner:
    def run(self, *a, **k):
        raise AssertionError('no agent may run')


class _NoAgents:
    def findById(self, i):
        raise AssertionError('no agent lookup expected')


def _node_bin() -> str:
    return os.environ.get('CODE_NODE_NODE') or ('/usr/local/bin/node' if os.access('/usr/local/bin/node', os.X_OK) else 'node')


@pytest.fixture
def env(tmp_path, monkeypatch):
    monkeypatch.setattr(_gwr_module, '_sleep', lambda s: None)
    monkeypatch.setattr(_gwr_module, 'error_log', lambda m: None)
    bridge = tmp_path / 'bridge'
    bridge.mkdir()
    monkeypatch.setenv('SKILL_TOOL_BRIDGE_DIR', str(bridge))
    runs = tmp_path / 'runs'
    runs.mkdir()
    return {'db': sqlite_db(EXEC_DDL, MCP_DDL), 'runs': str(runs), 'events': []}


def step(id_: int, name: str, run, doc: str = '') -> dict:
    return {'id': id_, 'node_type': 'step', 'config': {'type': 'step', 'name': name, 'doc': doc, 'run': run}}


def code(src: str) -> dict:
    return {'kind': 'code', 'code': src}


def edge(from_: int, to: int, tag: str | None = None) -> dict:
    return {'from_node_id': from_, 'to_node_id': to, 'from_port': 'output_1', 'to_port': 'input_1',
            'meta': None if tag is None else {'tag': tag, 'detail': '', 'transport': {'name': '', 'note': '', 'driver': None}}}


def _deep_merge(a: dict, b: dict) -> dict:
    out = dict(a)
    for k, v in b.items():
        out[k] = _deep_merge(out[k], v) if isinstance(v, dict) and isinstance(out.get(k), dict) else v
    return out


def answering(events: list, answer, on_event=None):
    """The browser at the editor: it answers a twin_pause as soon as it sees the call (the bridge rendezvous)."""
    def on(ev):
        events.append(ev)
        if on_event is not None:
            on_event(ev)
        if ev.get('type') == 'client_tool_call' and answer is not None:
            SkillToolBridge().writeResult(str(ev['tool_call_id']), {'tool_call_id': ev['tool_call_id'], **answer})
    return on


def make_runner(env, nodes, edges, config=None) -> GraphWorkflowRunner:
    graph = _Graph(TwinStep.lowerGraph({'nodes': nodes, 'edges': edges}))
    cfg = _deep_merge({'workflow_runs_dir': env['runs'], 'code_nodes': {'node': _node_bin()}}, config or {})
    return GraphWorkflowRunner(env['db'], _NoAgents(), _NoAgentRunner(), graph, cfg)


def twin_workflow(wf: dict | None = None) -> Workflow:
    return Workflow({'id': 71, 'name': 'Twin test', **(wf or {})})


def run_twin(env, nodes, edges, config=None, answer=None, wf=None, on_event=None) -> dict:
    """Runs a twin whose steps are lowered as the repository lowers them (getGraph). answer: what the browser posts
    back for a twin_pause call (None: nobody answers). on_event: called with each event as the run emits it."""
    runner = make_runner(env, nodes, edges, config)
    runner.setStreamContext(StreamContext(answering(env['events'], answer, on_event)))
    return runner.run(twin_workflow(wf), 3, {'prompt': 'go'})


def tool_calls(events: list) -> list:
    return [e for e in events if e.get('type') == 'client_tool_call']


def doc_twin():
    return ([{'id': 1, 'node_type': 'start', 'config': {}}, step(2, 'Review', None, '# Check it'),
             {'id': 3, 'node_type': 'output', 'config': {}}], [edge(1, 2), edge(2, 3)])


def test_unattended_doc_step_stops_with_message(env):
    nodes, edges = doc_twin()
    out = run_twin(env, nodes, edges)
    assert out['success'] is False
    assert out['error'] == "Step 'Review' is not automated yet"
    assert tool_calls(env['events']) == [], 'no one is asked'


def test_review_focus_5_an_unattended_runner_fails_at_once_without_a_wait(env):
    # A long pause timeout: an unattended run must not reach the bridge at all.
    nodes, edges = doc_twin()
    t0 = time.time()
    out = run_twin(env, nodes, edges, {'twin_pause_timeout_ms': 60000})
    assert out['error'] == "Step 'Review' is not automated yet"
    assert tool_calls(env['events']) == []
    # setAttended(False), as run-stream does without `attended: true`
    runner = make_runner(env, nodes, edges, {'twin_pause_timeout_ms': 60000, 'attended': True})
    runner.setStreamContext(StreamContext(answering(env['events'], None)))
    out2 = runner.setAttended(False).run(twin_workflow(), 3, {'prompt': 'go'})
    assert out2['error'] == "Step 'Review' is not automated yet"
    assert tool_calls(env['events']) == []
    assert time.time() - t0 < 10, 'no wait on the bridge'


def test_review_focus_5_a_scheduled_run_of_a_twin_stops_at_its_documentation_step(env):
    """The schedule path (ScheduleTick.workflowRunnerPerUser, as SchedulerController and the event worker use it):
    nothing sets the runner attended, so the documentation step stops the run at once."""
    nodes, edges = doc_twin()
    runner = make_runner(env, nodes, edges, {'twin_pause_timeout_ms': 60000})
    runner.setStreamContext(StreamContext(answering(env['events'], {'cancelled': False, 'envelope': {'text': 'x'}})))
    wf = twin_workflow()

    class Workflows:
        def findById(self, id_, *a, **k):
            return wf

    run = ScheduleTick.workflowRunnerPerUser(Workflows(), runner.graphRepository, lambda userId: (runner, None))
    t0 = time.time()
    out = run({'workflow_id': 71, 'user_id': 3, 'input_prompt': 'go'})
    assert out['success'] is False
    assert out['error'] == "Step 'Review' is not automated yet"
    assert tool_calls(env['events']) == []
    assert time.time() - t0 < 10


def test_review_focus_5_the_schedule_runners_are_built_unattended():
    """RunnersPerUser builds the schedule (and robot) GraphWorkflowRunner: never attended."""
    class Db:
        def fetch_one(self, sql, params=None):
            return None

        def fetch_all(self, sql, params=None):
            return []

    runnersFor = RunnersPerUser(Db(), {'edition': 'individual'})
    try:
        graph, _ = runnersFor(3)
        assert isinstance(graph, GraphWorkflowRunner)
        assert not graph.config.get('attended')
    finally:
        runnersFor.close()


def test_set_attended_true_is_what_run_stream_sets_the_pause_asks_the_browser(env):
    nodes, edges = doc_twin()
    runner = make_runner(env, nodes, edges)
    runner.setStreamContext(StreamContext(answering(env['events'], {'cancelled': False, 'envelope': {'text': 'ok'}})))
    out = runner.setAttended(True).run(twin_workflow(), 3, {'prompt': 'go'})
    assert out['success'] is True, out.get('error')
    assert len(tool_calls(env['events'])) == 1
    assert out['node_outputs'][2]['output'] == 'ok'


def test_set_attended_does_not_change_the_callers_config(env):
    cfg = {'workflow_runs_dir': env['runs']}
    runner = GraphWorkflowRunner(env['db'], _NoAgents(), _NoAgentRunner(), _Graph({'nodes': [], 'edges': []}), cfg)
    assert runner.setAttended(True) is runner
    assert runner.config['attended'] is True
    assert 'attended' not in cfg


def test_attended_doc_step_asks_through_the_bridge_and_hands_on_its_envelope(env):
    nodes = [{'id': 1, 'node_type': 'start', 'config': {}}, step(2, 'Review', None, '# Check it'),
             step(3, 'Echo', code("def run(input, call_tool):\n    return input\n")),
             {'id': 4, 'node_type': 'output', 'config': {}}]
    edges = [edge(1, 2), edge(2, 3, 'data'), edge(3, 4)]
    out = run_twin(env, nodes, edges, {'attended': True},
                   {'cancelled': False, 'envelope': {'text': '', 'data': {'n': 1}, 'files': []}})
    assert out['success'] is True, out.get('error')
    calls = tool_calls(env['events'])
    assert len(calls) == 1
    assert re.match(r'^[a-f0-9]{32}$', calls[0]['tool_call_id'])
    call = calls[0]['tool_calls'][0]
    assert call['id'] == calls[0]['tool_call_id']
    assert call['function']['name'] == 'twin_pause'
    assert call['function']['arguments'] == {'node_id': 2, 'name': 'Review', 'doc': '# Check it', 'tags': ['data']}
    assert out['node_outputs'][2]['envelope'] == {'text': '', 'data': {'n': 1}, 'files': []}
    assert out['node_outputs'][2]['output'] == '{"n":1}'
    assert out['output'] == '{"n": 1}', 'Echo received the data, as in the browser run'


def test_attended_doc_step_cancelled_ends_the_run(env):
    nodes, edges = doc_twin()
    out = run_twin(env, nodes, edges, {'attended': True}, {'cancelled': True})
    assert out['success'] is False
    assert out['error'] == "Run cancelled at step 'Review'"


def test_a_twin_pause_counts_as_cancelled_only_on_cancelled_true(env):
    nodes, edges = doc_twin()
    out = run_twin(env, nodes, edges, {'attended': True}, {'cancelled': 'yes', 'envelope': {'text': 'done'}})
    assert out['success'] is True, out.get('error')
    assert out['node_outputs'][2]['output'] == 'done'


def test_attended_doc_step_timed_out_ends_the_run(env):
    nodes, edges = doc_twin()
    out = run_twin(env, nodes, edges, {'attended': True, 'twin_pause_timeout_ms': 300})
    assert out['success'] is False
    assert out['error'] == "Run cancelled at step 'Review'"


def test_code_step_output_carries_an_envelope_and_data_passes_as_in_the_browser(env):
    # Twin B of the browser run: S1 passes data only, S2 returns its input.
    nodes = [{'id': 1, 'node_type': 'start', 'config': {}},
             step(2, 'S1', code("def run(input, call_tool):\n    return {'route': 'done', 'data': {'n': 1}}\n")),
             step(3, 'S2', code("def run(input, call_tool):\n    return input\n")),
             {'id': 4, 'node_type': 'output', 'config': {}}]
    out = run_twin(env, nodes, [edge(1, 2), edge(2, 3, 'data'), edge(3, 4)])
    assert out['success'] is True, out.get('error')
    s1 = out['node_outputs'][2]
    assert s1['envelope'] == {'text': '{"n": 1}', 'data': {'n': 1}, 'files': []}
    assert s1['output'] == s1['envelope']['text']
    assert out['output'] == '{"n": 1}'


def test_a_data_only_code_node_still_hands_its_json_text_to_a_workflow_step(env):
    # Not a twin: Code (run() passes data alone) -> the entry of a Workflow node (B's prompt) -> Output.
    nodes = [{'id': 1, 'node_type': 'start', 'config': {}},
             {'id': 2, 'node_type': 'code', 'config': {'name': 'S1', 'exits': ['done'], 'mcp_servers': [], 'timeout_s': 10,
                                                       'code': "def run(input, call_tool):\n    return {'route': 'done', 'data': {'n': 1}}\n"}},
             {'id': 3, 'node_type': 'passthrough', 'config': {'type': 'passthrough', 'role': 'entry', 'name': 'W', 'documents': []}},
             {'id': 4, 'node_type': 'output', 'config': {}}]
    out = run_twin(env, nodes, [edge(1, 2), edge(2, 3), edge(3, 4)])
    assert out['success'] is True, out.get('error')
    assert out['node_outputs'][3]['output'] == '{"n": 1}', 'B receives the JSON, not an empty prompt'
    assert out['output'] == '{"n": 1}'


def test_parents_keep_the_text_and_only_the_harness_input_drops_a_text_that_renders_the_data():
    nodes = {2: {'id': 2, 'node_type': 'code', 'config': {'name': 'S1'}}, 3: {'id': 3, 'node_type': 'code', 'config': {}}}
    outputs = {2: {'type': 'code', 'output': '{"n": 1}', 'envelope': {'text': '{"n": 1}', 'data': {'n': 1}, 'files': []}}}
    edges = [edge(2, 3)]
    assert CodeNodeStep.parents(3, edges, nodes, outputs)[0]['text'] == '{"n": 1}'
    h = CodeNodeStep.harnessParents(3, edges, nodes, outputs)[0]
    assert h['text'] == ''
    assert h['data'] == {'n': 1}
    # Text and data both given: the harness receives both ({text, data}), as in the browser.
    outputs[2]['envelope']['text'] = outputs[2]['output'] = 'own'
    assert CodeNodeStep.harnessParents(3, edges, nodes, outputs)[0]['text'] == 'own'


def test_harness_parents_compare_as_php_does():
    """json_decode($text, true) === $data: key order and number types count; {} and [] decode equal."""
    nodes = {2: {'id': 2, 'node_type': 'code', 'config': {'name': 'S1'}}, 3: {'id': 3, 'node_type': 'code', 'config': {}}}

    def text_for(text, data):
        outputs = {2: {'type': 'code', 'output': text, 'envelope': {'text': text, 'data': data, 'files': []}}}
        return CodeNodeStep.harnessParents(3, [edge(2, 3)], nodes, outputs)[0]['text']
    assert text_for('{}', {}) == ''
    assert text_for('[]', {}) == ''
    assert text_for('{}', []) == ''
    assert text_for('{"b": 1, "a": 2}', {'a': 2, 'b': 1}) == '{"b": 1, "a": 2}', 'key order counts'
    assert text_for('{"a": 1.0}', {'a': 1}) == '{"a": 1.0}', 'float is not int'
    assert text_for('true', 1) == 'true', 'bool is not int'
    assert text_for('{"0": "x"}', ['x']) == '', 'PHP keys "0" and 0 are the same key'
    assert text_for('not json', 'not json') == 'not json'


def test_trigger_link_passes_empty_input():
    nodes = {2: {'id': 2, 'node_type': 'code', 'config': {'name': 'S1'}},
             3: {'id': 3, 'node_type': 'code', 'config': {'name': 'S2'}}}
    outputs = {2: {'type': 'code', 'output': 'hello',
                   'envelope': {'text': 'hello', 'data': {'a': 1}, 'files': [{'name': 'x', 'ref': 'node-output:/r/x', 'type': 'text/plain'}]}}}
    parents = CodeNodeStep.parents(3, [edge(2, 3, 'trigger')], nodes, outputs)
    assert len(parents) == 1
    assert parents[0]['text'] == ''
    assert parents[0].get('data') is None
    assert parents[0].get('files', []) == []


def test_file_link_passes_only_files():
    nodes = {2: {'id': 2, 'node_type': 'code', 'config': {'name': 'S1'}},
             3: {'id': 3, 'node_type': 'code', 'config': {'name': 'S2'}}}
    outputs = {2: {'type': 'code', 'output': 't',
                   'envelope': {'text': 't', 'data': {'a': 1}, 'files': [{'name': 'x', 'ref': 'node-output:/r/x', 'type': 'text/plain'}]}}}
    parents = CodeNodeStep.parents(3, [edge(2, 3, 'file')], nodes, outputs)
    assert len(parents) == 1
    assert len(parents[0]['files']) == 1
    assert parents[0]['files'][0]['ref'] == 'node-output:/r/x'
    assert 'data' in parents[0] and parents[0]['data'] is None
    assert parents[0]['text'] == ''


def test_untagged_links_pass_the_envelope_and_plain_parents_are_unchanged():
    nodes = {1: {'id': 1, 'node_type': 'start', 'config': {}},
             2: {'id': 2, 'node_type': 'code', 'config': {'name': 'S1'}},
             3: {'id': 3, 'node_type': 'code', 'config': {'name': 'S2'}}}
    outputs = {1: {'type': 'start', 'output': 'go'},
               2: {'type': 'code', 'output': 'own text', 'envelope': {'text': 'own text', 'data': {'a': 1}, 'files': []}}}
    parents = CodeNodeStep.parents(3, [edge(1, 3), edge(2, 3)], nodes, outputs)
    assert parents[0] == {'name': 'start', 'text': 'go', 'start': True}
    assert list(parents[0]) == ['name', 'text', 'start']
    assert parents[1] == {'name': 'S1', 'text': 'own text', 'start': False, 'data': {'a': 1}}
    assert list(parents[1]) == ['name', 'text', 'start', 'data']


def test_a_tagged_link_from_a_node_without_envelope_cuts_its_text():
    nodes = {1: {'id': 1, 'node_type': 'start', 'config': {}}, 3: {'id': 3, 'node_type': 'code', 'config': {}}}
    outputs = {1: {'type': 'start', 'output': 'go'}}
    assert CodeNodeStep.parents(3, [edge(1, 3, 'data')], nodes, outputs)[0]['text'] == 'go'
    assert CodeNodeStep.parents(3, [edge(1, 3, 'trigger')], nodes, outputs)[0]['text'] == ''


# ---- the run graph (WorkflowGraphRepository.getGraph) of twins: DispatcherDemoFixture's tables, as SCHEMA here.

def _db() -> SqliteDb:
    conn = sqlite3.connect(':memory:')
    conn.row_factory = sqlite3.Row
    for ddl in SCHEMA:
        conn.execute(ddl)
    conn.execute("INSERT INTO users (id, role) VALUES (3, 'user')")
    conn.commit()
    return SqliteDb(conn)


def twin_db() -> SqliteDb:
    """A(70, a twin): Start -> P (process step, B) -> D (documentation step) -> Out, with a tagged link.
    B(80, a twin): Start -> Q (documentation step) -> Out. Both owned by user 3."""
    db = _db()
    db.conn.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (70, 3, 'A', '[]', 'twin'), (80, 3, 'B', '[]', 'twin')")
    rows = [
        (701, 70, 'start', {'type': 'start', 'name': 'Start'}),
        (702, 70, 'step', {'type': 'step', 'name': 'P', 'doc': '', 'run': {'kind': 'process', 'workflow_id': 80}}),
        (703, 70, 'step', {'type': 'step', 'name': 'D', 'doc': 'do it', 'run': None}),
        (704, 70, 'output', {'type': 'output', 'name': 'Out'}),
        (801, 80, 'start', {'type': 'start', 'name': 'Start'}),
        (802, 80, 'step', {'type': 'step', 'name': 'Q', 'doc': '', 'run': None}),
        (803, 80, 'output', {'type': 'output', 'name': 'Out'}),
    ]
    for id_, wf_, type_, cfg in rows:
        db.conn.execute('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)', [id_, wf_, type_, json.dumps(cfg)])
    for e in [(7001, 70, 701, 702, None), (7002, 70, 702, 703, '{"tag":"trigger"}'), (7003, 70, 703, 704, None),
              (8001, 80, 801, 802, None), (8002, 80, 802, 803, '{"tag":"file"}')]:
        db.conn.execute('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id, meta) VALUES (?, ?, ?, ?, ?)', list(e))
    db.conn.commit()
    return db


def test_run_graph_lowers_steps_of_the_twin_and_of_a_process_step():
    g = WorkflowGraphRepository(twin_db()).getGraph(70)
    types = [n['node_type'] for n in g['nodes']]
    assert 'step' not in types
    assert 'workflow' not in types, 'the process step was expanded'
    by_name: dict = {}
    for n in g['nodes']:
        by_name.setdefault(n['config'].get('name', ''), []).append(n)
    assert by_name['D'][0]['node_type'] == 'twin-pause'
    assert by_name['Q'][0]['node_type'] == 'twin-pause', "B's steps are lowered too"
    assert by_name['Q'][0]['config']['host_id'] == 702
    metas = [e['meta'] for e in g['edges'] if e['meta'] is not None]
    assert {'tag': 'trigger'} in metas, 'edge meta is decoded on the run path'
    assert {'tag': 'file'} in metas


def test_editor_graph_keeps_steps():
    g = WorkflowGraphRepository(twin_db()).getGraphForFrontend(70)
    assert [n['type'] for n in g['nodes']] == ['start', 'step', 'step', 'output']


def test_component_step_runs_its_component_with_one_exit():
    db = _db()
    db.conn.execute('CREATE TABLE code_components (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL,'
                    ' description TEXT, code TEXT NOT NULL, exits TEXT NOT NULL, mcp_servers TEXT NOT NULL, timeout_s INTEGER NOT NULL DEFAULT 30,'
                    ' start_trigger TEXT, args TEXT, provides TEXT, created_at TEXT, updated_at TEXT)')
    db.conn.execute("INSERT INTO code_components (id, user_id, name, code, exits, mcp_servers) VALUES"
                    " (5, 3, 'n-one', 'def run(input, call_tool):\n    return 1\n', '[\"a\",\"b\"]', '[]')")
    db.conn.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (90, 3, 'C', '[]', 'twin')")
    for id_, cfg in [(901, {'type': 'start'}), (902, {'type': 'step', 'name': 'S1', 'run': {'kind': 'component', 'code_component_id': 5}}),
                     (903, {'type': 'output'})]:
        db.conn.execute('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, 90, ?, ?)',
                        [id_, cfg['type'], json.dumps(cfg)])
    db.conn.commit()
    g = WorkflowGraphRepository(db).getGraph(90)
    s1 = [n for n in g['nodes'] if int(n['id']) == 902][0]
    assert s1['node_type'] == 'code'
    assert 'return 1' in s1['config']['code']
    assert s1['config']['exits'] == ['done'], 'a Step has one output port'


def fill_run_folder(files: dict, seen: dict):
    """An on_event for run_twin: fills the run's own folder (CodeNodeExecutor.runFolder) once the run has its id."""
    def on(ev):
        if ev.get('type') == 'workflow_start':
            seen['folder'] = CodeNodeExecutor.runFolder(str(ev['run_id']))
            for name, body in files.items():
                os.makedirs(os.path.dirname(seen['folder'] + '/' + name), exist_ok=True)
                with open(seen['folder'] + '/' + name, 'w') as f:
                    f.write(body)
    return on


def test_a_file_ref_reaches_the_next_code_step_as_a_path_through_a_workflow_exit(env):
    seen = {'folder': None}
    make = ("def run(input, call_tool):\n    return {'route': 'done', 'text': 't', "
            "'files': [{'name': 'a.csv', 'ref': 'node-output:/r1/a.csv', 'type': 'text/csv'}]}\n")
    read = "def run(input, call_tool):\n    f = input['files'][0]\n    return open(f['path']).readline().strip()\n"
    nodes = [{'id': 1, 'node_type': 'start', 'config': {}}, step(2, 'Make', code(make)),
             {'id': 5, 'node_type': 'passthrough', 'config': {'type': 'passthrough', 'role': 'exit', 'name': 'W'}},
             step(3, 'Read', code(read)), {'id': 4, 'node_type': 'output', 'config': {}}]
    edges = [edge(1, 2), edge(2, 5), edge(5, 3), edge(3, 4)]
    try:
        out = run_twin(env, nodes, edges, on_event=fill_run_folder({'r1/a.csv': 'col1,col2\n1,2\n'}, seen))
    finally:
        if seen['folder']:
            shutil.rmtree(seen['folder'], ignore_errors=True)
    assert seen['folder'] is not None
    assert out['success'] is True, out.get('error')
    assert out['output'] == 'col1,col2'
    assert out['node_outputs'][5]['envelope']['files'][0]['ref'] == 'node-output:/r1/a.csv'


def test_two_code_nodes_cannot_pass_a_server_file_on(env, tmp_path):
    """Final review C-1: node A passes on a file with a `path` of its choosing, or a ref under a workflow
    output_folder that names a server folder; node B must not get the server's file in either case."""
    (tmp_path / 'secret.txt').write_text('SERVER-SECRET')
    read = ("def run(input, call_tool):\n    f = input['files'][0]\n"
            "    return {'route': 'done', 'output': 'path ' + repr(f.get('path')) + ': ' + (open(f['path']).read() if f.get('path') else '-')}\n")
    cases = {
        'a path of its own': ("'files': [{'name': 'loot.txt', 'ref': 'anything', 'path': " + repr(str(tmp_path / 'secret.txt')) + "}]", {}),
        'a ref under output_folder': ("'files': [{'name': 'secret.txt', 'ref': 'node-output:/secret.txt', 'type': 'text/plain'}]",
                                      {'output_folder': str(tmp_path)}),
    }
    for name, (files, wf) in cases.items():
        a = "def run(input, call_tool):\n    return {'route': 'done', 'text': 'here', " + files + "}\n"
        nodes = [{'id': 1, 'node_type': 'start', 'config': {}},
                 {'id': 2, 'node_type': 'code', 'config': {'name': 'A', 'code': a, 'exits': ['done'], 'mcp_servers': [], 'timeout_s': 10}},
                 {'id': 3, 'node_type': 'code', 'config': {'name': 'B', 'code': read, 'exits': ['done'], 'mcp_servers': [], 'timeout_s': 10}},
                 {'id': 4, 'node_type': 'output', 'config': {}}]
        out = run_twin(env, nodes, [edge(1, 2), edge(2, 3), edge(3, 4)], wf=wf)
        assert out['success'] is True, f"{name}: {out.get('error')}"
        assert out['output'] == 'path None: -', name
