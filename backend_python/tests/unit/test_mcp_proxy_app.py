"""MCPProxyController + MCPAppController unit tests — PHP-truth strings and
byte-identical SQL.

PHP source: backend/src/Controllers/MCPProxyController.php (15-614) and
MCPAppController.php (15-225). The `McpEndpoint` cases are a straight
port of the PHP oracle backend/tests/Unit/McpProxyEndpointUrlTest.php.
"""
from __future__ import annotations

import httpx
import pytest
from starlette.datastructures import Headers

from app.controllers.mcp_app_controller import MCPAppController
from app.controllers.mcp_proxy_controller import MCPProxyController
from app.services import mcp_app_ticket
from app.services.mcp_endpoint import McpEndpoint
from app.support.http import Ctx

ALL_TABLES = ('mcp_servers', 'mcp_server_tools')


class FakeDb:
    """Records every statement so the tests can assert SQL byte-for-byte."""

    def __init__(self, one=None, all_=None, rowcount=1, tables=ALL_TABLES):
        self.one = list(one or [])
        self.all_ = list(all_ or [])
        self.rowcount = rowcount
        self.tables = set(tables)
        self.calls = []

    def _presence(self, sql):
        if sql.startswith('SHOW TABLES LIKE '):
            name = sql.split("'")[1]
            return [{'x': name}] if name in self.tables else []
        return None

    def fetch_all(self, sql, params=None):
        p = self._presence(sql)
        if p is not None:
            return p
        self.calls.append((sql, params))
        return self.all_.pop(0) if self.all_ else []

    def fetch_one(self, sql, params=None):
        self.calls.append((sql, params))
        return self.one.pop(0) if self.one else None

    def execute(self, sql, params=None):
        self.calls.append((sql, params))
        return self.rowcount


def sqls(db):
    return [s for s, _ in db.calls]


def executed(db):
    """Only the write calls (execute()), skipping SELECTs recorded via fetch_one/fetch_all."""
    return [(s, p) for s, p in db.calls if s.strip().startswith(('DELETE', 'INSERT', 'UPDATE'))]


def ctx(body=None, query=None, user_id=3, method='POST'):
    return Ctx(method=method, uri='/', headers=Headers({}), query=query or {},
               body=body if body is not None else {}, raw_body='', params={},
               user_id=user_id, authenticated=True, remote_addr='')


def proxy(db=None, config=None):
    return MCPProxyController(db if db is not None else FakeDb(), config if config is not None else {})


APP_SECRET = 'jwt-secret'


def app_ctl(db=None, config=None):
    config = config if config is not None else {'auth': {'jwt_secret': APP_SECRET}}
    return MCPAppController(db if db is not None else FakeDb(), config)


def mock(handler):
    return httpx.Client(transport=httpx.MockTransport(handler))


# ─── ported PHP oracle: McpProxyEndpointUrlTest.php ─────────────────────────
# One rule for every MCP client: the registered URL is tried as given first;
# only if that fails is "/mcp" tried, inserted into the path before any query.

def test_candidates_registered_url_first_then_mcp_appended():
    assert McpEndpoint.candidates('https://x.test', 'http') == ['https://x.test', 'https://x.test/mcp']


def test_candidates_trailing_slash_is_kept_on_the_as_given_url():
    # Apache 301-redirects a directory URL without its slash; never trim it.
    assert McpEndpoint.candidates('http://h/srv/', 'http') == ['http://h/srv/', 'http://h/srv/mcp']


def test_candidates_mcp_goes_into_the_path_before_the_query():
    assert McpEndpoint.candidates('http://localhost/servicenow/?profile=mock&toolset=jobs', 'http') == [
        'http://localhost/servicenow/?profile=mock&toolset=jobs',
        'http://localhost/servicenow/mcp?profile=mock&toolset=jobs',
    ]
    assert McpEndpoint.candidates('http://h/x?a=1#f', 'http') == ['http://h/x?a=1#f', 'http://h/x/mcp?a=1#f']


def test_candidates_mcp_and_php_endpoints_have_no_fallback():
    assert McpEndpoint.candidates('https://x.test/mcp', 'http') == ['https://x.test/mcp']
    assert McpEndpoint.candidates('https://x.test/mcp/', 'http') == ['https://x.test/mcp/']
    assert McpEndpoint.candidates('http://localhost/AI_mcp/mcp-server.php', 'http') == \
        ['http://localhost/AI_mcp/mcp-server.php']
    assert McpEndpoint.candidates('http://h/s.php?k=1', 'http') == ['http://h/s.php?k=1']


