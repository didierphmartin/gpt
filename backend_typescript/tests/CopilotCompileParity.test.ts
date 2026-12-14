/**
 * Copilot-mode compiles, TypeScript vs PHP: fixtures in tests/fixtures/compiler/ compiled by every target (LangGraph,
 * Google ADK, Microsoft Agent Framework, NVIDIA NOOA) in every code structure (single file, agents in separate
 * files, A2A) with withLlmAccess('copilot'), by backend/'s generators (php_compile.php targets <fixture> copilot)
 * and by src/AgentTeam/'s. Every generated file must be byte-identical (generation stamps masked), or both must
 * refuse with the same message.
 *
 * One known gap is masked, not hidden: PHP's README has "What this workflow does" and the "This folder" heading
 * (README docs, merged 35b75f2d; the TypeScript port is K-22 in docs/backend-parity-tracker.md). Those lines are
 * cut from PHP's README before the comparison -- everything else in it, the Copilot sections included, is compared
 * byte for byte. COPILOT_README_FULL=1 compares the README whole.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileMap, maskStamps, phpSkipReason, phpTargets } from './support/phpCompiler';
import { MODES, TARGETS, fixtureTargetCompile } from './support/compilerFixture';
import { firstDiff, withoutK22 } from './support/copilotCompile';

const BRIDGE = readFileSync(path.resolve(__dirname, '../../frontend/assets/py/copilot_bridge.py'), 'utf8');

/** Agents on several providers, dispatchers routing with decision models, playbooks, code nodes, loops. */
const FIXTURES = ['dispatcher_demo', 'decision_routing', 'playbooks', 'loop_agents', 'code_nodes', 'topology_unicode'];

const skip = phpSkipReason();

for (const name of FIXTURES) {
  test(`copilot compile parity: ${name}`, { skip: skip || false }, async (t) => {
    const php = phpTargets(`${name}.json`, 'copilot');
    for (const target of TARGETS) {
      for (const mode of MODES) {
        await t.test(`${target} ${mode}`, async () => {
          const want = php[target][mode];
          const ts = await fixtureTargetCompile(`${name}.json`, target, mode, 'copilot');
          if (!want.ok) {
            assert.equal(ts.ok ? null : ts.error, want.error, 'both refuse with the same message');
            return;
          }
          assert.equal(ts.ok ? null : ts.error, null, `TypeScript threw: ${ts.error}`);
          const w = fileMap(want.result);
          const g = fileMap(ts.result);
          assert.deepEqual(Object.keys(g), Object.keys(w), 'same files, same order');
          for (const p of Object.keys(w)) {
            const b = maskStamps(p.endsWith('README.md') ? withoutK22(w[p]) : w[p]);
            const a = maskStamps(g[p]);
            if (a !== b) assert.fail(`${p} differs from PHP: ${firstDiff(a, b)}`);
          }
          // Copilot mode for real: the bridge is in the package, byte for byte the app's.
          const bridge = Object.keys(g).find((p) => p.endsWith('copilot_bridge.py'));
          assert.ok(bridge, 'the package carries copilot_bridge.py');
          assert.equal(g[bridge!], BRIDGE);
        });
      }
    }
  });
}

/**
 * Keys mode (review recommendation 2): the same fixtures for a user on provider keys -- PHP's default compile
 * (php_compile.php targets <fixture> keys) against TypeScript's through an explicit withLlmAccess('keys'), as
 * WorkflowController calls it. Byte-identical (the same K-22 README cut), and no Copilot trace.
 */
for (const name of FIXTURES) {
  test(`keys compile parity: ${name}`, { skip: skip || false }, async (t) => {
    const php = phpTargets(`${name}.json`, 'keys');
    for (const target of TARGETS) {
      for (const mode of MODES) {
        if (!php[target]?.[mode]) continue;   // LangGraph keys: the modes the fixture lists
        await t.test(`${target} ${mode}`, async () => {
          const want = php[target][mode];
          const ts = await fixtureTargetCompile(`${name}.json`, target, mode, 'keys', true);
          if (!want.ok) {
            assert.equal(ts.ok ? null : ts.error, want.error, 'both refuse with the same message');
            return;
          }
          assert.equal(ts.ok ? null : ts.error, null, `TypeScript threw: ${ts.error}`);
          const w = fileMap(want.result);
          const g = fileMap(ts.result);
          assert.deepEqual(Object.keys(g), Object.keys(w), 'same files, same order');
          for (const p of Object.keys(w)) {
            const b = maskStamps(p.endsWith('README.md') ? withoutK22(w[p]) : w[p]);
            const a = maskStamps(g[p]);
            if (a !== b) assert.fail(`${p} differs from PHP: ${firstDiff(a, b)}`);
            assert.ok(!/COPILOT_BASE_URL|copilot_bridge/.test(g[p] ?? ''), `${p}: no Copilot trace in a keys compile`);
          }
        });
      }
    }
  });
}
