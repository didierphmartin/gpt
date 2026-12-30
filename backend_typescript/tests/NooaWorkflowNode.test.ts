/**
 * NOOA and Workflow nodes: the TypeScript compiler emits PHP's bytes for an expanded graph (a used workflow twice and
 * nested, a shared agent name, a dispatcher, Start documents, a code node), in the three layouts. What the program does
 * is tested on the PHP side (backend/tests/Unit/NooaWorkflowNodeTest.php). The fixtures are expanded graphs, as
 * getGraph returns them. PHP alone writes the README's "What this workflow does" and "This folder" (K-22).
 */
import './support/fakeDb';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fixtureTargetCompile, MODES } from './support/compilerFixture';
import { fixturePath, maskStamps, phpBin, phpSkipReason, FIXTURES } from './support/phpCompiler';
import * as path from 'node:path';

const PHP_SKIP = phpSkipReason() || undefined;

/** {path: content} of a compile, the README without the parts only PHP writes yet; {error} for a refusal. */
function files(r: any): Record<string, string> {
  if (!r.ok) return { error: r.error };
  const out: Record<string, string> = { code: r.result.code ?? '' };
  for (const f of [...(r.result.package_files ?? []), ...(r.result.files ?? [])]) {
    let text: string = f.code;
    if (f.path === 'README.md') {
      const section = /## Workflows compiled in\n[\s\S]*?\n\n(?=## )/.exec(text)?.[0] ?? '';
      text = section + text.slice(text.indexOf('## Requirements\n')).replace(section, '');
    }
    out[f.path] = maskStamps(text);
  }
  return out;
}

// In a subfolder: the parity suites over every fixture (all targets) do not compile Workflow nodes yet.
for (const name of ['nooa_workflow/nooa_workflow_steps.json', 'nooa_workflow/nooa_workflow_steps_a2a.json']) {
  for (const mode of MODES) {
    test(`${name} ${mode}: TypeScript === PHP`, { skip: PHP_SKIP }, async () => {
      const r = spawnSync(phpBin() as string, [path.join(FIXTURES, 'php_compile.php'), 'target', fixturePath(name), 'nooa', mode],
        { encoding: 'utf8', maxBuffer: 1 << 28, env: { ...process.env, XDEBUG_MODE: 'off', TZ: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone } });
      const php = files(JSON.parse(r.stdout.trim().split('\n').pop() as string));
      const ts = files(JSON.parse(JSON.stringify(await fixtureTargetCompile(name, 'nooa', mode))));
      assert.deepEqual(Object.keys(ts), Object.keys(php));
      for (const k of Object.keys(php)) assert.equal(ts[k], php[k], k);
      // Only the file with a code node in the used workflow is refused, and only by A2A.
      assert.equal(php['error'] !== undefined, mode === 'a2a' && name.endsWith('nooa_workflow_steps.json'), php['error']);
    });
  }
}
