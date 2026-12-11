"""Gateway: /<folder>/<rest> is forwarded to the hosted server listening on 127.0.0.1:<its port>.

The gateway holds no credentials of its own, but the servers behind it do (a mail server's sign-in, say), and
it is published on localhost, which every page open in the browser can reach. Two checks keep those pages out:
- Host must name this machine or the compose network. A DNS-rebinding page reaches 127.0.0.1 under a name its
  owner controls, and that name is what it sends.
- Origin, when the browser sends one, must be a local page too: a foreign page may still POST to localhost
  without a preflight, and its Origin is how it shows.
MCPS_ALLOWED_HOSTS (comma-separated names) adds hosts, for a gateway reached under another name.
"""
import http.client
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

HOP_BY_HOP = {"connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade"}
# this machine, the compose service name web and worker use, and the name other containers reach the host by
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "mcps", "host.docker.internal"}
SKIP_RESPONSE = HOP_BY_HOP | {"server", "date"}   # the gateway sends its own
CONNECT_TIMEOUT = 5
CHUNK = 65536


def _hop(name: str) -> bool:
    n = name.lower()
    return n in HOP_BY_HOP or n.startswith("proxy-")


def _chunks(rfile):
    """Decode a chunked request body, yielding the data pieces."""
    while True:
        size = int(rfile.readline().split(b";")[0].strip() or b"0", 16)
        if size == 0:
            while rfile.readline().strip():   # trailers
                pass
            return
        yield rfile.read(size)
        rfile.readline()


def _hostname(value: str) -> str:
    """The name in a Host value or an origin's netloc, lower case, without port or IPv6 brackets ('' if none)."""
    try:
        return (urlsplit("//" + value.strip()).hostname or "").lower()
    except ValueError:   # a malformed port or bracket
        return ""


def allowed_hosts() -> set:
    extra = os.environ.get("MCPS_ALLOWED_HOSTS", "")
    return LOCAL_HOSTS | {h.strip().lower() for h in extra.split(",") if h.strip()}


def make_server(registry, port=8790, host="0.0.0.0") -> ThreadingHTTPServer:
    allowed = allowed_hosts()

    def local(value: str) -> bool:
        return _hostname(value) in allowed

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):   # no request logging
            pass

        def _fail(self, status, text):
            data = text.encode()
            self.send_response(status)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        def _body(self):
            if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
                return _chunks(self.rfile), True
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            return (self.rfile.read(n) if n > 0 else None), False

        def _refused(self) -> bool:
            if not local(self.headers.get("Host") or ""):
                return True
            origin = self.headers.get("Origin")
            # "null": a sandboxed frame, a file:// page or a redirect chain; never one of the local pages
            return origin is not None and not local(urlsplit(origin).netloc if "://" in origin else "")

        def _forward(self):
            if self._refused():
                self.close_connection = True   # the request body is left unread
                return self._fail(403, "forbidden")
            # the raw target: http.server collapses a leading "//" in self.path, and urlsplit reads "//host/x" as a network location
            raw = self.raw_requestline.decode("latin-1").split()
            path, _, query = (raw[1] if len(raw) > 1 else self.path).partition("?")
            folder, _, rest = path[1:].partition("/")   # exactly one leading slash: "//x" has an empty first segment
            entry = registry.get(folder) if folder and path.startswith("/") else None
            if not entry or not entry.get("port"):
                self.close_connection = True   # the request body may be unread
                return self._fail(404, "not found")
            body, chunked = self._body()
            target = "/" + rest + ("?" + query if query else "")
            incoming_proto = self.headers.get("X-Forwarded-Proto")
            headers = {k: v for k, v in self.headers.items()
                       if not _hop(k) and k.lower() not in ("host", "content-length") and not k.lower().startswith("x-forwarded-")}
            headers["X-Forwarded-Host"] = self.headers.get("Host") or ""
            headers["X-Forwarded-Proto"] = incoming_proto or "http"
            headers["X-Forwarded-Prefix"] = "/" + folder
            if isinstance(body, bytes):
                headers["Content-Length"] = str(len(body))
            conn = http.client.HTTPConnection("127.0.0.1", entry["port"], timeout=CONNECT_TIMEOUT)
            try:
                try:
                    conn.connect()
                    conn.sock.settimeout(None)   # SSE / streamable HTTP stay open for minutes
                    conn.request(self.command, target, body, headers, encode_chunked=chunked)
                    resp = conn.getresponse()
                except (OSError, http.client.HTTPException):
                    self.close_connection = True
                    return self._fail(502, "server not reachable")
                self._relay(resp)
            finally:
                conn.close()

        def _relay(self, resp):
            has_len = resp.getheader("Content-Length") is not None
            bodiless = self.command == "HEAD" or resp.status in (204, 304) or resp.status < 200
            self.send_response(resp.status)
            for k, v in resp.getheaders():
                if k.lower() not in SKIP_RESPONSE and not k.lower().startswith("proxy-"):
                    self.send_header(k, v)
            chunk_out = not has_len and not bodiless
            if chunk_out:
                self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            if bodiless:
                return
            try:
                while True:
                    data = resp.read1(CHUNK)
                    if not data:
                        break
                    self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data) if chunk_out else data)
                    self.wfile.flush()
                if chunk_out:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
            except (OSError, http.client.HTTPException):
                self.close_connection = True   # the client went away or the backend died mid-response

        def _route(self):
            try:
                self._forward()
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True

        do_GET = do_POST = do_PUT = do_DELETE = do_PATCH = do_HEAD = do_OPTIONS = _route

    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    return srv