def test_candidates_sse_rewrites_sse_suffix_to_mcp():
    assert McpEndpoint.candidates('https://x.test/sse', 'sse') == ['https://x.test/mcp']
    assert McpEndpoint.candidates('https://x.test/sse/', 'sse') == ['https://x.test/mcp']
    assert McpEndpoint.candidates('https://x.test/sse?k=1', 'sse') == ['https://x.test/mcp?k=1']


def test_candidates_http_does_not_rewrite_sse_suffix():
    assert McpEndpoint.candidates('https://x.test/sse', 'http') == ['https://x.test/sse', 'https://x.test/sse/mcp']


def test_is_jsonrpc_reply():
    assert McpEndpoint.isJsonRpcReply({'jsonrpc': '2.0', 'id': 1, 'result': {}})
    assert McpEndpoint.isJsonRpcReply({'jsonrpc': '2.0', 'id': 1, 'error': {'code': -1}})
    assert not McpEndpoint.isJsonRpcReply(None)
    # Lenient servers that omit "jsonrpc" were always accepted by the loader.
    assert McpEndpoint.isJsonRpcReply({'result': {'tools': []}})
    assert not McpEndpoint.isJsonRpcReply({'status': 'ok'})
    assert not McpEndpoint.isJsonRpcReply([1, 2])


# ─── endpoint fallback in the proxy, the tools loader and the app proxy ─────

def _rpc(**kw):
    return {'jsonrpc': '2.0', 'id': 1, **kw}


def _router(answers, hits):
    """MockTransport handler: `answers` maps URL -> (status, json|text); other URLs refuse the connection."""
    def handler(req):
        url = str(req.url)
        hits.append(url)
        if url not in answers:
            raise httpx.ConnectError('connection refused', request=req)
        status, body = answers[url]
        return httpx.Response(status, json=body) if isinstance(body, dict) else httpx.Response(status, text=body)
    return handler


def test_test_connection_query_addressed_server_registers_as_given(monkeypatch):
    url = 'http://h/servicenow/?profile=mock'
    hits = []
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(_router({url: (200, _rpc(result={'serverInfo': {'name': 'servicenow'}}))}, hits)))
    r = c.forward(ctx({'action': 'test_connection', 'server_url': url}))
    assert r['success'] is True and r['serverInfo'] == {'name': 'servicenow'}
    assert hits == [url]


def test_test_connection_falls_back_to_mcp_when_the_url_as_given_fails(monkeypatch):
    hits = []
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(_router({
        'http://h/srv': (404, 'nope'),
        'http://h/srv/mcp': (200, _rpc(result={'serverInfo': {'name': 's'}})),
    }, hits)))
    assert c.forward(ctx({'action': 'test_connection', 'server_url': 'http://h/srv'}))['success'] is True
    assert hits == ['http://h/srv', 'http://h/srv/mcp']


def test_jsonrpc_error_with_http_error_status_is_the_endpoint(monkeypatch):
    hits = []
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(_router({
        'http://h/srv': (401, _rpc(error={'code': -32001, 'message': 'bad token'})),
        'http://h/srv/mcp': (200, _rpc(result={})),
    }, hits)))
    r = c.forward(ctx({'action': 'discover_tools', 'server_url': 'http://h/srv'}))
    assert r['success'] is False
    assert hits == ['http://h/srv']


def test_answering_endpoint_is_remembered_for_the_rest_of_the_exchange(monkeypatch):
    hits = []
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(_router({
        'http://h/srv': (200, '<html>not rpc</html>'),
        'http://h/srv/mcp': (200, _rpc(result={'tools': []})),
    }, hits)))
    assert c.forward(ctx({'action': 'discover_tools', 'server_url': 'http://h/srv'}))['success'] is True
    # initialize probes both; initialized + tools/list go straight to /mcp.
    assert hits == ['http://h/srv', 'http://h/srv/mcp', 'http://h/srv/mcp', 'http://h/srv/mcp']


def test_test_connection_all_candidates_failing_lists_every_url_tried(monkeypatch):
    hits = []
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(_router({}, hits)))
    r = c.forward(ctx({'action': 'test_connection', 'server_url': 'http://h/a/b'}))
    assert r['success'] is False
    assert r['url_tried'] == 'http://h/a/b, http://h/a/b/mcp'
    assert 'http://h/a/b/mcp' in r['error']


