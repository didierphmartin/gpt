"""copilot_bridge core: OpenAI chat completions <-> Copilot sessions, with the SDK faked."""
import asyncio
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import copilot_bridge as cb  # noqa: E402


class FakeSession:
    def __init__(self, backend, turns, model, system, tools):
        self.backend, self.turns = backend, list(turns)
        self.model, self.system, self.tools = model, system, tools
        self.prompts, self.resolved, self.closed = [], [], False

    async def _play(self):
        for event in self.turns.pop(0):
            yield event

    def send(self, prompt):
        self.prompts.append(prompt)
        return self._play()

    def resolve(self, results):
        self.resolved.append(dict(results))
        return self._play()

    async def close(self):
        self.closed = True


class FakeBackend:
    """Each open() takes the next script: a list of turns, each a list of events."""

    def __init__(self, *scripts):
        self.scripts = list(scripts)
        self.sessions = []

    async def open(self, model, system, tools):
        s = FakeSession(self, self.scripts.pop(0), model, system, tools)
        self.sessions.append(s)
        return s

    async def models(self):
        return ["gpt-5"]

    async def status(self):
        return {"signed_in": True, "login": "octo", "models": 1}


def run(coro):
    return asyncio.run(coro)


async def collect(bridge, request):
    return [c async for c in bridge.run(request)]


USER = {"role": "user", "content": "Where is order A-1042?"}
TOOLS = [{"type": "function", "function": {"name": "lookup_order", "description": "Find an order",
                                           "parameters": {"type": "object", "properties": {"order_id": {"type": "string"}}}}}]


def req(*messages, tools=TOOLS):
    return {"model": "gpt-5", "messages": list(messages), "tools": tools}


def test_plain_reply_streams_deltas_then_stop():
    backend = FakeBackend([[cb.Delta("Hel"), cb.Delta("lo"), cb.Done("Hello", None)]])
    bridge = cb.Bridge(backend)
    chunks = run(collect(bridge, req({"role": "user", "content": "hi"})))
    texts = [c["choices"][0]["delta"].get("content") for c in chunks if c["choices"][0]["delta"].get("content")]
    assert texts == ["Hel", "lo"]
    assert all(c["object"] == "chat.completion.chunk" and c["model"] == "gpt-5" for c in chunks)
    assert chunks[-1]["choices"][0]["finish_reason"] == "stop"
    assert backend.sessions[0].prompts == ["hi"]


def test_plain_reply_complete_aggregates():
    backend = FakeBackend([[cb.Delta("Hel"), cb.Delta("lo"), cb.Done("Hello", {"prompt_tokens": 3, "completion_tokens": 2, "total_tokens": 5})]])
    out = run(cb.Bridge(backend).complete(req({"role": "user", "content": "hi"})))
    assert out["object"] == "chat.completion"
    assert out["choices"][0]["message"] == {"role": "assistant", "content": "Hello"}
    assert out["choices"][0]["finish_reason"] == "stop"
    assert out["usage"]["total_tokens"] == 5


def test_done_without_deltas_still_returns_text():
    backend = FakeBackend([[cb.Done("Whole reply", None)]])
    out = run(cb.Bridge(backend).complete(req({"role": "user", "content": "hi"})))
    assert out["choices"][0]["message"]["content"] == "Whole reply"


def test_tool_request_returns_tool_calls():
    backend = FakeBackend([[cb.ToolRequest("r1", "lookup_order", {"order_id": "A-1042"})]])
    out = run(cb.Bridge(backend).complete(req(USER)))
    msg = out["choices"][0]["message"]
    assert msg["tool_calls"][0] == {"id": "r1", "type": "function",
                                    "function": {"name": "lookup_order", "arguments": "{\"order_id\": \"A-1042\"}"}}
    assert out["choices"][0]["finish_reason"] == "tool_calls"
    s = backend.sessions[0]
    assert s.model == "gpt-5"
    assert s.tools == [{"name": "lookup_order", "description": "Find an order",
                        "parameters": TOOLS[0]["function"]["parameters"]}]


