import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

// The wizard's one terminal command builds the runner's venv on Python 3.12 or 3.13 (localFs.runnerShell.venvSetup):
// the runner's requirements need 3.10+, and NOOA, added to the same venv, exists only for 3.12 and 3.13. A bare
// `python3` was macOS's 3.9, where pip failed and the wizard waited for a marker that never came.
const src = readFileSync(new URL('../assets/js/local-fs.js', import.meta.url), 'utf8');

function shellFor(platform) {
    const window = {};
    vm.runInNewContext(src, {
        window, document: { currentScript: null }, navigator: { platform },
        localStorage: { getItem: () => null, setItem() {} }, indexedDB: {}, URL, console,
    });
    return window.localFs.runnerShell;
}

test('POSIX: looks for python3.13, python3.12, python3 and checks the version before building .venv', () => {
    const cmd = shellFor('MacIntel').venvSetup();
    assert.match(cmd, /for p in python3\.13 python3\.12 python3; do/);
    assert.match(cmd, /\(3, 12\) <= sys\.version_info\[:2\] < \(3, 14\)/);
    assert.match(cmd, /"\$SYN_PY" -m venv --clear \.venv && \.\/\.venv\/bin\/pip install -r requirements\.txt && touch \.venv\/\.synergyai-ready/);
    assert.match(cmd, /needs Python 3\.12 or 3\.13/);
    assert.doesNotMatch(cmd, /(^|[^.\w])python3 -m venv/);
});

test('Windows: asks the py launcher for 3.13, then 3.12; never a bare py -3', () => {
    const cmd = shellFor('Win32').venvSetup();
    assert.match(cmd, /foreach \(\$v in '3\.13', '3\.12'\) \{ py "-\$v" -c \$synOk/);
    assert.match(cmd, /py "-\$synPy" -m venv --clear \.venv; if \(\$\?\) \{ \.\\\.venv\\Scripts\\python\.exe -m pip install -r requirements\.txt/);
    assert.match(cmd, /Write-Host 'SynergyAI needs Python 3\.12 or 3\.13/);
    assert.doesNotMatch(cmd, /py -3 /);
});

// Fake interpreters: a script that passes or fails the version check, so the test runs the real command without
// depending on which Pythons this machine has. Only the "none suitable" and "keep a suitable venv" paths run here:
// building a real venv is left to the manual check.
function sandbox(fakes) {
    const dir = mkdtempSync(join(tmpdir(), 'venv-setup-'));
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    for (const [name, ok] of Object.entries(fakes)) {
        const f = join(bin, name);
        writeFileSync(f, `#!/bin/sh\nexit ${ok ? 0 : 1}\n`);
        chmodSync(f, 0o755);
    }
    const work = join(dir, 'python');
    mkdirSync(work);
    return { dir, bin, work };
}

for (const shell of ['/bin/bash', '/bin/zsh'].filter((s) => existsSync(s))) {
    test(`${shell}: with no Python 3.12/3.13 it says so and writes nothing`, () => {
        const { dir, bin, work } = sandbox({ python3: false });
        try {
            const out = execFileSync(shell, ['-c', shellFor('MacIntel').venvSetup()],
                { cwd: work, env: { PATH: bin, HOME: dir }, encoding: 'utf8' });   // PATH: the fakes only, so no system python3 is found
            assert.match(out, /needs Python 3\.12 or 3\.13, and none was found/);
            assert.equal(existsSync(join(work, '.venv')), false);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    test(`${shell}: a .venv already on a suitable Python is kept, not rebuilt`, () => {
        const { dir, work } = sandbox({});
        try {
            mkdirSync(join(work, '.venv', 'bin'), { recursive: true });
            for (const [tool, body] of [['python', 'exit 0'], ['pip', 'exit 0']]) {
                const f = join(work, '.venv', 'bin', tool);
                writeFileSync(f, `#!/bin/sh\n${body}\n`);
                chmodSync(f, 0o755);
            }
            writeFileSync(join(work, '.venv', 'keep'), '');
            execFileSync(shell, ['-c', shellFor('MacIntel').venvSetup()], { cwd: work, env: { PATH: '/usr/bin:/bin', HOME: dir } });   // touch; the venv is found first
            assert.equal(existsSync(join(work, '.venv', 'keep')), true);
            assert.equal(existsSync(join(work, '.venv', '.synergyai-ready')), true);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });
}
