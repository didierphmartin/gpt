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
import os
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, AsyncIterator, Optional, Protocol, Union

if TYPE_CHECKING:
    from fastapi import FastAPI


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
    """Opens sessions. ``tools`` are ``{"name", "description", "parameters"}`` dicts, declared without handlers.
    A backend holding a secret may also offer ``scrub(text) -> str``; the HTTP layer passes every error through it."""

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


def _tool_names(tools: list[dict] | None) -> list[str]:
    """The declared tools' names, sorted: a live session keeps the tools it was opened with."""
    return sorted(str(t.get("function", t).get("name") or "") for t in tools or [])


# --- Sessions and the bridge ----------------------------------------------------------------------------------------

@dataclass
class _Held:
    session: LiveSession
    model: str
    tools: list[str] = field(default_factory=list)  # the declared tool names it was opened with, sorted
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

    async def set_backend(self, backend: Backend) -> None:
        """Serve new sessions from ``backend`` (a new sign-in): sessions opened on the old one are closed, then it."""
        old, self.backend = self.backend, backend
        await self.close_all()
        close = getattr(old, "close", None)
        if old is not backend and close is not None:
            try:
                await close()
            except Exception:  # noqa: BLE001 - the old sign-in is dropped anyway
                pass

    def _claim(self, model: str, messages: list[dict], tools: list[str] | None = None) -> tuple[_Held, dict] | None:
        """The idle session this request continues, removed from the pool, with what to play; else None. A session
        is continued only with the same declared tools (``tools``: sorted names): a session's tools are fixed when
        it opens, so a turn that declares others (a named tool_choice, then auto) opens a new session."""
        tools = tools or []
        k = 0
        while k < len(messages) and messages[len(messages) - 1 - k].get("role") == "tool":
            k += 1
        for h in self._sessions:
            if h.model != model or h.tools != tools:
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
            claimed = self._claim(model, messages, _tool_names(request.get("tools")))
        try:
            if claimed:
                held, play = claimed
            else:
                system = "\n\n".join(_text(m.get("content")) for m in messages if m.get("role") == "system")
                session = await self.backend.open(model, system, _declared_tools(request.get("tools")))
                held = _Held(session, model, _tool_names(request.get("tools")))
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
            raise BridgeError(502, "Copilot session ended without a reply")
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


_closing: set[asyncio.Task] = set()  # closes still running after their caller was cancelled


async def _close_ignoring_errors(session: LiveSession) -> None:
    try:
        await session.close()
    except Exception:  # noqa: BLE001 - a session that will not close is dropped anyway
        pass


async def _quiet_close(session: LiveSession) -> None:
    """Close ``session`` even when the caller is being cancelled (a client that disconnected): the close runs in its
    own task, shielded, and finishes in the background if the caller's wait is cancelled."""
    task = asyncio.ensure_future(_close_ignoring_errors(session))
    _closing.add(task)
    task.add_done_callback(_closing.discard)
    await asyncio.shield(task)


# --- The real backend: GitHub Copilot through microsoft-copilot-sdk ------------------------------------------------

