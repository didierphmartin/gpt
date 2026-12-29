/**
 * Output schemas in compiled programs, TypeScript vs PHP: the fixtures in tests/fixtures/compiler/output_schema/
 * (a node's schema on every kind of agent node, a dispatcher's ignored, a library schema by id, refusals) compiled
 * by every target (LangGraph, Google ADK, Microsoft Agent Framework, NVIDIA NOOA) in every code structure, with
 * provider keys and in GitHub Copilot mode, by backend/'s generators (php_compile.php) and by src/AgentTeam/'s.
 * Every generated file must be byte-identical (stamps masked; PHP's README without the K-22 sections, as
 * CopilotCompileParity), or both must refuse with the same message.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileMap, maskStamps, phpSkipReason, phpTargets } from './support/phpCompiler';
import { MODES, TARGETS, fixtureTargetCompile } from './support/compilerFixture';
import { firstDiff, withoutK22 } from './support/copilotCompile';

const FIXTURES = ['schema_nodes', 'schema_dispatcher', 'schema_unsupported', 'schema_unknown_provider', 'schema_library', 'schema_swarm'];
const skip = phpSkipReason();

for (const access of ['keys', 'copilot']) {
  for (const name of FIXTURES) {
    const fixture = `output_schema/${name}.json`;
    test(`output schema compile parity (${access}): ${name}`, { skip: skip || false }, async (t) => {
      const php = phpTargets(fixture, access);
      for (const target of TARGETS) {
        for (const mode of MODES) {
          if (!php[target]?.[mode]) continue;
          await t.test(`${target} ${mode}`, async () => {
            const want = php[target][mode];
            const ts = await fixtureTargetCompile(fixture, target, mode, access, true);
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
          });
        }
      }
    });
  }
}
