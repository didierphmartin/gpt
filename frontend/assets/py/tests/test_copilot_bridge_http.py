"""copilot_bridge HTTP surface and SDK backend, with the Copilot SDK faked (no SDK needed to run these)."""
import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import copilot_bridge as cb  # noqa: E402

fastapi = pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

BLOCK = object()  # a fake turn that waits here until the session is closed


class FakeSession:
    def __init__(self, turns, model, system, tools):
        self.turns, self.model, self.system, self.tools = list(turns), model, system, tools
        self.prompts, self.resolved, self.closed = [], [], False

    async def _play(self):
        for event in self.turns.pop(0):
            if event is BLOCK:
                await asyncio.Event().wait()
            yield event

    def send(self, prompt):
        self.prompts.append(prompt)
        return self._play()

    def resolve(self, results):
        self.resolved.append(dict(results))
        return self._play()

    async def close(self):
        await asyncio.sleep(0)  # a real close awaits RPCs (abort, disconnect): it must survive cancellation
        self.closed = True


class FakeBackend:
    def __init__(self, *scripts, models=("claude-sonnet-5.5", "gpt-5")):
        self.scripts, self.sessions, self._models = list(scripts), [], list(models)

    async def open(self, model, system, tools):
        s = FakeSession(self.scripts.pop(0), model, system, tools)
        self.sessions.append(s)
        return s

    async def models(self):
        return list(self._models)

    async def status(self):
        return {"signed_in": True, "login": "octo", "models": len(self._models)}


