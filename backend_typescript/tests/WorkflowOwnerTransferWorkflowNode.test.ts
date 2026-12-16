import { test } from 'node:test';
import assert from 'node:assert/strict';
import { robotSchema, agentsAndPlaybooks, WF, OWNER } from './support/robotSchema';
import { SchedDb } from './support/schedulerDb';
import { RobotAccount } from '../src/Services/RobotAccount';
import { RobotOwnership } from '../src/Services/RobotOwnership';
import { WorkflowOwnerTransfer, WorkflowTransferError } from '../src/AgentTeam/WorkflowOwnerTransfer';

/**
 * Twin of backend/tests/Unit/AgentTeam/WorkflowOwnerTransferWorkflowNodeTest.php: a workflow and the workflows it
 * uses as steps keep one owner across a transfer to the robot (spec: Robot). WF = 'Mail to PDF', owned by user 2.
 */

async function setup(): Promise<{ d: SchedDb; robot: number }> {
  const { d } = await robotSchema();
  agentsAndPlaybooks(d);
  const robot = await RobotAccount.ensure();
  return { d, robot };
}

const transfer = () => new WorkflowOwnerTransfer(new RobotOwnership({ edition: 'corporate' }));

function workflow(d: SchedDb, id: number, owner: number, name: string): void {
  d.prepare('INSERT INTO agent_workflows (id, user_id, name) VALUES (?, ?, ?)').run(id, owner, name);
}

/** A Workflow node named node in workflow `inWf`, using `uses`. */
function uses(d: SchedDb, inWf: number, usesWf: number, node: string): void {
  d.prepare('INSERT INTO workflow_nodes (workflow_id, node_type, config) VALUES (?, ?, ?)')
    .run(inWf, 'workflow', JSON.stringify({ type: 'workflow', name: node, workflow_id: usesWf }));
}

async function error(p: () => Promise<any>): Promise<WorkflowTransferError> {
  try {
    await p();
  } catch (e) {
    if (e instanceof WorkflowTransferError) return e;
    throw e;
  }
  assert.fail('expected WorkflowTransferError');
}

const ownerOfWf = (d: SchedDb) => Number((d.prepare('SELECT user_id FROM agent_workflows WHERE id = ?').get(WF) as any).user_id);

test('testTransferRefusedWhileBIsTheUsers', async () => {
  const { d } = await setup();
  workflow(d, 80, OWNER, 'Summarize');
  uses(d, WF, 80, 'Use summary');
  for (const call of ['preview', 'toRobot'] as const) {
    const e = await error(() => transfer()[call](OWNER, WF));
    assert.equal(e.kind, 'workflow_node');
    assert.equal(e.status, 409);
    assert.equal(e.message, 'Workflow "Summarize" (used by node "Use summary") must belong to the robot before "Mail to PDF" can be transferred.');
  }
  assert.equal(ownerOfWf(d), OWNER);
});

test('testANestedUserWorkflowIsFoundToo', async () => {
  const { d, robot } = await setup();
  workflow(d, 80, robot, 'Summarize');
  workflow(d, 81, OWNER, 'Inner');
  uses(d, WF, 80, 'Use summary');
  uses(d, 80, 81, 'Use inner');
  const e = await error(() => transfer().toRobot(OWNER, WF));
  assert.equal(e.message, 'Workflow "Inner" (used by node "Use inner") must belong to the robot before "Mail to PDF" can be transferred.');
});

test('testTransferAllowedWhenBIsTheRobots', async () => {
  const { d, robot } = await setup();
  workflow(d, 80, robot, 'Summarize');
  uses(d, WF, 80, 'Use summary');
  await transfer().toRobot(OWNER, WF);
  assert.equal(ownerOfWf(d), robot);
});

test('testTransferOfBRefusedWhileTheUsersAUsesIt', async () => {
  const { d } = await setup();
  workflow(d, 82, OWNER, 'Weekly report');
  uses(d, 82, WF, 'Use mail');
  const e = await error(() => transfer().toRobot(OWNER, WF));
  assert.equal(e.kind, 'workflow_node');
  assert.equal(e.message, 'Workflow "Mail to PDF" is used by "Weekly report" (node "Use mail"): transfer that workflow first, or remove the node.');
});
