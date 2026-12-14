"""Port of backend/tests/Unit/CopilotCompileTest.php: a workflow compiled while its user chose GitHub Copilot --
the models through the package's own bridge copy (CopilotCompile), its pin, its sign-in variable, its README."""
from __future__ import annotations

import copy
import os
import sqlite3
import tempfile

import pytest

from app.agent_team.services.compiled_package import CompiledPackage
from app.agent_team.services.copilot_compile import CopilotCompile
from app.agent_team.services.lang_graph_package import LangGraphPackage
from app.exceptions import CopilotRefusedException
from app.services.copilot_access import CopilotAccess
from tests.unit import compiler_fixtures as cf
from tests.unit.copilot_compile_support import bridge
from tests.unit.playbook.conftest import SqliteDb

TARGET = {'key': 'adk', 'title': 'Google ADK', 'framework': ['google-adk']}
DISPATCHER_DEMO = cf.WORKFLOWS / 'dispatcher_demo.json'


def analyzed() -> dict:
    """An ADK/MAF/NOOA analysis: two agents on two providers, a playbook, a dispatcher routing with Jev."""
    return {
        'workflow': {'name': 'Copilot demo', 'description': 'Routes a request.'},
        'byId': {
            '1': {'id': '1', 'node_type': 'start', 'config': {'type': 'start'}},
            '2': {'id': '2', 'node_type': 'agent', 'config': {'type': 'agent', 'name': 'Router'}},
            '3': {'id': '3', 'node_type': 'agent', 'config': {'type': 'agent', 'name': 'Writer'}},
        },
        'agents': {
            '2': {'name': 'Router', 'provider': 'claude', 'model': 'claude-sonnet-4-5'},
            '3': {'name': 'Writer', 'provider': 'openai', 'model': 'gpt-5'},
        },
        'playbooks': {'4': {'display': 'Triage', 'provider': 'gemini', 'model': 'gemini-2.5-pro'}},
        'decisions': {'2': {'decision_question': 'q', 'routing_mode': 'jev', 'unclear_branch': '', 'min_confidence': 0.5,
                            'decision': [{'provider': 'jev', 'protocol': 'typesafe', 'url': 'https://jev', 'model': 'j',
                                          'key_env': 'JEV_API_KEY', 'url_env': 'JEV_BASE_URL'}]}},
        'serverSlugs': {},
        'code': {},
        'startDocuments': [],
    }


def package_files(a: dict) -> dict:
    return {f['path']: f['code'] for f in CompiledPackage.files(a, os.path.join(tempfile.gettempdir(), 'no-skills-here'), [], TARGET)}


def test_agents_become_copilot_keeping_models():
    a = CopilotCompile.apply(analyzed())
    assert a['llm_access'] == 'copilot'
    assert [a['agents']['2']['provider'], a['agents']['2']['model']] == ['copilot', 'claude-sonnet-4-5']
    assert [a['agents']['3']['provider'], a['agents']['3']['model']] == ['copilot', 'gpt-5']
    assert [a['playbooks']['4']['provider'], a['playbooks']['4']['model']] == ['copilot', 'gemini-2.5-pro']


def test_the_callers_analysis_is_left_as_it_was():
    before = analyzed()
    CopilotCompile.apply(before)
    assert before == analyzed()


def test_lang_graph_facts_become_copilot_too():
    facts = {'agentData': {'2': {'provider': 'claude', 'model': 'm1', 'dispatch': ['3'], 'routing_mode': 'jev',
                                 'decision': [{'key_env': 'JEV_API_KEY', 'url_env': 'JEV_BASE_URL'}]}},
             'playbookData': {'4': {'provider': 'openai', 'model': 'm2'}}, 'byId': {}}
    f = CopilotCompile.apply(facts)
    ad = f['agentData']['2']
    assert [ad['provider'], ad['model'], ad['routing_mode'], ad['decision']] == ['copilot', 'm1', 'llm', []]
    assert f['playbookData']['4']['provider'] == 'copilot'
    env = LangGraphPackage.envVariables(f)
    assert {'keys': env['keys'], 'decision': env['decision']} == {'keys': {}, 'decision': {}}


