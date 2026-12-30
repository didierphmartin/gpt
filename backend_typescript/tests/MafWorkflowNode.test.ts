/**
 * MAF compiles Workflow nodes (backend/tests/Unit/MafWorkflowNodeTest.php runs the programs): the TypeScript
 * generator's bytes are PHP's for a graph with workflows used as steps, in every code structure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODES, fixtureTargetCompile } from './support/compilerFixture';
import { phpSkipReason, phpTargets } from './support/phpCompiler';

// In their own folder: the other differential tests compile every fixture beside them, and only MAF has these yet.
for (const fixture of ['workflow_nodes/maf_workflow_node', 'workflow_nodes/maf_workflow_node_code']) {
  test(`testTheBytesArePhps (${fixture})`, { skip: phpSkipReason() || false }, async () => {
    const php = phpTargets(fixture).maf;
    for (const mode of MODES) {
      const got: any = await fixtureTargetCompile(fixture, 'maf', mode);
      const stamp = (s: any) => String(s ?? '').replace(/Generated:.*/g, 'Generated:')   // the header's compile time
        .replace(/^(# [^\n]*\n\n)[^]*?(?=## Requirements)/, '$1');   // the README's opening sections only PHP writes (parity K-22)
      const want = php[mode];
      assert.equal(got.ok, want.ok, `${mode}: ${got.error ?? want.error}`);
      if (!want.ok) {
        assert.equal(got.error, want.error, mode);
        continue;
      }
      const files = (r: any) => new Map<string, string>([...Object.values<any>(r.files ?? []), ...Object.values<any>(r.package_files ?? [])]
        .map((f: any) => [f.path, f.code]));
      assert.equal(stamp(got.result.code), stamp(want.result.code), `${mode} code`);
      const [a, b] = [files(got.result), files(want.result)];
      assert.deepEqual([...a.keys()], [...b.keys()], `${mode} paths`);
      for (const [p, code] of b) assert.equal(stamp(a.get(p)), stamp(code), `${mode} ${p}`);
    }
  });
}
