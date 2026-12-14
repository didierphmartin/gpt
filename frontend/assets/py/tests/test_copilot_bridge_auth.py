"""copilot_bridge sign-in: AuthManager and the /auth routes, with the Copilot CLI and the SDK faked."""
import asyncio
import json
import os
import stat
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import copilot_bridge as cb  # noqa: E402

DEVICE_TOKEN = "gho_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"
PASTED_TOKEN = "github_pat_" + "11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz"
CLI_LINES = [
    "Failed to open browser: no display\n",
    "To authenticate, visit https://github.com/login/device and enter code WDJB-MJHT\n",
    "Failed to copy to clipboard\n",
    "Waiting for authorization...\n",
]


class FakeStdout:
    """The CLI's stdout: the given lines, then waits for ``release`` (the person approving), then EOF."""

    def __init__(self, lines, release, before_eof):
        self.lines, self.release, self.before_eof = list(lines), release, before_eof

    async def readline(self):
        if self.lines:
            return self.lines.pop(0).encode()
        await self.release.wait()
        if self.before_eof:
            self.before_eof()
            self.before_eof = None
        return b""


class FakeProc:
    def __init__(self, lines, rc, release, before_eof=None):
        self.stdout = FakeStdout(lines, release, before_eof)
        self.rc, self.returncode, self.killed = rc, None, False

    async def wait(self):
        await self.stdout.release.wait()
        self.returncode = self.rc
        return self.rc

    def kill(self):
        self.killed = True
        self.stdout.release.set()


class FakeBackend:
    def __init__(self, state_dir, token, valid=True):
        self.state_dir, self.token, self.valid, self.closed = state_dir, token, valid, False

    async def models(self):
        if not self.valid:
            raise RuntimeError(f"401 Bad credentials for {self.token}")
        return ["gpt-5", "claude-sonnet-5.5"]

    async def status(self):
        return {"signed_in": self.valid, "login": "octo" if self.valid else None, "models": 2 if self.valid else 0}

    async def close(self):
        self.closed = True


def manager(tmp_path, procs=None, valid=True):
    built, spawned = [], []

    def make_backend(state_dir, token):
        b = FakeBackend(state_dir, token, valid)
        built.append(b)
        return b

    async def spawn(argv, env):
        spawned.append((argv, env))
        return procs.pop(0)

    auth = cb.AuthManager(str(tmp_path), cli="/opt/copilot", make_backend=make_backend, spawn=spawn)
    return auth, built, spawned


def write_cli_token(tmp_path):
    def write():
        (tmp_path / "config.json").write_text('{"logged_in_users": [{"login": "octo"}], '
                                              f'"copilot_tokens": {{"https://github.com:octo": "{DEVICE_TOKEN}"}}}}')
    return write


def test_device_start_relays_code_and_link(tmp_path):
    async def go():
        release = asyncio.Event()
        auth, _, spawned = manager(tmp_path, [FakeProc(CLI_LINES, 0, release)])
        started = await auth.device_start()
        assert started == {"user_code": "WDJB-MJHT", "verification_uri": "https://github.com/login/device",
                           "expires_in": 900}
        argv, env = spawned[0]
        assert argv == ["/opt/copilot", "login", "--device-code"]
        assert env["COPILOT_HOME"] == str(tmp_path)
        assert await auth.device_status() == {"state": "pending"}
        release.set()
        await auth.close()
    asyncio.run(go())


def test_device_start_stores_the_token_in_the_state_folder(tmp_path):
    """A container has no credential store: without storeTokenPlaintext the CLI signs in but saves no token."""
    (tmp_path / "settings.json").write_text('{"banner": "never", "storeTokenPlaintext": false}')

    async def go():
        release = asyncio.Event()
        auth, _, _ = manager(tmp_path, [FakeProc(CLI_LINES, 0, release)])
        await auth.device_start()
        release.set()
        await auth.close()
    asyncio.run(go())
    assert json.loads((tmp_path / "settings.json").read_text()) == {"banner": "never", "storeTokenPlaintext": True}


def test_status_connected_after_login(tmp_path):
    async def go():
        release = asyncio.Event()
        auth, built, _ = manager(tmp_path, [FakeProc(CLI_LINES, 0, release, write_cli_token(tmp_path))])
        swapped = []

        async def on_backend(new):
            swapped.append(new)
        auth.on_backend = on_backend
        await auth.device_start()
        release.set()
        for _ in range(50):
            status = await auth.device_status()
            if status["state"] != "pending":
                break
            await asyncio.sleep(0.01)
        assert status == {"state": "connected", "login": "octo", "models": 2}
        assert auth.token() == DEVICE_TOKEN
        assert swapped == [built[-1]] and built[-1].token == DEVICE_TOKEN
    asyncio.run(go())


def test_device_login_failure_reports_reason(tmp_path):
    async def go():
        release = asyncio.Event()
        lines = CLI_LINES + ["Error: the device code expired\n"]
        auth, _, _ = manager(tmp_path, [FakeProc(lines, 1, release)])
        await auth.device_start()
        release.set()
        for _ in range(50):
            status = await auth.device_status()
            if status["state"] != "pending":
                break
            await asyncio.sleep(0.01)
        assert status == {"state": "failed", "reason": "Error: the device code expired"}
        assert auth.token() is None
    asyncio.run(go())