def test_dispatcher_routes_llm():
    a = CopilotCompile.apply(analyzed())
    assert a['decisions']['2']['routing_mode'] == 'llm'
    assert a['decisions']['2']['decision'] == []


def test_package_carries_bridge_byte_identical():
    files = package_files(CopilotCompile.apply(analyzed()))
    assert files['copilot_bridge.py'] == bridge()
    single = {f['path']: f['code'] for f in CompiledPackage.singleFiles(CopilotCompile.apply(analyzed()), TARGET, 'copilot_demo_adk.py')}
    assert single['copilot_bridge.py'] == bridge()


def test_keys_package_has_no_bridge():
    files = package_files(analyzed())
    assert 'copilot_bridge.py' not in files
    assert 'copilot' not in files['requirements.txt']
    assert 'ANTHROPIC_API_KEY' in files['.env.example']


def test_requirements_pin_sdk():
    req = package_files(CopilotCompile.apply(analyzed()))['requirements.txt']
    assert 'microsoft-copilot-sdk==2.0.12\n' in req
    for line in ('fastapi>=', 'uvicorn>=', 'certifi\n'):
        assert line in req


def test_env_example_has_copilot_token_no_provider_keys():
    env = package_files(CopilotCompile.apply(analyzed()))['.env.example']
    assert '# COPILOT_GITHUB_TOKEN=' in env
    for key in ('ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'JEV_API_KEY', 'JEV_BASE_URL'):
        assert key not in env


def test_readme_never_contains_token(monkeypatch):
    monkeypatch.setenv('COPILOT_GITHUB_TOKEN', 'github_pat_SECRETVALUE123')
    readme = package_files(CopilotCompile.apply(analyzed()))['README.md']
    assert 'github_pat_SECRETVALUE123' not in readme
    assert 'ANTHROPIC_API_KEY' not in readme
    # Essential setup first: the section right after the title.
    assert readme.startswith('# Copilot demo\n\n## Reaching the models\n')
    assert '`COPILOT_GITHUB_TOKEN`' in readme
    assert 'gh auth login' in readme
    # One Python minimum (the bridge's), and no promise that the editor wrote the token.
    assert readme.count('Python 3.11 or newer') == 1
    assert '3.10' not in readme
    assert 'editor writes' not in readme
    # Review M4: the bridge's state (session transcripts) stays out of a shared folder; Thinking is not passed on.
    assert 'add `.copilot/` to `.gitignore`' in readme
    assert "A node's Thinking setting has no effect through GitHub Copilot: the bridge does not pass it to the model." in readme


def test_embedding_node_refused():
    a = analyzed()
    a['byId']['5'] = {'id': '5', 'node_type': 'vectorstore', 'config': {'type': 'vectorstore', 'name': 'Store chunks'}}
    with pytest.raises(CopilotRefusedException) as e:
        CopilotCompile.apply(a)
    assert '"Store chunks"' in str(e.value)
    assert CopilotAccess.NO_EMBEDDINGS in str(e.value)


def test_embedding_setting_refused_and_named_by_node_id():
    a = analyzed()
    a['byId']['6'] = {'id': '6', 'node_type': 'agent', 'config': {'type': 'agent', 'embedding': ' text-embedding-3 '}}
    with pytest.raises(CopilotRefusedException, match='^"node 6" needs embeddings. '):
        CopilotCompile.apply(a)


def mode_db(chosen: list) -> SqliteDb:
    """users 7 (a person) and 9 (the robot); workflow 1 is the person's, 2 the robot's; chosen: who chose Copilot."""
    conn = sqlite3.connect(':memory:')
    conn.row_factory = sqlite3.Row
    conn.execute('CREATE TABLE users (id INTEGER PRIMARY KEY, kind TEXT)')
    conn.execute("INSERT INTO users VALUES (7, 'person'), (9, 'service')")
    conn.execute('CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY, user_id INTEGER)')
    conn.execute('INSERT INTO agent_workflows VALUES (1, 7), (2, 9)')
    conn.execute('CREATE TABLE user_api_keys (user_id INTEGER, provider TEXT, api_key TEXT, enabled INTEGER)')
    for u in chosen:
        conn.execute("INSERT INTO user_api_keys VALUES (?, 'copilot', '', 1)", [u])
    conn.commit()
    return SqliteDb(conn)


def test_mode_follows_the_caller_for_their_own_workflow():
    cfg = {'edition': 'individual'}
    assert CopilotCompile.mode(mode_db([7]), cfg, 1, 7) == 'copilot'
    assert CopilotCompile.mode(mode_db([9]), cfg, 1, 7) == 'keys'


def test_mode_follows_the_robot_for_a_robot_workflow(monkeypatch):
    # Individual edition: the robot has no choice of its own, it follows the person (CopilotAccess.isChosen).
    cfg = {'edition': 'individual'}
    assert CopilotCompile.mode(mode_db([7]), cfg, 2, 7) == 'copilot'
    assert CopilotCompile.mode(mode_db([]), cfg, 2, 7) == 'keys'
    assert CopilotCompile.mode(mode_db([9]), cfg, 2, 7) == 'keys'
    # Elsewhere (developer opt-in) the robot's own row decides.
    monkeypatch.setenv('COPILOT_DEV_SHARED_SIGNIN', '1')
    assert CopilotCompile.mode(mode_db([9]), {'edition': 'corporate'}, 2, 7) == 'copilot'
    assert CopilotCompile.mode(mode_db([7]), {'edition': 'corporate'}, 2, 7) == 'keys'


def test_mode_is_keys_where_copilot_is_not_offered(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN', raising=False)
    assert CopilotCompile.mode(mode_db([7]), {'edition': 'corporate'}, 1, 7) == 'keys'


# ---- through the real generator entry points (the dispatcher_demo compiler fixture, in-memory sqlite) ----

def _demo_package(target: str, mode: str | None) -> dict:
    fx = cf.load(DISPATCHER_DEMO)
    gen = cf.generator(fx, target)
    if mode is not None:
        gen.withLlmAccess(mode)
    return gen.generatePackage(int(fx['workflow']['id']), str(fx.get('user_id') or '3'))


@pytest.mark.parametrize('target', ['adk', 'maf', 'nooa'])
def test_generator_package_in_copilot_mode(target):
    files = {f['path']: f['code'] for f in _demo_package(target, CopilotCompile.MODE)['files']}
    assert files['copilot_bridge.py'] == bridge()
    assert 'microsoft-copilot-sdk==2.0.12\n' in files['requirements.txt']
    assert 'DEEPSEEK_API_KEY' not in files['.env.example']


@pytest.mark.parametrize('target', ['adk', 'maf', 'nooa'])
def test_generator_package_in_keys_mode_unchanged(target):
    plain = _demo_package(target, None)
    keys = _demo_package(target, 'keys')
    strip = cf.normalize
    assert [(f['path'], strip(f['code'])) for f in plain['files']] == [(f['path'], strip(f['code'])) for f in keys['files']]
    assert 'copilot_bridge.py' not in [f['path'] for f in plain['files']]


def test_lang_graph_package_in_copilot_mode():
    fx = cf.load(DISPATCHER_DEMO)
    gen = cf.generator(fx, 'langgraph').withLlmAccess(CopilotCompile.MODE)
    files = {f['path']: f['code'] for f in gen.generate(int(fx['workflow']['id']), None, {'modular': True})['files']}
    assert files['copilot_bridge.py'] == bridge()
    assert 'microsoft-copilot-sdk==2.0.12\n' in files['requirements.txt']
    assert '# COPILOT_GITHUB_TOKEN=' in files['.env.example']
    assert 'DEEPSEEK_API_KEY' not in files['.env.example']


def test_apply_with_list_levels_and_missing_keys():
    """PHP arrays: an absent level stays absent; a list level is rewritten entry by entry."""
    a = CopilotCompile.apply({'byId': [], 'agents': [{'provider': 'claude', 'model': 'm'}]})
    assert a == {'byId': [], 'agents': [{'provider': 'copilot', 'model': 'm'}], 'llm_access': 'copilot'}
    assert copy.deepcopy(a) == a
