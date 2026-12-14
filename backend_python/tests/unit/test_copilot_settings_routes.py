"""Port of backend/tests/Unit/CopilotSettingsRoutesTest.php.

Settings → AI models and the wizard's keys step: the signed-in user chooses provider keys or GitHub Copilot and
signs the copilot bridge in. The routes relay the bridge's sign-in (code + link, status, a pasted token, sign out)
and never return the token itself. The DB is an in-memory sqlite that takes the controllers' MySQL; the bridge is a
local HTTP server (the PHP test's `php -S` router).
"""
from __future__ import annotations

import json
import re

import pytest

from app.controllers.admin_controller import AdminController
from app.controllers.dispatch_controller import DispatchController
from app.controllers.settings_controller import SettingsController
from app.middleware.processor import public_routes_for
from app.routes import ROUTES
from app.services.copilot_access import CopilotAccess
from app.support.router import Dispatcher
from tests.unit.copilot_support import FakeServer, closed_port_url, mysqlish_db

USER = 2
ADMIN = 1
TOKEN = 'gho_SECRETSECRETSECRET'


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN', raising=False)
    monkeypatch.delenv('COPILOT_BRIDGE_URL', raising=False)
    CopilotAccess.forgetModels()
    yield
    CopilotAccess.forgetModels()


@pytest.fixture
def db():
    d = mysqlish_db(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)',
        'CREATE TABLE user_api_keys (user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,'
        ' model TEXT, base_url TEXT, max_tokens INTEGER, temperature REAL, chat_endpoint TEXT, streaming INTEGER,'
        ' supports_tools INTEGER, system_prompt TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT,'
        ' updated_at TEXT, PRIMARY KEY (user_id, provider))',
        'CREATE TABLE user_model_selections (user_id INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,'
        ' updated_at TEXT, PRIMARY KEY (user_id, provider))',
        'CREATE TABLE system_llm_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_key TEXT UNIQUE,'
        ' display_name TEXT, api_key TEXT, model TEXT, base_url TEXT, api_format TEXT, protocol TEXT,'
        ' enabled INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, price_input_per_1m REAL, price_output_per_1m REAL)',
        'CREATE TABLE packages (role TEXT PRIMARY KEY, capabilities TEXT, updated_at TEXT)',
    )
    d.execute("INSERT INTO users (id, email, role, kind) VALUES (1, 'admin@test', 'admin', 'user'),"
              " (2, 'user@test', 'user', 'user')")
    d.execute("INSERT INTO system_llm_settings (provider_key, display_name, api_key, model, api_format, protocol,"
              " sort_order) VALUES ('claude', 'Claude', 'sk', 'c', 'anthropic', NULL, 0),"
              " ('jev', 'Jev', 'jev-global', 'jev-latest', 'router', 'typesafe', 100)")
    d.execute('INSERT INTO packages (role, capabilities) VALUES (?, ?)',
              ['user', json.dumps({'providers': {'jev': {'enabled': True}}})])
    return d


class Bridge:
    """A stand-in copilot bridge: every answer carries a stray token field, so a route that relayed the bridge's
    body as-is would leak it. .sent lists 'METHOD /path body' like the PHP router's log."""

    def __init__(self):
        connected = {'state': 'connected', 'login': 'jdoe', 'models': 2, 'token': TOKEN}
        answers = {
            'GET /health': {'signed_in': True, 'login': 'jdoe', 'models': 2, 'token': TOKEN},
            'GET /v1/models': {'object': 'list', 'data': [{'id': 'auto'}, {'id': 'gpt-5.2'}]},
            'POST /auth/device/start': {'user_code': 'ABCD-1234', 'verification_uri': 'https://github.com/login/device',
                                        'expires_in': 900, 'token': TOKEN},
            'GET /auth/device/status': connected,
            'POST /auth/token': connected,
            'GET /auth/token': {'token': TOKEN},
            'POST /auth/logout': {'state': 'failed', 'reason': 'Signed out.'},
        }

        def answer(method, path, body):
            found = answers.get(f'{method} {path}')
            return (200, json.dumps(found)) if found is not None else (404, '{}')
        self.server = FakeServer(answer)
        self.url = self.server.url

    @property
    def sent(self) -> list:
        return [f"{r['method']} {r['path']} {r['raw']}" for r in self.server.requests]


