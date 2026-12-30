"""Port of backend/tests/Unit/NooaPromptAndPlaybookTest.php: a node's prompt reaches the model as written; a failed
playbook runs nothing after it."""
from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

from app.agent_team.services.nooa_generator import NOOAGenerator

CHECKS = Path(__file__).resolve().parents[3] / 'backend' / 'tests' / 'fixtures' / 'compiler' / 'nooa_checks.py'
PROMPT = '  Reply as {"a": 1}.\n    Indented {1+1}, {{x}}, a lone { and\n    a lone } \\ """q"""\n\ttab\n'


def _agent(name: str, prompt: str) -> dict:
    return {'name': name, 'systemPrompt': prompt, 'provider': 'claude', 'model': 'm', 'temperature': None,
            'max_tokens': None, 'tools': [], 'skill_content': '', 'skills': [], 'documents': []}


def _prompt_analyzed(prompt: str) -> dict:
    """start -> A -> output."""
    return {
        'workflow': {'id': 7, 'name': 'Prompts'},
        'byId': {'1': {'id': '1', 'type': 'start', 'config': {}}, '2': {'id': '2', 'type': 'agent', 'config': {}},
                 '3': {'id': '3', 'type': 'output', 'config': {}}},
        'layers': [['1'], ['2'], ['3']], 'parents': {'2': ['1'], '3': ['2']}, 'startNodeId': '1',
        'agents': {'2': _agent('A', prompt)},
        'usedCatalog': {}, 'usedServers': {}, 'startPrompt': 'go', 'startDocuments': [],
        'outputStorageEnabled': False, 'outputFolder': None,
    }


def _playbook_analyzed() -> dict:
    """start -> PB (only "done" wired) -> B -> output."""
    a = _prompt_analyzed('p')
    a['byId'] = {'1': {'id': '1', 'type': 'start', 'config': {}},
                 '2': {'id': '2', 'type': 'playbook', 'config': {'exits': ['done', 'failed']}},
                 '3': {'id': '3', 'type': 'agent', 'config': {}}, '4': {'id': '4', 'type': 'output', 'config': {}}}
    a['layers'] = [['1'], ['2'], ['3'], ['4']]
    a['order'] = ['1', '2', '3', '4']
    a['edges'] = [{'from': '1', 'to': '2'}, {'from': '2', 'to': '3'}, {'from': '3', 'to': '4'}]
    a['parents'] = {'2': ['1'], '3': ['2'], '4': ['3']}
    a['agents'] = {'3': _agent('B', 'B')}
    a['playbooks'] = {'2': {'display': 'PB', 'title': 'PB', 'instructions': 'do', 'actions': [], 'approvers': [],
                            'policy': {}, 'writes_enabled': False, 'provider': 'claude', 'model': 'm',
                            'temperature': 0.7, 'max_tokens': 100, 'thinking': None}}
    return a


def _check(tmp_path, mode: str, code: str, *args: str) -> dict:
    program = tmp_path / 'program.py'
    program.write_text(code, encoding='utf-8')
    r = subprocess.run([sys.executable, str(CHECKS), mode, str(program), *args], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout.strip().split('\n')[-1])


def test_prompt_reaches_the_model_as_written(tmp_path):
    for prompt in (PROMPT, 'only a closing } brace', '  plain\n    indented\n'):
        assert _check(tmp_path, 'prompts', NOOAGenerator.emitNooa(_prompt_analyzed(prompt))) == {'A': prompt}


def test_failed_playbook_runs_nothing_after_it(tmp_path):
    code = NOOAGenerator.emitNooa(_playbook_analyzed())
    for status in ('failed', 'running'):
        res = _check(tmp_path, 'run', code, status)
        assert res['ran'] == ['2']
        assert res['exits'] == {'2': 'failed'}
        assert res['answer'].startswith("Playbook 'PB' failed, so the nodes after it did not run.")
    res = _check(tmp_path, 'run', code, 'resolved')
    assert res['ran'] == ['2', '3']
    assert res['answer'] == 'answer of 3'


def test_failed_playbook_runs_nothing_after_it_in_a2a(tmp_path):
    pkg = NOOAGenerator.a2aPackage({**_playbook_analyzed(), 'mlflowTracing': False}, [], '/nonexistent')
    orchestrator = {f['path']: f['code'] for f in pkg['files']}['orchestrator.py']
    res = _check(tmp_path, 'run', orchestrator, 'failed')
    assert res['ran'] == ['2']
    assert res['answer'].startswith("Playbook 'PB' failed")
    assert _check(tmp_path, 'run', orchestrator, 'resolved')['ran'] == ['2', '3']
