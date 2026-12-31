"""Stub models for NooaDispatchRunTest: imported before a compiled NOOA program's own imports (nooa is stood in when the
interpreter has none); install(module, common) then replaces every node class's respond(), make_llm (a dispatcher's
routing turn), the decision adapters and the playbook interpreter. A node's model is "m<node id>". Env:

STUB_ROUTE  JSON {"target", "notes"}: what a dispatcher's turn with a tool_choice calls
STUB_REPLY  JSON {marker: text}: a turn whose system prompt holds the marker answers that text (no tool call)
STUB_RAISE  text: the dispatcher's model raises it
STUB_JEV    "raise", "unclear" or a branch name: the decision model
STUB_LOG    file: one JSON line per model turn ({"node", "system", "contents", "choice", "tools", "enum"}) and per
            decision ({"jev"})
"""
import asyncio
import importlib.util
import json
import os
import sys
import types

if "nooa" not in sys.modules and importlib.util.find_spec("nooa") is None:
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "compiler"))
    from nooa_workflow_probe import stand_in_nooa

    stand_in_nooa()


def _log(entry: dict) -> None:
    with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


def _replied(system: str):
    replies = json.loads(os.environ.get("STUB_REPLY") or "{}")
    return next((t for marker, t in replies.items() if marker in system), None)


class StubLLM:
    def __init__(self, model: str):
        self.node = model.removeprefix("m")

    async def acall(self, messages, tools=None, **kwargs):
        system = "\n".join(m["content"] for m in messages if m["role"] == "system")
        choice = kwargs.get("tool_choice")
        _log({"node": self.node, "system": system,
              "contents": "\n".join(m["content"] for m in messages if m["role"] != "system"),
              "choice": choice, "tools": [t.name for t in tools or []],
              "enum": tools[0].parameters_model.model_json_schema()["properties"]["target"]["enum"] if tools else None})
        if os.environ.get("STUB_RAISE"):
            raise RuntimeError(os.environ["STUB_RAISE"])
        text, route, calls = _replied(system), os.environ.get("STUB_ROUTE"), []
        if text is None and choice and route:
            calls = [types.SimpleNamespace(id="call_1", name="route_to", arguments=route)]
        return types.SimpleNamespace(content=text if text is not None else f"answer of {self.node}", tool_calls=calls)


def _respond(nid: str):
    def respond(agent, prompt):
        async def run():
            await asyncio.sleep(0)
            system = agent._resolve_system_prompt()
            _log({"node": nid, "system": system, "contents": prompt, "choice": None, "tools": [], "enum": None})
            text = _replied(system)
            return text if text is not None else f"answer of {nid}"

        return run()

    return respond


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
    return f"# Playbook: {pb['display']}\n\n[playbook run: resolved]"


def install(module, common=None) -> None:
    workflow = sys.modules.get("workflow")   # an A2A server's node tables are filled there
    for m in (module, common, workflow):
        if m is None:
            continue
        m.run_playbook_node = _playbook
        if hasattr(m, "make_llm"):
            m.make_llm = lambda provider, model, *a, **k: StubLLM(model)
        if hasattr(m, "DECISION_ADAPTERS"):
            m.DECISION_ADAPTERS = {p: _adapter(m.DecisionResult) for p in m.DECISION_ADAPTERS}
        for nid, ad in getattr(m, "AGENTS", {}).items():
            if "cls" in ad:
                type.__setattr__(ad["cls"], "respond", _respond(nid))   # NOOA refuses a plain assignment
