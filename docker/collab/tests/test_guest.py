"""Phase 3: invites, the guest page, the API allowlist, guests in a room."""
import asyncio
import base64
import hashlib
import hmac
import json
import os
import tempfile
import time
import unittest

from collab import filters, tokens
from collab.gateway import Gateway, Upstream, static_path
from collab.invites import Invites
from collab.server import CollabServer
from tests.test_server import FakeBackend, connect

SECRET = "s3cret"


class FakeWeb:
    """Plays web: static files and API answers by path; records what it was sent."""

    def __init__(self):
        self.seen = []
        self.routes = {
            "/gpt/frontend/index.html": ("text/html", b'<head>\n    <script src="assets/js/api-config.js?v=1"></script>'
                                         + b"<!-- padding -->" * 40000 + b"<p>the end</p>"),
            "/gpt/frontend/assets/js/config.example.js": ("application/javascript", b"const CONFIG = {};"),
            "/gpt/frontend/assets/js/app.js": ("application/javascript", b"console.log(1)"),
            "/gpt/backend/api/v1/workflows/5": ("application/json", json.dumps({"success": True, "data": {
                "id": 5, "user_id": 1, "output_folder": "/Users/me/out", "graph": {"nodes": [
                    {"id": 1, "config": {"uid": "a", "connection": {"host": "db", "password": "pw", "api_key": ""}}},
                    {"id": 2, "config": {"uid": "b", "documents": [{"name": "x.pdf", "path": "/u/1/x.pdf", "fullPath": "/abs"}]}},
                ]}}}).encode()),
            "/gpt/backend/api/v1/tools": ("application/json", b'{"data":[]}'),
            "/gpt/backend/api/v1/me/mcp-servers": ("application/json", json.dumps({"data": [{"id": 3, "url": "http://secret:1"}]}).encode()),
            "/gpt/backend/api/v1/workflows/5/executions": ("application/json", json.dumps({"data": [{"run_id": "a" * 32}]}).encode()),
        }

    async def handle(self, reader, writer):
        head = await reader.readuntil(b"\r\n\r\n")
        lines = head.decode().split("\r\n")
        method, target, _ = lines[0].split(" ", 2)
        headers = {k.strip().lower(): v.strip() for k, v in (l.split(":", 1) for l in lines[1:] if ":" in l)}
        body = await reader.readexactly(int(headers.get("content-length", 0))) if headers.get("content-length") else b""
        self.seen.append((method, target, headers, body))
        path = target.split("?")[0]
        if path in self.routes:
            ctype, data = self.routes[path]
            writer.write(f"HTTP/1.1 200 OK\r\nContent-Type: {ctype}\r\nContent-Length: {len(data)}\r\n\r\n".encode() + data)
        else:
            writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
        await writer.drain()
        writer.close()


async def http(port, method, path, token=None, body=None, headers=None):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    h = {"Host": "x.trycloudflare.com", **(headers or {})}
    if token:
        h["Authorization"] = "Bearer " + token
    data = json.dumps(body).encode() if body is not None else b""
    if body is not None:
        h["Content-Type"] = "application/json"
    h["Content-Length"] = str(len(data))
    writer.write((f"{method} {path} HTTP/1.1\r\n" + "".join(f"{k}: {v}\r\n" for k, v in h.items()) + "\r\n").encode() + data)
    await writer.drain()
    raw = await reader.read()
    writer.close()
    head, _, rest = raw.partition(b"\r\n\r\n")
    return int(head.split(b" ")[1]), head.decode(), rest


class GuestTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        secret_path = os.path.join(self.tmp.name, "jwt")
        with open(secret_path, "w") as f:
            f.write(SECRET + "\n")
        self.web = FakeWeb()
        self.web_srv = await asyncio.start_server(self.web.handle, "127.0.0.1", 0)
        web_port = self.web_srv.sockets[0].getsockname()[1]
        self.invites = Invites(os.path.join(self.tmp.name, "c.sqlite"))
        gateway = Gateway(Upstream(f"http://127.0.0.1:{web_port}"), self.invites, tokens.SecretFile(secret_path))
        self.app = CollabServer(FakeBackend({1: {5, 6}, 2: {5}}), save_after=0.2, invites=self.invites,
                                gateway=gateway, edition="individual")
        self.srv = await asyncio.start_server(self.app.handle, "127.0.0.1", 0)
        self.port = self.srv.sockets[0].getsockname()[1]
        self.token = self.invites.create(5, 1, 24)["token"]

    async def asyncTearDown(self):
        for s in (self.srv, self.web_srv):
            s.close()
            await s.wait_closed()
        self.invites.close()
        self.tmp.cleanup()

    async def ws_join(self, token, client, name="", wf=5):
        status, c = await connect(self.port, f"/gpt/collab/ws?workflow={wf}", origin="https://x.trycloudflare.com",
                                  host="x.trycloudflare.com")
        assert status == 101, status
        await c.send({"t": "hello", "token": token, "client": client, "name": name})
        return c

    # --- invites over the owner's routes --------------------------------

    async def test_owner_creates_lists_and_revokes(self):
        status, _, body = await http(self.port, "POST", "/invites", "u1", {"workflow_id": 5, "ttl_hours": 1})
        self.assertEqual(status, 201)
        inv = json.loads(body)["data"]
        self.assertTrue(inv["token"].startswith("cgi_"))
        self.assertIsNotNone(self.invites.lookup(inv["token"]))
        status, _, body = await http(self.port, "GET", "/invites?workflow=5", "u1")
        self.assertEqual([i["id"] for i in json.loads(body)["data"]], [1, inv["id"]])
        self.assertNotIn("token", body.decode())
        status, _, _ = await http(self.port, "DELETE", f"/invites/{inv['id']}", "u1")
        self.assertEqual(status, 200)
        self.assertIsNone(self.invites.lookup(inv["token"]))

    async def test_owner_routes_need_a_session_not_an_invite(self):
        self.assertEqual((await http(self.port, "POST", "/invites", None, {"workflow_id": 5}))[0], 401)
        self.assertEqual((await http(self.port, "GET", "/invites?workflow=5", self.token))[0], 401)
        self.assertEqual((await http(self.port, "POST", "/invites", "u2", {"workflow_id": 6}))[0], 403)
        self.assertEqual((await http(self.port, "POST", "/invites", "u1", {"workflow_id": 5, "ttl_hours": 9}))[0], 400)

    async def test_deleted_workflow_is_said_so(self):
        self.app.backend.gone = {5}
        for method, path, body in (("GET", "/invites?workflow=5", None), ("POST", "/invites", {"workflow_id": 5})):
            status, _, out = await http(self.port, method, path, "u1", body)
            self.assertEqual(status, 404)
            self.assertEqual(json.loads(out)["code"], "workflow_gone")

    async def test_pasted_public_url(self):
        status, _, body = await http(self.port, "POST", "/share", "u1", {"public_url": "https://me.example.com"})
        self.assertEqual(json.loads(body)["data"]["public_url"], "https://me.example.com")
        status, _, _ = await http(self.port, "POST", "/share", "u1", {"public_url": "javascript:alert(1)"})
        self.assertEqual(status, 400)

    # --- the guest page ----------------------------------------------------

    async def test_guest_page_files(self):
        status, head, body = await http(self.port, "GET", "/")
        self.assertEqual(status, 302)
        self.assertIn("Location: /gpt/frontend/index.html", head)
        status, _, body = await http(self.port, "GET", "/gpt/frontend/index.html")
        self.assertIn(b'GPT_EDITION: "guest"', body)
        self.assertLess(body.index(b"collab-guest.js"), body.index(b"api-config.js"))
        self.assertTrue(body.endswith(b"<p>the end</p>"))   # read to the end, not one chunk
        status, _, body = await http(self.port, "GET", "/gpt/frontend/assets/js/config.js")
        self.assertEqual(status, 200)
        self.assertTrue(body.startswith(b"const CONFIG = {};"))   # the example, never the host's file
        self.assertIn(b"GPT_EDITION = 'guest'", body)
        self.assertEqual((await http(self.port, "GET", "/gpt/frontend/assets/js/app.js"))[2], b"console.log(1)")
        for bad in ("/gpt/frontend/../backend/.env", "/gpt/frontend/assets/.env", "/gpt/frontend/node_modules/x.js",
                    "/gpt/frontend/assets/x.php", "/gpt/backend/index.php", "/gpt/frontend/login.html", "/index.html"):
            self.assertEqual((await http(self.port, "GET", bad))[0], 404, bad)
        self.assertFalse(any("config.js" in t and "example" not in t for _, t, _, _ in self.web.seen))

    def test_static_path(self):
        self.assertEqual(static_path("assets/js/a.js"), "assets/js/a.js")
        for bad in ("assets/../../backend/x.js", "assets//a.js", "assets/%2e%2e/x.js", "assets/a.js\\b", "sw.php"):
            self.assertIsNone(static_path(bad), bad)

    # --- the guest API ----------------------------------------------------

    async def test_allowed_call_is_forwarded_as_the_host_and_filtered(self):
        status, _, body = await http(self.port, "GET", "/gpt/backend/api/v1/workflows/5", self.token)
        self.assertEqual(status, 200)
        data = json.loads(body)["data"]
        self.assertNotIn("output_folder", data)
        self.assertNotIn("user_id", data)
        nodes = data["graph"]["nodes"]
        self.assertEqual(nodes[0]["config"]["connection"], {"host": "db", "password": filters.SENTINEL, "api_key": ""})
        self.assertEqual(nodes[1]["config"]["documents"], [{"name": "x.pdf"}])
        _, target, headers, _ = self.web.seen[-1]
        self.assertEqual(target, "/gpt/backend/api/v1/workflows/5")
        jwt = headers["authorization"][7:]
        h, p, s = jwt.split(".")
        want = base64.urlsafe_b64encode(hmac.new(SECRET.encode(), f"{h}.{p}".encode(), hashlib.sha256).digest()).rstrip(b"=")
        self.assertEqual(s.encode(), want)
        claims = json.loads(base64.urlsafe_b64decode(p + "=="))
        self.assertEqual((claims["sub"], claims["iss"], claims["type"]), (1, "gpt-chat", "access"))
        self.assertLessEqual(claims["exp"] - time.time(), 61)

    async def test_mcp_server_urls_hidden(self):
        _, _, body = await http(self.port, "GET", "/gpt/backend/api/v1/me/mcp-servers", self.token)
        self.assertEqual(json.loads(body)["data"], [{"id": 3, "url": "(host)"}])

    async def test_everything_else_refused(self):
        for method, path in (("GET", "/workflows/6"), ("GET", "/workflows"), ("PUT", "/workflows/5"),
                             ("GET", "/mcp/servers"), ("GET", "/admin/llm-settings"), ("GET", "/settings/keys"),
                             ("POST", "/chat"), ("GET", "/workflows/runs/" + "b" * 32 + "/events"),
                             ("GET", "/mcp/host/servers"), ("POST", "/workflows/5/compile")):
            status, _, _ = await http(self.port, method, "/gpt/backend/api/v1" + path, self.token, {} if method != "GET" else None)
            self.assertEqual(status, 403, path)
        status, _, _ = await http(self.port, "POST", "/gpt/backend/api/v1/mcp/proxy", self.token,
                                  {"method": "tools/call", "server_id": 3})
        self.assertEqual(status, 403)
        forwarded = [t for _, t, _, _ in self.web.seen if "/api/v1/" in t]
        self.assertEqual(forwarded, ["/gpt/backend/api/v1/workflows/5/executions"])   # only the run check

    async def test_mcp_proxy_tools_list_only_without_server_url(self):
        await http(self.port, "POST", "/gpt/backend/api/v1/mcp/proxy", self.token,
                   {"method": "tools/list", "server_id": 3, "server_url": "http://evil"})
        self.assertEqual(json.loads(self.web.seen[-1][3]), {"method": "tools/list", "server_id": 3})

    async def test_bad_tokens_block_the_ip(self):
        self.assertEqual((await http(self.port, "GET", "/gpt/backend/api/v1/tools", None))[0], 401)
        for _ in range(3):   # calls without a token do not count
            await http(self.port, "GET", "/gpt/backend/api/v1/tools", None)
        self.assertEqual((await http(self.port, "GET", "/gpt/backend/api/v1/tools", self.token))[0], 200)
        for _ in range(5):
            await http(self.port, "GET", "/gpt/backend/api/v1/tools", "cgi_" + "x" * 40)
        self.assertEqual((await http(self.port, "GET", "/gpt/backend/api/v1/tools", self.token))[0], 429)

    async def test_expired_and_revoked_invites(self):
        old = self.invites.create(5, 1, 1, now=time.time() - 7200)["token"]
        self.assertEqual((await http(self.port, "GET", "/gpt/collab/guest", old))[0], 401)
        status, _, body = await http(self.port, "GET", "/gpt/collab/guest", self.token)
        self.assertEqual(json.loads(body)["data"]["workflow_id"], 5)

    # --- guests in a room ----------------------------------------------------

    async def test_guest_joins_only_its_workflow(self):
        g = await self.ws_join(self.token, "client-gggg", "Gina", wf=6)
        self.assertEqual(await g.closed_with(), 4403)
        g = await self.ws_join("cgi_" + "y" * 43, "client-gggg", "Gina")
        self.assertEqual(await g.closed_with(), 4401)

    async def test_guest_never_saves_and_sees_masked_ops(self):
        g = await self.ws_join(self.token, "client-gggg", "Gina")
        welcome = await g.recv()
        self.assertEqual((welcome["you"]["role"], welcome["host"]), ("guest", False))
        await g.send({"t": "ops", "batch": "g1", "ops": [{"op": "node.move", "id": "a", "x": 1, "y": 1}]})
        self.assertEqual(await g.recv(), {"t": "ops-refused", "batch": "g1", "reason": "host-away"})

        h = await self.ws_join("u1", "client-hhhh", "Host")
        self.assertTrue((await h.recv())["host"])
        self.assertEqual((await g.recv())["t"], "peer-join")
        await h.send({"t": "ops", "batch": "h1", "ops": [
            {"op": "node.update", "id": "a", "data": {"connection": {"password": "pw"}}}]})
        self.assertEqual((await h.recv())["ops"][0]["data"]["connection"]["password"], "pw")
        self.assertEqual((await g.recv())["ops"][0]["data"]["connection"]["password"], filters.SENTINEL)
        self.assertEqual(await h.recv(timeout=1), {"t": "save-request", "seq": 1})   # the host, though the guest came first

        await h.conn.close()
        self.assertEqual((await g.recv())["t"], "peer-leave")
        self.assertEqual(await g.recv(), {"t": "host-away", "seq": 1})

    async def test_revoking_closes_the_guest(self):
        g = await self.ws_join(self.token, "client-gggg", "Gina")
        await g.recv()
        await self.app.rooms.close_invite(1)
        self.assertEqual(await g.closed_with(), 4403)


class FilterTest(unittest.TestCase):
    def test_routes(self):
        self.assertEqual(filters.route("GET", "/workflows/5", 5)[0], "workflow")
        self.assertIsNone(filters.route("GET", "/workflows/7", 5))
        self.assertIsNone(filters.route("GET", "/workflows/5/export", 5))
        self.assertEqual(filters.route("GET", "/agents", 5)[0], "owners")

    def test_owner_fields_stripped(self):
        self.assertEqual(filters.response_body("owners", {"data": [{"id": 1, "owner_name": "x@y", "user_id": 2}]}, 5),
                         {"data": [{"id": 1}]})

    def test_active_only_this_workflow(self):
        self.assertIsNone(filters.response_body("active", {"data": {"workflow_id": 9}}, 5)["data"])
        self.assertEqual(filters.response_body("active", {"data": {"workflow_id": 5}}, 5)["data"], {"workflow_id": 5})

    def test_jwt_shape(self):
        h, p, _ = tokens.mint("k", 3, now=1000).split(".")
        self.assertEqual(json.loads(base64.urlsafe_b64decode(p + "==")),
                         {"iss": "gpt-chat", "iat": 1000, "exp": 1060, "sub": 3, "type": "access"})


if __name__ == "__main__":
    unittest.main()
