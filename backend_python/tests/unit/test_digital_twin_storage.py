"""Twin of backend/tests/Unit/DigitalTwinStorageTest.php (kind on workflows, meta on edges), plus the storage round
trip on SQLite: kind must reach the INSERT/UPDATE column lists, the list filter and duplicate; edge meta is saved,
read back as a dict whatever the driver returns, and copied by duplicate."""
from __future__ import annotations

import json

from app.agent_team.controllers.workflow_controller import WorkflowController
from app.agent_team.models.workflow import Workflow
from app.agent_team.services.workflow_graph_repository import WorkflowGraphRepository
from app.agent_team.services.workflow_repository import WorkflowRepository
from tests.unit.playbook.conftest import sqlite_db

META = {'tag': 'file', 'detail': 'a.csv', 'transport': {'name': 'MFT', 'note': '', 'driver': None}}
META_JSON = '{"tag":"file","detail":"a.csv","transport":{"name":"MFT","note":"","driver":null}}'


def db():
    return sqlite_db(
        "CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workspace_id INTEGER, name TEXT,"
        " description TEXT, steps TEXT, triggers TEXT, variables TEXT, enabled INTEGER DEFAULT 1, output_storage_enabled INTEGER DEFAULT 0,"
        " output_folder TEXT, orchestration TEXT DEFAULT 'workflow', kind TEXT NOT NULL DEFAULT 'workflow', automation_id INTEGER,"
        " created_at TEXT, updated_at TEXT)",
        "CREATE TABLE workflow_nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, node_type TEXT, agent_id INTEGER,"
        " config TEXT, pos_x INTEGER DEFAULT 0, pos_y INTEGER DEFAULT 0, drawflow_node_id TEXT, created_at TEXT)",
        "CREATE TABLE workflow_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, from_node_id INTEGER,"
        " to_node_id INTEGER, from_port TEXT DEFAULT 'output_1', to_port TEXT DEFAULT 'input_1', condition_expr TEXT, meta TEXT, created_at TEXT)",
        "CREATE TABLE scheduled_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workflow_id INTEGER,"
        " input_prompt TEXT, scheduled_time TEXT, status TEXT, repeat_type TEXT, repeat_interval TEXT, cron TEXT,"
        " event_trigger TEXT, trigger_component_id INTEGER, next_run TEXT)",
        "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT NOT NULL DEFAULT 'person')",
        "CREATE TABLE packages (role TEXT PRIMARY KEY, name TEXT, builtin INTEGER, capabilities TEXT, updated_at TEXT)",
        "INSERT INTO users (id, role) VALUES (3, 'user')",
        "INSERT INTO packages (role, name, builtin, capabilities) VALUES ('user', 'User', 1, '{}')",
    )


def controller(d):
    c = WorkflowController.__new__(WorkflowController)
    repo = WorkflowRepository(d)
    c.db = d
    c.config = {}
    c.workflowRepository = repo
    c.graphRepository = repo.getGraphRepository()
    return c


def req(body, id=None, query=None):
    return {'user_id': 3, 'body': body, 'params': {'id': str(id)} if id else {}, 'query': query or {}, 'files': {}}


def twin_body(**extra):
    return {'name': 'Payroll twin', 'kind': 'twin',
            'graph': {'nodes': [{'id': 'a', 'node_type': 'agent', 'config': {}}, {'id': 'b', 'node_type': 'agent', 'config': {}}],
                      'edges': [{'from': 'a', 'to': 'b', 'meta': META}, {'from': 'b', 'to': 'a'}]},
            **extra}


def test_kind_defaults_to_workflow_and_accepts_twin():
    assert Workflow({'kind': 'twin'}).getKind() == 'twin'
    assert Workflow({}).getKind() == 'workflow'
    assert Workflow({'kind': 'bogus'}).getKind() == 'workflow'
    assert Workflow({'kind': 'twin'}).toArray()['kind'] == 'twin'
    assert Workflow({'kind': 'twin'}).toApiArray()['kind'] == 'twin'
    assert Workflow().setKind('twin').getKind() == 'twin'
    assert Workflow().setKind('bogus').getKind() == 'workflow'


