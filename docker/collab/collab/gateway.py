"""What the tunnel reaches (spec §6.2, §6.3): the guest page and the guest API.

  /                         -> redirect to the app page
  /gpt/frontend/<file>      static files from web, a fixed list of folders and
                            types; config.js, voice/config.json and index.html
                            are rewritten for the guest
  /gpt/backend/api/v1/<p>   the allowlist (filters.py), forwarded to PHP with
                            a 60-second token for the invite's creator

Upstream calls are plain HTTP/1.0 to web, so a response ends when the
connection closes (no chunked decoding; streams such as /live pass through).
"""
import asyncio
import json
import logging
import posixpath
import re
import time
import urllib.parse

from . import filters, tokens

log = logging.getLogger("collab.guest")

STATIC_TYPES = {".html", ".js", ".mjs", ".css", ".py", ".json", ".png", ".svg", ".jpg", ".jpeg", ".gif", ".webp",
                ".ico", ".woff", ".woff2", ".ttf", ".wasm", ".whl", ".zip", ".webmanifest", ".map"}
STATIC_DIRS = ("assets/", "vendor/", "voice/")
STATIC_ROOT_FILES = {"index.html", "sw.js", "manifest.webmanifest"}
PASS_RESPONSE_HEADERS = ("content-type", "cache-control", "etag", "last-modified", "content-length")
PASS_REQUEST_HEADERS = ("if-none-match", "if-modified-since", "accept", "content-type", "last-event-id")
MAX_BODY = 1024 * 1024
API_RATE = 10          # calls per second per invite
GUEST_BOOT = ('<script>window.APP_CONFIG = Object.assign(window.APP_CONFIG || {}, '
              '{ GPT_EDITION: "guest", COLLAB_URL: "/gpt/collab/" });</script>\n'
              '    <script src="assets/js/collab-guest.js?v=20261115-guest3"></script>\n    ')


class Upstream:
    def __init__(self, base: str = "http://web"):
        u = urllib.parse.urlsplit(base)
        self.host, self.port = u.hostname or "web", u.port or 80

    async def open(self, method: str, path: str, headers: dict | None = None, body: bytes | None = None):
        reader, writer = await asyncio.open_connection(self.host, self.port)
        lines = [f"{method} {path} HTTP/1.0", f"Host: {self.host}", "Connection: close"]
        for k, v in (headers or {}).items():
            lines.append(f"{k}: {v}")
        if body is not None:
            lines.append(f"Content-Length: {len(body)}")
        writer.write(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1") + (body or b""))
        await writer.drain()
        head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 60)
        status_line, *rest = head.decode("latin-1").split("\r\n")
        status = int(status_line.split(" ")[1])
        out = {}
        for line in rest:
            if ":" in line:
                k, v = line.split(":", 1)
                out[k.strip().lower()] = v.strip()
        return status, out, reader, writer

    async def fetch(self, method: str, path: str, headers: dict | None = None, body: bytes | None = None,
                    limit: int = 32 * 1024 * 1024):
        status, hdrs, reader, writer = await self.open(method, path, headers, body)
        try:
            data = await asyncio.wait_for(_read_all(reader, limit), 120)
        finally:
            writer.close()
        return status, hdrs, data


async def _read_all(reader, limit: int) -> bytes:
    """The whole body: an HTTP/1.0 response ends when web closes the connection."""
    parts, size = [], 0
    while True:
        chunk = await reader.read(64 * 1024)
        if not chunk:
            return b"".join(parts)
        size += len(chunk)
        if size > limit:
            raise ValueError("upstream response too large")
        parts.append(chunk)


