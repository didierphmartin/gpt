"""Port of backend/tests/Unit/McpAppTicketTest.php, plus the shared vector that keeps the format identical to PHP."""
from __future__ import annotations

import base64
import json

from app.services import mcp_app_ticket as t

S = 'jwt-secret'


def test_same_ticket_as_php():
    # php -r: McpAppTicket::mint(7, 'http://mcps:8790/m/', 'ui://map', 'jwt-secret', 1000)
    assert t.mint(7, 'http://mcps:8790/m/', 'ui://map', S, now=1000) == \
        'eyJ1Ijo3LCJlIjoxMTIwfQ.RYPVeCQ-xLUYLOFRqK8g-Ttmik3bv4Ig_4pUsGCgfDo'


def test_a_ticket_opens_its_own_app_for_its_user():
    ticket = t.mint(7, 'http://mcps:8790/m/', 'ui://map', S, now=1000)
    assert t.check(ticket, 'http://mcps:8790/m/', 'ui://map', S, now=1000 + 60) == 7
    assert t.check(ticket, 'http://mcps:8790/m', 'ui://map', S, now=1000) == 7   # trailing slash ignored


def test_it_expires():
    ticket = t.mint(7, 'http://s', 'ui://r', S, now=1000)
    assert t.check(ticket, 'http://s', 'ui://r', S, now=1000 + t.TTL) == 7
    assert t.check(ticket, 'http://s', 'ui://r', S, now=1000 + t.TTL + 1) is None


def test_it_opens_no_other_server_or_resource():
    ticket = t.mint(7, 'http://s', 'ui://r', S, now=1000)
    assert t.check(ticket, 'http://other', 'ui://r', S, now=1000) is None
    assert t.check(ticket, 'http://s', 'ui://other', S, now=1000) is None


def test_a_forged_or_foreign_ticket_is_refused():
    ticket = t.mint(7, 'http://s', 'ui://r', S, now=1000)
    assert t.check(ticket, 'http://s', 'ui://r', 'another-secret', now=1000) is None
    payload, mac = ticket.split('.')
    other = base64.urlsafe_b64encode(json.dumps({'u': 1, 'e': 999999}).encode()).decode().rstrip('=')
    assert t.check(f'{other}.{mac}', 'http://s', 'ui://r', S, now=1000) is None
    for bad in ('', 'x', 'a.b.c', '.', f'{payload}.', 'é.é'):
        assert t.check(bad, 'http://s', 'ui://r', S, now=1000) is None
    assert t.check(ticket, 'http://s', 'ui://r', '', now=1000) is None   # no secret, no ticket


def test_a_payload_that_is_not_two_ints_is_refused():
    # Signed correctly, but the payload is not {u: int, e: int}.
    for data in ({'u': '7', 'e': 2000}, {'u': True, 'e': 2000}, {'u': 7, 'e': 2000.0}, [7, 2000]):
        payload = t._b64(json.dumps(data, separators=(',', ':')).encode())
        ticket = payload + '.' + t._b64(t._mac(payload, 'http://s', 'ui://r', S))
        assert t.check(ticket, 'http://s', 'ui://r', S, now=1000) is None, data
