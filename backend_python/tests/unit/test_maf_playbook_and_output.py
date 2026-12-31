"""Port of backend/tests/Unit/MafPlaybookAndOutputTest.php: a workflow without an Output node is refused, and a
playbook's done / failed outcome routes as in the editor. Also differential: the bytes are PHP's."""
from __future__ import annotations

import copy
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

import pytest

from app.agent_team.services.maf_generator import MAFGenerator
from app.agent_team.services.playbook_emit import PlaybookEmit
from tests.unit import lg_support as S
from tests.unit.compiler_fixtures import php_binary
from tests.unit.test_maf_generator_emit import _analyzed

REFUSAL = 'Workflow must have an Output node: add one, connect the last step to it and compile again.'
OUTPUT = {'id': '3', 'node_type': 'output', 'config': {'type': 'output'}}


def graph(exits: bool, output: dict | None = OUTPUT) -> dict:
    """Start -> Playbook -> Output; with exits, the edge leaves output_1 ("done")."""
    pb = {'type': 'playbook', 'name': 'Leave', 'playbook': 'Title: Leave\nInstructions:\n1. Resolve the request.',
          'provider': 'claude', 'model': 'm'}
    if exits:
        pb['exits'] = ['done', 'failed']
    nodes = [{'id': '1', 'node_type': 'start', 'config': {'type': 'start', 'prompt': 'go'}},
             {'id': '2', 'node_type': 'playbook', 'config': pb}]
    edges = [{'from': '1', 'to': '2', 'from_port': 'output_1'}]
    if output is not None:
        nodes.append(output)
        edges.append({'from': '2', 'to': '3', 'from_port': 'output_1'})
    return {'nodes': copy.deepcopy(nodes), 'edges': edges}


def generator(g: dict) -> MAFGenerator:
    wf = {'id': 9, 'name': 'Leave flow', 'user_id': '3', 'orchestration': 'workflow'}
    return MAFGenerator(S.db(*S.MCP_DDL, S.LLM_DDL), S.WfRepo(wf), S.GraphRepo(g), S.AgentRepo())


def run_python(folder: str) -> tuple:
    r = subprocess.run([S.venv(), 't.py'], cwd=folder, capture_output=True, text=True,
                       env=dict(os.environ, ANTHROPIC_API_KEY='x'), timeout=600)
    return r.returncode, r.stdout + r.stderr


def run(exits: bool, fake: str) -> tuple:
    """The compiled program on the real MAF engine, its playbook interpreter replaced."""
    folder = tempfile.mkdtemp(prefix='mafpb_')
    Path(folder, 'wf.py').write_text(generator(graph(exits)).generate(9, '3')['code'])
    Path(folder, 't.py').write_text(f'import asyncio, wf\n\nasync def fake(pb, request_text):\n    {fake}\n\n'
                                    "wf.run_playbook_node = fake\nprint('ANSWER=' + repr(asyncio.run(wf.run_workflow('go'))))\n")
    return run_python(folder)


@pytest.mark.parametrize('method', ['generate', 'generatePackage', 'generateA2A'])
def test_a_workflow_without_an_output_node_is_refused(method):
    with pytest.raises(RuntimeError) as e:
        getattr(generator(graph(False, None)), method)(9, '3')
    assert str(e.value) == REFUSAL


def test_an_output_node_typed_by_its_column_only_is_the_output():
    code = generator(graph(False, {'id': '3', 'node_type': 'output', 'config': {}})).generate(9, '3')['code']
    assert 'output_node = OutputNodeExecutor(parents=["2"], node_id="3")' in code


def test_a_resolved_playbook_runs_its_done_child():
    rc, out = run(True, 'return "T\\n\\n[playbook run: resolved]"')
    assert rc == 0, out
    assert "ANSWER='T\\n\\n[playbook run: resolved]'" in out


def test_a_failed_playbook_does_not_run_its_done_child():
    for fake in ('return "T\\n\\n[playbook run: handed_off]"', 'raise ValueError("boom")'):
        rc, out = run(True, fake)
        assert rc == 0, out
        assert "ANSWER=''" in out


def test_a_failed_playbook_without_exits_fails_the_run():
    rc, out = run(False, 'return "T\\n\\n[playbook run: failed]"')
    assert rc != 0, out
    assert 'RuntimeError: playbook node failed: status:failed' in out
    assert "ANSWER='T" not in out


