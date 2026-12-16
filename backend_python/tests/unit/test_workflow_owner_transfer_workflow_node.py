"""Twin of backend/tests/Unit/AgentTeam/WorkflowOwnerTransferWorkflowNodeTest.php: a workflow and the workflows it uses
as steps keep one owner across a transfer to the robot (spec: Robot)."""
from __future__ import annotations

import json

import pytest

from app.agent_team.services.workflow_owner_transfer import WorkflowOwnerTransfer, WorkflowTransferError
from app.services.robot_account import RobotAccount
from app.services.robot_ownership import RobotOwnership
from tests.unit import robot_schema

WF = robot_schema.WF          # 'Mail to PDF', owned by user 2
OWNER = robot_schema.OWNER


class Env:
    def __init__(self):
        self.db, _ids = robot_schema.create()
        robot_schema.agents_and_playbooks(self.db)
        self.robot = RobotAccount.ensure(self.db)

    def transfer(self) -> WorkflowOwnerTransfer:
        return WorkflowOwnerTransfer(self.db, RobotOwnership(self.db, {'edition': 'corporate'}))

    def workflow(self, id_: int, owner: int, name: str) -> None:
        self.db.execute('INSERT INTO agent_workflows (id, user_id, name) VALUES (?, ?, ?)', [id_, owner, name])

    def uses(self, in_: int, uses: int, node: str) -> None:
        """A Workflow node named node in in_, using uses."""
        self.db.execute('INSERT INTO workflow_nodes (workflow_id, node_type, config) VALUES (?, ?, ?)',
                        [in_, 'workflow', json.dumps({'type': 'workflow', 'name': node, 'workflow_id': uses})])

    def owner(self) -> int:
        return int(self.db.fetch_one(f'SELECT user_id FROM agent_workflows WHERE id = {WF}')['user_id'])


@pytest.fixture
def e():
    return Env()


def error(fn) -> WorkflowTransferError:
    with pytest.raises(WorkflowTransferError) as ex:
        fn()
    return ex.value


def test_transfer_refused_while_b_is_the_users(e):
    e.workflow(80, OWNER, 'Summarize')
    e.uses(WF, 80, 'Use summary')
    for call in ('preview', 'toRobot'):
        err = error(lambda: getattr(e.transfer(), call)(OWNER, WF))
        assert err.kind == 'workflow_node'
        assert err.status == 409
        assert str(err) == ('Workflow "Summarize" (used by node "Use summary") must belong to the robot before '
                            '"Mail to PDF" can be transferred.')
    assert e.owner() == OWNER


def test_a_nested_user_workflow_is_found_too(e):
    e.workflow(80, e.robot, 'Summarize')
    e.workflow(81, OWNER, 'Inner')
    e.uses(WF, 80, 'Use summary')
    e.uses(80, 81, 'Use inner')
    err = error(lambda: e.transfer().toRobot(OWNER, WF))
    assert str(err) == ('Workflow "Inner" (used by node "Use inner") must belong to the robot before '
                        '"Mail to PDF" can be transferred.')


def test_transfer_allowed_when_b_is_the_robots(e):
    e.workflow(80, e.robot, 'Summarize')
    e.uses(WF, 80, 'Use summary')
    e.transfer().toRobot(OWNER, WF)
    assert e.owner() == e.robot


def test_transfer_of_b_refused_while_the_users_a_uses_it(e):
    e.workflow(82, OWNER, 'Weekly report')
    e.uses(82, WF, 'Use mail')
    err = error(lambda: e.transfer().toRobot(OWNER, WF))
    assert err.kind == 'workflow_node'
    assert str(err) == ('Workflow "Mail to PDF" is used by "Weekly report" (node "Use mail"): transfer that workflow '
                        'first, or remove the node.')