def respond(writer, status: int, headers: dict, body: bytes = b""):
    reason = {200: "OK", 204: "No Content", 302: "Found", 304: "Not Modified", 400: "Bad Request",
              401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
              413: "Payload Too Large", 429: "Too Many Requests", 502: "Bad Gateway"}.get(status, "Error")
    h = {"X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Connection": "close", **headers}
    if body is not None and "Content-Length" not in h and "content-length" not in h:
        h["Content-Length"] = str(len(body))
    head = f"HTTP/1.1 {status} {reason}\r\n" + "".join(f"{k}: {v}\r\n" for k, v in h.items()) + "\r\n"
    writer.write(head.encode("latin-1") + (body or b""))


def json_response(writer, status: int, obj):
    respond(writer, status, {"Content-Type": "application/json", "Cache-Control": "no-store"},
            json.dumps(obj, separators=(",", ":")).encode())


def static_path(rel: str) -> str | None:
    """The file under frontend/ a guest may load, normalised; None to refuse."""
    rel = urllib.parse.unquote(rel)
    if "\\" in rel or "\x00" in rel:
        return None
    norm = posixpath.normpath("/" + rel).lstrip("/")
    if norm != rel or any(part.startswith(".") for part in norm.split("/")):
        return None
    if norm not in STATIC_ROOT_FILES and not norm.startswith(STATIC_DIRS):
        return None
    if posixpath.splitext(norm)[1].lower() not in STATIC_TYPES:
        return None
    return norm


