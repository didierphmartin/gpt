"""Differential test: a node's output schema compiles to PHP's bytes in every Python compiler.

Two inputs, both compiled by the PHP reference and by the Python port:

- the workflows under tests/fixtures/compiler/schema_workflows/ (schemas on tool / tool-less nodes, skill steps,
  a dispatcher, refusals: an unsupported provider, swarm packaging, GitHub Copilot mode), through
  php_compile.php for LangGraph, ADK, MAF and NOOA in every code structure, with keys and in Copilot mode;
- the analyses of tests/fixtures/compiler/schema_analyzed_cases.json (the PHP *OutputSchemaTest.php shapes, with
  several skill steps per node), through php_emit_analyzed.php: emit*(), packageFiles(), a2aPackage().

Every emitted file must be identical byte for byte, or both must fail with the same message. README.md is left
out: the compiled README's "What this workflow does" section is not ported to Python yet (it differs for every
workflow, with or without a schema). Skipped when no PHP binary is available.
"""
from __future__ import annotations

import json
import os
import subprocess

import pytest

from app.agent_team.services.adk_generator import ADKGenerator
from app.agent_team.services.maf_generator import MAFGenerator
from app.agent_team.services.nooa_generator import NOOAGenerator
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from tests.unit import compiler_fixtures as cf
from tests.unit.test_lang_graph_compiler_differential import _first_difference

pytestmark = pytest.mark.skipif(cf.php_binary() is None,
                                reason='no PHP binary (set PHP_BIN, or install XAMPP / php on PATH): '
                                       'the PHP compilers are the reference this test compares against')

SCHEMA_WORKFLOWS = sorted((cf.FIXTURES / 'schema_workflows').glob('*.json'))
CASES_PATH = cf.FIXTURES / 'schema_analyzed_cases.json'
CASES = json.loads(CASES_PATH.read_text(encoding='utf-8'))
_php_cache: dict = {}


@pytest.fixture(autouse=True)
def _utc(monkeypatch):
    monkeypatch.setenv('PHP_TIMEZONE', 'UTC')


def _without_readme(files: dict) -> dict:
    return {k: v for k, v in files.items() if k.rsplit('/', 1)[-1] != 'README.md'}


@pytest.mark.parametrize('access', ('keys', 'copilot'))
@pytest.mark.parametrize('target', cf.TARGETS)
@pytest.mark.parametrize('path', SCHEMA_WORKFLOWS, ids=[p.stem for p in SCHEMA_WORKFLOWS])
def test_a_schema_workflow_compiles_to_php_bytes(path, target, access):
    key = (target, access)
    if key not in _php_cache:
        _php_cache[key] = cf.compile_php(SCHEMA_WORKFLOWS, target, access)
    php = _php_cache[key][path.stem]
    py = cf.compile_python(cf.load(path), target, access)
    assert list(php) == list(py)
    problems = []
    for mode in php:
        diff = _first_difference(_without_readme(cf.file_map(php[mode])), _without_readme(cf.file_map(py[mode])))
        if diff:
            problems.append(f'[{target} {access} {mode}] {diff}')
    assert not problems, '\n\n'.join(problems)


@pytest.fixture(scope='module')
def php_cases():
    env = dict(os.environ, XDEBUG_MODE='off')
    proc = subprocess.run([cf.php_binary(), str(cf.FIXTURES / 'php_emit_analyzed.php'), str(CASES_PATH)],
                          capture_output=True, text=True, env=env, timeout=600)
    assert proc.returncode == 0, proc.stderr[-4000:]
    return json.loads(proc.stdout)


def _py_case(case: dict) -> dict:
    gen = {'adk': ADKGenerator, 'maf': MAFGenerator, 'nooa': NOOAGenerator}[case['target']]
    emit = getattr(gen, {'adk': 'emitAdk', 'maf': 'emitMaf', 'nooa': 'emitNooa'}[case['target']])
    a = json.loads(json.dumps(case['analyzed']))
    if 'graph' in case:
        a = {**WorkflowGraphAnalyzer.analyzeGraph(json.loads(json.dumps(case['graph']))), **a}
    out = {}
    for mode, call in (('single', lambda: emit(a)),
                       ('package', lambda: gen.packageFiles({**a, 'package': True})),
                       ('a2a', lambda: gen.a2aPackage(a, [], cf.SKILLS_ROOT)['files'])):
        try:
            out[mode] = call()
        except Exception as e:  # noqa: BLE001 -- an error is a result to compare
            out[mode] = {'error': str(e)}
    return out


def _flat(value, at: str = '') -> dict:
    """path -> normalized string, for a result made of strings, lists and dicts."""
    if isinstance(value, str):
        return {at: cf.normalize(value)}
    if isinstance(value, dict) and 'path' in value and 'code' in value:
        if value['path'].rsplit('/', 1)[-1] == 'README.md':
            return {}
        return {f'{at}/{value["path"]}': cf.normalize(value['code'])}
    out = {}
    items = value.items() if isinstance(value, dict) else enumerate(value or [])
    for k, v in items:
        out.update(_flat(v, f'{at}/{k}'))
    return out


@pytest.mark.parametrize('name', list(CASES))
def test_a_schema_analysis_emits_php_bytes(name, php_cases):
    php, py = php_cases[name], _py_case(CASES[name])
    problems = []
    for mode in php:
        diff = _first_difference(_flat(php[mode], mode), _flat(py[mode], mode))
        if diff:
            problems.append(f'[{name}] {diff}')
    assert not problems, '\n\n'.join(problems)