def _usage(prompt_tokens: int | None, completion_tokens: int | None) -> dict | None:
    if prompt_tokens is None and completion_tokens is None:
        return None
    p, c = prompt_tokens or 0, completion_tokens or 0
    return {"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c}


class _SdkSession:
    """A ``LiveSession`` over one Copilot SDK session. Tools are declared without handlers, so each tool the model
    calls raises ``external_tool.requested`` and waits for ``handle_pending_tool_call``.

    A tool batch ends when every tool request listed by the assistant message (``assistant.message`` carries its
    ``tool_requests``) has its ``external_tool.requested`` event; a reply ends at ``session.idle``. Events are read by
    their type name, so this class needs no SDK import (``pending_request`` builds the SDK's
    ``HandlePendingToolCallRequest``). ``delete``, when given, removes the session's state from disk on close: the
    bridge never resumes a closed session (it seeds a new one), so keeping it would only fill the state folder."""

    TURN_SECONDS = 600  # safety ceiling for one turn (a dead runtime sends nothing); not the batch-end rule

    def __init__(self, session: Any, tool_names: list[str], pending_request: Any, delete: Any = None):
        self._session = session
        self._delete = delete
        self._tools = set(tool_names)
        self._pending_request = pending_request
        self._queue: asyncio.Queue = asyncio.Queue()
        self._running = False
        loop = asyncio.get_running_loop()
        self._unsubscribe = session.on(lambda event: loop.call_soon_threadsafe(self._queue.put_nowait, event))

    def send(self, prompt: str) -> AsyncIterator[Event]:
        return self._turn(lambda: self._session.send(prompt))

    def resolve(self, results: dict[str, str]) -> AsyncIterator[Event]:
        async def post() -> None:
            for request_id, text in results.items():
                await self._session.rpc.tools.handle_pending_tool_call(
                    self._pending_request(request_id=request_id, result=text))
        return self._turn(post)

    async def _turn(self, start: Any) -> AsyncIterator[Event]:
        self._running = True
        await start()
        listed: list[str] | None = None        # tool_call_ids the assistant message asked for
        requested: dict[str, ToolRequest] = {}  # tool_call_id -> its pending request
        reply, prompt_tokens, completion_tokens = "", None, None
        deadline = time.monotonic() + self.TURN_SECONDS
        while True:
            try:
                event = await asyncio.wait_for(self._queue.get(), max(deadline - time.monotonic(), 0))
            except TimeoutError:
                yield Failed(f"Copilot did not answer within {self.TURN_SECONDS:g} s")
                return
            if getattr(event, "agent_id", None):  # a sub-agent's event, not this conversation's
                continue
            kind, data = getattr(event.type, "value", event.type), event.data
            if kind == "assistant.message_delta":
                if data.delta_content:
                    yield Delta(data.delta_content)
            elif kind == "assistant.message":
                reply = data.content or ""
                calls = [r.tool_call_id for r in (data.tool_requests or [])
                         if r.name in self._tools or r.name.removeprefix("custom:") in self._tools]
                listed = calls or None
            elif kind == "external_tool.requested":
                requested[data.tool_call_id] = ToolRequest(data.request_id, data.tool_name,
                                                           _arguments_dict(data.arguments))
            elif kind == "assistant.usage":
                if data.input_tokens is not None:
                    prompt_tokens = (prompt_tokens or 0) + data.input_tokens
                if data.output_tokens is not None:
                    completion_tokens = (completion_tokens or 0) + data.output_tokens
            elif kind == "session.error":
                self._running = False
                yield Failed(data.message or data.error_type or "Copilot session error")
                return
            elif kind == "session.idle":
                self._running = False
                if data.aborted:
                    yield Failed("Copilot aborted the turn")
                else:
                    yield Done(reply, _usage(prompt_tokens, completion_tokens))
                return
            if listed and all(call_id in requested for call_id in listed):
                self._running = False
                for call_id in listed:
                    yield requested[call_id]
                return

    async def close(self) -> None:
        self._unsubscribe()
        if self._running:
            try:
                await self._session.abort()
            except Exception:  # noqa: BLE001 - disconnecting below ends it anyway
                pass
        try:
            await self._session.disconnect()
        finally:
            if self._delete is not None:
                await self._delete()


def _arguments_dict(arguments: Any) -> dict:
    arguments = _canonical_args(arguments)
    return arguments if isinstance(arguments, dict) else {} if arguments is None else {"input": arguments}


class SdkBackend:
    """The ``Backend`` over GitHub Copilot: one ``CopilotClient`` for the process, many sessions.

    Signs in with ``token`` when given, else with the machine's logged-in user (``gh``/Copilot CLI login). The SDK is
    imported only when the client starts, so the module stays importable without it."""

    MODELS_TTL = 300

    def __init__(self, state_dir: str, token: str | None):
        self.state_dir = os.path.abspath(os.path.expanduser(state_dir))
        self._token = token or None
        self._client: Any = None
        self._lock: asyncio.Lock | None = None
        self._models: list[str] | None = None
        self._models_at = 0.0

    async def _ensure_client(self) -> Any:
        if self._client is not None:
            return self._client
        self._lock = self._lock or asyncio.Lock()
        async with self._lock:
            if self._client is None:
                if not os.environ.get("SSL_CERT_FILE"):
                    try:  # python.org builds on macOS ship without root certificates; the runtime download needs some
                        import certifi
                        os.environ["SSL_CERT_FILE"] = certifi.where()
                    except ImportError:
                        pass
                from copilot import CopilotClient, RuntimeConnection
                os.makedirs(self.state_dir, exist_ok=True)
                github = {"token": self._token} if self._token else {"use_logged_in_user": True}
                client = CopilotClient(mode="empty", github=github,
                                       runtime=RuntimeConnection.for_default(base_directory=self.state_dir))
                await client.start()
                self._client = client
        return self._client

    async def open(self, model: str, system: str, tools: list[dict]) -> LiveSession:
        from copilot import Tool
        from copilot.rpc import HandlePendingToolCallRequest
        from copilot.session import PermissionHandler
        client = await self._ensure_client()
        workdir = os.path.join(self.state_dir, "work")  # empty: no project files for the agent to pick up
        os.makedirs(workdir, exist_ok=True)
        definitions = [Tool(name=t["name"], description=t.get("description") or "", parameters=t.get("parameters"),
                            skip_permission=True) for t in tools]
        session = await client.create_session(
            model=model,
            permissions={"on_request": PermissionHandler.approve_all},
            system_message={"mode": "replace", "content": system},
            events={"streaming": True},
            tools={"definitions": definitions, "available_tools": [f"custom:{t['name']}" for t in tools]},
            working_directory=workdir,
        )
        return _SdkSession(session, [t["name"] for t in tools], HandlePendingToolCallRequest,
                           delete=lambda: client.delete_session(session.session_id))

    async def models(self) -> list[str]:
        if self._models is None or time.monotonic() - self._models_at > self.MODELS_TTL:
            client = await self._ensure_client()
            self._models = [m.id for m in await client.list_models()]
            self._models_at = time.monotonic()
        return list(self._models)

    async def status(self) -> dict:
        try:
            client = await self._ensure_client()
            auth = await client.get_auth_status()
            signed_in = bool(auth.is_authenticated)
            return {"signed_in": signed_in, "login": auth.login if signed_in else None,
                    "models": len(await self.models()) if signed_in else 0}
        except Exception as exc:  # noqa: BLE001 - health reports, never raises
            return {"signed_in": False, "login": None, "models": 0, "error": self.scrub(str(exc) or type(exc).__name__)}

    def scrub(self, text: str) -> str:
        """``text`` without the sign-in token (every error the HTTP layer returns passes through here)."""
        return text.replace(self._token, "***") if self._token else text

    async def close(self) -> None:
        client, self._client = self._client, None
        if client is not None:
            await client.stop()


# --- Sign-in (the app's own service only: mounted with --auth) ------------------------------------------------------

_TOKEN_RE = re.compile(r"\b(?:gh[opusr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})")
_DEVICE_TOKEN_RE = re.compile(r"\bgh[ou]_[A-Za-z0-9]{20,}")
_ANSI_RE = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]")
_CODE_RE = re.compile(r"\b([A-Z0-9]{4}-[A-Z0-9]{4})\b")
_URL_RE = re.compile(r"https://\S+/login/device\S*")
_EXPIRES_RE = re.compile(r"expires? in (\d+) ?(second|minute)", re.IGNORECASE)
_CLI_NOISE = ("Failed to open browser", "Failed to copy to clipboard", "Waiting for authorization")
CLASSIC_TOKEN_REASON = "A classic token (ghp_...) is ignored by Copilot: use a fine-grained token with Copilot Requests."