def test_tool_results_resume_the_same_session():
    backend = FakeBackend(
        [[cb.ToolRequest("r1", "lookup_order", {"order_id": "A-1042"})], [cb.Delta("It shipped."), cb.Done("It shipped.", None)]],
    )
    bridge = cb.Bridge(backend)

    async def go():
        first = await bridge.complete(req({"role": "system", "content": "Be brief."}, USER))
        assistant = first["choices"][0]["message"]
        second = await bridge.complete(req({"role": "system", "content": "Be brief."}, USER, assistant,
                                           {"role": "tool", "tool_call_id": "r1", "content": "shipped"}))
        return second

    out = run(go())
    assert len(backend.sessions) == 1
    assert backend.sessions[0].system == "Be brief."
    assert backend.sessions[0].resolved == [{"r1": "shipped"}]
    assert out["choices"][0]["message"]["content"] == "It shipped."
    assert out["choices"][0]["finish_reason"] == "stop"


def test_new_user_message_continues_a_done_session():
    backend = FakeBackend([[cb.Done("Hi!", None)], [cb.Done("Fine.", None)]])
    bridge = cb.Bridge(backend)

    async def go():
        first = await bridge.complete(req({"role": "user", "content": "hi"}))
        return await bridge.complete(req({"role": "user", "content": "hi"}, first["choices"][0]["message"],
                                         {"role": "user", "content": "how are you?"}))

    out = run(go())
    assert len(backend.sessions) == 1
    assert backend.sessions[0].prompts == ["hi", "how are you?"]
    assert out["choices"][0]["message"]["content"] == "Fine."


def test_two_tool_calls_in_one_turn():
    backend = FakeBackend(
        [[cb.ToolRequest("r1", "lookup_order", {"order_id": "A-1"}), cb.ToolRequest("r2", "lookup_order", {"order_id": "B-2"})],
         [cb.Done("Both shipped.", None)]],
    )
    bridge = cb.Bridge(backend)

    async def go():
        first = await bridge.complete(req(USER))
        assistant = first["choices"][0]["message"]
        assert [c["id"] for c in assistant["tool_calls"]] == ["r1", "r2"]
        assert first["choices"][0]["finish_reason"] == "tool_calls"
        both = req(USER, assistant, {"role": "tool", "tool_call_id": "r2", "content": "yes"},
                   {"role": "tool", "tool_call_id": "r1", "content": "yes too"})
        return await bridge.complete(both)

    out = run(go())
    assert len(backend.sessions) == 1
    assert backend.sessions[0].resolved == [{"r2": "yes", "r1": "yes too"}]
    assert out["choices"][0]["message"]["content"] == "Both shipped."


def test_partial_tool_results_do_not_resume():
    backend = FakeBackend(
        [[cb.ToolRequest("r1", "lookup_order", {"order_id": "A-1"}), cb.ToolRequest("r2", "lookup_order", {"order_id": "B-2"})]],
        [[cb.Done("Seeded.", None)]],
    )
    bridge = cb.Bridge(backend)

    async def go():
        first = await bridge.complete(req(USER))
        return await bridge.complete(req(USER, first["choices"][0]["message"],
                                         {"role": "tool", "tool_call_id": "r1", "content": "yes"}))

    run(go())
    assert len(backend.sessions) == 2
    assert backend.sessions[0].resolved == []


def test_unknown_session_is_seeded_not_an_error():
    backend = FakeBackend([[cb.Done("Seeded reply", None)]])
    messages = [
        {"role": "system", "content": "Be brief."},
        USER,
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "x9", "type": "function", "function": {"name": "lookup_order", "arguments": "{\"order_id\": \"A-1042\"}"}}]},
        {"role": "tool", "tool_call_id": "x9", "content": "shipped"},
    ]
    out = run(cb.Bridge(backend).complete(req(*messages)))
    assert len(backend.sessions) == 1
    s = backend.sessions[0]
    assert s.system == "Be brief."
    assert s.prompts == [cb.transcript_prompt(messages[1:])]
    assert s.resolved == []
    assert out["choices"][0]["message"]["content"] == "Seeded reply"