def test_app_proxy_query_addressed_server_is_reached_as_given(monkeypatch):
    url = 'http://h/servicenow/?profile=mock'
    hits = []

    def handler(req):
        import json as _json
        hits.append(str(req.url))
        if str(req.url) != url:
            raise httpx.ConnectError('refused', request=req)
        method = _json.loads(req.content)['method']
        return httpx.Response(200, json=_rpc(error={'message': 'no such resource'}) if method == 'resources/read' else _rpc(result={}))

    c = app_ctl(FakeDb(all_=[[{'url': url}]]))
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))
    r = c.getResource(app_ctx({'server': url, 'resource': 'ui://none'}))
    assert r['error'].startswith('Failed to fetch MCP resource')
    assert set(hits) == {url}


def test_app_proxy_falls_back_to_mcp_when_the_url_as_given_is_not_jsonrpc(monkeypatch):
    hits = []

    def handler(req):
        import json as _json
        hits.append(str(req.url))
        if str(req.url) == 'http://h/srv':
            return httpx.Response(200, text='<html>')
        method = _json.loads(req.content)['method']
        return httpx.Response(200, json=_rpc(result={'contents': [{'text': '<p>x</p>'}]}) if method == 'resources/read' else _rpc(result={}))

    c = app_ctl(FakeDb(all_=[[{'url': 'http://h/srv'}]]))
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))
    r = c.getResource(app_ctx({'server': 'http://h/srv', 'resource': 'ui://x'}))
    assert r['status_code'] == 200
    assert hits[0] == 'http://h/srv' and set(hits[1:]) == {'http://h/srv/mcp'}


# ─── normalizeHeaders (PHP 500-514) ─────────────────────────────────────────

def test_normalize_headers_object_form():
    c = proxy()
    assert c._normalizeHeaders({'Authorization': 'Bearer x', 'X-Foo': 'bar'}) == \
        ['Authorization: Bearer x', 'X-Foo: bar']


def test_normalize_headers_rejects_json_array_form():
    # A JSON array decodes with integer keys -> is_string($name) is always
    # false -> every entry skipped (PHP 506-507).
    c = proxy()
    assert c._normalizeHeaders(['Bearer x']) == []


def test_normalize_headers_skips_non_scalar_and_empty_names():
    c = proxy()
    assert c._normalizeHeaders({'': 'x', 'Good': 'ok', 'Bad': ['nested'], 'Null': None}) == ['Good: ok']


def test_normalize_headers_strips_crlf_and_colon_from_name_crlf_from_value():
    c = proxy()
    assert c._normalizeHeaders({'X-A\r\nB:C': 'v\r\nal'}) == ['X-ABC: val']


def test_normalize_headers_bool_cast():
    c = proxy()
    assert c._normalizeHeaders({'T': True, 'F': False}) == ['T: 1', 'F: ']


def test_normalize_headers_empty_or_invalid_input():
    c = proxy()
    assert c._normalizeHeaders(None) == []
    assert c._normalizeHeaders('not-array') == []
    assert c._normalizeHeaders({}) == []
    assert c._normalizeHeaders([]) == []


# ─── parseSSEResponse (PHP 410-429) ──────────────────────────────────────────

SSE_BODY = (
    'event: message\n'
    'data: {"jsonrpc":"2.0","id":1,"result":{"partial":true}}\n'
    '\n'
    'event: message\n'
    'data: {"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"name":"Metals News"},"capabilities":{}}}\n'
    '\n'
)


def test_parse_sse_response_takes_last_data_line():
    c = proxy()
    # Two "data:" lines: PHP keeps overwriting $jsonData, so the LAST one wins.
    assert c._parseSSEResponse(SSE_BODY) == {
        'jsonrpc': '2.0', 'id': 1,
        'result': {'serverInfo': {'name': 'Metals News'}, 'capabilities': []},
    }


def test_parse_sse_response_empty_object_becomes_empty_array():
    # json_decode(..., true) cannot distinguish {} from [] -> php_array().
    c = proxy()
    assert c._parseSSEResponse('data: {}\n') == []


def test_parse_sse_response_no_data_lines():
    c = proxy()
    assert c._parseSSEResponse('event: ping\n\n') is None


def test_parse_sse_response_ignores_non_json_data():
    c = proxy()
    assert c._parseSSEResponse('data: not json\n') is None


# ─── forward() validation (PHP 32-70) ───────────────────────────────────────

