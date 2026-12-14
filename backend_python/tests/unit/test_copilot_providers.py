"""Port of backend/tests/Unit/CopilotProvidersTest.php.

Model pickers and cost under GitHub Copilot: /providers offers a Copilot user one provider, "GitHub Copilot", with
the bridge's models; Copilot has no per-token price (the plan pays), so a workflow node shows no price.
"""
from __future__ import annotations

import pytest

from app.agent_team.services.graph_workflow_runner import GraphWorkflowRunner
from app.controllers.chat_controller import ChatController
from app.controllers.provider_controller import ProviderController
from app.exceptions import PricingUnavailableException
from app.services.copilot_access import CopilotAccess
from app.services.pricing_resolver import PricingResolver
from tests.unit.copilot_support import FakeServer, mysqlish_db

USER = 7
OTHER = 8
MODELS = ('{"object":"list","data":[{"id":"auto","object":"model","owned_by":"github-copilot"},'
          '{"id":"claude-sonnet-5.5","object":"model","owned_by":"github-copilot"}]}')


@pytest.fixture(autouse=True)
def _offered(monkeypatch):
    """These tests exercise routing: Copilot is offered (developer opt-in; editions are covered by
    test_copilot_settings_routes)."""
    monkeypatch.setenv('COPILOT_DEV_SHARED_SIGNIN', '1')
    CopilotAccess.forgetModels()
    yield
    CopilotAccess.forgetModels()


@pytest.fixture
def servers():
    made = []

    def make(status, body):
        s = FakeServer.fixed(status, body)
        made.append(s)
        return s
    yield make
    for s in made:
        s.close()


def make_db():
    db = mysqlish_db(
        'CREATE TABLE user_api_keys (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, provider TEXT NOT NULL,'
        ' api_key TEXT NOT NULL, base_url TEXT NULL, chat_endpoint TEXT NULL, model TEXT NULL,'
        ' system_prompt TEXT NULL, enabled INTEGER NOT NULL DEFAULT 1)',
        'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)',
        'CREATE TABLE system_llm_settings (provider_key TEXT, display_name TEXT, model TEXT, supported_models TEXT,'
        ' max_tokens INTEGER, api_format TEXT, enabled INTEGER, sort_order INTEGER,'
        ' price_input_per_1m REAL NULL, price_output_per_1m REAL NULL)',
        'CREATE TABLE user_model_selections (user_id INTEGER, provider TEXT, model TEXT, updated_at TEXT)',
    )
    db.execute(f"INSERT INTO users (id, email, role, kind) VALUES ({USER}, 'me@x', 'user', 'user'),"
               f" ({OTHER}, 'you@x', 'user', 'user')")
    db.execute("INSERT INTO system_llm_settings VALUES ('claude', 'Anthropic Claude', 'claude-sonnet-5.5',"
               " '[\"claude-sonnet-5.5\"]', 8192, 'anthropic', 1, 1, 3, 15)")
    CopilotAccess.choose(db, USER, True)
    return db


def list_providers(db, bridgeUrl, userId):
    out = ProviderController(db, {'copilot_bridge_url': bridgeUrl}).list({'user_id': userId})
    assert out['success'] is True, out.get('error')
    return out


def paths(server):
    return [r['path'] for r in server.requests]


def test_providers_list_only_copilot_for_copilot_user(servers):
    b = servers(200, MODELS)
    out = list_providers(make_db(), b.url, USER)

    assert len(out['providers']) == 1
    p = out['providers'][0]
    assert p['name'] == 'copilot'
    assert p['display_name'] == 'GitHub Copilot'
    assert p['supported_models'] == ['auto', 'claude-sonnet-5.5']
    assert p['available'] is True
    # No pick stored: the first model the plan lists, which the picker shows.
    assert p['model'] == 'auto'
    assert paths(b) == ['/v1/models']

    # Cached per process: a second list does not ask the bridge again.
    list_providers(make_db(), b.url, USER)
    assert len(paths(b)) == 1


def test_providers_copilot_model_is_the_users_pick(servers):
    b = servers(200, MODELS)
    db = make_db()
    db.execute(f"INSERT INTO user_model_selections VALUES ({USER}, 'copilot', 'claude-sonnet-5.5', NULL)")

    p = list_providers(db, b.url, USER)['providers'][0]
    assert p['name'] == 'copilot'
    assert p['model'] == 'claude-sonnet-5.5'


def test_providers_bridge_down_is_not_connected_and_not_cached(servers):
    b = servers(401, '{"error":{"message":"not signed in"}}')
    out = list_providers(make_db(), b.url, USER)

    assert len(out['providers']) == 1
    p = out['providers'][0]
    assert p['name'] == 'copilot'
    assert p['supported_models'] == []
    assert p['available'] is False
    assert p['error'] == CopilotAccess.NOT_CONNECTED

    list_providers(make_db(), b.url, USER)
    assert len(paths(b)) == 2, 'a failure is never cached'


def test_providers_unchanged_for_keys_user(servers):
    b = servers(200, MODELS)
    out = list_providers(make_db(), b.url, OTHER)

    assert [p['name'] for p in out['providers']] == ['claude']
    assert paths(b) == []


def test_chat_model_goes_to_the_copilot_provider_only():
    config = CopilotAccess.apply(make_db(), {'copilot_bridge_url': 'http://127.0.0.1:9'}, USER)

    assert CopilotAccess.withRequestModel(config, 'copilot', 'gpt-5.2')['providers']['copilot']['model'] == 'gpt-5.2'
    # Another provider's request, a missing model, or a keys user: unchanged.
    assert CopilotAccess.withRequestModel(config, 'claude', 'gpt-5.2') == config
    assert CopilotAccess.withRequestModel(config, 'copilot', '') == config
    keys = {'providers': {'glm': {'model': 'glm-5.2'}}}
    assert CopilotAccess.withRequestModel(keys, 'copilot', 'gpt-5.2') == keys


def test_copilot_verifier_with_another_model_is_another_llm():
    other = ChatController._isOtherLlm
    # GitHub Copilot: one provider, the model tells the verifier from the primary.
    assert other('copilot', 'auto', 'copilot', 'gpt-5.2') is True
    assert other('copilot', 'auto', 'copilot', 'auto') is False
    assert other('copilot', 'auto', 'copilot', None) is False
    # Keys users: the provider alone, as before.
    assert other('claude', None, 'gemini', None) is True
    assert other('claude', None, 'claude', 'x') is False


def test_copilot_has_no_price():
    db = make_db()
    # Even a stray catalog row does not give Copilot a price.
    db.execute("INSERT INTO system_llm_settings (provider_key, display_name, enabled, price_input_per_1m,"
               " price_output_per_1m) VALUES ('copilot', 'x', 0, 1, 1)")
    with pytest.raises(PricingUnavailableException) as e:
        PricingResolver(db).resolve('copilot')
    assert 'Copilot' in str(e.value)

    # A node through Copilot shows no price at all (None, not "$0.00"), whatever provider it names
    # (test_copilot_node_cost covers the events and the trace).
    runner = GraphWorkflowRunner.__new__(GraphWorkflowRunner)
    runner.db = db
    runner.pricingCache = {}
    runner.config = {'llm_access': 'copilot', 'providers': {'copilot': {'base_url': 'http://b/v1'}}}
    assert runner._computeNodeCost('copilot', 1200, 300) is None
    assert runner._computeNodeCost('claude', 1200, 300) is None
    runner.config = {}
    assert runner._computeNodeCost('copilot', 1200, 300) is None
