/**
 * Workflow nodes compiled to ADK: TypeScript and PHP give the same bytes, in every code structure
 * (fixtures/compiler/adk_workflow/, already expanded graphs).
 *
 * README.md is compared without its "What this workflow does" section (and the "This folder" heading after it),
 * which the TypeScript port does not write yet.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileMap, maskStamps, phpSkipReason, phpTargets } from './support/phpCompiler';
import { MODES, fixtureTargetCompile } from './support/compilerFixture';

const skip = phpSkipReason();
const comparable = (p: string, text: string): string => maskStamps(p.endsWith('README.md')
  ? text.replace(/^## What this workflow does\n[\s\S]*?^## This folder\n\n/m, '') : text);

for (const name of ['adk_workflow/nested', 'adk_workflow/code_playbook']) {
  test(`ADK Workflow nodes parity: ${name}`, { skip: skip || false }, async (t) => {
    const php = phpTargets(name).adk;
    for (const mode of MODES) {
      await t.test(mode, async () => {
        const ts = await fixtureTargetCompile(name, 'adk', mode);
        if (!php[mode].ok) {
          assert.equal(ts.ok ? null : ts.error, php[mode].error);
          return;
        }
        assert.equal(ts.ok ? null : ts.error, null);
        const want = fileMap(php[mode].result);
        const got = fileMap(ts.result);
        assert.deepEqual(Object.keys(got), Object.keys(want));
        for (const p of Object.keys(want)) assert.equal(comparable(p, got[p]), comparable(p, want[p]), p);
      });
    }
  });
}