def test_forward_unknown_action():
    c = proxy()
    assert c.forward(ctx({'action': 'bogus'})) == {
        'success': False, 'error': {'code': -32600, 'message': 'Unknown action: bogus'}, 'status_code': 400,
    }


def test_forward_missing_action():
    c = proxy()
    assert c.forward(ctx({})) == {
        'success': False, 'error': {'code': -32600, 'message': 'Unknown action: '}, 'status_code': 400,
    }


def test_forward_discover_tools_requires_server_url():
    c = proxy()
    assert c.forward(ctx({'action': 'discover_tools'})) == {
        'success': False, 'error': {'code': -32602, 'message': 'Server URL required'}, 'status_code': 400,
    }
    assert c.forward(ctx({'action': 'discover_tools', 'server_url': ''})) == {
        'success': False, 'error': {'code': -32602, 'message': 'Server URL required'}, 'status_code': 400,
    }


def test_forward_proxy_requires_server_url_and_jsonrpc():
    c = proxy()
    assert c.forward(ctx({'action': 'proxy'})) == {
        'success': False, 'error': {'code': -32602, 'message': 'Server URL required'}, 'status_code': 400,
    }
    assert c.forward(ctx({'action': 'proxy', 'server_url': 'https://x.test'})) == {
        'success': False, 'error': {'code': -32602, 'message': 'JSON-RPC request required'}, 'status_code': 400,
    }


def test_forward_test_connection_requires_server_url():
    c = proxy()
    assert c.forward(ctx({'action': 'test_connection'})) == {
        'success': False, 'error': {'code': -32602, 'message': 'Server URL required'}, 'status_code': 400,
    }


# ─── proxyRequest happy path with MockTransport (PHP 75-168) ───────────────

def test_proxy_request_echo_and_header_injection(monkeypatch):
    seen = []

    def handler(req):
        seen.append(req)
        body = req.content
        import json as _json
        payload = _json.loads(body)
        if payload.get('method') == 'tools/list':
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': payload['id'], 'result': {'tools': []}})
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': payload.get('id', 1), 'result': {}})

    db = FakeDb(one=[{'url': 'http://x.test', 'user_id': '3'},
                     {'headers': '{"Authorization":"Bearer secret"}'}, {'transport': 'http'}])
    c = proxy(db)
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))

    result = c.forward(ctx({
        'action': 'proxy', 'server_id': 24, 'server_url': 'http://x.test',
        'jsonrpc': {'method': 'tools/list', 'params': {}, 'id': 1},
    }))

    assert result['success'] is True and result['status_code'] == 200
    assert result['response'] == {'jsonrpc': '2.0', 'id': 1, 'result': {'tools': []}}
    # tools/ prefix -> init handshake, notify, then the real call: 3 requests.
    assert len(seen) == 3
    for req in seen:
        assert req.headers.get('authorization') == 'Bearer secret'


def test_proxy_request_tools_call_arguments_defaults_to_empty_object(monkeypatch):
    captured = {}

    def handler(req):
        import json as _json
        payload = _json.loads(req.content)
        if payload.get('method') == 'tools/call':
            captured['params'] = payload['params']
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': payload.get('id', 1), 'result': {}})

    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))

    c.forward(ctx({
        'action': 'proxy', 'server_url': 'http://x.test',
        'jsonrpc': {'method': 'tools/call', 'params': {'name': 't', 'arguments': []}},
    }))

    assert captured['params'] == {'name': 't', 'arguments': {}}


def test_proxy_request_init_failure(monkeypatch):
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(lambda r: httpx.Response(500)))
    result = c.forward(ctx({
        'action': 'proxy', 'server_url': 'http://x.test',
        'jsonrpc': {'method': 'tools/list', 'params': {}},
    }))
    assert result == {
        'success': False, 'error': {'code': -32603, 'message': 'Failed to initialize MCP session'}, 'status_code': 500,
    }


def test_proxy_request_connect_failure_no_init_needed(monkeypatch):
    def boom(req):
        raise httpx.ConnectError('refused', request=req)
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(boom))
    result = c.forward(ctx({
        'action': 'proxy', 'server_url': 'http://x.test',
        'jsonrpc': {'method': 'ping'},
    }))
    assert result == {
        'success': False, 'error': {'code': -32603, 'message': 'Failed to connect to MCP server'}, 'status_code': 500,
    }


# ─── testConnection (PHP 173-225) ───────────────────────────────────────────