@pytest.fixture
def bridges():
    made = []

    def make():
        b = Bridge()
        made.append(b)
        return b
    yield make
    for b in made:
        b.server.close()


def settings(db, bridgeUrl, config=None):
    """Copilot is available on the individual edition (one person, one sign-in) by default here."""
    base = config if config is not None else {'edition': 'individual'}
    return SettingsController(db, {**base, 'auth': {'jwt_secret': 's'}, 'copilot_bridge_url': bridgeUrl})


def test_choice_round_trip(db, bridges):
    b = bridges()
    c = settings(db, b.url)

    out = c.getCopilot({'user_id': USER})
    assert out['success'] is True
    assert out['available'] is True
    assert out['chosen'] is False
    # A keys user is not shown the bridge's account: /health is asked for Copilot users only.
    assert out['connected'] is False
    assert out['login'] is None
    assert out['model_ids'] == []
    assert b.sent == []

    saved = c.saveCopilot({'user_id': USER, 'body': {'chosen': True, 'model': 'gpt-5.2'}})
    assert saved['success'] is True, saved.get('error')
    assert CopilotAccess.isChosen(db, USER) is True
    assert CopilotAccess.selectedModel(db, USER) == 'gpt-5.2'
    out = c.getCopilot({'user_id': USER})
    assert out['chosen'] is True
    assert out['connected'] is True
    assert out['login'] == 'jdoe'
    assert out['models'] == 2
    assert out['model_ids'] == ['auto', 'gpt-5.2']
    assert out['model'] == 'gpt-5.2'

    # Another user is untouched; switching back keeps the model pick for later.
    assert CopilotAccess.isChosen(db, ADMIN) is False
    assert c.saveCopilot({'user_id': USER, 'body': {'chosen': False}})['success'] is True
    assert c.getCopilot({'user_id': USER})['chosen'] is False

    bad = c.saveCopilot({'user_id': USER, 'body': {'chosen': 'yes'}})
    assert bad['status_code'] == 400


def test_connect_relays_code_and_link(db, bridges):
    b = bridges()
    c = settings(db, b.url)

    start = c.startCopilotConnect({'user_id': USER})
    assert start['success'] is True
    assert start['user_code'] == 'ABCD-1234'
    assert start['verification_uri'] == 'https://github.com/login/device'
    assert start['expires_in'] == 900

    status = c.copilotConnectStatus({'user_id': USER})
    assert status['state'] == 'connected'
    assert status['login'] == 'jdoe'
    assert status['models'] == 2

    pasted = c.setCopilotToken({'user_id': USER, 'body': {'token': 'github_pat_PASTED'}})
    assert pasted['state'] == 'connected'
    assert c.setCopilotToken({'user_id': USER, 'body': {'token': '  '}})['status_code'] == 400

    out = c.disconnectCopilot({'user_id': USER})
    assert out['state'] == 'failed'

    sent = b.sent
    assert 'POST /auth/device/start {}' in sent
    assert 'GET /auth/device/status ' in sent
    assert 'POST /auth/token {"token":"github_pat_PASTED"}' in sent
    assert 'POST /auth/logout {}' in sent
    for line in sent:
        assert 'GET /auth/token' not in line, 'the routes never read the token'


def test_token_never_in_settings_response(db, bridges):
    b = bridges()
    c = settings(db, b.url)
    u = {'user_id': USER}
    c.saveCopilot({**u, 'body': {'chosen': True}})

    bodies = [
        c.getCopilot(u),
        c.startCopilotConnect(u),
        c.copilotConnectStatus(u),
        c.setCopilotToken({**u, 'body': {'token': 'github_pat_PASTED'}}),
        c.disconnectCopilot(u),
        c.getCopilot(u),
    ]
    for body in bodies:
        assert not re.search(r'gho_|ghu_|github_pat_', json.dumps(body))
        assert 'token' not in body


