"""Port of backend/tests/Unit/CodeNodeExecutorTest.php.

Runs the real Node launcher (backend/scripts/code_node_run.mjs + frontend/assets/py + the vendored Pyodide, the
files the PHP backend runs) in a subprocess -- a local process, no MCP server or network needed for these cases.
Node is CODE_NODE_NODE, else /usr/local/bin/node, else node from PATH.
"""
from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import time
from pathlib import Path

import pytest

from app.agent_team.services.code_node_executor import OLD_NODE_ERROR, CodeNodeExecutor
from app.agent_team.services.workflow_graph_repository import WorkflowGraphRepository
from app.code_component.code_component_store import CodeComponentStore
from tests.unit.code_component_schema import POLL, jenc, schema_db
from tests.unit.playbook.conftest import sqlite_db

MCP_DDL = 'CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)'


def _node_bin() -> str:
    return os.environ.get('CODE_NODE_NODE') or ('/usr/local/bin/node' if os.access('/usr/local/bin/node', os.X_OK) else 'node')


def _db():
    db = sqlite_db(MCP_DDL)
    db.execute("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES "
               "('3', 'Outlook', 'http://127.0.0.1:9/mcp', '{\"X-Outlook-Account\":\"k\"}', 1)")
    return db


def _exec(config=None) -> CodeNodeExecutor:
    return CodeNodeExecutor(_db(), {**(config or {}), 'code_nodes': {'node': _node_bin()}})


def _assert_ran(out):
    assert out['result']['ok'], str(out['result'].get('error') or '')


def _stub(tmp_path, body: str) -> str:
    """A stand-in for Node: a shell script with body."""
    stub = tmp_path / 'node'
    stub.write_text(f'#!/bin/sh\n{body}\n')
    stub.chmod(stub.stat().st_mode | stat.S_IEXEC)
    return str(stub)


ONE = "def run(i, c):\n    return {'route': 'a', 'output': 1}\n"


def _node(code: str, servers=None, exits=None) -> dict:
    return {'id': 2, 'node_type': 'code', 'config': {'name': 'C', 'code': code, 'exits': exits or ['a', 'b'],
                                                     'mcp_servers': servers or [], 'timeout_s': 5}}


def test_runs_the_harness():
    code = "def run(input, call_tool):\n    return {'route': 'b', 'output': input.upper()}\n"
    out = _exec().run(_node(code), [], [2], '3', [{'name': 'start', 'text': 'hi', 'start': True}], 'hi')
    _assert_ran(out)
    assert out['result']['route'] == 'b'
    assert out['result']['output_text'] == 'HI'


def test_config_args_reach_the_code_as_the_args_global():
    code = "def run(input, call_tool):\n    return {'route': 'a', 'output': [ARGS.get('tag'), ARGS.get('version') + 1]}\n"
    node = _node(code)
    node['config']['args'] = {'tag': 'okta-reset', 'version': 2}
    out = _exec().run(node, [], [2], '3', [], '')
    _assert_ran(out)
    assert out['result']['output_text'] == '["okta-reset", 3]'
    out = _exec().run(_node("def run(i, c):\n    return {'route': 'a', 'output': ARGS}\n"), [], [2], '3', [], '')
    _assert_ran(out)
    assert out['result']['output_text'] == '{}'


def test_request_carries_arg_decls():
    # The declared default reaches ARGS only when the request carries arg_decls; the parent's meta fills {m}.
    code = "def run(input, call_tool):\n    return {'route': 'a', 'output': [ARGS['folder'], ARGS['v']]}\n"
    node = _node(code)
    node['config']['args'] = {'folder': '', 'v': 'x/{m}'}
    node['config']['arg_decls'] = [{'name': 'folder', 'default': 'Inbox', 'required': True}, {'name': 'v'}]
    out = _exec().run(node, [], [2], '3', [{'name': 'P', 'text': '{"meta":{"m":"V"}}'}], '')
    _assert_ran(out)
    assert out['result']['output_text'] == '["Inbox", "x/V"]'
    assert out['data']['arg_decls'] == node['config']['arg_decls']