def test_a2a_routes_a_playbooks_exit():
    package = generator(graph(True)).generateA2A(9, '3')
    files = S.files_of(package)
    assert 'text, taken = await playbook_outcome(PLAYBOOKS[nid], request_text)' in files['servers/2_leave.py']
    folder = S.write_package(package)
    Path(folder, 't.py').write_text(
        "import asyncio, orchestrator as o\n\nfor route in ('done', 'failed'):\n"
        "    async def fake(nid, request, route=route):\n        return {'text': 'T', 'route': route, 'notes': '', 'status': 'ok'}\n"
        "    o._run_remote_node = fake\n    print(route + '=' + repr(asyncio.run(o.run('go'))))\n")
    rc, out = run_python(folder)
    assert rc == 0, out
    assert "done='T'" in out
    assert "failed=''" in out


@pytest.mark.skipif(php_binary() is None, reason='no PHP binary')
def test_the_playbook_exit_bytes_are_phps():
    a = _analyzed()
    node = graph(True)['nodes'][1]
    a['byId']['2'] = node
    a.update(agents={}, order=['1', '2', '3'])
    a['playbooks'] = {'2': {**PlaybookEmit.nodeData(node, {}, {}, '3'), 'exit_targets': {'done': ['3'], 'failed': []}}}
    php = ('require "vendor/autoload.php"; $a = json_decode(stream_get_contents(STDIN), true); $g = "AgentTeam\\\\Services\\\\MAFGenerator";'
           ' echo json_encode([$g::emitMaf($a), $g::packageFiles($a), $g::a2aPackage($a)]);')
    r = subprocess.run([php_binary(), '-r', php], input=json.dumps(a), capture_output=True, text=True,
                       cwd=S.REPO / 'backend', env=dict(os.environ, XDEBUG_MODE='off'), timeout=600)
    assert r.returncode == 0, r.stderr
    single, modular, a2a = json.loads(r.stdout)
    # The header's compile time is the only thing that may differ.
    same = lambda v: re.sub(r'Generated:  [^\\\n]*?by the', 'Generated:  <time> by the', json.dumps(v))
    assert same(MAFGenerator.emitMaf(copy.deepcopy(a))) == same(single)
    assert same(MAFGenerator.packageFiles(copy.deepcopy(a))) == same(modular)
    ours, theirs = S.files_of(MAFGenerator.a2aPackage(copy.deepcopy(a))), S.files_of(a2a)
    for name in ('orchestrator.py', 'common.py', 'workflow.py', 'servers/2_leave.py'):
        assert same(ours[name]) == same(theirs[name]), name
    assert 'if "exit_targets" in node:' in ours['orchestrator.py']


# ---- several Output nodes: the first by id that ran and answered ----

def two_outputs(dispatched: bool) -> dict:
    """Start -> A -> Output 9 and Start -> B -> Output 10; with a dispatcher D, only the one it names runs."""
    def agent(id_, name, extra=None):
        return {'id': id_, 'node_type': 'agent', 'config': {
            'type': 'agent', 'agent_name': name, 'name': name, 'systemPrompt': f'PROMPT-{name}', 'provider': 'claude',
            'model': 'm', 'selectedTools': [], **(extra or {})}}

    def edge(f, t):
        return {'from': f, 'to': t, 'from_port': 'output_1'}

    def out(id_):
        return {'id': id_, 'node_type': 'output', 'config': {'type': 'output'}}
    nodes = [{'id': '1', 'node_type': 'start', 'config': {'type': 'start', 'prompt': 'go'}},
             out('10'), agent('3', 'A'), agent('4', 'B'), out('9')]
    edges = [edge('3', '9'), edge('4', '10')]
    if dispatched:
        nodes.append(agent('2', 'D', {'agent_type': 'dispatcher'}))
        edges += [edge('1', '2'), edge('2', '3'), edge('2', '4')]
    else:
        edges += [edge('1', '3'), edge('1', '4')]
    return {'nodes': nodes, 'edges': edges}