def test_edge_meta_round_trips_string_dict_none_and_absent():
    row = {'id': 7, 'from_node_id': 1, 'to_node_id': 2, 'from_port': 'output_1', 'to_port': 'input_1',
           'condition_expr': None, 'meta': META_JSON}
    e = WorkflowGraphRepository.edgeForFrontend(row)
    assert e['meta']['tag'] == 'file'
    assert e['meta']['transport']['name'] == 'MFT'
    assert WorkflowGraphRepository.edgeForFrontend({**row, 'meta': META})['meta'] == e['meta']
    assert WorkflowGraphRepository.edgeForFrontend({**row, 'meta': '{not json'})['meta'] is None
    assert WorkflowGraphRepository.edgeForFrontend({**row, 'meta': None})['meta'] is None
    del row['meta']
    assert WorkflowGraphRepository.edgeForFrontend(row)['meta'] is None


def test_create_a_twin_kind_and_edge_meta_survive_create_read_update_read():
    d = db()
    c = controller(d)
    res = c.create(req(twin_body()))
    assert res['status_code'] == 201, res
    assert res['data']['kind'] == 'twin'
    wid = res['data']['id']
    assert d.fetch_one('SELECT kind FROM agent_workflows WHERE id = ?', [wid])['kind'] == 'twin'

    repo = c.workflowRepository
    w = repo.findById(wid, True)
    assert w.getKind() == 'twin'
    assert [e['meta'] for e in w.toArray()['graph']['edges']] == [META, None]
    assert d.fetch_one('SELECT meta FROM workflow_edges ORDER BY id')['meta'] == META_JSON

    # an editor save that omits kind keeps it; a payload naming one changes it
    keep = c.update(req({'description': 'x'}, wid), wid)
    assert keep['status_code'] == 200, keep
    assert repo.findById(wid).getKind() == 'twin'
    back = c.update(req({'kind': 'workflow'}, wid), wid)
    assert back['data']['kind'] == 'workflow'
    assert d.fetch_one('SELECT kind FROM agent_workflows WHERE id = ?', [wid])['kind'] == 'workflow'


def test_create_without_kind_makes_a_plain_workflow():
    d = db()
    res = controller(d).create(req({'name': 'Plain'}))
    assert res['data']['kind'] == 'workflow'
    assert d.fetch_one('SELECT kind FROM agent_workflows')['kind'] == 'workflow'


def test_get_workflows_lists_workflows_by_default_twins_for_kind_twin():
    d = db()
    c = controller(d)
    c.create(req({'name': 'W1'}))
    c.create(req({'name': 'T1', 'kind': 'twin'}))

    def names(q):
        return [w['name'] for w in c.index(req({}, query=q))['data']]
    assert names({}) == ['W1']
    assert names({'kind': 'twin'}) == ['T1']
    assert names({'kind': 'all'}) == ['W1']
    assert names({'kind': 'bogus'}) == ['W1']


def test_duplicate_keeps_kind_and_edge_meta():
    d = db()
    d.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (1, 3, 'T', '[]', 'twin')")
    d.execute("INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (11, 1, 'start', '{}'), (12, 1, 'output', '{}')")
    d.execute('INSERT INTO workflow_edges (workflow_id, from_node_id, to_node_id, meta) VALUES (1, 11, 12, ?)', [META_JSON])

    copy = WorkflowRepository(d).duplicate(1, 3, 'T2')

    assert copy.getKind() == 'twin'
    assert d.fetch_one('SELECT meta FROM workflow_edges WHERE workflow_id = ?', [copy.getId()])['meta'] == META_JSON


def test_duplicate_with_default_name_copies_the_twin_too():
    d = db()
    d.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (1, 3, 'T', '[]', 'twin')")
    copy = WorkflowRepository(d).duplicate(1, 3)
    assert (copy.getName(), copy.getKind()) == ('T (Copy)', 'twin')


def test_update_keeps_stored_twin_kind():
    d = db()
    d.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (1, 3, 'T', '[]', 'twin')")
    repo = WorkflowRepository(d)
    w = repo.findById(1)
    w.setName('Renamed')
    repo.update(w)
    assert repo.findById(1).getKind() == 'twin'
    assert repo.findById(1).getName() == 'Renamed'


def test_find_by_user_filters_by_kind():
    d = db()
    d.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES"
              " (1, 3, 'W', '[]', 'workflow'), (2, 3, 'T', '[]', 'twin'), (3, 4, 'Other', '[]', 'twin')")
    repo = WorkflowRepository(d)

    def ids(ws):
        return [w.getId() for w in ws]
    assert ids(repo.findByUser(3, False, None, 'twin')) == [2]
    assert ids(repo.findByUser(3)) == [1]
    assert ids(repo.findByUser(3, False, None, None)) == [2, 1]