def scrub_tokens(text: str) -> str:
    """``text`` with every GitHub token value replaced by ``***``."""
    return _TOKEN_RE.sub("***", text)


NOT_SIGNED_IN = "Not signed in to GitHub Copilot."
_HOST_TOKEN_VARS = ("COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN")


class SignedOutBackend:
    """The backend of the sign-in service while nobody is signed in: no Copilot client at all, so the machine's own
    login (gh, env tokens) can never answer in someone's place."""

    async def open(self, model: str, system: str, tools: list[dict]) -> LiveSession:
        raise BridgeError(401, NOT_SIGNED_IN)

    async def models(self) -> list[str]:
        raise BridgeError(401, NOT_SIGNED_IN)

    async def status(self) -> dict:
        return {"signed_in": False, "login": None, "models": 0}


def _signin_env(state_dir: str, env: dict | None = None) -> dict:
    """``env`` (default: this process's) without the host's GitHub tokens, with gh pointed at an empty config folder
    inside the state folder (so its login is not found) and COPILOT_HOME = the state folder."""
    out = {k: v for k, v in (os.environ if env is None else env).items() if k not in _HOST_TOKEN_VARS}
    out["GH_CONFIG_DIR"] = os.path.join(state_dir, "gh")
    out["COPILOT_HOME"] = state_dir
    return out