class Gateway:
    def __init__(self, upstream: Upstream, invites, secret: tokens.SecretFile, api_prefix: str = "/gpt/backend/api/v1"):
        self.up = upstream
        self.invites = invites
        self.secret = secret
        self.api_prefix = api_prefix
        self.rates: dict[int, list] = {}
        self._runs: dict[tuple, float] = {}

    # --- static ---------------------------------------------------------

    async def static(self, writer, method: str, rel: str, req_headers: dict):
        if method not in ("GET", "HEAD"):
            return respond(writer, 405, {"Content-Type": "text/plain"}, b"method not allowed")
        norm = static_path(rel)
        if norm is None:
            return respond(writer, 404, {"Content-Type": "text/plain"}, b"not found")
        generated = {"assets/js/config.js": "assets/js/config.example.js",
                     "voice/config.json": "voice/config.example.json"}
        if norm in generated or norm == "index.html":
            status, hdrs, body = await self.up.fetch("GET", "/gpt/frontend/" + generated.get(norm, norm))
            if status != 200:
                return respond(writer, 502, {"Content-Type": "text/plain"}, b"upstream error")
            if norm == "assets/js/config.js":
                body += (b"\n/* --- collab guest --- */\nwindow.APP_CONFIG = window.APP_CONFIG || {};\n"
                         b"window.APP_CONFIG.GPT_EDITION = 'guest';\nwindow.APP_CONFIG.COLLAB_URL = '/gpt/collab/';\n")
            elif norm == "index.html":
                body = guest_index(body)
            ctype = hdrs.get("content-type", "application/octet-stream")
            return respond(writer, 200, {"Content-Type": ctype, "Cache-Control": "no-store"},
                           b"" if method == "HEAD" else body)
        fwd = {k: v for k, v in req_headers.items() if k in ("if-none-match", "if-modified-since")}
        status, hdrs, reader, up_writer = await self.up.open(method, "/gpt/frontend/" + urllib.parse.quote(norm), fwd)
        try:
            if status not in (200, 304):
                return respond(writer, 404, {"Content-Type": "text/plain"}, b"not found")
            out = {k.title(): v for k, v in hdrs.items() if k in PASS_RESPONSE_HEADERS}
            respond(writer, status, out, None)
            if method == "GET" and status == 200:
                await pipe(reader, writer)
        finally:
            up_writer.close()

    # --- API ------------------------------------------------------------

    def _rate_ok(self, invite_id: int) -> bool:
        now = time.monotonic()
        bucket = self.rates.setdefault(invite_id, [API_RATE, now])
        bucket[0] = min(API_RATE, bucket[0] + (now - bucket[1]) * API_RATE)
        bucket[1] = now
        if bucket[0] >= 1:
            bucket[0] -= 1
            return True
        return False

    async def api(self, writer, method: str, path: str, query: str, req_headers: dict, body: bytes, invite: dict):
        wf = invite["workflow_id"]
        hit = filters.route(method, path, wf)
        if hit is None:
            log.info("refused invite=%s %s %s", invite["id"], method, path)
            return json_response(writer, 403, {"success": False, "error": "Not available to guests"})
        if not self._rate_ok(invite["id"]):
            return json_response(writer, 429, {"success": False, "error": "Too many requests"})
        kind, match = hit
        secret = self.secret.get()
        if not secret:
            return json_response(writer, 502, {"success": False, "error": "collab service has no signing key"})
        send_body = None
        if method == "POST":
            try:
                parsed = json.loads(body or b"null")
            except ValueError:
                return json_response(writer, 400, {"success": False, "error": "JSON body expected"})
            parsed = filters.request_body(kind, parsed)
            if parsed is None:
                return json_response(writer, 403, {"success": False, "error": "Not available to guests"})
            send_body = json.dumps(parsed).encode()
        if kind == "run-stream" and not await self._run_of(match.group("run"), wf, invite["created_by"]):
            return json_response(writer, 403, {"success": False, "error": "Not a run of this workflow"})
        log.info("api invite=%s %s %s", invite["id"], method, path)
        headers = {"Authorization": "Bearer " + tokens.mint(secret, invite["created_by"])}
        headers.update({k.title(): v for k, v in req_headers.items() if k in PASS_REQUEST_HEADERS})
        target = self.api_prefix + path + ("?" + query if query else "")
        if kind in ("stream", "run-stream"):
            status, hdrs, reader, up_writer = await self.up.open(method, target, headers, send_body)
            try:
                out = {k.title(): v for k, v in hdrs.items() if k in ("content-type", "cache-control")}
                out["X-Accel-Buffering"] = "no"
                respond(writer, status, out, None)
                await writer.drain()
                await pipe(reader, writer)
            finally:
                up_writer.close()
            return
        status, hdrs, data = await self.up.fetch(method, target, headers, send_body)
        ctype = hdrs.get("content-type", "")
        if "json" in ctype and data:
            try:
                data = json.dumps(filters.response_body(kind, json.loads(data), wf), separators=(",", ":")).encode()
            except ValueError:
                return json_response(writer, 502, {"success": False, "error": "unexpected upstream response"})
        elif kind is not None:
            # A filtered call answered with something that is not JSON: never pass it unfiltered.
            data = b""
        respond(writer, status, {"Content-Type": ctype or "application/json", "Cache-Control": "no-store"}, data)

    async def _run_of(self, run_id: str, workflow_id: int, user_id: int) -> bool:
        """A run's events are allowed only for a run of the invite's workflow."""
        key = (run_id, workflow_id)
        if self._runs.get(key, 0) > time.monotonic():
            return True
        status, _, data = await self.up.fetch("GET", f"{self.api_prefix}/workflows/{workflow_id}/executions",
                                              {"Authorization": "Bearer " + tokens.mint(self.secret.get(), user_id)})
        ok = status == 200 and run_id.encode() in data
        if ok:
            self._runs[key] = time.monotonic() + 600
        return ok


def guest_index(html: bytes) -> bytes:
    """index.html with the guest flags set before anything reads APP_CONFIG."""
    text = html.decode("utf-8")
    marker = re.search(r'<script src="assets/js/api-config\.js', text)
    if marker is None:
        raise ValueError("index.html has no api-config.js script")
    return (text[:marker.start()] + GUEST_BOOT + text[marker.start():]).encode("utf-8")


async def pipe(reader, writer, chunk: int = 64 * 1024):
    while True:
        data = await reader.read(chunk)
        if not data:
            break
        writer.write(data)
        await writer.drain()
