import { test } from 'node:test';
import assert from 'node:assert/strict';
import './support/fakeDb';
import { router } from '../src/routes';
import { routeMiss } from '../src/Support/RouteMiss';
import { GenesisController } from '../src/Controllers/GenesisController';

/** A recurring workflow becomes a skill proposal: the pure rule, as PHP's GenesisController::shouldPropose. */
test('a workflow is proposed from its third run in the window', () => {
  const g = new GenesisController();
  assert.equal(GenesisController.RECUR_RUNS, 3);
  assert.equal(GenesisController.RECUR_DAYS, 30);
  assert.equal(g.shouldPropose('auto', 2, false), false);
  assert.equal(g.shouldPropose('auto', 3, false), true);
  assert.equal(g.shouldPropose('suggest', 50, false), true);
  assert.equal(g.shouldPropose('ask', 3, false), true);
});

test('never when promotion is off, and never twice', () => {
  const g = new GenesisController();
  assert.equal(g.shouldPropose('off', 50, false), false);
  assert.equal(g.shouldPropose('auto', 50, true), false);
});

test('POST /api/v1/genesis/workflow-runs is routed', () => {
  const out: any = {};
  const res: any = { status: (s: number) => ((out.status = s), { json: (b: any) => (out.body = b) }) };
  routeMiss(router)({ method: 'GET', path: '/api/v1/genesis/workflow-runs' } as any, res);
  assert.equal(out.status, 405);
  assert.deepEqual([...out.body.allowed_methods], ['POST']);
});
