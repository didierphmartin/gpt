"""Asks the PHP backend who a token belongs to and whether it may open a workflow.

The collab service holds no secret: PHP checks the token (AuthMiddleware) and
the access rule (canUserAccess), so both stay in one place.
"""
import asyncio
import json
import urllib.error
import urllib.request


class PhpBackend:
    def __init__(self, api_base: str, timeout: float = 5.0):
        self.api_base = api_base.rstrip("/")
        self.timeout = timeout

    def _call(self, method: str, path: str, token: str, body: dict | None = None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.api_base + path, data=data, method=method)
        req.add_header("Authorization", "Bearer " + token)
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as r:
                return r.status, json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            return e.code, None
        except (urllib.error.URLError, TimeoutError, ValueError, OSError):
            return 0, None

    async def user_id(self, token: str) -> int | None:
        status, body = await asyncio.to_thread(self._call, "POST", "/auth", token, {"action": "verify"})
        if status != 200 or not isinstance(body, dict) or not body.get("success"):
            return None
        uid = (body.get("data") or {}).get("user_id")
        return int(uid) if isinstance(uid, (int, str)) and str(uid).isdigit() else None

    async def workflow_status(self, token: str, workflow_id: int) -> int:
        """PHP's answer for this workflow: 200 open, 404 gone (deleted), anything else no access."""
        status, _ = await asyncio.to_thread(self._call, "GET", f"/workflows/{workflow_id}", token)
        return status

    async def can_open(self, token: str, workflow_id: int) -> bool:
        return await self.workflow_status(token, workflow_id) == 200