TOOLS = [{"type": "function", "function": {"name": "lookup_order", "description": "Find an order",
                                           "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}}}},
         {"type": "function", "function": {"name": "cancel_order", "description": "Cancel an order",
                                           "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}}}}]
USER = {"role": "user", "content": "Where is order A-1042?"}


def client_for(backend):
    return TestClient(cb.create_app(cb.Bridge(backend), backend))


def sse_lines(text):
    return [line for line in text.splitlines() if line.startswith("data: ")]


def test_models_route_lists_plan_models():
    r = client_for(FakeBackend()).get("/v1/models")
    assert r.status_code == 200
    assert r.json() == {"object": "list", "data": [
        {"id": "claude-sonnet-5.5", "object": "model", "owned_by": "github-copilot"},
        {"id": "gpt-5", "object": "model", "owned_by": "github-copilot"}]}


def test_unknown_model_is_400_with_openai_error():
    backend = FakeBackend([[cb.Done("never")]])
    r = client_for(backend).post("/v1/chat/completions", json={"model": "claude-sonnet-4-5", "messages": [USER]})
    assert r.status_code == 400
    assert r.json() == {"error": {"message": 'model "claude-sonnet-4-5" is not in this Copilot plan',
                                  "type": "invalid_request_error"}}
    assert backend.sessions == []  # checked before any session is opened


def test_auto_model_is_accepted():
    backend = FakeBackend([[cb.Done("hi")]])
    r = client_for(backend).post("/v1/chat/completions", json={"model": "auto", "messages": [USER]})
    assert r.status_code == 200
    assert r.json()["choices"][0]["message"]["content"] == "hi"


def test_non_stream_returns_chat_completion():
    backend = FakeBackend([[cb.Delta("Hel"), cb.Delta("lo"), cb.Done("Hello", {"prompt_tokens": 3,
                                                                             "completion_tokens": 2,
                                                                             "total_tokens": 5})]])
    r = client_for(backend).post("/v1/chat/completions", json={"model": "gpt-5", "messages": [USER]})
    body = r.json()
    assert body["object"] == "chat.completion"
    assert body["choices"][0]["message"] == {"role": "assistant", "content": "Hello"}
    assert body["usage"]["total_tokens"] == 5


def test_stream_ends_with_done_line():
    backend = FakeBackend([[cb.Delta("Hel"), cb.Delta("lo"), cb.Done("Hello")]])
    r = client_for(backend).post("/v1/chat/completions",
                                 json={"model": "gpt-5", "messages": [USER], "stream": True})
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("text/event-stream")
    lines = sse_lines(r.text)
    assert lines[-1] == "data: [DONE]"
    chunks = [json.loads(line[6:]) for line in lines[:-1]]
    assert "".join(c["choices"][0]["delta"].get("content") or "" for c in chunks) == "Hello"
    assert chunks[-1]["choices"][0]["finish_reason"] == "stop"


def test_stream_tool_calls_chunk():
    backend = FakeBackend([[cb.ToolRequest("req-1", "lookup_order", {"order_id": "A-1042"})]])
    r = client_for(backend).post("/v1/chat/completions",
                                 json={"model": "gpt-5", "messages": [USER], "tools": TOOLS, "stream": True})
    chunks = [json.loads(line[6:]) for line in sse_lines(r.text)[:-1]]
    calls = [t for c in chunks for t in c["choices"][0]["delta"].get("tool_calls") or []]
    assert calls == [{"index": 0, "id": "req-1", "type": "function",
                      "function": {"name": "lookup_order", "arguments": '{"order_id": "A-1042"}'}}]
    assert chunks[-1]["choices"][0]["finish_reason"] == "tool_calls"


def test_include_usage_adds_final_usage_chunk():
    usage = {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5}
    backend = FakeBackend([[cb.Delta("Hi"), cb.Done("Hi", usage)]])
    r = client_for(backend).post("/v1/chat/completions", json={
        "model": "gpt-5", "messages": [USER], "stream": True, "stream_options": {"include_usage": True}})
    lines = sse_lines(r.text)
    assert lines[-1] == "data: [DONE]"
    last = json.loads(lines[-2][6:])
    assert last["choices"] == [] and last["usage"] == usage
    finish = json.loads(lines[-3][6:])
    assert finish["choices"][0]["finish_reason"] == "stop" and "usage" not in finish


def test_stream_failure_before_first_chunk_is_http_error():
    class Broken(FakeBackend):
        async def open(self, model, system, tools):
            raise RuntimeError("runtime is down")

    r = client_for(Broken()).post("/v1/chat/completions",
                                  json={"model": "gpt-5", "messages": [USER], "stream": True})
    assert r.status_code == 502
    assert r.json() == {"error": {"message": "runtime is down", "type": "api_error"}}


def test_stream_failure_as_the_first_copilot_event_is_http_error():
    # Allowance exhausted, rate limit, session.error: the first Copilot event fails, before the 200 is sent.
    backend = FakeBackend([[cb.Failed("You have exceeded your premium request allowance")]])
    r = client_for(backend).post("/v1/chat/completions",
                                 json={"model": "gpt-5", "messages": [USER], "stream": True})
    assert r.status_code == 502
    assert r.json() == {"error": {"message": "You have exceeded your premium request allowance", "type": "api_error"}}
    assert backend.sessions[0].closed


def test_stream_failure_mid_stream_is_an_error_event():
    backend = FakeBackend([[cb.Delta("Hel"), cb.Failed("quota exceeded")]])
    r = client_for(backend).post("/v1/chat/completions",
                                 json={"model": "gpt-5", "messages": [USER], "stream": True})
    lines = sse_lines(r.text)
    assert json.loads(lines[-1][6:]) == {"error": {"message": "quota exceeded", "type": "api_error"}}
    assert backend.sessions[0].closed


def test_client_disconnect_closes_session():
    backend = FakeBackend([[cb.Delta("Hel"), BLOCK, cb.Done("Hello")]])
    bridge = cb.Bridge(backend)
    app = cb.create_app(bridge, backend)
    body = json.dumps({"model": "gpt-5", "messages": [USER], "stream": True}).encode()

    async def drive():
        got_delta = asyncio.Event()
        sent = []
        request_sent = False

        async def receive():
            nonlocal request_sent
            if not request_sent:
                request_sent = True
                return {"type": "http.request", "body": body, "more_body": False}
            await got_delta.wait()
            return {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)
            if message["type"] == "http.response.body" and b'"Hel"' in message.get("body", b""):
                got_delta.set()

        scope = {"type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"}, "http_version": "1.1",
                 "method": "POST", "scheme": "http", "path": "/v1/chat/completions", "raw_path": b"/v1/chat/completions",
                 "query_string": b"", "root_path": "", "headers": [(b"content-type", b"application/json")],
                 "client": ("127.0.0.1", 5000), "server": ("127.0.0.1", 8792)}
        await asyncio.wait_for(app(scope, receive, send), timeout=5)
        await asyncio.gather(*cb._closing)  # a close interrupted by the cancellation finishes in the background
        return sent

    sent = asyncio.run(drive())
    assert any(b'"Hel"' in m.get("body", b"") for m in sent if m["type"] == "http.response.body")
    assert backend.sessions[0].closed
    assert bridge._sessions == []


def test_tool_choice_none_declares_no_tools():
    backend = FakeBackend([[cb.Done("ok")]])
    client_for(backend).post("/v1/chat/completions", json={
        "model": "gpt-5", "messages": [USER], "tools": TOOLS, "tool_choice": "none"})
    assert backend.sessions[0].tools == []


def test_tool_choice_named_tool_declares_only_it():
    backend = FakeBackend([[cb.Done("ok")]])
    client_for(backend).post("/v1/chat/completions", json={
        "model": "gpt-5", "messages": [USER], "tools": TOOLS,
        "tool_choice": {"type": "function", "function": {"name": "cancel_order"}}})
    assert backend.sessions[0].tools == [{"name": "cancel_order", "description": "Cancel an order",
                                          "parameters": {"type": "object",
                                                         "properties": {"order_id": {"type": "string"}}}}]


def test_tool_choice_auto_declares_every_tool():
    backend = FakeBackend([[cb.Done("ok")]])
    client_for(backend).post("/v1/chat/completions", json={
        "model": "gpt-5", "messages": [USER], "tools": TOOLS, "tool_choice": "auto"})
    assert [t["name"] for t in backend.sessions[0].tools] == ["lookup_order", "cancel_order"]


def test_other_declared_tools_open_a_new_session():
    """Review I4: a session's tools are fixed when it opens. Turn 1 names one tool and gets a tool call; turn 2 sends
    the result with tool_choice auto and both tools: a new session with both, not the one that knows only one."""
    backend = FakeBackend([[cb.ToolRequest("req-1", "lookup_order", {"order_id": "A-1042"})]],
                          [[cb.Done("Order A-1042 ships today.")]])
    client = client_for(backend)
    r1 = client.post("/v1/chat/completions", json={
        "model": "gpt-5", "messages": [USER], "tools": TOOLS,
        "tool_choice": {"type": "function", "function": {"name": "lookup_order"}}})
    message = r1.json()["choices"][0]["message"]
    assert message["tool_calls"][0]["id"] == "req-1"
    r2 = client.post("/v1/chat/completions", json={
        "model": "gpt-5", "tools": TOOLS, "tool_choice": "auto",
        "messages": [USER, message, {"role": "tool", "tool_call_id": "req-1", "content": "shipped"}]})
    assert r2.json()["choices"][0]["message"]["content"] == "Order A-1042 ships today."
    assert len(backend.sessions) == 2  # backend.open called twice
    assert [t["name"] for t in backend.sessions[0].tools] == ["lookup_order"]
    assert [t["name"] for t in backend.sessions[1].tools] == ["lookup_order", "cancel_order"]
    assert backend.sessions[0].resolved == []


def test_same_declared_tools_resume_the_session():
    backend = FakeBackend([[cb.ToolRequest("req-1", "lookup_order", {"order_id": "A-1042"})],
                           [cb.Done("Order A-1042 ships today.")]])
    client = client_for(backend)
    r1 = client.post("/v1/chat/completions", json={"model": "gpt-5", "messages": [USER], "tools": TOOLS})
    message = r1.json()["choices"][0]["message"]
    client.post("/v1/chat/completions", json={
        "model": "gpt-5", "tools": list(reversed(TOOLS)),
        "messages": [USER, message, {"role": "tool", "tool_call_id": "req-1", "content": "shipped"}]})
    assert len(backend.sessions) == 1
    assert backend.sessions[0].resolved == [{"req-1": "shipped"}]


# --- SdkBackend, with a fake SDK client --------------------------------------------------------------------------

class FakeSdkClient:
    async def get_auth_status(self):
        return SimpleNamespace(is_authenticated=True, login="octo")

    async def list_models(self):
        return [SimpleNamespace(id="claude-haiku-4.5"), SimpleNamespace(id="gpt-5")]


def test_health_never_contains_token(tmp_path):
    backend = cb.SdkBackend(str(tmp_path), "gho_secret")
    backend._client = FakeSdkClient()
    r = TestClient(cb.create_app(cb.Bridge(backend), backend)).get("/health")
    assert r.status_code == 200
    assert r.json() == {"signed_in": True, "login": "octo", "models": 2}
    assert "gho_secret" not in r.text


def test_health_error_never_contains_token(tmp_path):
    class Leaky(FakeSdkClient):
        async def get_auth_status(self):
            raise RuntimeError("auth failed for token gho_secret")

    backend = cb.SdkBackend(str(tmp_path), "gho_secret")
    backend._client = Leaky()
    r = TestClient(cb.create_app(cb.Bridge(backend), backend)).get("/health")
    assert r.json()["signed_in"] is False
    assert "gho_secret" not in r.text


# --- The SDK session's event translation ------------------------------------------------------------------------

def ev(kind, agent_id=None, **data):
    return SimpleNamespace(type=SimpleNamespace(value=kind), agent_id=agent_id, data=SimpleNamespace(**data))


class FakeSdkSession:
    """Plays a scripted list of events per send/handle_pending_tool_call; records what was sent."""

    def __init__(self, *bursts):
        self.bursts, self.handler, self.sent, self.handled = list(bursts), None, [], []
        self.disconnected = False
        self.rpc = SimpleNamespace(tools=SimpleNamespace(handle_pending_tool_call=self._handle))

    def on(self, handler):
        self.handler = handler
        return lambda: None

    def _emit(self):
        for e in self.bursts.pop(0):
            self.handler(e)

    async def send(self, prompt):
        self.sent.append(prompt)
        self._emit()

    async def _handle(self, request):
        self.handled.append(request)
        if len(self.handled) == 1:  # one burst per resolve, however many results it posts
            self._emit()

    async def abort(self):
        pass

    async def disconnect(self):
        self.disconnected = True


def tool_req(call_id, name):
    return SimpleNamespace(tool_call_id=call_id, name=name)


async def events_of(iterator):
    return [e async for e in iterator]


def test_sdk_session_tool_batch_ends_when_every_requested_tool_arrived():
    sdk = FakeSdkSession([
        ev("assistant.message_delta", delta_content="Checking."),
        ev("assistant.message", content="Checking.", tool_requests=[tool_req("c1", "lookup_order"),
                                                                     tool_req("c2", "lookup_order")]),
        ev("external_tool.requested", request_id="r1", tool_call_id="c1", tool_name="lookup_order",
           arguments={"order_id": "A-1"}),
        ev("external_tool.requested", request_id="r2", tool_call_id="c2", tool_name="lookup_order",
           arguments='{"order_id": "A-2"}'),
    ], [
        ev("assistant.message_delta", delta_content="Both shipped."),
        ev("assistant.message", content="Both shipped.", tool_requests=[]),
        ev("assistant.usage", input_tokens=10, output_tokens=4),
        ev("assistant.usage", input_tokens=5, output_tokens=1),
        ev("session.idle", aborted=None),
    ])

    async def go():
        deleted = []

        async def delete():
            deleted.append(True)

        s = cb._SdkSession(sdk, ["lookup_order"], lambda **kw: kw, delete=delete)
        first = await events_of(s.send("Where are A-1 and A-2?"))
        second = await events_of(s.resolve({"r1": "shipped", "r2": "shipped"}))
        await s.close()
        return first, second, deleted

    first, second, deleted = asyncio.run(go())
    assert first == [cb.Delta("Checking."), cb.ToolRequest("r1", "lookup_order", {"order_id": "A-1"}),
                     cb.ToolRequest("r2", "lookup_order", {"order_id": "A-2"})]
    assert sdk.handled == [{"request_id": "r1", "result": "shipped"}, {"request_id": "r2", "result": "shipped"}]
    assert second == [cb.Delta("Both shipped."),
                      cb.Done("Both shipped.", {"prompt_tokens": 15, "completion_tokens": 5, "total_tokens": 20})]
    assert sdk.disconnected and deleted == [True]


def test_sdk_session_tool_request_before_assistant_message():
    sdk = FakeSdkSession([
        ev("external_tool.requested", request_id="r1", tool_call_id="c1", tool_name="lookup_order", arguments={}),
        ev("assistant.message", content="", tool_requests=[tool_req("c1", "lookup_order")]),
    ])

    async def go():
        return await events_of(cb._SdkSession(sdk, ["lookup_order"], lambda **kw: kw).send("hi"))

    assert asyncio.run(go()) == [cb.ToolRequest("r1", "lookup_order", {})]


def test_sdk_session_error_and_subagent_events():
    sdk = FakeSdkSession([
        ev("assistant.message_delta", agent_id="sub-1", delta_content="ignored"),
        ev("session.error", error_type="quota", message="You have no premium requests left"),
    ])

    async def go():
        return await events_of(cb._SdkSession(sdk, [], lambda **kw: kw).send("hi"))

    assert asyncio.run(go()) == [cb.Failed("You have no premium requests left")]


def test_sdk_session_aborted_idle_is_failed():
    sdk = FakeSdkSession([ev("session.idle", aborted=True)])

    async def go():
        return await events_of(cb._SdkSession(sdk, [], lambda **kw: kw).send("hi"))

    assert asyncio.run(go()) == [cb.Failed("Copilot aborted the turn")]


class TokenErrors(FakeBackend):
    """An SdkBackend-like backend whose errors carry its token."""
    token = "gho_secret"

    def scrub(self, text):
        return text.replace(self.token, "***")

    async def models(self):
        raise RuntimeError("401 for token gho_secret")


def test_models_error_never_contains_token():
    r = client_for(TokenErrors()).get("/v1/models")
    assert r.status_code == 502 and "gho_secret" not in r.text and "***" in r.text


def test_chat_errors_never_contain_token():
    class OpenFails(TokenErrors):
        async def models(self):
            return ["gpt-5"]

        async def open(self, model, system, tools):
            raise RuntimeError("bad credentials gho_secret")

    for stream in (False, True):
        r = client_for(OpenFails()).post("/v1/chat/completions",
                                         json={"model": "gpt-5", "messages": [USER], "stream": stream})
        assert r.status_code == 502 and "gho_secret" not in r.text

    class MidStream(TokenErrors):
        async def models(self):
            return ["gpt-5"]

    backend = MidStream([[cb.Delta("Hel"), cb.Failed("token gho_secret expired")]])
    r = client_for(backend).post("/v1/chat/completions", json={"model": "gpt-5", "messages": [USER], "stream": True})
    assert "gho_secret" not in r.text and "expired" in r.text


def test_sdk_session_turn_has_a_safety_ceiling(monkeypatch):
    sdk = FakeSdkSession([ev("assistant.message_delta", delta_content="Hel")])  # then nothing, ever
    monkeypatch.setattr(cb._SdkSession, "TURN_SECONDS", 0.05)

    async def go():
        return await asyncio.wait_for(events_of(cb._SdkSession(sdk, [], lambda **kw: kw).send("hi")), timeout=2)

    assert asyncio.run(go()) == [cb.Delta("Hel"), cb.Failed("Copilot did not answer within 0.05 s")]


def test_sdk_session_close_deletes_even_if_disconnect_fails():
    class BadDisconnect(FakeSdkSession):
        async def disconnect(self):
            raise RuntimeError("connection lost")

    deleted = []

    async def delete():
        deleted.append(True)

    async def go():
        s = cb._SdkSession(BadDisconnect(), [], lambda **kw: kw, delete=delete)
        with pytest.raises(RuntimeError):
            await s.close()

    asyncio.run(go())
    assert deleted == [True]
