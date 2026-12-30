"""Differential test: a workflow with Workflow nodes (already expanded) compiles to PHP's bytes for MAF, in every
code structure. The normalisation is the Generated: stamp and the README's opening sections, which only PHP
writes (parity K-22)."""
from __future__ import annotations

import re

import pytest

from tests.unit import compiler_fixtures as cf
from tests.unit.test_lang_graph_compiler_differential import _first_difference

pytestmark = pytest.mark.skipif(cf.php_binary() is None,
                                reason='no PHP binary: the PHP compiler is the reference this test compares against')

PATHS = sorted((cf.FIXTURES / 'workflow_nodes').glob('maf_*.json'))


def _comparable(files: dict) -> dict:
    out = {}
    for name, code in files.items():
        if isinstance(code, str):
            code = re.sub(r'Generated:.*', 'Generated:', code)
            if name.endswith('README.md'):
                code = re.sub(r'\A(# [^\n]*\n\n).*?(?=## Requirements)', r'\1', code, flags=re.DOTALL)
        out[name] = code
    return out


@pytest.fixture(autouse=True)
def _utc(monkeypatch):
    monkeypatch.setenv('PHP_TIMEZONE', 'UTC')


@pytest.mark.parametrize('path', PATHS, ids=[p.stem for p in PATHS])
def test_a_workflow_node_compiles_to_php_bytes(path):
    php = cf.compile_php([path], 'maf')[path.stem]
    py = cf.compile_python(cf.load(path), 'maf')
    assert list(php) == list(py)
    for mode in php:
        if 'error' in php[mode]:   # A2A refuses code nodes: the same refusal
            assert (mode, path.stem) == ('a2a', 'maf_workflow_node_code'), php[mode]
            assert py[mode] == php[mode]
            continue
        diff = _first_difference(_comparable(cf.file_map(php[mode])), _comparable(cf.file_map(py[mode])))
        assert not diff, f'[{mode}] {diff}'