def _store_token_in_state(state_dir: str) -> None:
    """Sets ``storeTokenPlaintext`` in the CLI's ``settings.json`` in the state folder, keeping its other settings.

    Without it, ``copilot login`` stores the token in the system credential store; a container has none, and the CLI,
    unable to ask (no terminal), signs in but saves nothing. The state folder is the bridge's own (the gpt-copilot
    volume, or the package's ``.copilot/``), which is where the bridge then finds the token."""
    path = os.path.join(state_dir, "settings.json")
    settings: dict = {}
    try:
        with open(path, encoding="utf-8") as f:
            loaded = json.load(f)
        if isinstance(loaded, dict):
            settings = loaded
    except (OSError, ValueError):
        pass
    if settings.get("storeTokenPlaintext") is True:
        return
    settings["storeTokenPlaintext"] = True
    with open(path, "w", encoding="utf-8") as f:
        json.dump(settings, f, indent=2)


def isolate_environment(state_dir: str) -> None:
    """For the sign-in service (``--auth``): this process, and the Copilot runtime it hosts in-process or spawns, see
    no host GitHub token and no gh login. Only the person's own sign-in is used."""
    state_dir = os.path.abspath(os.path.expanduser(state_dir))
    for name in _HOST_TOKEN_VARS:
        os.environ.pop(name, None)
    os.environ["GH_CONFIG_DIR"] = os.path.join(state_dir, "gh")


