"""Twin of backend/tests/Unit/WorkflowGraphRepositoryWorkflowNodeTest.php: getGraph (runners, compilers) expands a
Workflow node; getGraphForFrontend (the editor) does not."""
from __future__ import annotations

import json
import sqlite3

import pytest

from app.agent_team.services.workflow_graph_repository import WorkflowGraphRepository
from app.agent_team.services.workflow_node_error import WorkflowNodeError
from tests.unit.playbook.conftest import SqliteDb

SCHEMA = [
    "CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, workspace_id INTEGER, name TEXT,"
    " description TEXT, steps TEXT, orchestration TEXT DEFAULT 'workflow', kind TEXT NOT NULL DEFAULT 'workflow')",
    "CREATE TABLE workflow_nodes (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, node_type TEXT, agent_id INTEGER,"
    " config TEXT, pos_x INTEGER DEFAULT 0, pos_y INTEGER DEFAULT 0, drawflow_node_id TEXT)",
    "CREATE TABLE workflow_edges (id INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id INTEGER, from_node_id INTEGER,"
    " to_node_id INTEGER, from_port TEXT DEFAULT 'output_1', to_port TEXT DEFAULT 'input_1', condition_expr TEXT, meta TEXT, created_at TEXT)",
    "CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT NOT NULL DEFAULT 'person')",
    "CREATE TABLE packages (role TEXT PRIMARY KEY, name TEXT, builtin INTEGER, capabilities TEXT, updated_at TEXT)",
]


class CountingDb(SqliteDb):
    def __init__(self, conn):
        super().__init__(conn)
        self.sql: list = []

    def _run(self, sql, params):
        self.sql.append(sql)
        return super()._run(sql, params)

    def row_reads(self) -> int:
        return len([s for s in self.sql if 'SELECT id, name, user_id, orchestration FROM agent_workflows' in s])


@pytest.fixture
def db():
    """A(60): Start -> W(B) -> Out;  B(50): Start -> b1 -> Out. Both owned by user 3."""
    conn = sqlite3.connect(':memory:')
    conn.row_factory = sqlite3.Row
    for ddl in SCHEMA:
        conn.execute(ddl)
    conn.execute("INSERT INTO users (id, role) VALUES (3, 'user')")
    conn.execute("INSERT INTO agent_workflows (id, user_id, name, steps) VALUES (50, 3, 'B', '[]'), (60, 3, 'A', '[]')")
    for id_, wf_, type_, name in [(501, 50, 'start', 'Start'), (502, 50, 'agent', 'b1'), (503, 50, 'output', 'Out'),
                                  (601, 60, 'start', 'Start'), (603, 60, 'output', 'Out')]:
        conn.execute('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)',
                     [id_, wf_, type_, json.dumps({'type': type_, 'name': name})])
    conn.execute('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (602, 60, ?, ?)',
                 ['workflow', json.dumps({'type': 'workflow', 'name': 'W', 'workflow_id': 50})])
    for e in [(5001, 50, 501, 502), (5002, 50, 502, 503), (6001, 60, 601, 602), (6002, 60, 602, 603)]:
        conn.execute('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id) VALUES (?, ?, ?, ?)', e)
    conn.commit()
    return CountingDb(conn)


def test_get_graph_expands_a_workflow_node(db):
    gr = WorkflowGraphRepository(db).getGraph(60)
    assert 'workflow' not in [n['node_type'] for n in gr['nodes']]
    b1 = [n for n in gr['nodes'] if (n['config'] or {}).get('name') == 'b1']
    assert len(b1) == 1
    assert b1[0]['config']['path'] == ['W']
    assert b1[0]['config']['host_id'] == 602
    assert len([n for n in gr['nodes'] if n['node_type'] == 'passthrough']) == 2


def test_get_graph_for_frontend_does_not_expand(db):
    gr = WorkflowGraphRepository(db).getGraphForFrontend(60)
    assert [n['type'] for n in gr['nodes']] == ['start', 'workflow', 'output']


def test_a_missing_used_workflow_is_refused_at_get_graph_not_at_the_editor_graph(db):
    db.conn.execute('DELETE FROM agent_workflows WHERE id = 50')
    r = WorkflowGraphRepository(db)
    with pytest.raises(WorkflowNodeError, match=r'Workflow node "W": the workflow it uses \(id 50\) no longer exists\.'):
        r.getGraph(60)
    assert len(r.getGraphForFrontend(60)['nodes']) == 3


def test_the_workflow_row_is_read_only_when_the_graph_has_a_workflow_node(db):
    WorkflowGraphRepository(db).getGraph(50)
    assert db.row_reads() == 0
    WorkflowGraphRepository(db).getGraph(60)
    assert db.row_reads() == 2   # A's row, then B's


def test_a_graph_whose_host_row_is_missing_is_returned_unexpanded(db):
    db.conn.execute('DELETE FROM agent_workflows WHERE id = 60')
    gr = WorkflowGraphRepository(db).getGraph(60)
    assert 'workflow' in [n['node_type'] for n in gr['nodes']]


# ---- twin lowering (PHP 06f94ccd): the run path lowers Steps and decodes edge meta; the editor graph is untouched.

