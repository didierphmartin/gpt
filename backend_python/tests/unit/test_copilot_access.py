"""Port of backend/tests/Unit/CopilotAccessTest.php.

The per-user choice "GitHub Copilot": an enabled user_api_keys row with provider 'copilot'. With it, every chat
provider resolves to the copilot bridge, the model stays the one the caller would have used, and nothing can fall
back to a provider key.
"""
from __future__ import annotations

import copy
import json

import pytest

from app.ai_portfolio_assistant import AIPortfolioAssistant
from app.config_.configuration import Configuration
from app.agent_team.services.copilot_compile import CopilotCompile
from app.exceptions import CopilotChoiceUnknownException, ProviderException
from app.providers.custom_provider import CustomProvider
from app.services.copilot_access import CopilotAccess
from app.services.llm_provider_resolver import LLMProviderResolver
from app.services.robot_account import RobotAccount
from tests.unit.playbook.conftest import sqlite_db
from tests.unit.copilot_support import ROBOT, USER, FakeServer, closed_port_url, copilot_db

OK_HELLO = '{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}]}'


@pytest.fixture(autouse=True)
def offered(monkeypatch):
    """These tests exercise routing: Copilot is offered (developer opt-in; editions are covered by
    test_copilot_settings_routes)."""
    monkeypatch.setenv('COPILOT_DEV_SHARED_SIGNIN', '1')


@pytest.fixture
def servers():
    made = []
    yield made
    for s in made:
        s.close()


def rows(db, user_id):
    return db.fetch_all('SELECT provider, api_key, enabled FROM user_api_keys WHERE user_id = ?', [user_id])


def base_config():
    return {
        'copilot_bridge_url': 'http://127.0.0.1:8792',
        'claude': {'api_key': 'sk-ant-x', 'model': 'claude-sonnet-5.5'},
        'providers': {
            'gemini': {'base_url': 'https://g.example', 'api_key': 'g', 'model': 'gemini-4-hydrogen'},
            'glm': {'base_url': 'https://glm.example', 'api_key': 'z', 'model': 'glm-5.2'},
        },
    }


def test_not_chosen_leaves_config_alone():
    db = copilot_db()
    config = base_config()
    assert CopilotAccess.isChosen(db, USER) is False
    assert CopilotAccess.apply(db, config, USER) == config
    assert CopilotAccess.apply(db, config, None) == config
    assert CopilotAccess.isActive(config) is False


def test_chosen_adds_copilot_provider_and_access():
    db = copilot_db()
    CopilotAccess.choose(db, USER, True)
    assert CopilotAccess.isChosen(db, USER) is True
    config = base_config()
    out = CopilotAccess.apply(db, config, USER)
    assert out['llm_access'] == 'copilot'
    assert out['providers']['copilot'] == {
        'name': 'GitHub Copilot',
        'base_url': 'http://127.0.0.1:8792/v1',
        'api_key': 'copilot',
        'api_format': 'openai',
        'supports_tools': True,
        'streaming': True,
    }
    assert CopilotAccess.isActive(out) is True
    assert config == base_config(), 'the input config is not changed (PHP arrays are values)'
    # Another user is not affected.
    assert CopilotAccess.apply(db, base_config(), 8) == base_config()


def test_disabled_row_is_not_a_choice():
    db = copilot_db()
    db.execute("INSERT INTO user_api_keys (user_id, provider, api_key, enabled) VALUES (?, 'copilot', '', 0)", [USER])
    assert CopilotAccess.isChosen(db, USER) is False


def test_apply_db_settings_calls_apply_last():
    db = copilot_db()
    # No system_llm_settings table (and no SHOW TABLES on sqlite): the resolver logs and keeps the input;
    # the Copilot choice is still applied.
    CopilotAccess.choose(db, USER, True)
    out = LLMProviderResolver.applyDbSettings(db, base_config(), userId=USER)
    assert out['llm_access'] == 'copilot'
    assert 'copilot' in out['providers']
    # Without a user id (callers not yet wired): Copilot stays off.
    assert 'llm_access' not in LLMProviderResolver.applyDbSettings(db, base_config())


