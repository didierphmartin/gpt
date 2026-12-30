"""Port of backend/tests/Unit/AdkDispatcherPlaybookTest.php: dispatchers and playbook exits on ADK. Each compiled
script runs on google-adk with a fake model (the runner venv, backend/tests/fixtures/adk_fake_llm_run.py) and is
compared with PHP's ADKGenerator::emitAdk() of the same analysis."""
from __future__ import annotations

import json
import os
import re
import subprocess
from pathlib import Path

import pytest

from app.agent_team.services.adk_generator import ADKGenerator
from app.agent_team.services.code_node_emit import CodeNodeEmit
from app.agent_team.services.playbook_emit import PlaybookEmit
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from tests.unit import compiler_fixtures as cf

BACKEND = Path(__file__).resolve().parents[3] / 'backend'
DRIVER = BACKEND / 'tests' / 'fixtures' / 'adk_fake_llm_run.py'
PY = Path.home() / 'Documents/synergyAI/python/.venv/bin/python'
needs_adk = pytest.mark.skipif(
    not PY.is_file() or subprocess.run([str(PY), '-c', 'import google.adk'], capture_output=True).returncode != 0,
    reason='no runner venv with google-adk')


def analyzed(nodes: list, edges: list) -> dict:
    """nodes: (id, 'start' | 'output' | 'agent' | 'dispatcher' | 'playbook' | 'playbook-exits'); edges (from, to[, port])."""
    graph: dict = {'nodes': [], 'edges': []}
    for id_, kind in nodes:
        if kind == 'start':
            cfg = {'type': 'start', 'prompt': 'GO'}
        elif kind == 'output':
            cfg = {'type': 'output'}
        elif kind == 'agent':
            cfg = {'type': 'agent', 'agent_name': f'Agent{id_}'}
        elif kind == 'dispatcher':
            cfg = {'type': 'agent', 'agent_name': f'Disp{id_}', 'agent_type': 'dispatcher'}
        else:
            cfg = {'type': 'playbook', 'name': f'PB{id_}', 'playbook': 'Title: Reset\nInstructions: Say hello.\n',
                   'provider': 'claude', 'model': 'm'}
            if kind == 'playbook-exits':
                cfg['exits'] = ['done', 'failed']
        graph['nodes'].append({'id': id_, 'type': cfg['type'], 'config': cfg})
    for e in edges:
        graph['edges'].append({'from': str(e[0]), 'to': str(e[1]), 'from_port': f'output_{e[2] if len(e) > 2 else 1}'})
    a = {**WorkflowGraphAnalyzer.analyzeGraph(graph),
         'workflow': {'id': 9, 'name': 'disp'}, 'generated_at': '2026-01-01 00:00:00 UTC',
         'usedCatalog': {}, 'usedServers': {}, 'startPrompt': 'GO', 'startDocuments': [],
         'agents': {}, 'playbooks': {}}
    for n in graph['nodes']:
        id_ = n['id']
        if n['type'] == 'agent':
            name = n['config']['agent_name']
            a['agents'][id_] = {'name': name, 'systemPrompt': f'You are {name}', 'provider': 'claude', 'model': 'm',
                                'temperature': None, 'max_tokens': None, 'tools': [], 'skill_content': '',
                                'output_schema_id': None, 'documents': []}
        elif n['type'] == 'playbook':
            a['playbooks'][id_] = PlaybookEmit.nodeData(n, {}, {}, '3')
            if n['config'].get('exits'):
                a.setdefault('playbookExits', {})[id_] = CodeNodeEmit.exitTargets(id_, n['config']['exits'], graph['edges'])
    return a


def run(tmp_path, a: dict, replies: dict | None = None, playbooks: str = 'resolved') -> dict:
    """Runs the compiled program: replies by node id, playbooks "resolved" | "failed"."""
    (tmp_path / 'main.py').write_text(ADKGenerator.emitAdk(a))
    return run_file(tmp_path, 'main.py', replies, playbooks)


def run_a2a(tmp_path, a: dict, replies: dict | None = None) -> str:
    for f in ADKGenerator.a2aPackage(a)['files']:
        (tmp_path / f['path']).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / f['path']).write_text(f['code'])
    return run_file(tmp_path, 'orchestrator.py', replies)['final']


def run_file(tmp_path, script: str, replies: dict | None = None, playbooks: str = 'resolved') -> dict:
    r = subprocess.run([str(PY), str(DRIVER), script, json.dumps({'replies': replies or {}, 'playbooks': playbooks})],
                       cwd=tmp_path, capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
    return json.loads([l for l in r.stdout.splitlines() if l.startswith('RESULT ')][-1][7:])


def called(r: dict) -> list:
    return [str(c['node']) for c in r['calls']]


def call_of(r: dict, node: str) -> dict:
    return next(c for c in r['calls'] if str(c['node']) == node)


def plain():
    return analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'agent'), ('4', 'agent'), ('9', 'output')],
                    [(1, 2), (2, 3), (2, 4), (3, 9), (4, 9)])