def test_expired_session_is_seeded():
    backend = FakeBackend(
        [[cb.ToolRequest("r1", "lookup_order", {"order_id": "A-1042"})]],
        [[cb.Done("Seeded reply", None)]],
    )
    bridge = cb.Bridge(backend, idle_seconds=0)

    async def go():
        first = await bridge.complete(req(USER))
        messages = [USER, first["choices"][0]["message"], {"role": "tool", "tool_call_id": "r1", "content": "shipped"}]
        return messages, await bridge.complete(req(*messages))

    messages, out = run(go())
    assert len(backend.sessions) == 2
    assert backend.sessions[0].closed
    assert backend.sessions[0].resolved == []
    assert backend.sessions[1].prompts == [cb.transcript_prompt(messages)]
    assert out["choices"][0]["message"]["content"] == "Seeded reply"


def test_parallel_sessions_with_same_prefix_do_not_cross():
    backend = FakeBackend(
        [[cb.ToolRequest("r1", "lookup_order", {"order_id": "A-1042"})], [cb.Done("first", None)]],
        [[cb.ToolRequest("r2", "lookup_order", {"order_id": "A-1042"})], [cb.Done("second", None)]],
    )
    bridge = cb.Bridge(backend)

    async def go():
        a, b = await asyncio.gather(bridge.complete(req(USER)), bridge.complete(req(USER)))
        ids = {a["choices"][0]["message"]["tool_calls"][0]["id"], b["choices"][0]["message"]["tool_calls"][0]["id"]}
        assert ids == {"r1", "r2"}
        msg_b = next(m for m in (a, b) if m["choices"][0]["message"]["tool_calls"][0]["id"] == "r2")
        return await bridge.complete(req(USER, msg_b["choices"][0]["message"],
                                         {"role": "tool", "tool_call_id": "r2", "content": "shipped"}))

    out = run(go())
    assert len(backend.sessions) == 2
    s1, s2 = backend.sessions
    assert s1.resolved == []
    assert s2.resolved == [{"r2": "shipped"}]
    assert out["choices"][0]["message"]["content"] == "second"


def test_failed_event_becomes_openai_error():
    backend = FakeBackend([[cb.Failed("boom")]])
    with pytest.raises(cb.BridgeError) as err:
        run(cb.Bridge(backend).complete(req(USER)))
    assert err.value.status == 502
    assert err.value.message == "boom"
    assert backend.sessions[0].closed


def test_turn_ending_without_done_is_an_error():
    backend = FakeBackend([[cb.Delta("partial")]])
    bridge = cb.Bridge(backend)
    with pytest.raises(cb.BridgeError) as err:
        run(bridge.complete(req(USER)))
    assert err.value.status == 502
    assert err.value.message == "Copilot session ended without a reply"
    assert backend.sessions[0].closed
    assert bridge._sessions == []


def test_transcript_prompt_shape():
    messages = [
        {"role": "user", "content": "Where is order A-1042?"},
        {"role": "assistant", "content": None, "tool_calls": [
            {"id": "r1", "type": "function", "function": {"name": "lookup_order", "arguments": "{\"order_id\": \"A-1042\"}"}}]},
        {"role": "tool", "tool_call_id": "r1", "content": "shipped"},
        {"role": "user", "content": "When will it arrive?"},
    ]
    assert cb.transcript_prompt(messages) == (
        "Conversation so far:\n"
        "User: Where is order A-1042?\n"
        "Assistant called lookup_order({\"order_id\": \"A-1042\"})\n"
        "Tool lookup_order returned: shipped\n"
        "\n"
        "When will it arrive?"
    )
    assert cb.transcript_prompt([{"role": "user", "content": "hi"}]) == "hi"


def test_module_imports_without_sdk_or_fastapi():
    src = Path(cb.__file__).read_text()
    top = [l for l in src.splitlines() if l.startswith(("import ", "from "))]
    assert not any("copilot" in l or "fastapi" in l or "uvicorn" in l for l in top)
