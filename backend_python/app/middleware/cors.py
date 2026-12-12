"""Port of CorsMiddleware.php. Headers are applied to EVERY response by main.py.

The PHP backend is served from the same origin as the pages and needs no CORS header. This backend runs on its own
port (:3002), so a page on this computer reaches it from another origin (http://127.0.0.1:8080 -> http://localhost:3002)
and sends `credentials: 'include'`, for which browsers refuse '*'. So an allowed origin is echoed with
`Access-Control-Allow-Credentials: true` and `Vary: Origin`.

Allowed: a page on this computer calling this backend on this computer, and the origins listed in
`CORS_ALLOWED_ORIGINS` ('*' only if listed). Any other origin, and a request without one, gets no CORS header, so the
browser refuses another site's request.
"""
from __future__ import annotations

from urllib.parse import urlsplit

LOOPBACK = {'localhost', '127.0.0.1', '::1'}


def _hostname(value: str, is_origin: bool) -> str:
    try:
        return (urlsplit(value if is_origin else f'http://{value}').hostname or '').lower()
    except ValueError:
        return ''


def origin_allowed(origin: str, host: str, allowed: list[str]) -> bool:
    if not origin:
        return False
    if '*' in allowed or origin in allowed:
        return True
    return _hostname(origin, True) in LOOPBACK and _hostname(host, False) in LOOPBACK


class CorsMiddleware:
    def __init__(self, config: dict | None = None):
        config = config or {}
        self.allowed_origins = list(config.get('allowed_origins', []))
        self.allowed_methods = config.get('allowed_methods', ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'])
        self.allowed_headers = config.get('allowed_headers', ['Content-Type', 'Authorization'])

    def handle(self, ctx) -> dict | None:
        if ctx['method'] == 'OPTIONS':
            return {'status_code': 204, 'headers': {}, 'body': ''}
        return None

    def headers(self, request_origin: str = '', request_host: str = '') -> dict:
        if not origin_allowed(request_origin, request_host, self.allowed_origins):
            return {'Vary': 'Origin'}
        return {
            'Access-Control-Allow-Origin': request_origin,
            'Access-Control-Allow-Methods': ', '.join(self.allowed_methods),
            'Access-Control-Allow-Headers': ', '.join(self.allowed_headers),
            'Access-Control-Allow-Credentials': 'true',
            'Vary': 'Origin',
        }
