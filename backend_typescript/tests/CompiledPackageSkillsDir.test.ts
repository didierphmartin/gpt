/**
 * Port of CompiledSkillWheelsTests::testAPackageReadsItsOwnSkillsFolder: a package reads its skills from its own
 * skills/ folder (it may run on another machine), never from the editor's; the last SKILLS_DIR assignment wins.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixtureTargetCompile } from './support/compilerFixture';

const OWN = 'SKILLS_DIR = os.environ.get("SYNERGYAI_SKILLS_DIR") or os.path.join(PACKAGE_DIR, "skills")';

for (const target of ['adk', 'maf', 'nooa'] as const) {
  for (const mode of ['modular', 'a2a'] as const) {
    test(`a ${target} ${mode} package reads its own skills folder`, async () => {
      const r = await fixtureTargetCompile('dispatcher_demo', target, mode);
      assert.ok(r.ok, r.error);
      const definers = r.result.files.filter((f: any) => f.code.includes('SKILLS_DIR = '));
      assert.ok(definers.length > 0);
      for (const f of definers) {
        const at = f.code.lastIndexOf('\nSKILLS_DIR = ');
        assert.ok(at >= 0, f.path);
        assert.ok(f.code.startsWith('\n' + OWN, at), `${f.path}: the last SKILLS_DIR wins`);
      }
    });
  }
}
