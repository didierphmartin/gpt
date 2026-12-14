"""Differential test, keys mode (review recommendation 2): the Copilot compile differential's fixtures (every
tests/fixtures/compiler/workflows/*.json, plus the Copilot tests' relay and playbook workflows) compiled by every
target (LangGraph, Google ADK, Microsoft Agent Framework, NVIDIA NOOA) for a user on provider keys: the PHP reference
(php_compile.php --llm-access=keys, the generator's default, no database) against the Python port built with an
explicit withLlmAccess('keys'), as WorkflowController does for a keys user. Same files in the same order, every file
byte-identical (the wall clock normalised), or the same refusal message; and no Copilot trace in a keys compile.

The same known gap as the Copilot differential is masked, not hidden: PHP's README "What this workflow does" and
"This folder" heading (K-22 in docs/backend-parity-tracker.md) are cut from PHP's README before the comparison.
COPILOT_README_FULL=1 compares the README whole.

Skipped, with the reason, when no PHP binary is available (PHP_BIN, XAMPP's, or `php` on PATH).
"""
from __future__ import annotations

import pytest

from tests.unit import compiler_fixtures as cf
from tests.unit.copilot_compile_support import PLAYBOOK, RELAY, without_k22
from tests.unit.test_lang_graph_compiler_differential import _first_difference

pytestmark = pytest.mark.skipif(cf.php_binary() is None,
                                reason='no PHP binary (set PHP_BIN, or install XAMPP / php on PATH): '
                                       'the PHP compilers are the reference this test compares against')

PATHS = cf.fixture_paths() + [RELAY, PLAYBOOK]
_php_cache: dict = {}


def _php(target: str) -> dict:
    if target not in _php_cache:
        _php_cache[target] = cf.compile_php(PATHS, target, 'keys')
    return _php_cache[target]


@pytest.fixture(autouse=True)
def _utc(monkeypatch):
    monkeypatch.setenv('PHP_TIMEZONE', 'UTC')   # php_compile.php compiles in UTC


def _masked(files: dict) -> dict:
    return {p: (without_k22(c) if p.endswith('README.md') and c is not None else c) for p, c in files.items()}


def _python_keys(fx: dict, target: str) -> dict:
    """cf.compile_python's compile, through an explicit withLlmAccess('keys')."""
    out = {}
    wf_id, user = int(fx['workflow']['id']), str(fx.get('user_id') or '3')
    for mode in cf.modes(fx, target, 'keys'):
        try:
            gen = cf.generator(fx, target).withLlmAccess('keys')
            if target == 'langgraph':
                out[mode] = gen.generate(wf_id, user, {'a2a': mode == 'a2a', 'modular': mode == 'modular'})
            elif mode == 'a2a':
                out[mode] = gen.generateA2A(wf_id, user)
            elif mode == 'modular':
                out[mode] = gen.generatePackage(wf_id, user)
            else:
                out[mode] = gen.generate(wf_id, user)
        except Exception as e:  # noqa: BLE001 -- an error is a result to compare
            out[mode] = {'error': str(e)}
    return out


@pytest.mark.parametrize('target', cf.TARGETS)
@pytest.mark.parametrize('path', PATHS, ids=[p.stem for p in PATHS])
def test_keys_compile_emits_php_bytes(target, path):
    php = _php(target)[path.stem]
    py = _python_keys(cf.load(path), target)
    assert list(php) == list(py)
    problems = []
    for mode in php:
        want, got = _masked(cf.file_map(php[mode])), cf.file_map(py[mode])
        diff = _first_difference(want, got)
        if diff:
            problems.append(f'[{target} {mode}] {diff}')
        elif '<error>' not in got:
            assert not any(p.endswith('copilot_bridge.py') for p in got), f'[{target} {mode}] no bridge in a keys compile'
            assert not any('COPILOT_BASE_URL' in (c or '') for c in got.values()), f'[{target} {mode}] no Copilot arm'
    assert not problems, '\n\n'.join(problems)