def nested():
    return analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'dispatcher'), ('4', 'agent'), ('5', 'agent'), ('6', 'agent'), ('9', 'output')],
                    [(1, 2), (2, 3), (2, 4), (3, 5), (3, 6), (4, 9), (5, 9), (6, 9)])


def shared():
    return analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'dispatcher'), ('4', 'agent'), ('5', 'agent'), ('6', 'agent'), ('9', 'output')],
                    [(1, 2), (1, 3), (2, 4), (2, 5), (3, 5), (3, 6), (4, 9), (5, 9), (6, 9)])


def only_playbooks():
    return analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'playbook'), ('4', 'playbook')], [(1, 2), (2, 3), (2, 4)])


def mixed():
    return analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'agent'), ('4', 'playbook'), ('9', 'output')],
                    [(1, 2), (2, 3), (2, 4), (3, 9), (4, 9)])


def pb_done():
    return analyzed([('1', 'start'), ('3', 'playbook-exits'), ('4', 'agent'), ('9', 'output')], [(1, 3), (3, 4, 1), (4, 9)])


def pb_output():
    return analyzed([('1', 'start'), ('3', 'playbook-exits'), ('9', 'output')], [(1, 3), (3, 9, 1)])


def alternative_outputs():
    return analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'agent'), ('4', 'agent'), ('8', 'output'), ('9', 'output')],
                    [(1, 2), (2, 3), (2, 4), (3, 8), (4, 9)])


def both_outputs():
    return analyzed([('1', 'start'), ('2', 'agent'), ('3', 'agent'), ('10', 'output'), ('9', 'output')],
                    [(1, 2), (1, 3), (2, 10), (3, 9)])


def output_on_the_dispatcher():
    return analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'agent'), ('7', 'output'), ('8', 'output')],
                    [(1, 2), (2, 7), (2, 3), (3, 8)])


@needs_adk
def test_two_outputs_on_alternative_branches(tmp_path):
    assert run(tmp_path, alternative_outputs(), {'2': 'Agent4'})['final'] == 'answer of 4'
    assert run(tmp_path, alternative_outputs(), {'2': 'Agent3'})['final'] == 'answer of 3'
    assert 'did not route' in run(tmp_path, alternative_outputs(), {'2': 'nobody'})['final']


@needs_adk
def test_two_outputs_both_reached_answer_the_first_by_id_that_answered(tmp_path):
    assert run(tmp_path, both_outputs())['final'] == 'answer of 3'
    assert run(tmp_path, both_outputs(), {'3': ''})['final'] == 'answer of 2'
    assert run(tmp_path, both_outputs(), {'2': '', '3': ''})['final'] == ''


@needs_adk
def test_an_output_on_a_dispatchers_link_does_not_count_once_a_route_is_taken(tmp_path):
    assert run(tmp_path, output_on_the_dispatcher(), {'2': 'Agent3'})['final'] == 'answer of 3'


@needs_adk
def test_a2a_answer_follows_the_same_rule(tmp_path):
    for n, (a, replies, want) in enumerate([
            (alternative_outputs(), {'2': '4'}, 'answer of 4'), (alternative_outputs(), {'2': '3'}, 'answer of 3'),
            (alternative_outputs(), {'2': ''}, 'not routed'), (both_outputs(), {}, 'answer of 3'),
            (both_outputs(), {'3': ''}, 'answer of 2'), (output_on_the_dispatcher(), {'2': '3'}, 'answer of 3')]):
        assert run_a2a(tmp_path / str(n), a, replies) == want


