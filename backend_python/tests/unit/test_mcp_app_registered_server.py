"""Port of backend/tests/Unit/Controllers/MCPAppRegisteredServerTest.php.

/mcp/app (an iframe: no session header) needs a ticket for its server and resource, only reaches MCP servers
someone registered (refusals only: no request is sent), and its HTML is served sandboxed."""
from __future__ import annotations

import httpx

from app.controllers.mcp_app_controller import MCPAppController, _json_encode_hex
from app.services import mcp_app_ticket
from app.support.http import render
from tests.unit.playbook.conftest import sqlite_db


def test_unregistered_or_disabled_server_is_refused(monkeypatch):
    db = sqlite_db('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, url TEXT, enabled INTEGER)')
    db.execute("INSERT INTO mcp_servers (url, enabled) VALUES ('http://127.0.0.1:1/off', 0)")
    c = MCPAppController(db, {'auth': {'jwt_secret': 's'}})
    monkeypatch.setattr(c, '_makeClient', lambda: (_ for _ in ()).throw(AssertionError('no request is sent')))

    for server in ('http://169.254.169.254/latest', 'http://127.0.0.1:1/off'):
        ticket = mcp_app_ticket.mint(1, server, 'ui://x', 's')
        r = c.getResource({'query': {'server': server, 'resource': 'ui://x', 'ticket': ticket}})
        assert r['status_code'] == 404, server
        assert r['error'] == 'Unknown MCP server'

    r = c.getResource({'query': {'server': ['http://x'], 'resource': 'ui://x'}})
    assert r['status_code'] == 400
    assert r['error'] == 'Invalid server or resource parameter'



def _registered(monkeypatch):
    db = sqlite_db('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, url TEXT, enabled INTEGER)')
    db.execute("INSERT INTO mcp_servers (url, enabled) VALUES ('http://127.0.0.1:1/on', 1)")
    c = MCPAppController(db, {'auth': {'jwt_secret': 's'}})
    monkeypatch.setattr(c, '_makeClient', lambda: (_ for _ in ()).throw(AssertionError('no request is sent')))
    return c


def test_no_ticket_or_a_ticket_for_another_app_is_refused(monkeypatch):
    c = _registered(monkeypatch)
    server = 'http://127.0.0.1:1/on'
    for t in (None, 'garbage', ['x'], mcp_app_ticket.mint(1, server, 'ui://other', 's'),
              mcp_app_ticket.mint(1, server, 'ui://x', 'not-s'), mcp_app_ticket.mint(1, server, 'ui://x', 's', now=1000)):
        q = {'server': server, 'resource': 'ui://x', **({} if t is None else {'ticket': t})}
        r = c.getResource({'query': q})
        assert r == {'error': 'Authentication required', 'status_code': 401, 'content_type': 'text/plain'}, t
        assert render(r).body == b'Authentication required'


def test_unregistered_server_needs_a_ticket_first(monkeypatch):
    # The ticket is checked before the registered-server check: no ticket answers 401, not 404.
    c = _registered(monkeypatch)
    assert c.getResource({'query': {'server': 'http://evil/', 'resource': 'ui://x'}})['status_code'] == 401


def test_a_ticket_needs_a_session_and_a_registered_server(monkeypatch):
    c = _registered(monkeypatch)
    body = {'server': 'http://127.0.0.1:1/on', 'resource': 'ui://x'}

    assert c.appTicket({'body': body})['status_code'] == 401
    assert c.appTicket({'user_id': 3, 'body': {**body, 'server': 'http://evil/'}})['status_code'] == 404
    assert c.appTicket({'user_id': 3, 'body': {'server': 'http://127.0.0.1:1/on'}})['status_code'] == 400
    assert c.appTicket({'user_id': 3, 'body': {**body, 'resource': ['x']}})['status_code'] == 400
    r = c.appTicket({'user_id': 3, 'body': body})
    assert r['success'] is True and r['data']['expires_in'] == 120 and 'status_code' not in r
    assert mcp_app_ticket.check(r['data']['ticket'], body['server'], 'ui://x', 's') == 3


def test_html_is_served_with_a_csp_sandbox():
    resp = render({'html': '<p>x</p>', 'status_code': 200, 'content_type': 'text/html; charset=utf-8'})
    assert resp.headers['content-security-policy'] == 'sandbox allow-scripts allow-forms allow-downloads allow-modals'


def test_injected_values_cannot_end_the_script():
    # json_encode(..., JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT), checked against php -r
    assert _json_encode_hex({'a': '</script>"x\'&', 'b': '\\"', 'u': 'http://h/'}) == \
        '{"a":"\\u003C\\/script\\u003E\\u0022x\\u0027\\u0026","b":"\\\\\\u0022","u":"http:\\/\\/h\\/"}'
