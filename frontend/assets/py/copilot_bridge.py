"""Copilot bridge: an OpenAI chat-completions server that runs each conversation as a GitHub Copilot session.

SynergyAI runs every tool itself. Tools are declared to Copilot without handlers; when Copilot asks for one, the
bridge returns it to the caller as OpenAI ``tool_calls`` and keeps the session waiting. When the caller posts the tool
results, the bridge resumes that session. A request no live session recognises (unknown or expired) is never an
error: a new session is opened and seeded with the earlier turns as a transcript.

This module's core (events, protocols, transcript, ``Bridge``) imports neither the Copilot SDK nor the HTTP server,
so it can be tested with a fake backend and copied into compiled packages. Runs on Python 3.11+.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, AsyncIterator, Protocol, Union


# --- Events a live session yields --------------------------------------------------------------------------------

@dataclass
class Delta:
    """A piece of the assistant's reply text."""
    text: str


@dataclass
class ToolRequest:
    """Copilot asks for one of our tools; ``request_id`` becomes the OpenAI tool call id."""
    request_id: str
    name: str
    arguments: dict


@dataclass
class Done:
    """The assistant finished its reply; ``text`` is the whole reply, ``usage`` OpenAI-shaped tokens when known."""
    text: str
    usage: dict | None = None


@dataclass
class Failed:
    """The turn failed; the session is closed."""
    message: str


Event = Union[Delta, ToolRequest, Done, Failed]


class LiveSession(Protocol):
    """One Copilot session. ``send`` and ``resolve`` each play one turn: the iterator ends after ``Done`` or
    ``Failed``, or after the last ``ToolRequest`` of an assistant message (the session then waits for ``resolve``)."""

    def send(self, prompt: str) -> AsyncIterator[Event]: ...

    def resolve(self, results: dict[str, str]) -> AsyncIterator[Event]: ...  # request_id -> result text

    async def close(self) -> None: ...


class Backend(Protocol):
    """Opens sessions. ``tools`` are ``{"name", "description", "parameters"}`` dicts, declared without handlers."""

    async def open(self, model: str, system: str, tools: list[dict]) -> LiveSession: ...

    async def models(self) -> list[str]: ...

    async def status(self) -> dict: ...  # {"signed_in": bool, "login": str | None, "models": int}


class BridgeError(Exception):
    """An error the HTTP layer returns as an OpenAI error body with ``status``."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


# --- Message helpers ------------------------------------------------------------------------------------------------

def _text(content: Any) -> str:
    """Message content as plain text (OpenAI content may be a string, None, or a list of parts)."""
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(p.get("text", "") if isinstance(p, dict) else str(p) for p in content)
    return str(content)


def _canonical_args(arguments: Any) -> Any:
    if isinstance(arguments, str):
        try:
            return json.loads(arguments)
        except ValueError:
            return arguments
    return arguments


def _fingerprint(messages: list[dict]) -> str:
    """sha256 of the canonical JSON of each message's role, content, tool_calls and tool_call_id."""
    canon = []
    for m in messages:
        calls = [{"id": c.get("id"), "name": (c.get("function") or {}).get("name"),
                  "arguments": _canonical_args((c.get("function") or {}).get("arguments"))}
                 for c in (m.get("tool_calls") or [])]
        canon.append({"role": m.get("role"), "content": _text(m.get("content")) or None,
                      "tool_calls": calls or None, "tool_call_id": m.get("tool_call_id")})
    return hashlib.sha256(json.dumps(canon, sort_keys=True).encode("utf-8")).hexdigest()


def _arguments_json(arguments: Any) -> str:
    return arguments if isinstance(arguments, str) else json.dumps(arguments, ensure_ascii=False)