def _node(db, id_, wf_, type_, cfg):
    db.conn.execute('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)', [id_, wf_, type_, json.dumps(cfg)])


def _edge(db, id_, wf_, f, t, meta):
    db.conn.execute('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id, meta) VALUES (?, ?, ?, ?, ?)', [id_, wf_, f, t, meta])


def test_a_twin_get_graph_lowers_its_steps_and_decodes_edge_meta(db):
    db.conn.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (70, 3, 'T', '[]', 'twin')")
    _node(db, 701, 70, 'start', {'type': 'start', 'name': 'Start'})
    _node(db, 702, 70, 'step', {'name': 'Doc', 'doc': 'x', 'run': None})
    _node(db, 703, 70, 'step', {'name': 'Tool', 'run': {'kind': 'tool', 'server': 'SQL Server', 'tool': 'call_proc', 'args': {'p': 1}}})
    _node(db, 704, 70, 'step', {'name': 'Code', 'run': {'kind': 'code', 'code': 'x', 'exits': ['a', 'b']}})
    _node(db, 705, 70, 'step', {'name': 'Odd', 'run': {'kind': 'tool'}})
    _edge(db, 7001, 70, 701, 702, None)
    _edge(db, 7002, 70, 702, 703, '{"tag":"file"}')
    _edge(db, 7003, 70, 703, 704, 'not json')
    _edge(db, 7004, 70, 704, 705, '[1,2]')
    db.conn.commit()
    r = WorkflowGraphRepository(db)
    gr = r.getGraph(70)
    assert [n['node_type'] for n in gr['nodes']] == ['start', 'twin-pause', 'code', 'code', 'code']
    assert gr['nodes'][2]['config']['mcp_servers'] == ['SQL Server']
    assert gr['nodes'][3]['config']['exits'] == ['done']
    assert [e['meta'] for e in gr['edges']] == [None, {'tag': 'file'}, None, None]
    fe = r.getGraphForFrontend(70)
    assert [n['type'] for n in fe['nodes']] == ['start', 'step', 'step', 'step', 'step']
    assert fe['edges'][1]['meta'] == {'tag': 'file'}


def test_a_process_step_expands_the_twin_it_uses_whose_own_steps_are_lowered_too(db):
    db.conn.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (80, 3, 'Inner', '[]', 'twin')")
    db.conn.execute("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (90, 3, 'Outer', '[]', 'twin')")
    _node(db, 801, 80, 'start', {'type': 'start', 'name': 'Start'})
    _node(db, 802, 80, 'step', {'name': 'Inner doc', 'run': None})
    _node(db, 803, 80, 'output', {'type': 'output', 'name': 'Out'})
    _node(db, 901, 90, 'start', {'type': 'start', 'name': 'Start'})
    _node(db, 902, 90, 'step', {'name': 'P', 'run': {'kind': 'process', 'workflow_id': 80}})
    _node(db, 903, 90, 'output', {'type': 'output', 'name': 'Out'})
    _edge(db, 8001, 80, 801, 802, '{"tag":"data"}')
    _edge(db, 8002, 80, 802, 803, None)
    _edge(db, 9001, 90, 901, 902, None)
    _edge(db, 9002, 90, 902, 903, None)
    db.conn.commit()
    gr = WorkflowGraphRepository(db).getGraph(90)
    types = [n['node_type'] for n in gr['nodes']]
    assert 'step' not in types and 'workflow' not in types
    assert 'twin-pause' in types
    assert len([t for t in types if t == 'passthrough']) == 2
    assert any(e.get('meta') and e['meta'].get('tag') == 'data' for e in gr['edges'])


def test_a_component_step_gets_one_exit_after_the_component_resolves():
    from app.code_component.code_component_store import CodeComponentStore
    from tests.unit.code_component_schema import POLL, schema_db
    cdb = schema_db()
    cid = CodeComponentStore(cdb).save(3, None, POLL)['id']
    cdb.conn.execute("INSERT INTO agent_workflows (id, user_id, name) VALUES (70, 3, 'T')")
    for id_, type_, cfg in [(701, 'start', {'type': 'start', 'name': 'Start'}),
                            (702, 'step', {'name': 'Poll', 'run': {'kind': 'component', 'code_component_id': cid, 'args': {'a': 1}}})]:
        cdb.conn.execute('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, 70, ?, ?)', [id_, type_, json.dumps(cfg)])
    cdb.conn.commit()
    assert POLL['exits'] == ['new_mail', 'no_mail', 'error']
    cfg = WorkflowGraphRepository(cdb).getGraph(70)['nodes'][1]['config']
    assert cfg['code'] == POLL['code']          # the component's body is filled in
    assert cfg['exits'] == ['done']             # but a Step has one output port
    assert cfg['args'] == {'a': 1}
    # a linked code node (not a step) keeps the component's exits
    cdb.conn.execute('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (703, 70, ?, ?)',
                     ['code', json.dumps({'type': 'code', 'name': 'L', 'code_component_id': cid})])
    cdb.conn.commit()
    assert WorkflowGraphRepository(cdb).getGraph(70)['nodes'][2]['config']['exits'] == ['new_mail', 'no_mail', 'error']