def test_set_token_rejects_ghp_classic(tmp_path):
    auth, built, _ = manager(tmp_path)
    assert asyncio.run(auth.set_token("ghp_" + "x" * 36)) == {
        "state": "failed",
        "reason": "A classic token (ghp_...) is ignored by Copilot: use a fine-grained token with Copilot Requests."}
    assert built == [] and auth.token() is None


def test_set_token_stores_a_valid_token_0600(tmp_path):
    auth, built, _ = manager(tmp_path)
    assert asyncio.run(auth.set_token(PASTED_TOKEN)) == {"state": "connected", "login": "octo", "models": 2}
    assert auth.token() == PASTED_TOKEN and built[-1].token == PASTED_TOKEN
    files = [p for p in tmp_path.iterdir() if p.read_text().strip() == PASTED_TOKEN]
    assert len(files) == 1 and stat.S_IMODE(files[0].stat().st_mode) == 0o600
    again = cb.AuthManager(str(tmp_path))  # a restarted service finds it
    assert again.token() == PASTED_TOKEN


def test_set_token_invalid_is_failed_without_the_token(tmp_path):
    auth, built, _ = manager(tmp_path, valid=False)
    result = asyncio.run(auth.set_token(PASTED_TOKEN))
    assert result["state"] == "failed" and PASTED_TOKEN not in result["reason"]
    assert auth.token() is None and built[-1].closed


def test_logout_clears_token(tmp_path):
    async def go():
        done = asyncio.Event()
        done.set()  # `copilot logout` exits at once
        auth, built, _ = manager(tmp_path, [FakeProc([], 0, done)])
        await auth.set_token(PASTED_TOKEN)
        (tmp_path / "config.json").write_text(f'{{"token": "{DEVICE_TOKEN}"}}')
        await auth.logout()
        assert auth.token() is None
        assert not any(PASTED_TOKEN in p.read_text() or DEVICE_TOKEN in p.read_text()
                       for p in tmp_path.rglob("*") if p.is_file())
        assert isinstance(auth.backend, cb.SignedOutBackend)  # no client: the host's login can never answer
        with pytest.raises(cb.BridgeError) as exc:
            await auth.backend.models()
        assert exc.value.status == 401
        assert (await auth.device_status())["state"] == "failed"
    asyncio.run(go())


def test_device_login_without_token_file_uses_cli_login_until_logout(tmp_path):
    async def go():
        release = asyncio.Event()
        done = asyncio.Event()
        done.set()
        auth, built, _ = manager(tmp_path, [FakeProc(CLI_LINES, 0, release), FakeProc([], 0, done)])
        await auth.device_start()
        release.set()
        for _ in range(50):
            status = await auth.device_status()
            if status["state"] != "pending":
                break
            await asyncio.sleep(0.01)
        assert status == {"state": "connected", "login": "octo", "models": 2}
        assert auth.token() is None and built[-1].token is None  # the runtime's own login, in the state folder
        restarted, rebuilt, _ = manager(tmp_path)
        assert restarted.initial_backend() is rebuilt[-1] and rebuilt[-1].token is None
        await auth.logout()
        again, _, _ = manager(tmp_path)
        assert isinstance(again.initial_backend(), cb.SignedOutBackend)
    asyncio.run(go())


def test_device_login_env_has_no_host_tokens(tmp_path, monkeypatch):
    monkeypatch.setenv("GH_TOKEN", "gho_" + "h" * 36)
    monkeypatch.setenv("COPILOT_GITHUB_TOKEN", "gho_" + "c" * 36)

    async def go():
        release = asyncio.Event()
        auth, _, spawned = manager(tmp_path, [FakeProc(CLI_LINES, 0, release)])
        await auth.device_start()
        env = spawned[0][1]
        assert not {"GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN"} & set(env)
        assert env["GH_CONFIG_DIR"].startswith(str(tmp_path)) and env["COPILOT_HOME"] == str(tmp_path)
        await auth.close()
    asyncio.run(go())


def test_logout_deletes_only_top_level_token_files(tmp_path):
    async def go():
        done = asyncio.Event()
        done.set()
        auth, _, _ = manager(tmp_path, [FakeProc([], 0, done)])
        nested = tmp_path / "cli" / "state.json"
        nested.parent.mkdir()
        nested.write_text(f'{{"token": "{DEVICE_TOKEN}", "other": 1}}')
        await auth.logout()
        assert nested.exists()  # nested CLI state is never deleted
        assert auth.token() is None
        again, _, _ = manager(tmp_path)  # and, without a device-login marker, never used
        assert again.token() is None and isinstance(again.initial_backend(), cb.SignedOutBackend)
    asyncio.run(go())


# --- Routes ---------------------------------------------------------------------------------------------------------

fastapi = pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402


class AppBackend:
    def __init__(self, name):
        self.name, self.closed = name, False

    async def open(self, model, system, tools):
        raise AssertionError("not used")

    async def models(self):
        return [self.name]

    async def status(self):
        return {"signed_in": True, "login": "octo", "models": 1}

    async def close(self):
        self.closed = True