def transcript_prompt(messages: list[dict]) -> str:
    """The first prompt of a seeded session: earlier turns as role-labelled text, then the last user message.

    With a single user message the prompt is that message alone. When the conversation does not end with a user
    message (e.g. it ends with tool results), every message is part of the transcript."""
    if not messages:
        return ""
    last_user = messages[-1].get("role") == "user"
    earlier = messages[:-1] if last_user else messages
    tool_names = {c.get("id"): (c.get("function") or {}).get("name")
                  for m in messages for c in (m.get("tool_calls") or [])}
    lines = []
    for m in earlier:
        role, text = m.get("role"), _text(m.get("content"))
        if role == "user":
            lines.append(f"User: {text}")
        elif role == "assistant":
            if text:
                lines.append(f"Assistant: {text}")
            for c in m.get("tool_calls") or []:
                fn = c.get("function") or {}
                lines.append(f"Assistant called {fn.get('name')}({_arguments_json(fn.get('arguments') or {})})")
        elif role == "tool":
            name = tool_names.get(m.get("tool_call_id")) or m.get("name") or "tool"
            lines.append(f"Tool {name} returned: {text}")
        elif text:
            lines.append(f"{str(role).capitalize()}: {text}")
    if last_user and not lines:
        return _text(messages[-1].get("content"))
    prompt = "Conversation so far:\n" + "\n".join(lines)
    if last_user:
        prompt += "\n\n" + _text(messages[-1].get("content"))
    return prompt


def _declared_tools(tools: list[dict] | None) -> list[dict]:
    out = []
    for t in tools or []:
        fn = t.get("function", t)
        out.append({"name": fn.get("name"), "description": fn.get("description", ""),
                    "parameters": fn.get("parameters") or {"type": "object", "properties": {}}})
    return out


# --- Sessions and the bridge ----------------------------------------------------------------------------------------

@dataclass
class _Held:
    session: LiveSession
    model: str
    fingerprint: str = ""
    pending: list[str] = field(default_factory=list)
    last_used: float = field(default_factory=time.monotonic)


