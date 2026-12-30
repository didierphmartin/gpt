// Port of backend/tests/Unit/GraphWorkflowRunnerAnswerTest.php: the answer is the first Output, by id, that ran.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GraphWorkflowRunner } from '../src/AgentTeam/GraphWorkflowRunner';

test('the first Output by id answers whatever the order they ran', () => {
  assert.equal(GraphWorkflowRunner.firstOutputThatRan(new Map([[9, 'from 9'], [8, 'from 8']])), 'from 8');
});

test('an Output that ran without an answer does not count', () => {
  assert.equal(GraphWorkflowRunner.firstOutputThatRan(new Map([[8, ''], [9, 'from 9']])), 'from 9');
});

test('with no answer the first reached is empty, and with none reached there is none', () => {
  assert.equal(GraphWorkflowRunner.firstOutputThatRan(new Map([[9, ''], [8, '']])), '');
  assert.equal(GraphWorkflowRunner.firstOutputThatRan(new Map()), null);
});
