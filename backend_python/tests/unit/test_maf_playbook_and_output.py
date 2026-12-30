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