def test_test_connection_success(monkeypatch):
    def handler(req):
        return httpx.Response(200, json={
            'jsonrpc': '2.0', 'id': 1,
            'result': {'serverInfo': {'name': 'Metals News', 'version': '1.0'}, 'capabilities': {'tools': {}}},
        })
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))
    result = c.forward(ctx({'action': 'test_connection', 'server_url': 'http://x.test'}))
    assert result == {
        'success': True,
        'serverInfo': {'name': 'Metals News', 'version': '1.0'},
        'capabilities': {'tools': []},
        'status_code': 200,
    }


def test_test_connection_jsonrpc_error(monkeypatch):
    def handler(req):
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 1, 'error': {'code': -32601, 'message': 'nope'}})
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))
    result = c.forward(ctx({'action': 'test_connection', 'server_url': 'http://x.test'}))
    assert result == {
        'success': False, 'error': 'nope', 'details': {'code': -32601, 'message': 'nope'}, 'status_code': 500,
    }


def test_test_connection_network_failure(monkeypatch):
    def boom(req):
        raise httpx.ConnectError('refused', request=req)
    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(boom))
    result = c.forward(ctx({'action': 'test_connection', 'server_url': 'http://x.test'}))
    assert result['success'] is False and result['status_code'] == 500
    assert result['url_tried'] == 'http://x.test, http://x.test/mcp'
    assert result['error'].startswith('Connection failed at http://x.test:')


# ─── discoverTools + cacheTools (PHP 230-313, 519-547) ──────────────────────

def test_discover_tools_caches_and_deletes_first(monkeypatch):
    def handler(req):
        import json as _json
        payload = _json.loads(req.content)
        if payload['method'] == 'initialize':
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 1, 'result': {'serverInfo': {'name': 'S'}}})
        if payload['method'] == 'notifications/initialized':
            return httpx.Response(200, json={'success': True})
        if payload['method'] == 'tools/list':
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 2, 'result': {'tools': [
                {'name': 'a', 'description': 'desc a', 'inputSchema': {'type': 'object', 'properties': {}}},
                {'name': 'b', 'inputSchema': {'type': 'object', 'properties': {'x': {'type': 'string'}}},
                 '_meta': {'ui': {'resourceUri': 'ui://b'}}},
            ]}})
        raise AssertionError(payload)

    db = FakeDb(one=[{'url': 'http://x.test', 'user_id': 3}])   # the caller's own server
    c = proxy(db)
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))

    result = c.forward(ctx({'action': 'discover_tools', 'server_id': 24, 'server_url': 'http://x.test'}))
    assert result['success'] is True and result['status_code'] == 200
    assert [t['name'] for t in result['tools']] == ['a', 'b']
    assert result['serverInfo'] == {'name': 'S'}

    writes = executed(db)
    assert writes[0] == ('DELETE FROM mcp_server_tools WHERE server_id = ?', [24])
    insert_sql = "\n                INSERT INTO mcp_server_tools (server_id, tool_name, tool_description, input_schema, has_ui, ui_resource_uri)\n                VALUES (?, ?, ?, ?, ?, ?)\n            "
    assert writes[1] == (insert_sql, [24, 'a', 'desc a', '{"type":"object","properties":{}}', 0, None])
    assert writes[2] == (insert_sql, [24, 'b', '', '{"type":"object","properties":{"x":{"type":"string"}}}', 1, 'ui://b'])


def test_discover_tools_list_failure(monkeypatch):
    def handler(req):
        import json as _json
        payload = _json.loads(req.content)
        if payload['method'] == 'initialize':
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 1, 'result': {}})
        if payload['method'] == 'notifications/initialized':
            return httpx.Response(200, json={'success': True})
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 2, 'error': {'message': 'boom'}})

    c = proxy()
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))
    result = c.forward(ctx({'action': 'discover_tools', 'server_url': 'http://x.test'}))
    assert result == {
        'success': False, 'error': {'code': -32603, 'message': 'Failed to list tools from MCP server'}, 'status_code': 500,
    }


# ─── sanitizeSchema (PHP 552-577) ───────────────────────────────────────────

def test_sanitize_schema_empty_becomes_object():
    c = proxy()
    assert c._sanitizeSchema({}) == {}
    assert c._sanitizeSchema([]) == {}


def test_sanitize_schema_strips_meta_keys():
    c = proxy()
    schema = {'$schema': 'http://json-schema.org/draft-07/schema#', 'default': 'x', '$id': 'id',
              'definitions': {'a': 1}, '$defs': {'b': 2}, 'type': 'object'}
    assert c._sanitizeSchema(schema) == {'type': 'object'}


