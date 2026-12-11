"""Port of backend/tests/Unit/Middleware/EditionRoutesTest.php.

The individual edition has no sign-in: its credential routes do not exist and only a few stay open."""
from __future__ import annotations

import time

import jwt
import pytest
from starlette.datastructures import Headers

from app.middleware.processor import MiddlewareProcessor, is_closed_for, public_routes_for
from app.support.http import Ctx

INDIVIDUAL = {'edition': 'individual', 'auto_signin': True}
OTHERS = [{'edition': ''}, {'edition': 'corporate'}, {'edition': 'individual', 'auto_signin': False}]


@pytest.fixture(autouse=True)
def _no_edition_env(monkeypatch):
    monkeypatch.delenv('GPT_EDITION', raising=False)   # edition.current falls back to it without a config key


def patterns(config):
    return [r['pattern'] for r in public_routes_for(config)]


def test_individual_keeps_only_the_browsers_way_in_and_token_callers_open():
    assert sorted(patterns(INDIVIDUAL)) == sorted([
        '/api/v1/auth/local-session', '/api/v1/evi/webhook', '/api/v1/mcp/app', '/api/mcp-app.php',
        '/api/v1/scheduler/run', '/',
    ])


def test_other_editions_keep_sign_in_open():
    # individual published on the network: automatic sign-in is off, the password is the way in
    for config in [{}, *OTHERS]:
        p = patterns(config)
        for route in ('/api/v1/auth', '/api/v1/auth/login', '/api/v1/auth/register', '/api/v1/models/catalog',
                      '/api/v1/webauthn/challenge', '/api/v1/setup/status', '/api/v1/auth/local-session'):
            assert route in p, (route, config)


def _post(uri, body=None):
    return {'method': 'POST', 'uri': uri, 'body': body or {}}


CLOSED = {
    'login': _post('/api/v1/auth/login'),
    'register': _post('/api/v1/auth/register'),
    'register, trailing slash': _post('/api/v1/auth/register/'),
    'firebase': _post('/api/v1/auth/firebase'),
    'webauthn challenge': _post('/api/v1/webauthn/challenge'),
    'webauthn authenticate': _post('/api/v1/webauthn/authenticate'),
    'setup admin': _post('/api/v1/setup/admin'),
    'setup status': {'method': 'GET', 'uri': '/api/v1/setup/status', 'body': {}},
    'legacy login': _post('/api/v1/auth', {'action': 'login'}),
    'legacy register': _post('/api/v1/auth', {'action': 'register'}),
    'legacy firebase': _post('/api/v1/auth', {'action': 'firebase'}),
    'legacy sso': _post('/api/v1/auth', {'action': 'sso_exchange'}),
}


@pytest.mark.parametrize('request_', list(CLOSED.values()), ids=list(CLOSED))
def test_credential_sign_in_is_closed_in_individual(request_):
    assert is_closed_for(INDIVIDUAL, request_) is True
    for config in OTHERS:
        assert is_closed_for(config, request_) is False, config


def test_what_stays_in_individual():
    for request_ in (
        _post('/api/v1/auth/local-session'),
        _post('/api/v1/auth', {'action': 'verify'}),
        _post('/api/v1/auth', {'action': 'generate_app_key'}),
        _post('/api/v1/auth/logout'),
        {'method': 'GET', 'uri': '/api/v1/models/catalog', 'body': {}},
    ):
        assert is_closed_for(INDIVIDUAL, request_) is False, request_['uri']


# ─── through the pipeline: 404 before auth, every other route needs the session ───

SECRET = 'test-secret'


def _ctx(method, uri, body=None, auth=None):
    return Ctx(method=method, uri=uri, headers=Headers({'authorization': auth} if auth else {}), query={},
               body=body or {}, raw_body='', params={}, user_id=None, authenticated=False, remote_addr='')


def _processor(config):
    return MiddlewareProcessor({'auth': {'jwt_secret': SECRET}, **config}, lambda: None)


def test_closed_routes_answer_404_before_auth():
    p = _processor(INDIVIDUAL)
    for uri, body in (('/api/v1/auth/login', {}), ('/api/v1/auth/register/', {}), ('/api/v1/auth', {'action': 'login'})):
        r = p.process(_ctx('POST', uri, body))
        assert r == {'handled': True, 'response': {'error': True, 'status_code': 404,
                                                   'body': {'success': False, 'message': 'Not found'}}}, uri


def test_individual_needs_the_session_where_others_do_not():
    for method, uri, body in (('GET', '/api/v1/models/catalog', {}), ('POST', '/api/v1/auth', {'action': 'verify'}),
                              ('POST', '/api/v1/auth/logout', {})):
        r = _processor(INDIVIDUAL).process(_ctx(method, uri, body))
        assert r['handled'] is True and r['response']['status_code'] == 401, uri
        assert _processor({'edition': ''}).process(_ctx(method, uri, body))['handled'] is False, uri
    for method, uri in (('POST', '/api/v1/auth/local-session'), ('GET', '/api/v1/mcp/app'), ('GET', '/')):
        assert _processor(INDIVIDUAL).process(_ctx(method, uri))['handled'] is False, uri


def test_individual_session_still_opens_protected_routes():
    now = int(time.time())
    token = jwt.encode({'iss': 'gpt-chat', 'iat': now, 'exp': now + 60, 'sub': 3, 'type': 'access'},
                       SECRET, algorithm='HS256')
    r = _processor(INDIVIDUAL).process(_ctx('GET', '/api/v1/models/catalog', auth=f'Bearer {token}'))
    assert r['handled'] is False and r['request']['user_id'] == 3
