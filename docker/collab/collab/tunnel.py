"""The quick tunnel's public address (spec §6.4).

cloudflared (compose service "tunnel", profile "share") serves its metrics on
port 2000; GET /quicktunnel answers {"hostname": "<random>.trycloudflare.com"}.
Without the tunnel, or with another tunnel tool, this is None and the owner
pastes the public address in the Share dialog instead.
"""
import asyncio
import json
import time
import urllib.request

CACHE_FOR = 10


class QuickTunnel:
    def __init__(self, metrics_url: str):
        self.url = metrics_url.rstrip("/") + "/quicktunnel"
        self._at = 0.0
        self._value = None

    def _get(self):
        try:
            with urllib.request.urlopen(self.url, timeout=2) as r:
                host = (json.loads(r.read() or b"{}") or {}).get("hostname") or ""
        except (OSError, ValueError):
            return None
        host = host.strip().lower()
        if not host or "/" in host or " " in host:
            return None
        return "https://" + host

    async def public_url(self):
        if time.monotonic() - self._at > CACHE_FOR:
            self._value = await asyncio.to_thread(self._get)
            self._at = time.monotonic()
        return self._value