def test_auth_routes_absent_without_flag():
    backend = AppBackend("gpt-5")
    client = TestClient(cb.create_app(cb.Bridge(backend), backend))
    for method, path in [("post", "/auth/device/start"), ("get", "/auth/device/status"), ("post", "/auth/token"),
                         ("post", "/auth/logout"), ("get", "/auth/token")]:
        assert getattr(client, method)(path).status_code == 404, path


def test_cli_without_auth_flag_mounts_no_routes(tmp_path, monkeypatch):
    assert serve_main(monkeypatch, ["--serve", "--state", str(tmp_path)]).state.auth is None
    assert isinstance(serve_main(monkeypatch, ["--serve", "--state", str(tmp_path), "--auth"]).state.auth,
                      cb.AuthManager)


def serve_main(monkeypatch, argv):
    served = {}
    monkeypatch.setitem(sys.modules, "uvicorn", SimpleNamespace(run=lambda app, **kw: served.setdefault("app", app)))
    monkeypatch.delenv("GH_CONFIG_DIR", raising=False)  # main sets it; restored after the test
    for name in ("GH_TOKEN", "GITHUB_TOKEN"):
        monkeypatch.delenv(name, raising=False)
    cb.main(argv)
    return served["app"]


def test_fresh_auth_start_is_signed_out_whatever_the_host_has(tmp_path, monkeypatch):
    monkeypatch.setenv("COPILOT_GITHUB_TOKEN", "gho_" + "e" * 36)
    app = serve_main(monkeypatch, ["--serve", "--state", str(tmp_path), "--auth"])
    assert isinstance(app.state.backend, cb.SignedOutBackend)
    assert "COPILOT_GITHUB_TOKEN" not in os.environ and os.environ["GH_CONFIG_DIR"].startswith(str(tmp_path))
    client = TestClient(app)
    assert client.get("/v1/models").status_code == 401
    r = client.post("/v1/chat/completions", json={"model": "auto", "messages": [{"role": "user", "content": "hi"}]})
    assert r.status_code == 401 and r.json()["error"]["message"] == cb.NOT_SIGNED_IN
    assert client.get("/auth/token").json() == {"token": None}
    assert client.get("/health").json()["signed_in"] is False


def test_auth_mode_uses_stored_token_not_env(tmp_path, monkeypatch):
    (tmp_path / "bridge-token").write_text(PASTED_TOKEN)
    monkeypatch.setenv("COPILOT_GITHUB_TOKEN", "gho_" + "e" * 36)
    app = serve_main(monkeypatch, ["--serve", "--state", str(tmp_path), "--auth"])
    assert isinstance(app.state.backend, cb.SdkBackend) and app.state.backend._token == PASTED_TOKEN
    assert TestClient(app).get("/auth/token").json() == {"token": PASTED_TOKEN}


def test_package_mode_uses_env_token(tmp_path, monkeypatch):
    env_token = "gho_" + "e" * 36
    monkeypatch.setenv("COPILOT_GITHUB_TOKEN", env_token)
    app = serve_main(monkeypatch, ["--serve", "--state", str(tmp_path)])
    assert app.state.backend._token == env_token and app.state.auth is None


def test_auth_routes_sign_in_swaps_the_backend(tmp_path):
    old = AppBackend("old-model")
    auth, built, _ = manager(tmp_path)
    bridge = cb.Bridge(old)
    client = TestClient(cb.create_app(bridge, old, auth=auth))
    r = client.post("/auth/token", json={"token": PASTED_TOKEN})
    assert r.status_code == 200 and r.json() == {"state": "connected", "login": "octo", "models": 2}
    assert bridge.backend is built[-1] and old.closed
    assert client.get("/v1/models").json()["data"][0]["id"] == "gpt-5"  # the new backend serves
    assert client.get("/auth/token").json() == {"token": PASTED_TOKEN}
    assert client.post("/auth/token", json={}).status_code == 400
    assert client.post("/auth/logout").status_code == 200
    assert client.get("/auth/token").json() == {"token": None}


def test_device_start_route_relays_code(tmp_path):
    release = asyncio.Event()
    backend = AppBackend("gpt-5")
    auth, _, _ = manager(tmp_path, [FakeProc(CLI_LINES, 0, release)])
    with TestClient(cb.create_app(cb.Bridge(backend), backend, auth=auth)) as client:
        r = client.post("/auth/device/start")
        assert r.status_code == 200 and r.json()["user_code"] == "WDJB-MJHT"
        assert client.get("/auth/device/status").json() == {"state": "pending"}
    # leaving the client shuts the app down, which ends the running login


def test_device_start_without_cli_is_502(tmp_path):
    backend = AppBackend("gpt-5")
    auth = cb.AuthManager(str(tmp_path), cli=str(tmp_path / "no-such-copilot"))
    client = TestClient(cb.create_app(cb.Bridge(backend), backend, auth=auth))
    r = client.post("/auth/device/start")
    assert r.status_code == 502 and "COPILOT_CLI" in r.json()["error"]["message"]
