"""Port of backend/tests/Unit/CopilotPackageTokenTest.php.

GET /settings/copilot/package-token: the editor writes the bridge's sign-in into a compiled Copilot program's own
.env (COPILOT_GITHUB_TOKEN). Only the signed-in user whose calls go through Copilot gets it; it is never logged,
and the bridge's body is never relayed.
"""
from __future__ import annotations

import json
import logging

import pytest

from app.controllers.settings_controller import SettingsController
from app.middleware.processor import public_routes_for
from app.routes import ROUTES
from app.services.copilot_access import CopilotAccess
from app.support.http import render
from app.support.logger import get_logger
from app.support.router import Dispatcher
from tests.unit.copilot_support import FakeServer, closed_port_url, mysqlish_db

USER = 2
TOKEN = 'gho_PACKAGETOKENSECRET'


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    monkeypatch.delenv('COPILOT_DEV_SHARED_SIGNIN', raising=False)
    CopilotAccess.forgetModels()


@pytest.fixture
def db():
    d = mysqlish_db(
        'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)',
        'CREATE TABLE user_api_keys (user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,'
        ' model TEXT, base_url TEXT, max_tokens INTEGER, temperature REAL, chat_endpoint TEXT, streaming INTEGER,'
        ' supports_tools INTEGER, system_prompt TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT,'
        ' updated_at TEXT, PRIMARY KEY (user_id, provider))',
    )
    d.execute("INSERT INTO users (id, email, role, kind) VALUES (1, 'admin@test', 'admin', 'user'),"
              " (2, 'user@test', 'user', 'user')")
    return d


@pytest.fixture
def bridge():
    """A stand-in bridge answering every request with {token: tokenAnswer} (status), with stray fields carrying
    the token so a route that relayed the body would leak it twice. Returns the server (.requests, .url)."""
    made = []

    def make(tokenAnswer, status=200):
        server = FakeServer.fixed(status, json.dumps({'token': tokenAnswer, 'debug': TOKEN,
                                                      'error': {'message': 'bad ' + TOKEN}}))
        made.append(server)
        return server
    yield make
    for s in made:
        s.close()


def settings(db, bridgeUrl, config=None):
    base = config if config is not None else {'edition': 'individual'}
    return SettingsController(db, {**base, 'auth': {'jwt_secret': 's'}, 'copilot_bridge_url': bridgeUrl})


def sent(server) -> list:
    return [f"{r['method']} {r['path']}" for r in server.requests]


def test_package_token_only_for_copilot_user(db, bridge):
    b = bridge(TOKEN)
    c = settings(db, b.url)

    # A keys user: refused, and the bridge is never asked.
    out = c.copilotPackageToken({'user_id': USER})
    assert out['success'] is False
    assert out['status_code'] == 403
    assert 'token' not in out
    assert sent(b) == []

    # No signed-in user.
    for who in (None, 'demo-user', 0):
        assert c.copilotPackageToken({'user_id': who})['status_code'] == 401

    # The Copilot user gets the token, and only the token.
    CopilotAccess.choose(db, USER, True, {})
    out = c.copilotPackageToken({'user_id': USER})
    assert out['success'] is True
    assert out['token'] == TOKEN
    assert list(out.keys()) == ['success', 'token', 'status_code', 'http_headers'], 'never the bridge body'
    assert out['http_headers'] == {'Cache-Control': 'no-store'}, 'no copy of the token in any cache'
    assert sent(b) == ['GET /auth/token']

    # Chosen, but this install does not offer Copilot: behaves as keys.
    for config in ({'edition': ''}, {'edition': 'corporate'}):
        out = settings(db, b.url, config).copilotPackageToken({'user_id': USER})
        assert out['status_code'] == 403
        assert 'token' not in out
    assert len(sent(b)) == 1

    # The route exists, needs a session, and is GET only.
    found = Dispatcher(ROUTES).dispatch('GET', '/api/v1/settings/copilot/package-token')
    assert found.status == 'FOUND'
    assert found.handler == ('SettingsController', 'copilotPackageToken')
    assert '/api/v1/settings/copilot/package-token' not in [r['pattern'] for r in public_routes_for({})]


def test_render_sends_http_headers_as_headers_not_body(db, bridge):
    """Python twin of index.php applying http_headers: the header goes on the response, not into the JSON."""
    b = bridge(TOKEN)
    CopilotAccess.choose(db, USER, True, {})
    response = render(settings(db, b.url).copilotPackageToken({'user_id': USER}))
    assert response.status_code == 200
    assert response.headers['cache-control'] == 'no-store'
    assert json.loads(response.body) == {'success': True, 'token': TOKEN}


def test_no_token_is_null(db, bridge):
    b = bridge(None)
    CopilotAccess.choose(db, USER, True, {})
    out = settings(db, b.url).copilotPackageToken({'user_id': USER})
    assert out['success'] is True
    assert out['token'] is None, 'not signed in, or a device login whose token file was not found'


def test_bridge_failure_never_relays_its_body(db, bridge):
    CopilotAccess.choose(db, USER, True, {})
    b = bridge(TOKEN, 500)
    failed = settings(db, b.url).copilotPackageToken({'user_id': USER})
    down = settings(db, closed_port_url()).copilotPackageToken({'user_id': USER})
    for out in (failed, down):
        assert out['success'] is False
        assert out['status_code'] == 502
        assert TOKEN not in json.dumps(out)


def test_package_token_not_logged(db, bridge, caplog, capsys):
    """error_log (the app logger: stderr + logs/backend.log) and every other logger never see the token, on
    success or failure."""
    captured: list[str] = []

    class Capture(logging.Handler):
        def emit(self, record):
            captured.append(record.getMessage())
    handler = Capture()
    appLogger = get_logger()
    appLogger.addHandler(handler)
    caplog.set_level(logging.DEBUG)
    try:
        CopilotAccess.choose(db, USER, True, {})
        ok = settings(db, bridge(TOKEN).url, {'edition': 'individual', 'debug': True}).copilotPackageToken(
            {'user_id': USER})
        assert ok['token'] == TOKEN
        settings(db, bridge(TOKEN, 500).url).copilotPackageToken({'user_id': USER})
        settings(db, closed_port_url()).copilotPackageToken({'user_id': USER})
    finally:
        appLogger.removeHandler(handler)
    out = capsys.readouterr()
    assert TOKEN not in '\n'.join(captured)
    assert TOKEN not in caplog.text
    assert TOKEN not in out.out + out.err