class AuthManager:
    """Signs the bridge in to Copilot: GitHub's own ``copilot login --device-code`` (COPILOT_HOME = the state folder),
    or a pasted fine-grained token, stored in ``bridge-token`` (0600) in the state folder.

    A device login leaves the marker ``bridge-device-login``: only then is the CLI's stored login used (its token when
    it can be found in the state folder, else the runtime's logged-in user). Signed out (no pasted token, no marker),
    the backend is a ``SignedOutBackend``. Logout removes the pasted token, the marker, and a file holding the CLI's
    token only when it sits directly in the state folder (never in its subfolders, which hold other CLI state).

    A successful sign-in builds a new backend with the token and hands it to ``on_backend`` (set by ``create_app``,
    which swaps it into the bridge). ``spawn(argv, env)`` and ``make_backend(state_dir, token)`` are seams for tests.
    Token values are never logged or returned, except by ``token()``."""

    TOKEN_FILE = "bridge-token"
    DEVICE_MARKER = "bridge-device-login"
    START_SECONDS = 60      # how long the CLI may take to print its code
    EXPIRES_IN = 900        # GitHub's device-code lifetime when the CLI does not say
    SKIP_DIRS = {"work", "session-state", "pkg", "logs"}
    MAX_SCAN_BYTES = 256 * 1024

    def __init__(self, state_dir: str, *, cli: str | None = None, make_backend: Any = None, spawn: Any = None):
        self.state_dir = os.path.abspath(os.path.expanduser(state_dir))
        self.cli = cli or os.environ.get("COPILOT_CLI") or "copilot"
        self._make_backend = make_backend or SdkBackend
        self._spawn = spawn or self._spawn_process
        self.on_backend: Any = None   # async (backend) -> None
        self.backend: Any = None      # the backend in use, for status when no sign-in has run
        self._proc: Any = None
        self._task: asyncio.Task | None = None
        self._result: dict | None = None
        self._device_path: str | None = None
        self._token = self._stored_token()

    # -- stored tokens --

    def _pasted_path(self) -> str:
        return os.path.join(self.state_dir, self.TOKEN_FILE)

    def _marker_path(self) -> str:
        return os.path.join(self.state_dir, self.DEVICE_MARKER)

    def _remove(self, path: str) -> None:
        try:
            os.remove(path)
        except OSError:
            pass

    def _stored_token(self) -> str | None:
        try:
            with open(self._pasted_path(), encoding="utf-8") as f:
                pasted = f.read().strip()
            if pasted:
                return pasted
        except OSError:
            pass
        return self._find_device_token() if os.path.exists(self._marker_path()) else None

    def initial_backend(self) -> Any:
        """The backend for the stored sign-in, a ``SignedOutBackend`` when there is none. Becomes ``self.backend``."""
        if self._token:
            self.backend = self._make_backend(self.state_dir, self._token)
        elif os.path.exists(self._marker_path()):
            self.backend = self._make_backend(self.state_dir, None)
        else:
            self.backend = SignedOutBackend()
        return self.backend

    def _find_device_token(self) -> str | None:
        """The token ``copilot login`` wrote: the newest file under the state folder holding a gho_/ghu_ value."""
        found: list[tuple[float, str, str]] = []
        for root, dirs, files in os.walk(self.state_dir):
            dirs[:] = [d for d in dirs if d not in self.SKIP_DIRS]
            for name in files:
                path = os.path.join(root, name)
                if path in (self._pasted_path(), self._marker_path()):
                    continue
                try:
                    if os.path.getsize(path) > self.MAX_SCAN_BYTES:
                        continue
                    with open(path, encoding="utf-8", errors="ignore") as f:
                        m = _DEVICE_TOKEN_RE.search(f.read())
                    if m:
                        found.append((os.path.getmtime(path), path, m.group(0)))
                except OSError:
                    continue
        if not found:
            self._device_path = None
            return None
        _, self._device_path, token = max(found)
        return token

    def token(self) -> str | None:
        return self._token

    def scrub(self, text: str) -> str:
        text = scrub_tokens(text)
        return text.replace(self._token, "***") if self._token else text

    # -- device login --

    async def _spawn_process(self, argv: list[str], env: dict) -> Any:
        return await asyncio.create_subprocess_exec(*argv, env=env, stdin=asyncio.subprocess.DEVNULL,
                                                    stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.STDOUT)

    async def _stop_login(self) -> None:
        proc, task, self._proc, self._task = self._proc, self._task, None, None
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except (ProcessLookupError, OSError):
                pass
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except BaseException:  # noqa: BLE001 - a cancelled login
                pass

    async def device_start(self) -> dict:
        """Start ``copilot login --device-code``; returns the code and link it prints. Raises ``BridgeError``."""
        await self._stop_login()
        self._result = None
        os.makedirs(self.state_dir, exist_ok=True)
        _store_token_in_state(self.state_dir)
        env = _signin_env(self.state_dir)
        try:
            proc = await self._spawn([self.cli, "login", "--device-code"], env)
        except OSError as exc:
            raise BridgeError(502, f"The Copilot CLI could not be started ({self.cli}): {exc.strerror or exc}. "
                                   "Install @github/copilot or set COPILOT_CLI.") from exc
        self._proc = proc
        lines: list[str] = []
        code = url = None
        expires_in = self.EXPIRES_IN
        try:
            async with asyncio.timeout(self.START_SECONDS):
                while code is None or url is None:
                    raw = await proc.stdout.readline()
                    if not raw:
                        break
                    line = _ANSI_RE.sub("", raw.decode("utf-8", "replace")).strip()
                    lines.append(line)
                    url = url or (_URL_RE.search(line) or [None])[0]
                    if "code" in line.lower():
                        code = code or (_CODE_RE.search(line) or [None, None])[1]
                    m = _EXPIRES_RE.search(line)
                    if m:
                        expires_in = int(m.group(1)) * (60 if m.group(2).lower() == "minute" else 1)
        except TimeoutError:
            pass
        if code is None or url is None:
            await self._stop_login()
            raise BridgeError(502, self.scrub("Copilot sign-in did not start: " + (_reason(lines) or "no code shown")))
        self._task = asyncio.create_task(self._finish_login(proc, lines))
        return {"user_code": code, "verification_uri": url, "expires_in": expires_in}

    async def _finish_login(self, proc: Any, lines: list[str]) -> None:
        try:
            while True:
                raw = await proc.stdout.readline()
                if not raw:
                    break
                lines.append(_ANSI_RE.sub("", raw.decode("utf-8", "replace")).strip())
            rc = await proc.wait()
            if rc != 0:
                self._result = {"state": "failed", "reason": self.scrub(_reason(lines) or f"copilot login exited {rc}")}
                return
            token = self._find_device_token()
            self._result = await self._connect(token)
            if self._result["state"] == "connected":
                self._remove(self._pasted_path())  # the newest sign-in wins
                with open(self._marker_path(), "w", encoding="utf-8") as f:
                    f.write("signed in with copilot login --device-code\n")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - reported through device_status
            self._result = {"state": "failed", "reason": self.scrub(str(exc) or type(exc).__name__)}

    async def device_status(self) -> dict:
        if self._task is not None and not self._task.done():
            return {"state": "pending"}
        if self._result is not None:
            return dict(self._result)
        if self.backend is not None:
            status = await self.backend.status()
            if status.get("signed_in"):
                return {"state": "connected", "login": status.get("login"), "models": status.get("models", 0)}
        return {"state": "failed", "reason": "Not signed in to GitHub Copilot."}

    # -- pasted token, logout --

    async def set_token(self, token: str) -> dict:
        token = (token or "").strip()
        if token.startswith("ghp_"):
            return {"state": "failed", "reason": CLASSIC_TOKEN_REASON}
        if not token:
            return {"state": "failed", "reason": "No token given."}
        await self._stop_login()
        result = await self._connect(token)
        if result["state"] == "connected":
            os.makedirs(self.state_dir, exist_ok=True)
            fd = os.open(self._pasted_path(), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(token)
            os.chmod(self._pasted_path(), 0o600)
            self._remove(self._marker_path())
        self._result = result
        return result

    async def _connect(self, token: str | None) -> dict:
        """Build a backend signed in with ``token`` (None: the CLI login in the state folder), check it lists models,
        then swap it in. Returns the status shape."""
        backend = self._make_backend(self.state_dir, token)
        try:
            models = await backend.models()
            login = (await backend.status()).get("login")
        except Exception as exc:  # noqa: BLE001 - a rejected sign-in
            await _close_backend(backend)
            reason = str(exc) or type(exc).__name__
            if token:
                reason = reason.replace(token, "***")
            return {"state": "failed", "reason": self.scrub(reason)}
        self._token = token
        await self._use(backend)
        return {"state": "connected", "login": login, "models": len(models)}

    async def _use(self, backend: Any) -> None:
        old, self.backend = self.backend, backend
        if self.on_backend is not None:
            await self.on_backend(backend)
        elif old is not None and old is not backend:
            await _close_backend(old)

    async def logout(self) -> None:
        """Forget every stored sign-in and serve a signed-out backend."""
        await self._stop_login()
        proc = None
        try:  # GitHub's CLI forgets its own login; best effort, the stored files are removed below anyway
            proc = await self._spawn([self.cli, "logout"], _signin_env(self.state_dir))
            async with asyncio.timeout(15):
                while await proc.stdout.readline():
                    pass
                await proc.wait()
        except Exception:  # noqa: BLE001
            if proc is not None and proc.returncode is None:
                try:
                    proc.kill()
                except (ProcessLookupError, OSError):
                    pass
        self._remove(self._pasted_path())
        self._remove(self._marker_path())
        # the CLI left its token behind: drop the file only when it sits directly in the state folder
        if self._find_device_token() and self._device_path \
                and os.path.dirname(self._device_path) == self.state_dir:
            self._remove(self._device_path)
        self._token, self._device_path = None, None
        self._result = {"state": "failed", "reason": "Signed out."}
        await self._use(SignedOutBackend())

    async def close(self) -> None:
        await self._stop_login()


def _reason(lines: list[str]) -> str:
    """The CLI's last meaningful output line."""
    for line in reversed(lines):
        if line and not line.startswith(_CLI_NOISE):
            return line
    return ""


async def _close_backend(backend: Any) -> None:
    close = getattr(backend, "close", None)
    if close is not None:
        try:
            await close()
        except Exception:  # noqa: BLE001
            pass


# --- HTTP surface ---------------------------------------------------------------------------------------------------

SWEEP_SECONDS = 60


def _error_body(status: int, message: str) -> dict:
    return {"error": {"message": message, "type": "invalid_request_error" if 400 <= status < 500 else "api_error"}}


def _apply_tool_choice(request: dict) -> dict:
    """``tool_choice`` as the tools declared: ``none`` declares none, a named tool declares only it."""
    choice, tools = request.get("tool_choice"), request.get("tools") or []
    if choice == "none":
        tools = []
    elif isinstance(choice, dict):
        name = (choice.get("function") or {}).get("name") or choice.get("name")
        tools = [t for t in tools if t.get("function", t).get("name") == name]
    return {**request, "tools": tools}


async def _check_model(backend: Backend, model: Any) -> None:
    if not model or not isinstance(model, str):
        raise BridgeError(400, "model is required")
    if model == "auto":
        return
    try:
        plan = await backend.models()
    except BridgeError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise BridgeError(502, str(exc) or type(exc).__name__) from exc
    if model not in plan:
        raise BridgeError(400, f'model "{model}" is not in this Copilot plan')


def _sse(data: Any) -> str:
    return "data: " + (data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)) + "\n\n"


