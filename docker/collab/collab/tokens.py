"""Short-lived access tokens for a guest's calls to PHP (spec §6.3).

A guest never holds a session for the host's account. For each allowed API
call the collab service signs a 60-second access token for the invite's
creator, the same claims AuthController issues (iss gpt-chat, type access).
The secret is JWT_SECRET alone, written by web's entrypoint to its own file
(/run/collab-secret/jwt); this container never sees secrets.env, which also
holds the individual edition's admin password.
"""
import base64
import hashlib
import hmac
import json
import time


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def mint(secret: str, user_id: int, ttl: int = 60, now: float | None = None) -> str:
    now = int(now if now is not None else time.time())
    header = _b64(json.dumps({"typ": "JWT", "alg": "HS256"}, separators=(",", ":")).encode())
    claims = {"iss": "gpt-chat", "iat": now, "exp": now + ttl, "sub": int(user_id), "type": "access"}
    payload = _b64(json.dumps(claims, separators=(",", ":")).encode())
    sig = hmac.new(secret.encode(), f"{header}.{payload}".encode(), hashlib.sha256).digest()
    return f"{header}.{payload}.{_b64(sig)}"


class SecretFile:
    """Reads the secret when first needed: web writes the file on its boot."""

    def __init__(self, path: str):
        self.path = path
        self._value = ""

    def get(self) -> str:
        if not self._value:
            try:
                with open(self.path, encoding="utf-8") as f:
                    self._value = f.read().strip()
            except OSError:
                return ""
        return self._value