def test_pasted_token_is_masked_in_the_reason(db):
    server = FakeServer(lambda m, p, body: (200, json.dumps({
        'state': 'failed', 'reason': 'GitHub refused github_pat_PASTED: no Copilot Requests permission'})))
    try:
        out = settings(db, server.url).setCopilotToken({'user_id': USER, 'body': {'token': ' github_pat_PASTED '}})
    finally:
        server.close()
    assert out['state'] == 'failed'
    assert out['reason'] == 'GitHub refused ***: no Copilot Requests permission'


def test_bridge_down_says_so(db):
    c = settings(db, closed_port_url())
    CopilotAccess.choose(db, USER, True, {})

    out = c.getCopilot({'user_id': USER})
    assert out['success'] is True, 'the choice still reads'
    assert out['connected'] is False
    assert out['model_ids'] == []

    start = c.startCopilotConnect({'user_id': USER})
    assert start['success'] is False
    assert start['status_code'] == 502
    assert str(start['error']) != ''


def test_routes_require_signed_in_user(db):
    c = settings(db, 'http://127.0.0.1:9')
    for who in (None, 'demo-user', 0):
        r = {'user_id': who, 'body': {'chosen': True, 'token': 'github_pat_x'}}
        for m in ('getCopilot', 'saveCopilot', 'startCopilotConnect', 'copilotConnectStatus', 'setCopilotToken',
                  'disconnectCopilot'):
            out = getattr(c, m)(r)
            assert out['success'] is False, f'{m} without a user'
            assert out['status_code'] == 401, f'{m} without a user'
    assert db.fetch_column('SELECT COUNT(*) FROM user_api_keys') == [0]

    routes = Dispatcher(ROUTES)
    expect = [
        ('GET', '/api/v1/settings/copilot', 'getCopilot'),
        ('POST', '/api/v1/settings/copilot', 'saveCopilot'),
        ('POST', '/api/v1/settings/copilot/connect', 'startCopilotConnect'),
        ('GET', '/api/v1/settings/copilot/connect', 'copilotConnectStatus'),
        ('POST', '/api/v1/settings/copilot/token', 'setCopilotToken'),
        ('POST', '/api/v1/settings/copilot/disconnect', 'disconnectCopilot'),
    ]
    public = [r['pattern'] for r in public_routes_for({})]
    for method, uri, handler in expect:
        found = routes.dispatch(method, uri)
        assert found.status == 'FOUND', f'{method} {uri}'
        assert found.handler == ('SettingsController', handler)
        assert uri not in public, f'{uri} needs a session'
    assert routes.dispatch('GET', '/api/v1/settings/copilot/token').status == 'METHOD_NOT_ALLOWED', \
        'no route reads the token'


def test_copilot_marker_is_not_a_provider_key(db):
    c = settings(db, 'http://127.0.0.1:9')
    CopilotAccess.choose(db, USER, True, {})

    keys = c.getKeys({'user_id': USER})
    assert 'copilot' not in keys['keys']

    admin = AdminController(db, {'auth': {'jwt_secret': 's'}}).getApiKeys({'user_id': ADMIN}, USER)
    assert admin['success'] is True, admin.get('error')
    assert 'copilot' not in admin['keys']

    # "Clear All" clears provider keys, not the way the user reaches models.
    c.clearKeys({'user_id': USER})
    assert CopilotAccess.isChosen(db, USER) is True

    # The Copilot model pick is not a provider-key model either: saveKeys ignores it.
    c.saveKeys({'user_id': USER, 'body': {'models': {'copilot': 'gpt-5.2'}}})
    assert CopilotAccess.selectedModel(db, USER) is None