async def _stream(head: list[dict], chunks: AsyncIterator[dict], include_usage: bool,
                  scrub: Any = lambda text: text) -> AsyncIterator[str]:
    async def rest() -> AsyncIterator[dict]:
        for chunk in head:
            yield chunk
        async for chunk in chunks:
            yield chunk

    try:
        async for chunk in rest():
            usage = chunk.pop("usage", None) if include_usage else None
            yield _sse(chunk)
            if usage is not None:
                yield _sse({k: chunk[k] for k in ("id", "object", "created", "model")} | {"choices": [], "usage": usage})
        yield _sse("[DONE]")
    except BridgeError as exc:
        yield _sse(_error_body(exc.status, scrub(exc.message)))
    finally:
        await chunks.aclose()


async def _sweep_forever(bridge: Bridge) -> None:
    while True:
        await asyncio.sleep(SWEEP_SECONDS)
        try:
            await bridge.sweep()
        except Exception:  # noqa: BLE001 - the next sweep tries again
            pass


def create_app(bridge: Bridge, backend: Backend, auth: Optional[AuthManager] = None) -> "FastAPI":
    """The bridge's FastAPI app: ``/v1/models``, ``/v1/chat/completions``, ``/health``; with ``auth`` also the
    sign-in routes under ``/auth`` (the app's own service only, never compiled packages). A sign-in swaps the backend
    in place: ``app.state.backend`` is always the one in use."""
    from contextlib import asynccontextmanager

    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, StreamingResponse

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        sweeper = asyncio.create_task(_sweep_forever(bridge))
        try:
            yield
        finally:
            sweeper.cancel()
            if auth is not None:
                await auth.close()
            await bridge.close_all()
            await _close_backend(app.state.backend)

    app = FastAPI(title="Copilot bridge", lifespan=lifespan)
    app.state.bridge, app.state.backend, app.state.auth = bridge, backend, auth

    def scrub(text: str) -> str:
        text = (getattr(app.state.backend, "scrub", None) or (lambda t: t))(text)
        return auth.scrub(text) if auth is not None else text

    def error(status: int, message: str) -> JSONResponse:
        return JSONResponse(_error_body(status, scrub(message)), status_code=status)

    @app.get("/health")
    async def health() -> dict:
        return await app.state.backend.status()

    @app.get("/v1/models")
    async def models():
        try:
            ids = await app.state.backend.models()
        except BridgeError as exc:
            return error(exc.status, exc.message)
        except Exception as exc:  # noqa: BLE001
            return error(502, str(exc) or type(exc).__name__)
        return {"object": "list", "data": [{"id": i, "object": "model", "owned_by": "github-copilot"} for i in ids]}

    async def chat_completions(request):
        try:
            body = await request.json()
        except ValueError:
            return error(400, "the request body is not JSON")
        if not isinstance(body, dict):
            return error(400, "the request body must be a JSON object")
        body = _apply_tool_choice(body)
        try:
            await _check_model(app.state.backend, body.get("model"))
            if not body.get("stream"):
                return JSONResponse(await bridge.complete(body))
            chunks = bridge.run(body)
            # The role chunk, then the first Copilot event, before the 200 is committed: most failures (allowance
            # exhausted, rate limit, session error) then answer as an HTTP error, not an error frame after the 200.
            head = []
            try:
                head.append(await chunks.__anext__())
                head.append(await chunks.__anext__())
            except StopAsyncIteration:
                if not head:
                    raise BridgeError(502, "Copilot session ended without a reply") from None
        except BridgeError as exc:
            return error(exc.status, exc.message)
        include_usage = bool((body.get("stream_options") or {}).get("include_usage"))
        return StreamingResponse(_stream(head, chunks, include_usage, scrub), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache"})

    # Set here, not as ``request: Request``: postponed annotations would be looked up in the module's globals.
    chat_completions.__annotations__ = {"request": Request}
    app.post("/v1/chat/completions")(chat_completions)

    if auth is not None:
        _mount_auth(app, auth, bridge, error, Request)
    return app


def _mount_auth(app: "FastAPI", auth: AuthManager, bridge: Bridge, error: Any, request_type: Any) -> None:
    """The sign-in routes. Only ``GET /auth/token`` ever returns the token (PHP's key sync)."""
    async def use_backend(new: Backend) -> None:
        app.state.backend = new
        await bridge.set_backend(new)

    auth.on_backend = use_backend
    if auth.backend is None:
        auth.backend = app.state.backend

    @app.post("/auth/device/start")
    async def device_start():
        try:
            return await auth.device_start()
        except BridgeError as exc:
            return error(exc.status, exc.message)

    @app.get("/auth/device/status")
    async def device_status():
        try:
            return await auth.device_status()
        except Exception as exc:  # noqa: BLE001
            return error(502, str(exc) or type(exc).__name__)

    async def set_token(request):
        try:
            body = await request.json()
        except ValueError:
            body = None
        token = body.get("token") if isinstance(body, dict) else None
        if not token or not isinstance(token, str):
            return error(400, "token is required")
        return await auth.set_token(token)

    set_token.__annotations__ = {"request": request_type}
    app.post("/auth/token")(set_token)

    @app.post("/auth/logout")
    async def logout():
        await auth.logout()
        return {"state": "failed", "reason": "Signed out."}

    @app.get("/auth/token")
    async def get_token():
        return {"token": auth.token()}


def _wait_for_health(url: str, timeout: float) -> None:
    import urllib.request
    deadline = time.monotonic() + timeout
    while True:
        try:
            with urllib.request.urlopen(url, timeout=timeout) as r:
                if r.status == 200:
                    return
        except OSError:
            if time.monotonic() >= deadline:
                raise
        time.sleep(0.2)


def start_background(state_dir: str | None = None) -> str:
    """Serve the bridge on ``127.0.0.1:<free port>`` in a daemon thread; returns its ``.../v1`` base URL.

    Signs in with ``COPILOT_GITHUB_TOKEN`` when set, else with the machine's logged-in user. The state folder
    defaults to ``.copilot`` beside this file."""
    import socket
    import threading

    import uvicorn
    state = state_dir or os.path.join(os.path.dirname(os.path.abspath(__file__)), ".copilot")
    backend = SdkBackend(state, os.environ.get("COPILOT_GITHUB_TOKEN") or None)
    app = create_app(Bridge(backend), backend)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="on"))
    threading.Thread(target=server.run, kwargs={"sockets": [sock]}, name="copilot-bridge", daemon=True).start()
    _wait_for_health(f"http://127.0.0.1:{port}/health", timeout=180)
    return f"http://127.0.0.1:{port}/v1"


def main(argv: list[str] | None = None) -> int:
    import argparse
    ap = argparse.ArgumentParser(description="OpenAI chat-completions bridge to GitHub Copilot.")
    ap.add_argument("--serve", action="store_true", help="run the HTTP server")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8792)
    ap.add_argument("--state", help="folder for the Copilot runtime's state (required with --serve)")
    ap.add_argument("--auth", action="store_true", help="also serve the sign-in routes (app service only)")
    args = ap.parse_args(argv)
    if not args.serve:
        ap.print_help()
        return 2
    if not args.state:
        ap.error("--serve needs --state DIR")
    import uvicorn
    if args.auth:  # the sign-in service: only the person's own stored sign-in, never the host's env tokens or gh
        isolate_environment(args.state)
        auth = AuthManager(args.state)
        backend = auth.initial_backend()
    else:          # a package: COPILOT_GITHUB_TOKEN, else the machine's logged-in user
        auth = None
        backend = SdkBackend(args.state, os.environ.get("COPILOT_GITHUB_TOKEN") or None)
    uvicorn.run(create_app(Bridge(backend), backend, auth=auth), host=args.host, port=args.port, log_level="info")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
