// The skill-script harness (RUN_HARNESS, run by Pyodide) must behave like `python scripts/x.py`: a script imports
// the modules next to it, and two skills with a module of the same name never share it. Run here with CPython,
// which executes the same Python text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const js = (f) => readFileSync(fileURLToPath(new URL(`../assets/js/${f}`, import.meta.url)), 'utf8');
const harness = (src) => {
  const m = /const RUN_HARNESS = `([\s\S]*?)`;/.exec(src);
  assert.ok(m, 'RUN_HARNESS not found');
  return m[1];
};

function skill(root, name, value) {
  const d = join(root, name, 'scripts');
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, 'helper.py'), `VALUE = ${JSON.stringify(value)}\n`);
  writeFileSync(join(d, 'main.py'), 'import helper\nprint(helper.VALUE)\n');
  return join(root, name);
}

function runBoth(h) {
  const root = mkdtempSync(join(tmpdir(), 'harness-'));
  const a = skill(root, 'skill-a', 'from a');
  const b = skill(root, 'skill-b', 'from b');
  const py = `
import sys
harness = sys.stdin.read()
out = []
for d in (${JSON.stringify(a)}, ${JSON.stringify(b)}):
    g = {"_runner_argv": [], "_runner_script": d + "/scripts/main.py", "_runner_cwd": d,
         "_runner_env_dir_name": "", "_runner_env_group": "", "_runner_env_out_dir": "/outputs"}
    exec(harness, g)
    out.append((g["_runner_exit"], g.get("_runner_stdout", ""), g.get("_runner_stderr", "")))
print(repr(out))
`;
  return execFileSync('python3', ['-c', py], { input: h, encoding: 'utf8' });
}

for (const f of ['pyodide-runner.js', 'pyodide.worker.js']) {
  test(`${f}: a script imports the modules next to it, and each skill gets its own`, () => {
    const out = runBoth(harness(js(f)));
    assert.match(out, /\(0, 'from a\\n', ''\)/, out);
    assert.match(out, /\(0, 'from b\\n', ''\)/, out);
  });
}
