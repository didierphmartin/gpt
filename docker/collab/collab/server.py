"""The collab service: /health, the /ws WebSocket, invites and the guest gateway.

Protocol (spec §4): connect to /ws?workflow=ID, then send
  {"t":"hello","token":"<JWT or cgi_ invite>","client":"<tab uuid>","name":"<display name>"}
within HELLO_TIMEOUT seconds. A JWT is checked by PHP, and so is access to the
workflow; an invite token is checked here and is good for its one workflow.

Two ways in:
- Apache, at /gpt/collab/ (the path arrives without that prefix): /ws, and for
  the owner, /invites and /share (individual edition only).
- The tunnel (spec §6.4), straight to this port: /gpt/collab/ws for guests,
  and the gateway (gateway.py): the guest page and the API allowlist.
Everything else is 404.
"""
import asyncio
import json
import logging
import re
import time
import urllib.parse

from . import ws
from .invites import TTL_CHOICES, is_invite_token
from .rooms import Peer, Rooms

log = logging.getLogger("collab")

HELLO_TIMEOUT = 10
IDLE_TIMEOUT = 50          # the client pings every 20 s
RATE = 50                  # frames per second per connection
MAX_SOCKETS_PER_INVITE = 5
BAD_TOKENS = 5             # per IP per minute, then the IP waits BLOCK_FOR seconds
BLOCK_FOR = 600
CLIENT_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")
REASONS = {200: "OK", 201: "Created", 302: "Found", 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden",
           404: "Not Found", 413: "Payload Too Large", 429: "Too Many Requests", 502: "Bad Gateway"}


class RateLimit:
    def __init__(self, rate: float):
        self.rate, self.tokens, self.t = rate, rate, time.monotonic()

    def ok(self) -> bool:
        now = time.monotonic()
        self.tokens = min(self.rate, self.tokens + (now - self.t) * self.rate)
        self.t = now
        if self.tokens >= 1:
            self.tokens -= 1
            return True
        return False


class BadTokens:
    """5 bad invite tokens from one IP in a minute -> that IP is refused for 10 minutes."""

    def __init__(self):
        self.seen: dict[str, list[float]] = {}
        self.blocked: dict[str, float] = {}

    def is_blocked(self, ip: str) -> bool:
        until = self.blocked.get(ip)
        if until and until > time.monotonic():
            return True
        self.blocked.pop(ip, None)
        return False

    def bad(self, ip: str):
        now = time.monotonic()
        hits = [t for t in self.seen.get(ip, []) if now - t < 60] + [now]
        self.seen[ip] = hits
        if len(hits) >= BAD_TOKENS:
            self.blocked[ip] = now + BLOCK_FOR
            self.seen.pop(ip, None)
            log.warning("blocking %s for %ss after %s bad invite tokens", ip, BLOCK_FOR, len(hits))


def origin_allowed(origin: str | None, host: str | None, allowed: set[str]) -> bool:
    """Same host as the request (Apache proxies with ProxyPreserveHost), or listed."""
    if not origin:
        return False
    if origin in allowed:
        return True
    parsed = urllib.parse.urlsplit(origin)
    return bool(host) and parsed.netloc.lower() == host.lower()


class Request:
    def __init__(self, method, target, headers, body, ip):
        self.method, self.headers, self.body, self.ip = method, headers, body, ip
        url = urllib.parse.urlsplit(target)
        self.path, self.query = url.path, url.query

    def bearer(self) -> str:
        auth = self.headers.get("authorization", "")
        return auth[7:].strip() if auth.lower().startswith("bearer ") else ""


