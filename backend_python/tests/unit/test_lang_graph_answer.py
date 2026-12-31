"""Port of backend/tests/Unit/LangGraphAnswerTest.php.

The answer of a compiled run with several Output nodes is the first Output node, by id, that ran (the editor's and the server's rule), and two of
them finishing in the same step do not crash the program. The programs run in the runner venv
(LANGGRAPH_TEST_PYTHON overrides) with every agent stubbed (backend/tests/fixtures/lg_answer_probe.py).
"""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

import pytest

from app.agent_team.models.workflow import Workflow
from tests.unit import lg_support as S

PYTHON = os.environ.get('LANGGRAPH_TEST_PYTHON') or '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python'
PROBE = Path(__file__).resolve().parents[3] / 'backend/tests/fixtures/lg_answer_probe.py'
pytestmark = pytest.mark.skipif(not os.access(PYTHON, os.X_OK), reason='runner venv python missing')
FORMS = ['single', 'modular', 'a2a']


def _graph(agents: dict, outputs: list, links: str) -> dict:
    """Start(1), agents by id ("Triage" and "Sorter" are dispatchers), Output nodes, links "from>to"."""
    nodes = [{'id': '1', 'node_type': 'start', 'config': {'type': 'start', 'prompt': 'go'}}]
    nodes += [{'id': str(i), 'node_type': '', 'config': {
        'type': 'agent-template', 'agent_name': name,
        'agent_type': 'dispatcher' if name in ('Triage', 'Sorter') else 'standard',
        'instructions': f'You are {name}.', 'agent_provider': 'claude', 'model': 'claude-sonnet-4-5',
        'tools': [], 'settings': {'temperature': 0.7, 'max_tokens': 4096}}} for i, name in agents.items()]
    nodes += [{'id': str(i), 'node_type': 'output', 'config': {'type': 'output'}} for i in outputs]
    edges = [dict(zip(('from', 'to'), link.split('>')), from_port='output_1') for link in links.split()]
    return {'nodes': nodes, 'edges': edges}


def _answer(tmp_path: Path, graph: dict, form: str, route: str = '') -> str:
    wf = Workflow({'id': 44, 'name': 'Answer run', 'user_id': '3'})
    options = {'modular': {'modular': True}, 'a2a': {'a2a': True}}.get(form, {})
    gen = S.generator(S.db(*S.MCP_DDL, S.LLM_DDL), graph, wf).generate(44, '3', options)
    for f in gen.get('files') or [{'path': 'workflow.py', 'code': gen.get('code')}]:
        target = tmp_path / f['path']
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(f['code'], encoding='utf-8')
    run = subprocess.run([PYTHON, str(PROBE), form, str(tmp_path), route], cwd=tmp_path, capture_output=True,
                         text=True, env={**os.environ, 'RUNS_DIR': str(tmp_path / 'runs')}, timeout=120)
    assert run.returncode == 0, run.stdout + run.stderr
    return json.loads(run.stdout.strip().splitlines()[-1][7:])['output']


@pytest.mark.parametrize('form', FORMS)
def test_two_outputs_in_the_same_step_answer_with_the_first_by_id(tmp_path, form):
    assert _answer(tmp_path, _graph({2: 'Alice', 3: 'Bob'}, [9, 8], '1>2 1>3 2>9 3>8'), form) == 'from Bob'


@pytest.mark.parametrize('form', FORMS)
def test_a_later_output_does_not_replace_the_first_by_id(tmp_path, form):
    assert _answer(tmp_path, _graph({2: 'Alice', 3: 'Bob'}, [8, 9], '1>2 2>8 2>3 3>9'), form) == 'from Alice'


@pytest.mark.parametrize('form', FORMS)
def test_when_the_first_outputs_branch_is_not_taken_the_output_that_ran_answers(tmp_path, form):
    graph = _graph({2: 'Triage', 3: 'Alice', 4: 'Bob'}, [8, 9], '1>2 2>3 2>4 3>8 4>9')
    assert _answer(tmp_path / 'a', graph, form, 'Alice') == 'from Alice'
    assert _answer(tmp_path / 'b', graph, form, 'Bob') == 'from Bob'


@pytest.mark.parametrize('form', FORMS)
def test_two_dispatchers_that_do_not_classify_leave_the_first_message(tmp_path, form):
    graph = _graph({2: 'Triage', 3: 'Sorter', 4: 'Alice', 5: 'Bob', 6: 'Carol', 7: 'Dan'}, [8, 9], '1>2 1>3 2>4 2>5 3>6 3>7 4>8 5>8 6>9 7>9')
    assert _answer(tmp_path, graph, form) == 'Not classified: dispatcher "Triage" did not route the request.'