def test_bridge_url_prefers_config_then_env_then_default(monkeypatch):
    assert CopilotAccess.bridgeUrl({'copilot_bridge_url': 'http://copilot:8792'}) == 'http://copilot:8792'
    monkeypatch.setenv('COPILOT_BRIDGE_URL', 'http://env:1')
    assert CopilotAccess.bridgeUrl({}) == 'http://env:1'
    monkeypatch.delenv('COPILOT_BRIDGE_URL')
    assert CopilotAccess.bridgeUrl({}) == 'http://127.0.0.1:8792'


def test_choose_writes_only_that_users_row():
    for _edition in ('', 'individual', 'corporate'):
        db = copilot_db()
        CopilotAccess.choose(db, USER, True)
        assert rows(db, USER) == [{'provider': 'copilot', 'api_key': '', 'enabled': 1}]
        assert rows(db, ROBOT) == []
        # Choosing again is harmless; switching off removes the row.
        CopilotAccess.choose(db, USER, True)
        CopilotAccess.choose(db, USER, False)
        assert rows(db, USER) == []


def db_without_robot():
    """The person but no robot yet, and what RobotAccount.ensure() writes."""
    return sqlite_db(
        'CREATE TABLE user_api_keys (user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,'
        ' enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, provider))',
        'CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, first_name TEXT, last_name TEXT,'
        ' password TEXT, provider TEXT, role TEXT, kind TEXT, email_verified INTEGER)',
        'CREATE TABLE packages (role TEXT, name TEXT, builtin INTEGER, capabilities TEXT)',
        f"INSERT INTO users (id, email, kind) VALUES ({USER}, 'me@x', 'user')")


