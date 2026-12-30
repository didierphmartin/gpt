"""NOOA and Workflow nodes: the Python compiler emits PHP's bytes for an expanded graph (a used workflow twice and
nested, a shared agent name, a dispatcher, Start documents, a code node), in the three layouts. What the program does
is tested on the PHP side (backend/tests/Unit/NooaWorkflowNodeTest.php). The fixtures are the TypeScript suite's
(expanded graphs, as getGraph returns them). PHP alone writes the README's "What this workflow does" and "This folder"
(K-22)."""
from __future__ import annotations

import re
from pathlib import Path

import pytest

from tests.unit import compiler_fixtures as cf

pytestmark = pytest.mark.skipif(cf.php_binary() is None, reason='no PHP binary: PHP is the reference')

FIXTURES = Path(__file__).resolve().parents[3] / 'backend_typescript' / 'tests' / 'fixtures' / 'compiler' / 'nooa_workflow'
PATHS = [FIXTURES / 'nooa_workflow_steps.json', FIXTURES / 'nooa_workflow_steps_a2a.json']


def _comparable(result: dict) -> dict:
    files = cf.file_map(result)
    for name in [n for n in files if n.endswith('README.md')]:
        text = files[name]
        found = re.search(r'## Workflows compiled in\n[\s\S]*?\n\n(?=## )', text)
        section = found.group(0) if found else ''
        files[name] = section + text[text.index('## Requirements\n'):].replace(section, '')
    return {name: cf.normalize(str(text)) for name, text in files.items()}


@pytest.fixture(autouse=True)
def _utc(monkeypatch):
    monkeypatch.setenv('PHP_TIMEZONE', 'UTC')


@pytest.mark.parametrize('path', PATHS, ids=[p.stem for p in PATHS])
def test_python_emits_php_bytes(path):
    php = cf.compile_php([path], 'nooa')[path.stem]
    py = cf.compile_python(cf.load(path), 'nooa')
    assert list(php) == list(py)
    for mode in php:
        expected, actual = _comparable(php[mode]), _comparable(py[mode])
        assert list(actual) == list(expected), mode
        for name in expected:
            assert actual[name] == expected[name], (mode, name)
