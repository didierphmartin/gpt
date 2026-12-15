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