def test_copilot_user_gets_no_decision_providers(db):
    dispatch = DispatchController(db, {'auth': {'jwt_secret': 's'}, 'edition': 'individual'})
    before = dispatch.providers({'user_id': USER})
    assert [p['key'] for p in before['providers']] == ['jev']
    assert before['model_only'] is False

    CopilotAccess.choose(db, USER, True, {})
    out = dispatch.providers({'user_id': USER})
    assert out['success'] is True
    assert out['providers'] == []
    assert out['default'] is None
    assert out['model_only'] is True, 'every dispatcher routes with its model, whatever it stores'


EDITIONS_WITHOUT_COPILOT = pytest.mark.parametrize('config', [{'edition': ''}, {'edition': 'corporate'}],
                                                   ids=['hosted', 'corporate'])


@EDITIONS_WITHOUT_COPILOT
def test_copilot_is_not_available_on_shared_editions(db, bridges, config):
    b = bridges()
    c = settings(db, b.url, config)
    u = {'user_id': USER}

    out = c.getCopilot(u)
    assert out['success'] is True
    assert out['available'] is False
    assert out['chosen'] is False
    assert 'login' not in out

    calls = [
        lambda: c.saveCopilot({**u, 'body': {'chosen': True}}),
        lambda: c.startCopilotConnect(u),
        lambda: c.copilotConnectStatus(u),
        lambda: c.setCopilotToken({**u, 'body': {'token': 'github_pat_x'}}),
        lambda: c.disconnectCopilot(u),
    ]
    for i, call in enumerate(calls):
        r = call()
        assert r['success'] is False, f'call {i}'
        assert r['status_code'] == 403, f'call {i}'
        assert r['error'] == CopilotAccess.NOT_AVAILABLE
    assert CopilotAccess.isChosen(db, USER) is False

    # Someone switched before (or a stray row): GET says so, switching back is always allowed.
    CopilotAccess.choose(db, USER, True, {})
    out = c.getCopilot(u)
    assert out['chosen'] is True
    assert out['available'] is False
    assert c.saveCopilot({**u, 'body': {'chosen': False}})['success'] is True
    assert CopilotAccess.isChosen(db, USER) is False

    assert b.sent == [], 'the shared bridge is never called'


@EDITIONS_WITHOUT_COPILOT
def test_chosen_row_does_not_route_when_not_available(db, config):
    CopilotAccess.choose(db, USER, True, {})
    assert CopilotAccess.apply(db, config, USER) == config, 'behaves as keys'
    assert CopilotAccess.isRouted(db, config, USER) is False

    dispatch = DispatchController(db, {**config, 'auth': {'jwt_secret': 's'}}).providers({'user_id': USER})
    assert dispatch['model_only'] is False
    assert [p['key'] for p in dispatch['providers']] == ['jev']

    routed = CopilotAccess.apply(db, {'edition': 'individual'}, USER)
    assert routed['llm_access'] == 'copilot'


def test_developer_opt_in_makes_it_available(db, bridges, monkeypatch):
    assert CopilotAccess.isAvailable({'edition': ''}) is False
    assert CopilotAccess.isAvailable({'edition': 'individual'}) is True
    assert CopilotAccess.isAvailable({'edition': '', 'copilot_dev_shared_signin': True}) is True
    assert CopilotAccess.isAvailable({'edition': 'corporate', 'copilot_dev_shared_signin': True}) is True
    assert CopilotAccess.isAvailable({'edition': '', 'copilot_dev_shared_signin': False}) is False

    monkeypatch.setenv('COPILOT_DEV_SHARED_SIGNIN', '1')
    assert CopilotAccess.isAvailable({'edition': ''}) is True
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN')
    assert CopilotAccess.isAvailable({'edition': ''}) is False

    b = bridges()
    c = settings(db, b.url, {'edition': '', 'copilot_dev_shared_signin': True})
    assert c.getCopilot({'user_id': USER})['available'] is True
    assert c.saveCopilot({'user_id': USER, 'body': {'chosen': True}})['success'] is True
    assert c.startCopilotConnect({'user_id': USER})['user_code'] == 'ABCD-1234'