class CollabServer:
    def __init__(self, backend, allowed_origins: set[str] | None = None, save_after: float | None = None,
                 invites=None, gateway=None, tunnel=None, edition: str = ""):
        self.backend = backend
        self.rooms = Rooms() if save_after is None else Rooms(save_after)
        self.allowed_origins = allowed_origins or set()
        self.invites = invites          # None: no invites (corporate edition, tests of phase 1-2)
        self.gateway = gateway
        self.tunnel = tunnel
        self.edition = edition
        self.bad_tokens = BadTokens()
        self.sockets_per_invite: dict[int, int] = {}

    @property
    def sharing(self) -> bool:
        return self.invites is not None and self.edition == "individual"

    # --- HTTP -----------------------------------------------------------

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 10)
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError):
            writer.close()
            return
        lines = head.decode("latin-1").split("\r\n")
        try:
            method, target, _ = lines[0].split(" ", 2)
        except ValueError:
            return await self._plain(writer, 400, "bad request")
        headers = {}
        for line in lines[1:]:
            if ":" in line:
                k, v = line.split(":", 1)
                headers[k.strip().lower()] = v.strip()
        body = b""
        length = headers.get("content-length", "0")
        if not length.isdigit():
            return await self._plain(writer, 400, "bad length")
        if int(length) > 1024 * 1024:
            return await self._plain(writer, 413, "too large")
        if int(length):
            try:
                body = await asyncio.wait_for(reader.readexactly(int(length)), 30)
            except (asyncio.TimeoutError, asyncio.IncompleteReadError):
                writer.close()
                return
        peer = writer.get_extra_info("peername")
        ip = headers.get("cf-connecting-ip") or (peer[0] if peer else "?")
        req = Request(method, target, headers, body, ip)
        try:
            await self.route(req, reader, writer)
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        except Exception:   # never leave a guest hanging on an unexpected error
            log.exception("error on %s %s", method, req.path)
            try:
                await self._plain(writer, 502, "error")
            except Exception:
                pass
        finally:
            if not writer.is_closing():
                try:
                    await writer.drain()
                except ConnectionError:
                    pass
                writer.close()

    async def route(self, req: Request, reader, writer):
        path, method = req.path, req.method
        if method == "GET" and path == "/health":
            return await self._plain(writer, 200, "ok")
        if path in ("/ws", "/gpt/collab/ws"):
            if method != "GET" or req.headers.get("upgrade", "").lower() != "websocket":
                return await self._plain(writer, 400, "websocket expected")
            return await self._upgrade(req, reader, writer)
        if self.sharing:
            if path == "/share" or path == "/invites" or path.startswith("/invites/"):
                return await self._owner(req, writer)
            if self.gateway is not None:
                return await self._guest_http(req, writer)
        return await self._plain(writer, 404, "not found")

    async def _plain(self, writer, status: int, text: str):
        body = text.encode()
        writer.write(f"HTTP/1.1 {status} {REASONS.get(status, 'Error')}\r\nContent-Type: text/plain\r\n"
                     f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
        await writer.drain()

    async def _json(self, writer, status: int, obj):
        body = json.dumps(obj, separators=(",", ":")).encode()
        writer.write(f"HTTP/1.1 {status} {REASONS.get(status, 'Error')}\r\nContent-Type: application/json\r\n"
                     f"Cache-Control: no-store\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
        await writer.drain()

    # --- the guest's HTTP: page, invite info, API allowlist -------------------

    async def _guest_http(self, req: Request, writer):
        path = req.path
        if path == "/" and req.method == "GET":
            writer.write(b"HTTP/1.1 302 Found\r\nLocation: /gpt/frontend/index.html\r\nContent-Length: 0\r\n"
                         b"Connection: close\r\n\r\n")
            return
        if path.startswith("/gpt/frontend/"):
            return await self.gateway.static(writer, req.method, path[len("/gpt/frontend/"):], req.headers)
        if path == "/gpt/collab/guest" or path.startswith(self.gateway.api_prefix + "/"):
            invite = self._invite_for(req)
            if invite is None:
                return await self._json(writer, 401 if not self.bad_tokens.is_blocked(req.ip) else 429,
                                        {"success": False, "error": "This invite is not valid (expired or revoked)."})
            if path == "/gpt/collab/guest":
                return await self._json(writer, 200, {"success": True, "data": {
                    "workflow_id": invite["workflow_id"], "expires_at": invite["expires_at"]}})
            return await self.gateway.api(writer, req.method, path[len(self.gateway.api_prefix):], req.query,
                                          req.headers, req.body, invite)
        return await self._plain(writer, 404, "not found")

    def _invite_for(self, req: Request) -> dict | None:
        if self.bad_tokens.is_blocked(req.ip):
            return None
        token = req.bearer()
        invite = self.invites.lookup(token) if is_invite_token(token) else None
        if invite is None and token:
            # Only a wrong token counts: the app makes some calls with none.
            self.bad_tokens.bad(req.ip)
        return invite

    # --- the owner's invites (through Apache, with the owner's JWT) ----------

    async def _owner(self, req: Request, writer):
        token = req.bearer()
        user_id = await self.backend.user_id(token) if token and not is_invite_token(token) else None
        if user_id is None:
            return await self._json(writer, 401, {"success": False, "error": "Sign in first"})
        q = urllib.parse.parse_qs(req.query)
        if req.path == "/share":
            if req.method == "POST":
                try:
                    url = str((json.loads(req.body or b"{}") or {}).get("public_url") or "").strip().rstrip("/")
                except ValueError:
                    return await self._json(writer, 400, {"success": False, "error": "JSON body expected"})
                # https, or plain http on this machine (to try the guest page locally).
                if url and not (re.match(r"^https://[A-Za-z0-9.-]+(:\d+)?$", url)
                                or re.match(r"^http://(127\.0\.0\.1|localhost)(:\d+)?$", url)):
                    return await self._json(writer, 400, {"success": False, "error": "An https:// address, without a path"})
                self.invites.set_setting("public_url", url or None)
            return await self._json(writer, 200, {"success": True, "data": await self._share_status()})
        if req.path == "/invites" and req.method == "GET":
            wf = (q.get("workflow") or [""])[0]
            if not wf.isdigit():
                return await self._json(writer, 400, {"success": False, "error": "workflow required"})
            refused = await self._workflow_refusal(token, int(wf))
            if refused:
                return await self._json(writer, *refused)
            return await self._json(writer, 200, {"success": True, "data": self.invites.active(int(wf), user_id)})
        if req.path == "/invites" and req.method == "POST":
            try:
                body = json.loads(req.body or b"{}") or {}
                wf, ttl = int(body.get("workflow_id")), int(body.get("ttl_hours") or 24)
            except (ValueError, TypeError):
                return await self._json(writer, 400, {"success": False, "error": "workflow_id and ttl_hours expected"})
            if ttl not in TTL_CHOICES:
                return await self._json(writer, 400, {"success": False, "error": "ttl_hours is 1, 24 or 168"})
            refused = await self._workflow_refusal(token, wf)
            if refused:
                return await self._json(writer, *refused)
            inv = self.invites.create(wf, user_id, ttl)
            log.info("invite %s created for wf=%s by user=%s, %sh", inv["id"], wf, user_id, ttl)
            return await self._json(writer, 201, {"success": True, "data": inv})
        m = re.match(r"^/invites/(\d+)$", req.path)
        if m and req.method == "DELETE":
            if not self.invites.revoke(int(m.group(1)), user_id):
                return await self._json(writer, 404, {"success": False, "error": "No such invite"})
            await self.rooms.close_invite(int(m.group(1)))
            log.info("invite %s revoked by user=%s", m.group(1), user_id)
            return await self._json(writer, 200, {"success": True})
        return await self._plain(writer, 404, "not found")

    async def _workflow_refusal(self, token: str, workflow_id: int):
        """None when the owner may share this workflow, else (status, body) saying why not."""
        status = await self.backend.workflow_status(token, workflow_id)
        if status == 200:
            return None
        if status == 404:
            return 404, {"success": False, "code": "workflow_gone",
                         "error": "This workflow no longer exists. It may have been deleted."}
        return 403, {"success": False, "error": "No access to this workflow"}

    async def _share_status(self) -> dict:
        tunnel = await self.tunnel.public_url() if self.tunnel is not None else None
        pasted = self.invites.get_setting("public_url")
        return {"public_url": tunnel or pasted, "source": "tunnel" if tunnel else ("pasted" if pasted else None),
                "tunnel_url": tunnel, "pasted_url": pasted}

    # --- WebSocket ------------------------------------------------------

    async def _upgrade(self, req: Request, reader, writer):
        allowed = set(self.allowed_origins)
        if self.sharing:
            status = await self._share_status()
            if status["public_url"]:
                allowed.add(status["public_url"])
        if not origin_allowed(req.headers.get("origin"), req.headers.get("host"), allowed):
            return await self._plain(writer, 403, "origin not allowed")
        key = req.headers.get("sec-websocket-key")
        if not key:
            return await self._plain(writer, 400, "missing key")
        q = urllib.parse.parse_qs(req.query)
        wf = (q.get("workflow") or [""])[0]
        if not wf.isdigit() or int(wf) <= 0:
            return await self._plain(writer, 400, "workflow required")
        writer.write(ws.handshake_response(key))
        await writer.drain()
        await self.session(ws.Connection(reader, writer), int(wf), req.ip)

    async def _identify(self, token: str, workflow_id: int, ip: str):
        """(user_id, role, invite) or an (error code, reason) to close with."""
        if is_invite_token(token):
            if not self.sharing or self.bad_tokens.is_blocked(ip):
                return None, (4401, "invite not accepted")
            invite = self.invites.lookup(token)
            if invite is None:
                self.bad_tokens.bad(ip)
                return None, (4401, "invite expired or revoked")
            if invite["workflow_id"] != workflow_id:
                return None, (4403, "the invite is for another workflow")
            if self.sockets_per_invite.get(invite["id"], 0) >= MAX_SOCKETS_PER_INVITE:
                return None, (4429, "too many connections for this invite")
            return (invite["created_by"], "guest", invite), None
        user_id = await self.backend.user_id(token)
        if user_id is None:
            return None, (4401, "invalid or expired token")
        if not await self.backend.can_open(token, workflow_id):
            return None, (4403, "no access to this workflow")
        return (user_id, "member", None), None

    async def session(self, conn: ws.Connection, workflow_id: int, ip: str = "?"):
        peer = None
        invite = None
        try:
            try:
                hello = json.loads(await asyncio.wait_for(conn.recv(), HELLO_TIMEOUT))
            except (asyncio.TimeoutError, ValueError):
                return await conn.close(4400, "hello expected")
            if not isinstance(hello, dict) or hello.get("t") != "hello":
                return await conn.close(4400, "hello expected")
            token, client = str(hello.get("token") or ""), str(hello.get("client") or "")
            if not CLIENT_RE.match(client) or not token:
                return await conn.close(4400, "bad hello")
            who, err = await self._identify(token, workflow_id, ip)
            if err:
                return await conn.close(*err)
            user_id, role, invite = who
            name = " ".join(str(hello.get("name") or "").split())[:40] or (f"User {user_id}" if role == "member" else "Guest")
            if invite is not None:
                self.sockets_per_invite[invite["id"]] = self.sockets_per_invite.get(invite["id"], 0) + 1
                self.invites.touch(invite["id"])
                log.info("guest join wf=%s invite=%s name=%r ip=%s", workflow_id, invite["id"], name, ip)

            room = self.rooms.get(workflow_id)
            peer = Peer(client=client, user_id=user_id, name=name, send=conn.send, role=role,
                        invite_id=invite["id"] if invite else None, close=conn.close)
            await conn.send(json.dumps(await room.join(peer)))
            log.info("join wf=%s user=%s client=%s role=%s", workflow_id, user_id, client, role)

            limit = RateLimit(RATE)
            while True:
                try:
                    text = await asyncio.wait_for(conn.recv(), IDLE_TIMEOUT)
                except asyncio.TimeoutError:
                    return await conn.close(4408, "idle")
                if invite is not None and invite["expires_at"] <= time.time():
                    return await conn.close(4401, "invite expired")
                if not limit.ok():
                    continue   # drop; cursors are lossy anyway
                try:
                    msg = json.loads(text)
                except ValueError:
                    continue
                if isinstance(msg, dict):
                    if invite is not None and msg.get("t") == "ops":
                        log.info("guest ops wf=%s invite=%s n=%s", workflow_id, invite["id"], len(msg.get("ops") or []))
                    reply = await room.handle(client, msg)
                    if reply:
                        await conn.send(json.dumps(reply))
        except ws.Closed as e:
            await conn.close(e.code if e.code >= 1000 else 1000)
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            if invite is not None:
                self.sockets_per_invite[invite["id"]] = max(0, self.sockets_per_invite.get(invite["id"], 1) - 1)
            if peer is not None:
                room = self.rooms.get(workflow_id)
                if room.peers.get(peer.client) is peer:   # not replaced by a reconnect
                    await room.leave(peer.client)
                self.rooms.drop_if_empty(workflow_id)
                log.info("leave wf=%s client=%s", workflow_id, peer.client)
            await conn.close()
