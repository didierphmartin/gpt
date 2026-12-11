"""Port of backend/tests/Unit/Controllers/LocalSessionTest.php.

The individual edition signs its one user in without a password in the page: POST /auth/local-session hands out
the admin's session to a page served from this machine, and to nobody else."""
from __future__ import annotations

import pytest
from starlette.datastructures import Headers

from app.controllers.auth_controller import AuthController
from app.middleware.auth import decode_hs256
from tests.unit.playbook.conftest import sqlite_db

SECRET = 'test-secret-0123456789-0123456789'


@pytest.fixture(autouse=True)
def _no_edition_env(monkeypatch):
    monkeypatch.delenv('GPT_EDITION', raising=False)


def _db(*people):
    db = sqlite_db('''CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, password TEXT, role TEXT,
                      kind TEXT, first_name TEXT, last_name TEXT, plan TEXT, provider TEXT, created_at TEXT,
                      app_key_prefix TEXT, app_key_created_at TEXT, last_login TEXT)''')
    for email, role, kind in people:
        db.execute('INSERT INTO users (email, password, role, kind) VALUES (?, ?, ?, ?)', [email, 'x', role, kind])
    return db


def controller(edition='individual', auto_signin=True, db=None):
    if db is None:
        db = _db(('robot@localhost', 'admin', 'service'), ('admin@localhost', 'admin', 'person'),
                 ('later@localhost', 'admin', 'person'))
    return AuthController(db, {'edition': edition, 'auto_signin': auto_signin, 'auth': {'jwt_secret': SECRET}})


def request(headers):
    return {'method': 'POST', 'uri': '/api/v1/auth/local-session', 'headers': headers, 'body': {}}


def test_a_page_on_this_machine_gets_the_admin_session():
    for host in ('localhost:8080', '127.0.0.1:8080', '[::1]:8080', 'LOCALHOST', 'localhost'):
        c = controller()
        r = c.localSession(request({'Host': host, 'Sec-Fetch-Site': 'same-origin', 'Origin': 'http://' + host}))
        assert r['status_code'] == 200, host
        assert r['data']['user']['email'] == 'admin@localhost', host   # the first person, not the robot
        assert r['data']['access_token'] and r['data']['refresh_token']
        assert decode_hs256(r['data']['access_token'], SECRET)['sub'] == 2
        assert c.db.fetch_one('SELECT last_login FROM users WHERE id = 2')['last_login'] is not None


def test_header_names_are_case_insensitive():
    r = controller().localSession(request({'host': 'localhost:8080', 'sec-fetch-site': 'same-origin'}))
    assert r['status_code'] == 200
    # as main.py builds it: starlette's Headers
    r = controller().localSession(request(Headers({'host': '127.0.0.1:3002'})))
    assert r['status_code'] == 200


def test_foreign_host_is_refused():
    # DNS rebinding: the attacker's name resolves to 127.0.0.1, and the browser sends that name.
    for host in ('evil.example:8080', 'localhost.evil.example', '10.0.0.5:8080', ''):
        r = controller().localSession(request({'Host': host, 'Sec-Fetch-Site': 'same-origin'}))
        assert r == {'success': False, 'message': 'Automatic sign-in only works from this machine',
                     'status_code': 403}, host


def test_cross_site_request_is_refused():
    for site in ('cross-site', 'same-site', 'none'):
        r = controller().localSession(request({'Host': 'localhost:8080', 'Sec-Fetch-Site': site}))
        assert r['status_code'] == 403, site


def test_foreign_origin_is_refused():
    for origin in ('https://evil.example', 'null', 'http://localhost:9999', 'ftp://localhost:8080', '',
                   'http://localhost:bad'):
        r = controller().localSession(request({'Host': 'localhost:8080', 'Origin': origin}))
        assert r['status_code'] == 403, origin


def test_only_the_individual_edition_with_auto_signin_on():
    local = {'Host': 'localhost:8080', 'Sec-Fetch-Site': 'same-origin'}
    for edition, auto in (('', True), ('corporate', True), ('individual', False)):
        r = controller(edition, auto).localSession(request(local))
        assert r == {'success': False, 'message': 'Not found', 'status_code': 404}, (edition, auto)


def test_no_person_to_sign_in_yet():
    db = _db(('robot@localhost', 'admin', 'service'), ('user@localhost', 'user', 'person'))
    r = controller(db=db).localSession(request({'Host': 'localhost:8080'}))
    assert r == {'success': False, 'message': 'No account to sign in yet', 'status_code': 503}
