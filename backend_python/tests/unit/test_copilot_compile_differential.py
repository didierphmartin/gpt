"""Differential test, Copilot mode: every compiler fixture (tests/fixtures/compiler/workflows/*.json, plus the
Copilot tests' relay and playbook workflows in tests/fixtures/compiler/copilot/) compiled by every target
(LangGraph, Google ADK, Microsoft Agent Framework, NVIDIA NOOA) in every code structure (single file, agents in
separate files, A2A) with withLlmAccess('copilot'), by the PHP reference (php_compile.php --llm-access=copilot,
no database) and by the Python port. Same files in the same order, every file byte-identical (the wall clock
normalised), or the same refusal message. A real compile carries copilot_bridge.py, the app's byte for byte.

One known gap is masked, not hidden: PHP's README has "What this workflow does" and the "This folder" heading
(README docs, K-22 in docs/backend-parity-tracker.md, not in the Python README yet -- the keys-mode differentials
fail on it too). Those lines are cut from PHP's README before the comparison; everything else in it, the Copilot
sections included, is compared byte for byte. COPILOT_README_FULL=1 compares the README whole.

Skipped, with the reason, when no PHP binary is available (PHP_BIN, XAMPP's, or `php` on PATH).
"""
from __future__ import annotations

import pytest

from tests.unit import compiler_fixtures as cf
from tests.unit.copilot_compile_support import PLAYBOOK, RELAY, bridge, without_k22
from tests.unit.test_lang_graph_compiler_differential import _first_difference

pytestmark = pytest.mark.skipif(cf.php_binary() is None,
                                reason='no PHP binary (set PHP_BIN, or install XAMPP / php on PATH): '
                                       'the PHP compilers are the reference this test compares against')

PATHS = cf.fixture_paths() + [RELAY, PLAYBOOK]
_php_cache: dict = {}


def _php(target: str) -> dict:
    if target not in _php_cache:
        _php_cache[target] = cf.compile_php(PATHS, target, 'copilot')
    return _php_cache[target]


@pytest.fixture(autouse=True)
def _utc(monkeypatch):
    monkeypatch.setenv('PHP_TIMEZONE', 'UTC')   # php_compile.php compiles in UTC


def _masked(files: dict) -> dict:
    return {p: (without_k22(c) if p.endswith('README.md') and c is not None else c) for p, c in files.items()}


@pytest.mark.parametrize('target', cf.TARGETS)
@pytest.mark.parametrize('path', PATHS, ids=[p.stem for p in PATHS])
def test_copilot_compile_emits_php_bytes(target, path):
    php = _php(target)[path.stem]
    py = cf.compile_python(cf.load(path), target, 'copilot')
    assert list(php) == list(py) == ['single', 'modular', 'a2a']
    problems = []
    for mode in php:
        want, got = _masked(cf.file_map(php[mode])), cf.file_map(py[mode])
        diff = _first_difference(want, got)
        if diff:
            problems.append(f'[{target} {mode}] {diff}')
        elif '<error>' not in got:
            # Copilot mode for real: the package carries the bridge, byte for byte the app's.
            bridges = [p for p in got if p.endswith('copilot_bridge.py')]
            assert bridges, f'[{target} {mode}] the package carries copilot_bridge.py'
            assert all(got[p] == bridge() for p in bridges)
    assert not problems, '\n\n'.join(problems)
