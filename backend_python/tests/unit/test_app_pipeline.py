import time
import jwt

# A page on this computer calling this backend on its own port: the one cross-origin caller allowed by default.
LOCAL_PAGE = {'origin': 'http://127.0.0.1:8080', 'host': 'localhost:3002'}


def test_health_is_public_and_returns_root_payload(client):
    r = client.get('/', headers=LOCAL_PAGE)
    assert r.status_code == 200
    body = r.json()
    assert body['success'] is True and body['message'] == 'GPT Chat Backend API' and body['version'] == '2.0.0'
    assert body['endpoints']['drive'] == '/api/v1/drive/*'
    assert 'status_code' not in body
    assert r.headers['access-control-allow-origin'] == 'http://127.0.0.1:8080'
    # Another site, or no Origin at all: no CORS header.
    assert 'access-control-allow-origin' not in client.get('/', headers={'origin': 'https://evil.example'}).headers
    assert 'access-control-allow-origin' not in client.get('/').headers


def test_options_preflight_204_with_cors_headers(client):
    r = client.options('/api/v1/prompts', headers=LOCAL_PAGE)
    assert r.status_code == 204 and r.headers['access-control-allow-methods'] == 'GET, POST, PUT, DELETE, OPTIONS'


def test_unknown_route_404_envelope(client):
    r = client.get('/api/v1/does-not-exist', headers={'Authorization': 'Bearer nope'})
    # auth runs first: an invalid token on a protected URI is 401 before routing (same as PHP)
    assert r.status_code == 401
    r2 = client.get('/api/v1/does-not-exist', headers=_auth(client))
    assert r2.status_code == 404 and r2.json() == {'success': False, 'error': 'Endpoint not found',
                                                    'uri': '/api/v1/does-not-exist'}


def test_method_not_allowed_405(client):
    r = client.patch('/api/v1/prompts', headers=_auth(client))
    assert r.status_code == 405
    assert r.json()['error'] == 'Method not allowed' and set(r.json()['allowed_methods']) == {'GET', 'POST'}


def test_protected_route_without_token_401_message_envelope(client):
    r = client.get('/api/v1/prompts')
    assert r.status_code == 401 and r.json() == {'success': False, 'message': 'Authorization token required'}


def test_model_catalog_public(client):
    r = client.get('/api/v1/models/catalog')
    assert r.status_code == 200 and r.json()['success'] is True and isinstance(r.json()['providers'], dict | list)


def test_middleware_exception_becomes_500_envelope_with_cors(monkeypatch):
    """An exception escaping MiddlewareProcessor.process() must not fall through to
    Starlette's bare 500 (no CORS headers) — it should get the same envelope/CORS
    treatment as a controller-error."""
    from fastapi.testclient import TestClient
    from app.config import load_config
    from app.middleware.processor import MiddlewareProcessor
    from main import create_app

    def boom(self, ctx):
        raise RuntimeError('middleware kaboom')

    monkeypatch.setattr(MiddlewareProcessor, 'process', boom)
    test_client = TestClient(create_app(load_config()))
    r = test_client.get('/api/v1/prompts', headers=LOCAL_PAGE)
    assert r.status_code == 500
    assert r.json() == {'success': False, 'error': 'middleware kaboom'}
    assert r.headers['access-control-allow-origin'] == 'http://127.0.0.1:8080'


def _auth(client):
    from app.config import load_config
    secret = load_config()['auth']['jwt_secret']
    now = int(time.time())
    tok = jwt.encode({'iss': 'gpt-chat', 'iat': now, 'exp': now + 600, 'sub': 3, 'type': 'access'}, secret, 'HS256')
    return {'Authorization': f'Bearer {tok}'}
