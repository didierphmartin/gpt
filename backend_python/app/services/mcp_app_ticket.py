"""Port of Services/McpAppTicket.php: a short-lived ticket that lets an iframe load one MCP app
(GET /api/v1/mcp/app).

An iframe cannot send the session header, so the page asks for a ticket with its session
(POST /api/v1/mcp/app-ticket) and puts it in the iframe's URL. The ticket names its user and opens
only the server and resource it was made for, for TTL seconds. Signed with the session secret:
HMAC-SHA256 over the payload, the server and the resource.

Format: base64url(json {u: user id, e: expiry}) "." base64url(mac). Byte-for-byte the PHP format,
so a ticket minted by one backend checks in the other.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import time

TTL = 120


def mint(user_id: int, server: str, resource: str, secret: str, now: int | None = None) -> str:
    expiry = (int(time.time()) if now is None else now) + TTL
    # PHP json_encode(['u' => .., 'e' => ..]): no spaces
    payload = _b64(json.dumps({'u': int(user_id), 'e': expiry}, separators=(',', ':')).encode('utf-8'))
    return payload + '.' + _b64(_mac(payload, server, resource, secret))


def check(ticket: str, server: str, resource: str, secret: str, now: int | None = None) -> int | None:
    """The ticket's user id, or None: forged, expired, or made for another server or resource."""
    if not isinstance(ticket, str):
        return None
    parts = ticket.split('.')
    if len(parts) != 2 or parts[0] == '' or parts[1] == '' or secret == '':
        return None
    payload, mac = parts
    if not hmac.compare_digest(_b64(_mac(payload, server, resource, secret)).encode('utf-8'), mac.encode('utf-8')):
        return None
    try:
        std = payload.replace('-', '+').replace('_', '/')
        data = json.loads(base64.b64decode(std + '=' * (-len(std) % 4), validate=True))
    except (ValueError, binascii.Error):
        return None
    if not isinstance(data, dict):
        return None
    u, e = data.get('u'), data.get('e')
    if not _is_int(u) or not _is_int(e):
        return None
    return u if (int(time.time()) if now is None else now) <= e else None


def _is_int(v) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _mac(payload: str, server: str, resource: str, secret: str) -> bytes:
    msg = f"mcp-app\n{payload}\n{server.rstrip('/')}\n{resource}"
    return hmac.new(secret.encode('utf-8'), msg.encode('utf-8'), hashlib.sha256).digest()


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')
