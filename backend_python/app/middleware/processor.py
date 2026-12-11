"""Port of MiddlewareProcessor.php (PUBLIC_ROUTES verbatim, and the individual edition's closed routes)."""
from __future__ import annotations

from collections.abc import Callable

from app.middleware.auth import AuthMiddleware
from app.middleware.cors import CorsMiddleware
from app.services import edition
from app.support.http import Ctx

PUBLIC_ROUTES = [
    {'pattern': '/api/v1/auth', 'methods': ['POST']},
    {'pattern': '/api/v1/auth/login', 'methods': ['POST']},
    {'pattern': '/api/v1/auth/local-session', 'methods': ['POST']},   # checks its caller itself
    {'pattern': '/api/v1/auth/register', 'methods': ['POST']},
    {'pattern': '/api/v1/auth/firebase', 'methods': ['POST']},
    {'pattern': '/api/v1/auth/verify', 'methods': ['POST']},
    {'pattern': '/api/v1/auth/logout', 'methods': ['POST']},
    {'pattern': '/api/v1/evi/webhook', 'methods': ['POST']},
    # MCP App (serves HTML in iframe, cannot send auth headers): the controller requires a short-lived
    # ticket instead, minted by the authenticated /mcp/app-ticket
    {'pattern': '/api/v1/mcp/app', 'methods': ['GET']},
    {'pattern': '/api/mcp-app.php', 'methods': ['GET']},
    {'pattern': '/api/v1/scheduler/run', 'methods': ['POST']},
    {'pattern': '/api/v1/webauthn/challenge', 'methods': ['POST']},
    {'pattern': '/api/v1/webauthn/authenticate', 'methods': ['POST']},
    {'pattern': '/api/v1/models/catalog', 'methods': ['GET']},
    # Corporate first-run setup; createAdmin refuses once an admin exists.
    {'pattern': '/api/v1/setup/status', 'methods': ['GET']},
    {'pattern': '/api/v1/setup/admin', 'methods': ['POST']},
    {'pattern': '/', 'methods': ['GET']},
]

# The individual edition has no sign-in: the browser takes its session from /auth/local-session (local only).
# Every route that signs in with credentials is closed there (404). Only while that automatic sign-in is on
# (auto_signin: on when the port is published on this machine only); published on the network it is off, and
# the password is the only way in.
INDIVIDUAL_CLOSED = [
    {'pattern': '/api/v1/auth/login', 'methods': ['POST']},
    {'pattern': '/api/v1/auth/register', 'methods': ['POST']},
    {'pattern': '/api/v1/auth/firebase', 'methods': ['POST']},
    {'pattern': '/api/v1/webauthn/challenge', 'methods': ['POST']},
    {'pattern': '/api/v1/webauthn/authenticate', 'methods': ['POST']},
    {'pattern': '/api/v1/setup/status', 'methods': ['GET']},
    {'pattern': '/api/v1/setup/admin', 'methods': ['POST']},
]

# The sign-in actions of the legacy action route (POST /api/v1/auth), closed in the individual edition.
INDIVIDUAL_CLOSED_ACTIONS = ['login', 'register', 'firebase', 'sso_exchange']

# And in the individual edition only these stay open without a session: the browser's own way in, the callers
# that bring their own token (scheduler, EVI webhook, the MCP app ticket) and the health check. The legacy action
# route, verify, logout and the model catalog need the session there.
INDIVIDUAL_PUBLIC = [
    '/api/v1/auth/local-session', '/api/v1/evi/webhook', '/api/v1/mcp/app', '/api/mcp-app.php',
    '/api/v1/scheduler/run', '/',
]


def without_sign_in(config: dict) -> bool:
    """The individual edition with its automatic sign-in on: no credentials anywhere."""
    return edition.is_individual(config) and bool(config.get('auto_signin'))


def public_routes_for(config: dict) -> list[dict]:
    """The routes open without a session."""
    if not without_sign_in(config):
        return PUBLIC_ROUTES
    return [r for r in PUBLIC_ROUTES if r['pattern'] in INDIVIDUAL_PUBLIC]


def is_closed_for(config: dict, request) -> bool:
    """True when this request signs in with credentials on an edition that has none."""
    if not without_sign_in(config):
        return False
    uri = str(request.get('uri') or '').rstrip('/')
    method = str(request.get('method') or 'GET').upper()
    for r in INDIVIDUAL_CLOSED:
        if uri == r['pattern'] and method in r['methods']:
            return True
    body = request.get('body')
    action = body.get('action') if isinstance(body, dict) else None
    return uri == '/api/v1/auth' and method == 'POST' and isinstance(action, str) \
        and action in INDIVIDUAL_CLOSED_ACTIONS


class MiddlewareProcessor:
    def __init__(self, config: dict, db_factory: Callable):
        self.config = config
        self.cors = CorsMiddleware(config.get('cors') or {})
        jwt_secret = str((config.get('auth') or {}).get('jwt_secret', '') or '')
        if jwt_secret == '':
            raise RuntimeError('JWT secret is not configured (set JWT_SECRET).')
        self.auth = AuthMiddleware(jwt_secret, public_routes_for(config), config, db_factory)

    def process(self, ctx) -> dict:
        cors = self.cors.handle(ctx)
        if cors is not None:
            return {'handled': True, 'response': cors}
        # Sign-in routes of an edition without sign-in do not exist
        if is_closed_for(self.config, ctx):
            return {'handled': True, 'response': {'error': True, 'status_code': 404,
                                                  'body': {'success': False, 'message': 'Not found'}}}
        result = self.auth.handle(ctx)
        if not isinstance(result, Ctx):
            return {'handled': True, 'response': result}
        return {'handled': False, 'request': result}