def test_robot_created_after_the_choice_follows_the_person_on_individual(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN')
    individual = {'edition': 'individual'}
    db = db_without_robot()
    CopilotAccess.choose(db, USER, True)
    robot = RobotAccount.ensure(db)

    assert CopilotAccess.isRouted(db, individual, robot) is True
    assert rows(db, robot) == [], 'derived, never copied'
    assert CopilotAccess.apply(db, individual, robot).get('llm_access') == 'copilot'

    CopilotAccess.choose(db, USER, False)
    assert CopilotAccess.isRouted(db, individual, robot) is False


def test_robot_never_derives_outside_individual():
    db = db_without_robot()
    CopilotAccess.choose(db, USER, True)
    robot = RobotAccount.ensure(db)
    # Developer opt-in (fixture): Copilot is offered, but the robot has no choice of its own.
    for config in ({'edition': ''}, {'edition': 'corporate'}):
        assert CopilotAccess.isRouted(db, config, robot) is False
    assert CopilotAccess.isRouted(db, {'edition': 'corporate'}, USER) is True


class FailingDb:
    """Reads of the Copilot choice (user_api_keys) fail; workflow 5 is the person's; every call is counted."""

    def __init__(self):
        self.calls = 0

    def fetch_one(self, sql, params=None):
        self.calls += 1
        if 'user_api_keys' in sql:
            raise ConnectionError('(2003, "Can\'t connect to MySQL server")')
        if 'agent_workflows' in sql:
            return {'user_id': USER}
        return None

    def fetch_all(self, sql, params=None):
        self.calls += 1
        if 'user_api_keys' in sql:
            raise ConnectionError('(2003, "Can\'t connect to MySQL server")')
        return []


def assert_choice_unknown(call):
    with pytest.raises(CopilotChoiceUnknownException) as info:
        call()
    e = info.value
    assert str(e) == "Couldn't read your AI-model choice (GitHub Copilot or provider keys). Try again in a moment."
    assert e.response() == {'success': False, 'error': str(e), 'code': 'COPILOT_CHOICE_UNKNOWN', 'status_code': 503}


def test_unreadable_choice_fails_closed(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN')
    db = FailingDb()
    individual = {'edition': 'individual', **base_config()}
    assert_choice_unknown(lambda: CopilotAccess.isRouted(db, individual, USER))
    assert_choice_unknown(lambda: CopilotAccess.apply(db, individual, USER))
    assert_choice_unknown(lambda: CopilotAccess.refuseIfChosen(db, individual, USER, CopilotAccess.NO_VOICE))
    assert_choice_unknown(lambda: CopilotCompile.mode(db, individual, 5, USER))
    # A guest has no choice to read.
    assert CopilotAccess.apply(db, individual, None) == individual


def test_unreadable_choice_never_touches_the_db_where_copilot_is_not_offered(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN')
    db = FailingDb()
    for edition in ('', 'corporate'):
        config = {'edition': edition, **base_config()}
        assert CopilotAccess.apply(db, config, USER) == config
        assert CopilotAccess.isRouted(db, config, USER) is False
        CopilotAccess.refuseIfChosen(db, config, USER, CopilotAccess.NO_VOICE)
        assert CopilotCompile.mode(db, config, 5, USER) == 'keys'
    assert db.calls == 0


def test_config_without_edition_reads_gpt_edition_from_the_environment(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN')
    db = copilot_db()
    CopilotAccess.choose(db, USER, True)
    config = base_config()   # no 'edition' key
    monkeypatch.delenv('GPT_EDITION', raising=False)
    assert CopilotAccess.isRouted(db, config, USER) is False
    monkeypatch.setenv('GPT_EDITION', 'individual')
    assert CopilotAccess.isRouted(db, config, USER) is True
    assert CopilotAccess.apply(db, config, USER)['llm_access'] == 'copilot'
    # An explicit edition still wins.
    assert CopilotAccess.isRouted(db, {'edition': '', **config}, USER) is False


def test_chat_with_an_unreadable_choice_is_503_and_builds_no_provider(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN')
    import app.controllers.chat_controller as chat_module
    from app.controllers.chat_controller import ChatController
    from app.support.http import controller_error_response
    built = []
    monkeypatch.setattr(chat_module, 'AIPortfolioAssistant', lambda *a, **k: built.append(a))
    db = copilot_db()
    real = db.fetch_one

    def fetch_one(sql, params=None):
        if 'user_api_keys' in sql and 'copilot' in (params or []):
            raise ConnectionError('(2003, "Can\'t connect to MySQL server")')
        return real(sql, params)
    db.fetch_one = fetch_one
    config = {'edition': 'individual', 'copilot_bridge_url': closed_port_url(),
              'claude': {'api_key': 'sk-ant-x', 'model': 'claude-sonnet-5.5', 'base_url': closed_port_url()}}
    controller = ChatController(db, config)
    with pytest.raises(CopilotChoiceUnknownException) as info:
        controller.chat({'user_id': str(USER), 'body': {'message': 'hi', 'provider': 'claude', 'stream': False},
                         'headers': {}, 'auth_type': 'jwt'})
    assert built == [], 'no provider built'
    resp = controller_error_response(info.value)
    assert resp.status_code == 503
    assert json.loads(resp.body) == {'success': False, 'code': 'COPILOT_CHOICE_UNKNOWN',
                                     'error': CopilotChoiceUnknownException.MESSAGE}


def test_choose_keeps_the_users_other_keys():
    db = copilot_db()
    db.execute("INSERT INTO user_api_keys (user_id, provider, api_key) VALUES (?, 'claude', 'sk-x')", [USER])
    CopilotAccess.choose(db, USER, True)
    CopilotAccess.choose(db, USER, False)
    assert rows(db, USER) == [{'provider': 'claude', 'api_key': 'sk-x', 'enabled': 1}]


def copilot_assistant(config=None) -> AIPortfolioAssistant:
    db = copilot_db()
    CopilotAccess.choose(db, USER, True)
    return AIPortfolioAssistant(CopilotAccess.apply(db, config if config is not None else base_config(), USER))


def assert_is_copilot(p, base_url='http://127.0.0.1:8792/v1'):
    assert isinstance(p, CustomProvider)
    assert p.getName() == 'copilot'
    assert p.getDisplayName() == 'GitHub Copilot'
    assert p.baseUrl == base_url


def test_route_all_to_returns_copilot_for_any_name():
    llm = copilot_assistant().getLLMManager()
    for name in ('copilot', 'claude', 'gemini', 'anthropic', 'openai', 'never-configured'):
        assert_is_copilot(llm.getProvider(name))
    assert_is_copilot(llm.getDefaultProvider())
    assert llm.getAvailableProviders() == ['copilot']
    assert llm.isProviderAvailable('openai') is True
    assert list(llm.getProviderInfo().keys()) == ['copilot']
    assert llm.getProviderInfo('claude')['name'] == 'copilot'

    # One copy per name: the same name gives the same object, another name another one.
    assert llm.getProvider('claude') is llm.getProvider('claude')
    assert llm.getProvider('claude') is not llm.getProvider('gemini')


def test_routed_provider_keeps_the_named_providers_model():
    llm = copilot_assistant().getLLMManager()
    assert llm.getProvider('claude').getModel() == 'claude-sonnet-5.5'
    assert llm.getProvider('gemini').getModel() == 'gemini-4-hydrogen'
    assert llm.getProvider('glm').getModel() == 'glm-5.2'
    # No model of its own: never a copilot default.
    assert llm.getProvider('copilot').getModel() == ''

    # A caller's own setModel after getProvider (AgentRunner, ChatController) stands.
    llm.getProvider('claude').setModel('gpt-6.1-terra')
    assert llm.getProvider('claude').getModel() == 'gpt-6.1-terra'


def test_no_routing_without_copilot():
    llm = AIPortfolioAssistant(base_config()).getLLMManager()
    assert llm.getProvider('copilot') is None
    assert llm.getProvider('claude') is not llm.getProvider('gemini')


def test_bridge_down_gives_not_connected_message():
    db = copilot_db()
    CopilotAccess.choose(db, USER, True)
    config = CopilotAccess.apply(db, {'copilot_bridge_url': closed_port_url()}, USER)
    provider = CustomProvider(Configuration(config), 'copilot')
    provider.setModel('claude-sonnet-5.5')
    with pytest.raises(ProviderException) as e:
        provider.chat('hi', [], {'tools': []})
    assert e.value.getMessage() == CopilotAccess.NOT_CONNECTED
    assert e.value.isExplained() is True


def test_bridge_down_through_llm_manager_gives_not_connected_message():
    assistant = copilot_assistant({**base_config(), 'copilot_bridge_url': closed_port_url()})
    with pytest.raises(ProviderException) as e:
        assistant.getLLMManager().chat('hi', [], {'provider': 'claude', 'tools': []})
    assert e.value.getMessage() == CopilotAccess.NOT_CONNECTED


def routed_assistant(url: str) -> AIPortfolioAssistant:
    return copilot_assistant({**base_config(), 'copilot_bridge_url': url})


def test_bridge_signed_out_gives_not_connected_message(servers):
    bridge = FakeServer.fixed(401, '{"error":{"message":"not signed in"}}')
    servers.append(bridge)
    with pytest.raises(ProviderException) as e:
        routed_assistant(bridge.url).getLLMManager().chat('hi', [], {'provider': 'gemini', 'tools': []})
    assert e.value.getMessage() == CopilotAccess.NOT_CONNECTED


def test_model_not_in_plan_passes_through_with_its_text(servers):
    bridge = FakeServer.fixed(400, '{"error":{"message":"model \\"claude-sonnet-4-5\\" is not in this Copilot plan","type":"invalid_request_error"}}')
    servers.append(bridge)
    with pytest.raises(ProviderException) as e:
        routed_assistant(bridge.url).getLLMManager().chat(
            'hi', [], {'provider': 'claude', 'model': 'claude-sonnet-4-5', 'tools': []})
    assert e.value.getMessage() == 'model "claude-sonnet-4-5" is not in this Copilot plan'
    assert e.value.getHttpStatusCode() == 400


def last_model(server: FakeServer) -> str:
    return server.requests[-1]['body']['model']


def test_routed_chat_sends_the_callers_model_verbatim(servers):
    bridge = FakeServer.fixed(200, OK_HELLO)
    servers.append(bridge)
    llm = routed_assistant(bridge.url).getLLMManager()

    # The named provider's configured model when the caller names none.
    r = llm.chat('hi', [], {'provider': 'gemini', 'tools': []})
    assert r['text'] == 'hello'
    assert last_model(bridge) == 'gemini-4-hydrogen'
    assert bridge.requests[-1]['path'] == '/v1/chat/completions'

    # options['model'] wins.
    llm.chat('hi', [], {'provider': 'claude', 'model': 'kimi-k3', 'tools': []})
    assert last_model(bridge) == 'kimi-k3'

    # Not a leftover from the previous call: back to claude's own model.
    llm.chat('hi', [], {'provider': 'claude', 'tools': []})
    assert last_model(bridge) == 'claude-sonnet-5.5'

    # A caller that did getProvider()+setModel() keeps its model.
    llm.getProvider('glm').setModel('grok-4.7')
    llm.chat('hi', [], {'provider': 'glm', 'tools': []})
    assert last_model(bridge) == 'grok-4.7'


def test_routed_stream_chat_goes_to_copilot_with_the_named_model(servers):
    bridge = FakeServer.fixed(200, OK_HELLO.replace('hello', 'streamed'))
    servers.append(bridge)
    chunks = []
    r = routed_assistant(bridge.url).getLLMManager().streamChat('hi', chunks.append, [], {'provider': 'gemini', 'tools': []})
    assert chunks == ['streamed']
    assert r['provider_used'] == 'copilot'
    assert last_model(bridge) == 'gemini-4-hydrogen'


class _SilentSse:
    """A streaming client that drops what it is sent."""

    def __getattr__(self, name):
        return lambda *a, **k: None


ROLE_FRAME = ('{"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant",'
              '"content":""},"finish_reason":null}]}')


@pytest.mark.parametrize('error,message,status', [
    ('{"message":"You have exceeded your premium request allowance","type":"api_error"}',
     'You have exceeded your premium request allowance', 502),
    ('{"message":"bad tool schema","type":"invalid_request_error"}', 'bad tool schema', 400),
])
def test_stream_error_frame_is_a_provider_error_with_the_bridges_message(servers, error, message, status):
    """Review I3: the bridge streams the role, then an error frame (no [DONE])."""
    bridge = FakeServer.fixed(200, f'data: {ROLE_FRAME}\n\ndata: {{"error":{error}}}\n\n')
    servers.append(bridge)
    provider = routed_assistant(bridge.url).getLLMManager().getProvider('claude')
    provider.setSSEClient(_SilentSse())
    with pytest.raises(ProviderException) as e:
        provider.streamChat('hi', lambda c: None, [], {'tools': []})
    assert e.value.getMessage() == message
    assert e.value.getHttpStatusCode() == status
    assert e.value.isExplained()


def _content_frame(text):
    return ('data: {"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"'
            + text + '"},"finish_reason":null}]}\n\n')


def test_copilot_stream_cut_before_done_is_an_error(servers):
    bridge = FakeServer.fixed(200, _content_frame('Once upon a ') + _content_frame('time, the'))
    servers.append(bridge)
    provider = routed_assistant(bridge.url).getLLMManager().getProvider('claude')
    provider.setSSEClient(_SilentSse())
    with pytest.raises(ProviderException) as e:
        provider.streamChat('hi', lambda c: None, [], {'tools': []})
    assert e.value.getMessage() == 'The GitHub Copilot connection ended before the reply finished. Try again.'
    assert e.value.getHttpStatusCode() == 502
    assert e.value.isExplained()


def test_copilot_stream_with_done_is_a_reply(servers):
    bridge = FakeServer.fixed(200, _content_frame('Once upon a time') + 'data: [DONE]\n\n')
    servers.append(bridge)
    provider = routed_assistant(bridge.url).getLLMManager().getProvider('claude')
    provider.setSSEClient(_SilentSse())
    r = provider.streamChat('hi', lambda c: None, [], {'tools': []})
    assert r['text'] == 'Once upon a time'


class _Executor:
    def executeFunction(self, *args, **kwargs):
        return {}

    def getToolDefinitions(self):
        return []

    def hasFunction(self, name):
        return False


def test_delegation_keeps_each_names_model_and_executor(servers):
    bridge = FakeServer.fixed(200, OK_HELLO)
    servers.append(bridge)
    llm = routed_assistant(bridge.url).getLLMManager()

    # Manager (claude) set up, then a worker (gemini) is looked up and set up in the middle of the manager's
    # turn (AgentRunner delegation).
    manager = llm.getProvider('claude')
    manager.setModel('claude-opus-6')
    manager_exec = _Executor()
    manager.setFunctionExecutor(manager_exec)

    worker = llm.getProvider('gemini')
    worker.setModel('gemini-4-hydrogen')
    worker.setFunctionExecutor(_Executor())

    manager.chat('continue', [], {'tools': []})
    assert last_model(bridge) == 'claude-opus-6'
    assert manager.functionExecutor is manager_exec


def test_copilot_by_name_sends_no_leftover_model(servers):
    bridge = FakeServer.fixed(200, OK_HELLO)
    servers.append(bridge)
    llm = routed_assistant(bridge.url).getLLMManager()

    # ChatController loops getProvider() over every enabled key first.
    for name in ('claude', 'gemini', 'glm'):
        llm.getProvider(name)
    with pytest.raises(ProviderException) as e:
        llm.chat('hi', [], {'provider': 'copilot', 'tools': []})
    assert "'copilot'" in e.value.getMessage()
    assert bridge.requests == []

    # With a model, it goes verbatim.
    llm.chat('hi', [], {'provider': 'copilot', 'model': 'grok-4.7', 'tools': []})
    assert last_model(bridge) == 'grok-4.7'
    # options['model'] counts for that call only.
    assert llm.getProvider('copilot').getModel() == ''


def test_routed_chat_with_no_known_model_refuses_rather_than_guess():
    llm = copilot_assistant().getLLMManager()
    with pytest.raises(ProviderException, match='never-configured'):
        llm.chat('hi', [], {'provider': 'never-configured', 'tools': []})


def test_messages_are_the_global_constraint_texts():
    assert CopilotAccess.NOT_CONNECTED == "GitHub Copilot isn't connected. Connect it in Settings → AI models."
    assert CopilotAccess.NO_EMBEDDINGS == 'Not available with GitHub Copilot: Copilot does not offer embeddings.'
    assert CopilotAccess.NO_VOICE == 'Not available with GitHub Copilot: Copilot does not offer live voice.'


def test_user_id_is_a_positive_int_or_none():
    """PHP CopilotAccess::userId: is_numeric($raw) && (int) $raw > 0."""
    assert CopilotAccess.userId(7) == 7
    assert CopilotAccess.userId('7') == 7
    for raw in (None, 'demo-user', 0, '0', '', -3, True):
        assert CopilotAccess.userId(raw) is None


def test_with_request_model_does_not_change_its_input():
    db = copilot_db()
    CopilotAccess.choose(db, USER, True)
    config = CopilotAccess.apply(db, base_config(), USER)
    before = copy.deepcopy(config)
    out = CopilotAccess.withRequestModel(config, 'copilot', ' gpt-5.2 ')
    assert out['providers']['copilot']['model'] == 'gpt-5.2'
    assert config == before