def answer(method: str, dispatched: bool, replies: dict) -> str:
    """The answer of the compiled program, its models replaced by `replies`."""
    result = getattr(generator(two_outputs(dispatched)), method)(9, '3')
    if method == 'generate':
        folder = tempfile.mkdtemp(prefix='mafout_')
        Path(folder, 'workflow.py').write_text(result['code'])
    else:
        folder = S.write_package(result)
    data = repr(json.dumps(replies))
    if method == 'generateA2A':
        probe = (f"import asyncio, json, orchestrator as o\nR = json.loads({data})\n\nasync def fake(nid, request):\n"
                 "    name = {'2': 'D', '3': 'A', '4': 'B'}[nid]\n"
                 "    route = {'A': '3', 'B': '4'}.get(R[name], '') if name == 'D' else ''\n"
                 "    return {'text': 'Error: dispatcher \"D\" did not route the request. Expected a route_to call with target in [A, B].' if name == 'D' and not route else R[name], 'route': route, 'notes': '',\n"
                 "            'status': 'error' if name == 'D' and not route else 'ok'}\n\n"
                 "o._run_remote_node = fake\ntry:\n    print('ANSWER=' + json.dumps(asyncio.run(o.run('go'))))\n"
                 "except o.DispatcherFailed as e:\n    print('ANSWER=' + json.dumps(str(e)))\n")
    else:
        patched = 'workflow' if method == 'generate' else 'common'
        probe = (f"import asyncio, json, types, workflow, {patched} as M\nfrom agent_framework import Content, Message\nR = json.loads({data})\n\nclass Fake:\n"
                 "    def __init__(self, client, instructions='', **kw):\n        self.i = instructions\n\n"
                 "    async def run(self, text, **kw):\n"
                 "        name, reply = next((k, v) for k, v in R.items() if 'PROMPT-' + k in self.i)\n"
                 "        calls = [Content.from_function_call(call_id='c', name='route_to', arguments={'target': reply})] if name == 'D' else []\n"
                 "        return types.SimpleNamespace(text=reply, messages=[Message(role='assistant', contents=calls)])\n\n"
                 "M.Agent = Fake\ntry:\n    print('ANSWER=' + json.dumps(asyncio.run(workflow.run_workflow('go'))))\n"
                 "except M.DispatcherFailed as e:\n    print('ANSWER=' + json.dumps(str(e)))\n")
    Path(folder, 't.py').write_text(probe)
    rc, out = run_python(folder)
    assert rc == 0, out
    return json.loads(next(line for line in out.splitlines() if line.startswith('ANSWER='))[7:])


LAYOUTS = ['generate', 'generatePackage', 'generateA2A']


@pytest.mark.parametrize('method', LAYOUTS)
def test_of_two_outputs_reached_the_lowest_id_that_answered_wins(method):
    assert answer(method, False, {'A': 'a', 'B': 'b'}) == 'a', '9 is before 10'
    assert answer(method, False, {'A': '', 'B': 'b'}) == 'b'
    assert answer(method, False, {'A': '', 'B': ''}) == ''


@pytest.mark.parametrize('method', LAYOUTS)
def test_an_output_on_a_branch_not_taken_does_not_count(method):
    assert answer(method, True, {'D': 'B', 'A': 'a', 'B': 'b'}) == 'b'
    assert answer(method, True, {'D': 'A', 'A': 'a', 'B': 'b'}) == 'a'
    assert answer(method, True, {'D': 'B', 'A': 'a', 'B': ''}) == ''
    assert answer(method, True, {'D': '???', 'A': 'a', 'B': 'b'}) == (
        'Error: dispatcher "D" did not route the request. Expected a route_to call with target in [A, B].'), 'the run fails'


@pytest.mark.skipif(php_binary() is None, reason='no PHP binary')
@pytest.mark.parametrize('method', LAYOUTS)
def test_the_two_output_bytes_are_phps(method):
    graph_ = two_outputs(True)
    php = ('require "vendor/autoload.php"; require "tests/Unit/MafPlaybookAndOutputTest.php";'
           ' $c = new ReflectionClass("Quantis\\\\AIPortfolioAssistant\\\\Tests\\\\Unit\\\\MafPlaybookAndOutputTest");'
           ' $t = $c->newInstance("x"); $m = $c->getMethod("generator"); $m->setAccessible(true);'
           ' $method = $argv[1]; echo json_encode($m->invoke($t, json_decode(stream_get_contents(STDIN), true))->$method(9, "3"));')
    r = subprocess.run([php_binary(), '-r', php, '--', method], input=json.dumps(graph_), capture_output=True, text=True,
                       cwd=S.REPO / 'backend', env=dict(os.environ, XDEBUG_MODE='off'), timeout=600)
    assert r.returncode == 0, r.stderr + r.stdout
    theirs = json.loads(r.stdout)
    ours = getattr(generator(two_outputs(True)), method)(9, '3')

    def files(p):
        pairs = {'code': p['code']} if method == 'generate' else S.files_of(p)
        return {n: re.sub(r'Generated:  [^\n]*?by the', 'Generated:  <time> by the', c)
                for n, c in pairs.items() if n.endswith('.py') or n == 'code'}
    assert files(ours) == files(theirs)
