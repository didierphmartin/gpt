"""Differential test: Workflow nodes compiled to ADK by Python and by PHP give the same bytes, in every code
structure (fixtures/compiler/adk_workflow/, already expanded graphs).

README.md is compared without its "What this workflow does" section (and the "This folder" heading after it), which the Python port does not write yet.
"""
from __future__ import annotations

import re

import pytest

from tests.unit import compiler_fixtures as cf
from tests.unit.test_lang_graph_compiler_differential import _first_difference

pytestmark = pytest.mark.skipif(cf.php_binary() is None, reason='no PHP binary: PHP is the reference')

PATHS = sorted((cf.FIXTURES / 'adk_workflow').glob('*.json'))


def _comparable(files: dict) -> dict:
    return {path: (re.sub(r'(?ms)^## What this workflow does\n.*?^## This folder\n\n', '', code) if path.endswith('README.md') else code)
            for path, code in files.items()}


@pytest.mark.parametrize('path', PATHS, ids=[p.stem for p in PATHS])
def test_python_emits_php_bytes(path, monkeypatch):
    monkeypatch.setenv('PHP_TIMEZONE', 'UTC')
    php = cf.compile_php([path], 'adk')[path.stem]
    py = cf.compile_python(cf.load(path), 'adk')
    assert list(php) == list(py)
    problems = []
    for mode in php:
        assert 'error' not in php[mode] or mode == 'a2a', php[mode]['error']
        diff = _first_difference(_comparable(cf.file_map(php[mode])), _comparable(cf.file_map(py[mode])))
        if diff:
            problems.append(f'[{mode}] {diff}')
    assert not problems, '\n\n'.join(problems)
