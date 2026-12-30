"""Port of backend/tests/Unit/NooaPromptAndPlaybookTest.php: a node's prompt reaches the model as written; a failed
playbook runs nothing after it; several Outputs."""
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


def _two_outputs(dispatch: bool) -> dict:
    """start -> A (3) -> Output 10, start -> B (4) -> Output 9; with dispatch, a dispatcher (2) picks A or B.
    The Output first by number (9) is not the first as text."""
    a = _prompt_analyzed('p')

    def node(i: str, kind: str, config: dict | None = None) -> dict:
        return {'id': i, 'type': kind, 'config': config or {}}

    a['byId'] = {'1': node('1', 'start'), '3': node('3', 'agent'), '4': node('4', 'agent'),
                 '10': node('10', 'output'), '9': node('9', 'output')}
    a['agents'] = {'3': _agent('A', 'A'), '4': _agent('B', 'B')}
    source = '1'
    a['edges'] = []
    a['parents'] = {'10': ['3'], '9': ['4']}
    if dispatch:
        a['byId']['2'] = node('2', 'agent', {'agent_type': 'dispatcher'})
        a['agents']['2'] = _agent('D', 'D')
        a['parents']['2'] = ['1']
        a['edges'].append({'from': '1', 'to': '2'})
        source = '2'
    for f, t in ((source, '3'), (source, '4'), ('3', '10'), ('4', '9')):
        a['edges'].append({'from': f, 'to': t})
    a['parents']['3'] = [source]
    a['parents']['4'] = [source]
    a['layers'] = [['1'], ['2'], ['3', '4'], ['10', '9']] if dispatch else [['1'], ['3', '4'], ['10', '9']]
    a['order'] = [i for layer in a['layers'] for i in layer]
    return a


def _programs(analyzed: dict) -> dict:
    """The single file and the A2A orchestrator of an analysis."""
    single = NOOAGenerator.emitNooa(dict(analyzed))
    pkg = NOOAGenerator.a2aPackage({**analyzed, 'mlflowTracing': False}, [], '/nonexistent')
    return {'single': single, 'a2a': {f['path']: f['code'] for f in pkg['files']}['orchestrator.py']}


def _answer(tmp_path, code: str, options: dict) -> str:
    return _check(tmp_path, 'run', code, 'resolved', json.dumps(options))['answer']


def test_two_outputs_both_reached(tmp_path):
    for layout, code in _programs(_two_outputs(False)).items():
        assert _answer(tmp_path, code, {}) == 'answer of 4', layout
        assert _answer(tmp_path, code, {'texts': {'4': ''}}) == 'answer of 3', layout
        assert _answer(tmp_path, code, {'texts': {'3': '', '4': ''}}) == '', layout


def test_two_outputs_on_alternative_branches(tmp_path):
    for layout, code in _programs(_two_outputs(True)).items():
        assert _answer(tmp_path, code, {'route': '3'}) == 'answer of 3', layout
        assert _answer(tmp_path, code, {'route': '4'}) == 'answer of 4', layout
        assert _answer(tmp_path, code, {'route': '3', 'texts': {'3': ''}}) == '', layout
        assert _answer(tmp_path, code, {}) == 'Error: not routed', layout


def _playbook_and_agent(pb: str, b: str, join: bool = False) -> dict:
    """start -> PB (2) -> Output pb, start -> B (3) -> Output b; with join, B and PB both feed Output pb only."""
    a = _playbook_analyzed()
    a['byId'] = {'1': a['byId']['1'], '2': a['byId']['2'], '3': a['byId']['3'],
                 pb: {'id': pb, 'type': 'output', 'config': {}}}
    a['parents'] = {'2': ['1'], '3': ['1'], pb: ['2', '3'] if join else ['2']}
    if not join:
        a['byId'][b] = {'id': b, 'type': 'output', 'config': {}}
        a['parents'][b] = ['3']
    a['edges'] = [{'from': '1', 'to': '2'}, {'from': '1', 'to': '3'}]
    outs = [pb] if join else [pb, b]
    a['edges'] += [{'from': f, 'to': t} for t in outs for f in a['parents'][t]]
    a['layers'] = [['1'], ['2', '3'], outs]
    a['order'] = [i for layer in a['layers'] for i in layer]
    return a


def test_an_output_cut_off_by_a_failure_answers_with_it(tmp_path):
    failure = "Playbook 'PB' failed, so the nodes after it did not run."
    for case, analyzed, fails in (('cut off first', _playbook_and_agent('9', '10'), True),
                                  ('cut off second', _playbook_and_agent('10', '9'), False),
                                  ('join', _playbook_and_agent('9', '10', True), True)):
        for layout, code in _programs(analyzed).items():
            answer = _check(tmp_path, 'run', code, 'failed')['answer']
            if fails:
                assert answer.startswith(failure), (case, layout)
            else:
                assert answer == 'answer of 3', (case, layout)
    for layout, code in _programs(_playbook_and_agent('10', '9')).items():
        res = _check(tmp_path, 'run', code, 'failed', json.dumps({'texts': {'3': ''}}))
        assert res['answer'].startswith(failure), layout
