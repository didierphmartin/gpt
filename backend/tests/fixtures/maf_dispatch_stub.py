"""Stub models for MafDispatchRunTest: install(module, common) replaces every node's chat client (MAF's own Agent and
tool loop still run), the decision adapters and the playbook interpreter of a compiled MAF program. A node's model is
"m<node id>". Env:

STUB_ROUTE  JSON {"target", "notes"}: what a turn with a required tool choice calls
STUB_REPLY  JSON {marker: text}: a turn whose instruction holds the marker answers that text (no tool call)
STUB_RAISE  text: the dispatcher's model raises it
STUB_JEV    "raise", "unclear" or a branch name: the decision model
STUB_LOG    file: one JSON line per model turn ({"node", "system", "contents", "choice", "tools", "enum"}) and per
            decision ({"jev"})
"""
import json
import os

from agent_framework import BaseChatClient, ChatResponse, Content, FunctionInvocationLayer, Message


def _log(entry: dict) -> None:
    with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


class StubClient(FunctionInvocationLayer, BaseChatClient):
    def __init__(self, model: str):
        super().__init__()
        self.node = model.removeprefix("m")

    def _inner_get_response(self, *, messages, stream, options, **kwargs):
        async def turn():
            system = str(options.get("instructions") or "")
            choice = options.get("tool_choice")
            tools = options.get("tools") or []
            _log({"node": self.node, "system": system, "contents": "\n".join(m.text for m in messages),
                  "choice": dict(choice) if isinstance(choice, dict) else choice,
                  "tools": [t.name for t in tools],
                  "enum": tools[0].parameters()["properties"]["target"]["enum"] if tools else None})
            forced = isinstance(choice, dict) and choice.get("mode") == "required"
            if forced and os.environ.get("STUB_RAISE"):
                raise RuntimeError(os.environ["STUB_RAISE"])
            replies = json.loads(os.environ.get("STUB_REPLY") or "{}")
            text = next((t for marker, t in replies.items() if marker in system), None)
            route = os.environ.get("STUB_ROUTE")
            if text is None and forced and route:
                content = Content.from_function_call(call_id="call_1", name="route_to", arguments=route)
            else:
                content = Content.from_text(text if text is not None else f"answer of {self.node}")
            return ChatResponse(messages=[Message(role="assistant", contents=[content])])

        return turn()


def _adapter(result_class):
    class StubRouter:
        TIMEOUT_S = 5

        def __init__(self, **kwargs):
            pass

        def available(self):
            return True

        def route(self, task, targets, question, floor):
            _log({"jev": task})
            match os.environ.get("STUB_JEV", "unclear"):
                case "raise":
                    raise RuntimeError("router down")
                case "unclear":
                    return result_class("unclear", reason="the request names no branch")
                case name:
                    return result_class("routed", target=next(t for t in targets if t["name"] == name), confidence=0.9)

    return StubRouter


async def _playbook(pb, request_text):
    print(f"[stub] playbook {pb['display']}", flush=True)
    return f"# Playbook: {pb['display']}\n\n[playbook run: resolved]", None


def install(module, common=None) -> None:
    for m in (module, common):
        if m is None:
            continue
        m.playbook_outcome = _playbook
        if hasattr(m, "ProviderClients"):
            m.ProviderClients.make = staticmethod(lambda provider, model: StubClient(model))
        if hasattr(m, "DECISION_ADAPTERS"):
            m.DECISION_ADAPTERS = {p: _adapter(m.DecisionResult) for p in m.DECISION_ADAPTERS}