def test_unknown_server_is_refused_before_running():
    with pytest.raises(RuntimeError, match='is not one of your MCP servers'):
        _exec().run(_node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n", ['Nope']), [], [2], '3', [], '')


def test_switched_off():
    assert CodeNodeExecutor.enabled({}) is True
    assert CodeNodeExecutor.enabled({'code_nodes': {'server_side': False}}) is False


def test_own_server_beats_global_on_name_clash():
    db = sqlite_db(MCP_DDL)
    db.execute("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES (NULL, 'Outlook', 'http://global/mcp', NULL, 1)")
    db.execute("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('3', 'Outlook', 'http://own/mcp', NULL, 1)")
    db.execute("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES (NULL, 'Shared', 'http://shared/mcp', NULL, 1)")
    db.execute("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('9', 'Other', 'http://other/mcp', NULL, 1)")
    servers = CodeNodeExecutor(db, {})._servers('3')
    assert servers['outlook']['url'] == 'http://own/mcp'
    assert servers['shared']['url'] == 'http://shared/mcp'
    assert 'other' not in servers


def test_runner_failure_becomes_an_error_result():
    out = CodeNodeExecutor(_db(), {'code_nodes': {'node': '/usr/bin/false'}}).run(
        _node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n"), [], [2], '3', [], '')
    assert out['result']['ok'] is False
    assert 'code node runner failed' in out['result']['error']


def test_runaway_code_is_stopped_with_a_timeout_error():
    node = _node("def run(i, c):\n    while True:\n        pass\n")
    node['config']['timeout_s'] = 1
    t = time.time()
    out = _exec().run(node, [], [2], '3', [], '')
    # Pyodide has no threads (threaded=False): the loop never ends by itself, the executor kills it.
    # Killed at timeout_s + KILL_GRACE_S (5) + PYODIDE_START_S (20).
    assert out['result'] == {'ok': False, 'error': 'code node timed out after 26s (process killed)', 'stdout': '', 'tool_calls': []}
    assert time.time() - t < 30


def test_a_slow_start_does_not_kill_a_node_that_ends_just_inside_its_timeout(tmp_path):
    """The kill clock starts at spawn, the node's own timeout once Pyodide has loaded: a slow start (a Node that takes
    6 s to start, as on a cold disk) must not cost a node that uses nearly all of its timeout_s its error exit."""
    stub = _stub(tmp_path, f"sleep 6; exec '{shutil.which(_node_bin())}' \"$@\"")
    code = ("import time\ndef run(i, c):\n    end = time.monotonic() + 1.7\n    while time.monotonic() < end:\n        pass\n"
            "    return {'route': 'b', 'output': 'gave up'}\n")
    node = _node(code)
    node['config']['timeout_s'] = 2
    out = CodeNodeExecutor(_db(), {'code_nodes': {'node': stub}}).run(node, [], [2], '3', [], '')
    _assert_ran(out)
    assert out['result']['route'] == 'b'
    assert out['result']['output_text'] == 'gave up'


def test_a_path_a_parent_file_carries_is_never_staged(tmp_path):
    """An upstream node can put any `path` on a file it passes on (final review C-1: two plain code nodes read a
    server file). Only a path the executor derives from a node-output ref under the run folder is staged."""
    (tmp_path / 'run').mkdir()
    (tmp_path / 'secret.txt').write_text('SERVER-SECRET')
    parents = [{'name': 'A', 'text': 'here', 'files': [
        {'name': 'loot.txt', 'ref': 'anything', 'path': str(tmp_path / 'secret.txt')},
        {'name': 'loot2.txt', 'ref': 'node-output:/missing.txt', 'path': str(tmp_path / 'secret.txt')}]}]
    code = "def run(input, call_tool):\n    return {'route': 'a', 'output': repr([f.get('path') for f in input['files']])}\n"
    for run_folder in (str(tmp_path / 'run'), None):
        out = _exec().run(_node(code), [], [2], '3', parents, '', run_folder)
        _assert_ran(out)
        assert out['result']['output_text'] == '[None, None]'


def test_a_ref_that_links_out_of_the_run_folder_is_not_staged(tmp_path):
    (tmp_path / 'run').mkdir()
    (tmp_path / 'secret.txt').write_text('SERVER-SECRET')
    os.symlink(tmp_path / 'secret.txt', tmp_path / 'run' / 'link.txt')
    (tmp_path / 'run' / 'own.txt').write_text('mine')
    parents = [{'name': 'A', 'text': '', 'files': [{'name': 'link.txt', 'ref': 'node-output:/link.txt'},
                                                   {'name': 'own.txt', 'ref': 'node-output:/own.txt'}]}]
    out = CodeNodeExecutor.withFilePaths(parents, str(tmp_path / 'run'))
    assert 'path' not in out[0]['files'][0]
    assert out[0]['files'][1]['path'] == os.path.realpath(tmp_path / 'run' / 'own.txt')


def test_child_that_never_stops_is_killed_by_the_executor(tmp_path):
    stub = _stub(tmp_path, 'exec sleep 60')
    node = _node(ONE)
    node['config']['timeout_s'] = 1
    t = time.time()
    out = CodeNodeExecutor(_db(), {'code_nodes': {'node': stub}}).run(node, [], [2], '3', [], '')
    assert out['result']['ok'] is False
    assert '(process killed)' in out['result']['error']
    assert time.time() - t < 1 + 5 + 20 + 3


def test_missing_node_gives_the_node_message():
    out = CodeNodeExecutor(_db(), {'code_nodes': {'node': '/nonexistent/bin/node'}}).run(_node(ONE), [], [2], '3', [], '')
    assert out['result'] == {'ok': False, 'error': OLD_NODE_ERROR, 'stdout': '', 'tool_calls': []}
    assert OLD_NODE_ERROR == 'code nodes on this server need Node.js 22.13 or later (set CODE_NODE_NODE to its path)'


def test_node_older_than_22_13_gives_the_node_message(tmp_path):
    # What Node 20 / 22.12 prints for --permission, before any script runs.
    stub = _stub(tmp_path, 'echo "$0: bad option: --permission" >&2; exit 9')
    out = CodeNodeExecutor(_db(), {'code_nodes': {'node': stub}}).run(_node(ONE), [], [2], '3', [], '')
    assert out['result']['error'] == OLD_NODE_ERROR


def test_the_launcher_gets_no_backend_variable(tmp_path, monkeypatch):
    monkeypatch.setenv('CN_PROBE_SECRET', 's3cret')
    stub = _stub(tmp_path, 'env >&2; exit 1')
    err = CodeNodeExecutor(_db(), {'code_nodes': {'node': stub}}).run(_node(ONE), [], [2], '3', [], '')['result']['error']
    assert 's3cret' not in err
    names = [line.split('=')[0] for line in err[len('code node runner failed: '):].strip().split('\n')]
    assert [n for n in names if n not in ('PATH', 'SYSTEMROOT', 'PWD', 'SHLVL', '_')] == [], err   # sh adds PWD, SHLVL, _


def test_an_input_file_with_a_comma_is_refused(tmp_path):
    (tmp_path / 'a,b.txt').write_text('x')
    parents = [{'name': 'P', 'text': '', 'files': [{'name': 'a,b.txt', 'ref': 'node-output:/a,b.txt'}]}]
    out = _exec().run(_node(ONE), [], [2], '3', parents, '', str(tmp_path))
    assert out['result']['ok'] is False
    assert 'a,b.txt' in out['result']['error'] and 'comma' in out['result']['error']


def test_an_input_file_is_read_in_the_launcher(tmp_path):
    (tmp_path / 'note.txt').write_text('from disk')   # macOS: under the /var -> /private/var symlink
    parents = [{'name': 'P', 'text': '', 'files': [{'name': 'note.txt', 'ref': 'node-output:/note.txt'}]}]
    code = "def run(input, call_tool):\n    f = input['files'][0]\n    return {'route': 'a', 'output': f['path'] + '=' + open(f['path']).read()}\n"
    out = _exec().run(_node(code), [], [2], '3', parents, '', str(tmp_path))
    _assert_ran(out)
    assert out['result']['output_text'] == '/scratch/input/P/note.txt=from disk'


def test_component_node_from_the_store_runs_in_the_launcher():
    db = schema_db()
    db.execute('CREATE TABLE playbooks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, pkey TEXT, title TEXT, text TEXT, updated_at TEXT)')
    db.execute(MCP_DDL)
    db.execute("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('3', 'Outlook', 'http://127.0.0.1:9/mcp', NULL, 1)")
    db.execute("INSERT INTO agent_workflows (user_id, name) VALUES ('3', 'Mail triage')")
    code = "import sys\ndef run(input, call_tool):\n    return {'route': 'no_mail', 'output': sys.platform}"
    cid = CodeComponentStore(db).save(3, None, {**POLL, 'code': code})['id']
    db.execute('INSERT INTO workflow_nodes (workflow_id, node_type, config) VALUES (1, ?, ?)',
               ['code', jenc({'name': 'Poll', 'code_component_id': cid})])
    node = WorkflowGraphRepository(db).getNodes(1)[0]
    out = CodeNodeExecutor(db, {'code_nodes': {'node': _node_bin()}}).run(node, [], [node['id']], '3', [], '')
    _assert_ran(out)
    assert out['result']['route'] == 'no_mail'
    assert out['result']['output_text'] == 'emscripten'   # Pyodide, not the host's Python


def test_node_flags_are_the_launchers_own(tmp_path):
    root = Path(__file__).resolve().parents[3]
    (tmp_path / 'in.txt').write_text('x')
    args = [str(root / 'backend/scripts'), str(root / 'frontend/assets/py'), str(root / 'frontend/vendor/pyodide/v0.27.7'),
            [str(tmp_path / 'in.txt'), str(tmp_path) + '//sub/../in.txt', str(tmp_path / 'missing.txt'), '/tmp/x/',
             'rel/file.txt', str(tmp_path / 'in.txt')]]
    js = 'import(process.argv[1]).then((m) => process.stdout.write(JSON.stringify(m.nodeFlags(...JSON.parse(process.argv[2])))))'
    p = subprocess.run([_node_bin(), '--input-type=module', '-e', js, (root / 'backend/scripts/code_node_run.mjs').as_uri(),
                        json.dumps(args)], capture_output=True, text=True)
    assert CodeNodeExecutor.nodeFlags(*args) == json.loads(p.stdout), p.stderr