def test_sanitize_schema_recurses_and_empties_nested_containers():
    c = proxy()
    schema = {'type': 'object', 'properties': {}, 'items': [], 'required': ['a', 'b'],
              'nested': {'$id': 'drop-me', 'properties': {'inner': {}}}}
    assert c._sanitizeSchema(schema) == {
        'type': 'object', 'properties': {}, 'items': {}, 'required': ['a', 'b'],
        'nested': {'properties': {'inner': {}}},
    }


def test_sanitize_schema_scalar_passthrough():
    c = proxy()
    assert c._sanitizeSchema('freeform') == 'freeform'
    assert c._sanitizeSchema(None) is None


# ─── MCPAppController.getResource (PHP 32-170) ──────────────────────────────

def app_ctx(query=None):
    """The iframe's request, with a ticket for its server and resource (minted by /mcp/app-ticket)."""
    query = dict(query or {})
    if 'server' in query and 'resource' in query and 'ticket' not in query:
        query['ticket'] = mcp_app_ticket.mint(1, query['server'], query['resource'], APP_SECRET)
    return Ctx(method='GET', uri='/api/v1/mcp/app', headers=Headers({}), query=query or {}, body={},
               raw_body='', params={}, user_id=None, authenticated=False, remote_addr='')


def test_get_resource_missing_server():
    c = app_ctl()
    assert c.getResource(app_ctx({})) == {
        'error': 'Missing server parameter', 'status_code': 400, 'content_type': 'text/plain',
    }


def test_get_resource_missing_resource():
    c = app_ctl()
    assert c.getResource(app_ctx({'server': 'http://x.test'})) == {
        'error': 'Missing resource parameter', 'status_code': 400, 'content_type': 'text/plain',
    }


def test_get_resource_init_failure(monkeypatch):
    c = app_ctl(FakeDb(all_=[[{'url': 'http://x.test'}]]))
    monkeypatch.setattr(c, '_makeClient', lambda: mock(lambda r: httpx.Response(500)))
    result = c.getResource(app_ctx({'server': 'http://x.test', 'resource': 'ui://x'}))
    assert result == {'error': 'Failed to initialize MCP session', 'status_code': 502, 'content_type': 'text/plain'}


def test_get_resource_happy_path(monkeypatch):
    def handler(req):
        import json as _json
        payload = _json.loads(req.content)
        if payload['method'] == 'initialize':
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 1, 'result': {}})
        if payload['method'] == 'notifications/initialized':
            return httpx.Response(200, json={'success': True})
        if payload['method'] == 'resources/read':
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 2, 'result': {
                'contents': [{'uri': payload['params']['uri'], 'text': '<html><head></head><body>hi</body></html>'}],
            }})
        raise AssertionError(payload)

    c = app_ctl(FakeDb(all_=[[{'url': 'http://x.test'}]]))   # trailing slash ignored
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))
    result = c.getResource(app_ctx({
        'server': 'http://x.test/', 'resource': 'ui://widget', 'west': '1.5', 'label': 'Widget',
    }))
    assert result['status_code'] == 200 and result['content_type'] == 'text/html; charset=utf-8'
    assert '<script>' in result['html'] and 'window.MCP_INIT_DATA' in result['html']
    assert result['html'].endswith('<body>hi</body></html>')
    assert '"west":1.5' in result['html'] and '"label":"Widget"' in result['html']
    assert 'window.MCP_SERVER_URL = "http:\\/\\/x.test\\/";' in result['html']


def test_get_resource_no_html_content(monkeypatch):
    def handler(req):
        import json as _json
        payload = _json.loads(req.content)
        if payload['method'] == 'initialize':
            return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 1, 'result': {}})
        if payload['method'] == 'notifications/initialized':
            return httpx.Response(200, json={'success': True})
        return httpx.Response(200, json={'jsonrpc': '2.0', 'id': 2, 'result': {'contents': []}})

    c = app_ctl(FakeDb(all_=[[{'url': 'http://x.test'}]]))
    monkeypatch.setattr(c, '_makeClient', lambda: mock(handler))
    result = c.getResource(app_ctx({'server': 'http://x.test', 'resource': 'ui://x'}))
    assert result == {'error': 'No HTML content in MCP resource', 'status_code': 502, 'content_type': 'text/plain'}
