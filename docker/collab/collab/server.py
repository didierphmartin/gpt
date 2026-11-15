"""The collab service: GET /health and the /ws WebSocket (presence, phase 1).

Protocol (spec §4): connect to /ws?workflow=ID, then send
  {"t":"hello","token":"<JWT>","client":"<tab uuid>","name":"<display name>"}
within HELLO_TIMEOUT seconds. The token is checked by PHP; so is access to the
workflow. Then cursor / select / ping frames; peers get peer-join / peer-leave.
"""
import asyncio
import json
import logging
import re
import time
import urllib.parse

from . import ws
from .rooms import Peer, Rooms

log = logging.getLogger("collab")

HELLO_TIMEOUT = 10
IDLE_TIMEOUT = 50          # the client pings every 20 s
RATE = 50                  # frames per second per connection
CLIENT_RE = re.compile(r"^[A-Za-z0-9-]{8,64}$")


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


def origin_allowed(origin: str | None, host: str | None, allowed: set[str]) -> bool:
    """Same host as the request (Apache proxies with ProxyPreserveHost), or listed."""
    if not origin:
        return False
    if origin in allowed:
        return True
    parsed = urllib.parse.urlsplit(origin)
    return bool(host) and parsed.netloc.lower() == host.lower()


class CollabServer:
    def __init__(self, backend, allowed_origins: set[str] | None = None, save_after: float | None = None):
        self.backend = backend
        self.rooms = Rooms() if save_after is None else Rooms(save_after)
        self.allowed_origins = allowed_origins or set()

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
        url = urllib.parse.urlsplit(target)
        path = url.path
        if method == "GET" and path == "/health":
            return await self._plain(writer, 200, "ok")
        if method == "GET" and path == "/ws" and headers.get("upgrade", "").lower() == "websocket":
            if not origin_allowed(headers.get("origin"), headers.get("host"), self.allowed_origins):
                return await self._plain(writer, 403, "origin not allowed")
            key = headers.get("sec-websocket-key")
            if not key:
                return await self._plain(writer, 400, "missing key")
            q = urllib.parse.parse_qs(url.query)
            wf = (q.get("workflow") or [""])[0]
            if not wf.isdigit() or int(wf) <= 0:
                return await self._plain(writer, 400, "workflow required")
            writer.write(ws.handshake_response(key))
            await writer.drain()
            await self.session(ws.Connection(reader, writer), int(wf))
            return
        return await self._plain(writer, 404, "not found")

    async def _plain(self, writer, status: int, text: str):
        reason = {200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found"}.get(status, "Error")
        body = text.encode()
        writer.write(f"HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain\r\n"
                     f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
        try:
            await writer.drain()
        finally:
            writer.close()

    async def session(self, conn: ws.Connection, workflow_id: int):
        peer = None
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
            user_id = await self.backend.user_id(token)
            if user_id is None:
                return await conn.close(4401, "invalid or expired token")
            if not await self.backend.can_open(token, workflow_id):
                return await conn.close(4403, "no access to this workflow")
            name = " ".join(str(hello.get("name") or "").split())[:40] or f"User {user_id}"

            room = self.rooms.get(workflow_id)
            peer = Peer(client=client, user_id=user_id, name=name, send=conn.send)
            await conn.send(json.dumps(await room.join(peer)))
            log.info("join wf=%s user=%s client=%s", workflow_id, user_id, client)

            limit = RateLimit(RATE)
            while True:
                try:
                    text = await asyncio.wait_for(conn.recv(), IDLE_TIMEOUT)
                except asyncio.TimeoutError:
                    return await conn.close(4408, "idle")
                if not limit.ok():
                    continue   # drop; cursors are lossy anyway
                try:
                    msg = json.loads(text)
                except ValueError:
                    continue
                if isinstance(msg, dict):
                    reply = await room.handle(client, msg)
                    if reply:
                        await conn.send(json.dumps(reply))
        except ws.Closed as e:
            await conn.close(e.code if e.code >= 1000 else 1000)
        except (asyncio.IncompleteReadError, ConnectionError):
            pass
        finally:
            if peer is not None:
                room = self.rooms.get(workflow_id)
                if room.peers.get(peer.client) is peer:   # not replaced by a reconnect
                    await room.leave(peer.client)
                self.rooms.drop_if_empty(workflow_id)
                log.info("leave wf=%s client=%s", workflow_id, peer.client)
            await conn.close()