def test_the_scripts_are_phps(tmp_path):
    php = cf.php_binary()
    if php is None:
        pytest.skip('no PHP')
    cases = [f() for f in (plain, nested, shared, only_playbooks, mixed, pb_done, pb_output,
                                alternative_outputs, both_outputs, output_on_the_dispatcher)]
    (tmp_path / 'cases.json').write_text(json.dumps(cases))
    script = (f"require '{BACKEND}/vendor/autoload.php';"
              "$o = []; foreach (json_decode(file_get_contents($argv[1]), true) as $i => $a) { "
              "$A = '\\AgentTeam\\Services\\ADKGenerator'; $orch = null; "
              "if ($i >= 7) { $orch = array_column($A::a2aPackage($a)['files'], 'code', 'path')['orchestrator.py']; } "
              "$o[] = [$A::emitAdk($a), $orch]; } echo json_encode($o);")
    r = subprocess.run([php, '-r', script, str(tmp_path / 'cases.json')], capture_output=True, text=True,
                       env={**os.environ, 'XDEBUG_MODE': 'off'})
    assert r.returncode == 0, r.stdout + r.stderr
    stamp = lambda s: re.sub(r'(WORKFLOW_VERSION = "\d+-)\d{8}"', r'\1"', s)
    for i, (a, (script_, orch)) in enumerate(zip(cases, json.loads(r.stdout))):
        assert ADKGenerator.emitAdk(a) == script_
        if i >= 7:   # the cases with two Outputs
            files = ADKGenerator.a2aPackage(a)['files']
            assert stamp(next(f['code'] for f in files if f['path'] == 'orchestrator.py')) == stamp(orch)


@needs_adk
def test_chosen_child_gets_the_request_not_the_dispatchers_reply(tmp_path):
    r = run(tmp_path, plain(), {'2': 'Agent4\nbe brief'})
    assert called(r) == ['2', '4']
    child = call_of(r, '4')
    assert 'THE REQUEST\n\n## Dispatcher notes\nbe brief' in child['instruction']
    assert 'THE REQUEST' in child['contents']
    assert 'The dispatcher "Disp2" reviewed this request and routed it to you, "Agent4"' in child['instruction']
    assert 'Notes from the dispatcher: be brief' in child['instruction']


@needs_adk
def test_nested_dispatcher(tmp_path):
    code = ADKGenerator.emitAdk(nested())
    assert 'sub_agents=[node_2, node_3__dispatch, node_4]' in code
    assert code.index('node_3__dispatch = ') < code.index('node_2__dispatch = ')
    r = run(tmp_path, nested(), {'2': 'Disp3', '3': 'Agent6'})
    assert called(r) == ['2', '3', '6']
    assert 'THE REQUEST' in call_of(r, '6')['instruction']
    assert r['final'] == 'answer of 6'
    assert called(run(tmp_path, nested(), {'2': 'Agent4'})) == ['2', '4']


@needs_adk
def test_branch_shared_by_two_dispatchers(tmp_path):
    r = run(tmp_path, shared(), {'2': 'Agent5', '3': 'Agent6'})
    assert sorted(called(r)) == ['2', '3', '5', '6']
    assert 'routed it to you, "Agent5"' in call_of(r, '5')['instruction']
    assert sorted(called(run(tmp_path, shared(), {'2': 'Agent4', '3': 'Agent6'}))) == ['2', '3', '4', '6']


@needs_adk
def test_dispatcher_with_only_playbook_branches(tmp_path):
    code = ADKGenerator.emitAdk(only_playbooks())
    assert '__dispatch' not in code
    assert 'You are a DISPATCHER' not in code
    r = run(tmp_path, only_playbooks())
    assert called(r) == ['2']
    assert sorted(p['name'] for p in r['playbooks']) == ['PB3', 'PB4']


@needs_adk
def test_playbook_beside_agent_branches_is_skipped_once_a_route_is_taken(tmp_path):
    r = run(tmp_path, mixed(), {'2': 'Agent3'})
    assert called(r) == ['2', '3']
    assert r['playbooks'] == []


@needs_adk
def test_failed_playbook_does_not_run_its_done_children(tmp_path):
    failed = run(tmp_path, pb_done(), {}, 'failed')
    assert len(failed['playbooks']) == 1
    assert called(failed) == []
    assert failed['final'] == ''
    done = run(tmp_path, pb_done())
    assert called(done) == ['4']
    assert '# Playbook: PB3 (resolved)' in call_of(done, '4')['instruction']


@needs_adk
def test_failed_playbook_does_not_reach_an_output_on_its_done_exit(tmp_path):
    assert run(tmp_path, pb_output(), {}, 'failed')['final'] == ''
    assert '# Playbook: PB3' in run(tmp_path, pb_output())['final']


def test_a2a_refuses_nodes_after_playbook_exits_and_keeps_playbooks_off_menus():
    with pytest.raises(RuntimeError, match='Playbook node "PB3": nodes after its exits are not supported'):
        ADKGenerator.a2aPackage(analyzed([('1', 'start'), ('3', 'playbook-exits'), ('4', 'agent')], [(1, 3), (3, 4, 1)]))
    pkg = ADKGenerator.a2aPackage(analyzed([('1', 'start'), ('2', 'dispatcher'), ('3', 'playbook')], [(1, 2), (2, 3)]))
    server = next(f['code'] for f in pkg['files'] if f['path'] == 'servers/2_disp2.py')
    assert '"kind": "agent"' in server