class Bridge:
    """Turns chat-completion requests into Copilot turns, keeping live sessions between requests."""

    def __init__(self, backend: Backend, idle_seconds: int = 900):
        self.backend = backend
        self.idle_seconds = idle_seconds
        self._sessions: list[_Held] = []  # idle sessions only; a session running a turn is held by that request
        self._lock = asyncio.Lock()

    async def sweep(self) -> None:
        """Close sessions idle for ``idle_seconds`` or longer."""
        now = time.monotonic()
        async with self._lock:
            expired = [h for h in self._sessions if now - h.last_used >= self.idle_seconds]
            self._sessions = [h for h in self._sessions if h not in expired]
        for h in expired:
            await _quiet_close(h.session)

    async def close_all(self) -> None:
        async with self._lock:
            held, self._sessions = self._sessions, []
        for h in held:
            await _quiet_close(h.session)

    def _claim(self, model: str, messages: list[dict]) -> tuple[_Held, dict] | None:
        """The idle session this request continues, removed from the pool, with what to play; else None."""
        k = 0
        while k < len(messages) and messages[len(messages) - 1 - k].get("role") == "tool":
            k += 1
        for h in self._sessions:
            if h.model != model:
                continue
            if k and h.pending:
                trailing = messages[len(messages) - k:]
                ids = [m.get("tool_call_id") for m in trailing]
                if sorted(ids) == sorted(h.pending) and len(set(ids)) == len(ids) \
                        and _fingerprint(messages[:len(messages) - k]) == h.fingerprint:
                    self._sessions.remove(h)
                    return h, {"results": {m.get("tool_call_id"): _text(m.get("content")) for m in trailing}}
            elif not k and not h.pending and messages and messages[-1].get("role") == "user" \
                    and _fingerprint(messages[:-1]) == h.fingerprint:
                self._sessions.remove(h)
                return h, {"prompt": _text(messages[-1].get("content"))}
        return None

    async def run(self, request: dict) -> AsyncIterator[dict]:
        """Play one turn for ``request``, yielding OpenAI ``chat.completion.chunk`` dicts. Raises ``BridgeError``."""
        model = request.get("model") or ""
        messages = list(request.get("messages") or [])
        await self.sweep()
        async with self._lock:
            claimed = self._claim(model, messages)
        try:
            if claimed:
                held, play = claimed
            else:
                system = "\n\n".join(_text(m.get("content")) for m in messages if m.get("role") == "system")
                session = await self.backend.open(model, system, _declared_tools(request.get("tools")))
                held = _Held(session, model)
                play = {"prompt": transcript_prompt([m for m in messages if m.get("role") != "system"])}
        except BridgeError:
            raise
        except Exception as exc:  # noqa: BLE001 - the backend's failure is the caller's 502
            raise BridgeError(502, str(exc) or type(exc).__name__) from exc

        cid, created = "chatcmpl-" + uuid.uuid4().hex, int(time.time())

        def chunk(delta: dict, finish: str | None = None, usage: dict | None = None) -> dict:
            c = {"id": cid, "object": "chat.completion.chunk", "created": created, "model": model,
                 "choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}
            if usage is not None:
                c["usage"] = usage
            return c

        events = held.session.resolve(play["results"]) if "results" in play else held.session.send(play["prompt"])
        text, calls, finished = [], [], False
        try:
            yield chunk({"role": "assistant", "content": ""})
            async for ev in events:
                if isinstance(ev, Delta):
                    if ev.text:
                        text.append(ev.text)
                        yield chunk({"content": ev.text})
                elif isinstance(ev, ToolRequest):
                    calls.append(ev)
                elif isinstance(ev, Failed):
                    raise BridgeError(502, ev.message)
                elif isinstance(ev, Done):
                    if not text and ev.text:
                        text.append(ev.text)
                        yield chunk({"content": ev.text})
                    finished = True
                    self._keep(held, messages, {"role": "assistant", "content": "".join(text)}, [])
                    yield chunk({}, "stop", ev.usage)
                    return
            if calls:
                tool_calls = [{"index": i, "id": c.request_id, "type": "function",
                               "function": {"name": c.name, "arguments": _arguments_json(c.arguments)}}
                              for i, c in enumerate(calls)]
                yield chunk({"tool_calls": tool_calls})
                finished = True
                assistant = {"role": "assistant", "content": "".join(text) or None,
                             "tool_calls": [{k: v for k, v in t.items() if k != "index"} for t in tool_calls]}
                self._keep(held, messages, assistant, [c.request_id for c in calls])
                yield chunk({}, "tool_calls")
                return
            finished = True
            self._keep(held, messages, {"role": "assistant", "content": "".join(text)}, [])
            yield chunk({}, "stop")
        except BridgeError:
            raise
        except Exception as exc:  # noqa: BLE001
            raise BridgeError(502, str(exc) or type(exc).__name__) from exc
        finally:
            if not finished:
                await _quiet_close(held.session)

    def _keep(self, held: _Held, messages: list[dict], assistant: dict, pending: list[str]) -> None:
        held.fingerprint = _fingerprint(messages + [assistant])
        held.pending = pending
        held.last_used = time.monotonic()
        self._sessions.append(held)

    async def complete(self, request: dict) -> dict:
        """Play one turn and return a single OpenAI ``chat.completion`` dict. Raises ``BridgeError``."""
        content, calls, finish, usage, first = [], [], None, None, None
        async for c in self.run(request):
            first = first or c
            choice = c["choices"][0]
            content.append(choice["delta"].get("content") or "")
            for t in choice["delta"].get("tool_calls") or []:
                calls.append({k: v for k, v in t.items() if k != "index"})
            finish = choice["finish_reason"] or finish
            usage = c.get("usage", usage)
        message: dict = {"role": "assistant", "content": "".join(content) or (None if calls else "")}
        if calls:
            message["tool_calls"] = calls
        out = {"id": first["id"], "object": "chat.completion", "created": first["created"], "model": first["model"],
               "choices": [{"index": 0, "message": message, "finish_reason": finish}]}
        if usage is not None:
            out["usage"] = usage
        return out


async def _quiet_close(session: LiveSession) -> None:
    try:
        await session.close()
    except Exception:  # noqa: BLE001 - a session that will not close is dropped anyway
        pass
