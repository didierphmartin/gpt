"""Stub models for AdkDispatchRunTest: install(module, common) replaces every LlmAgent's model, the decision adapters
and the playbook interpreter of a compiled ADK program. Env:

STUB_ROUTE  JSON {"target", "notes"}: what a forced route_to turn calls
STUB_REPLY  JSON {marker: text}: a turn whose instruction holds the marker answers that text (no tool call)
STUB_RAISE  text: the dispatcher's model raises it
STUB_JEV    "raise", "unclear" or a branch name: the decision model
STUB_LOG    file: one JSON line per model turn ({"node", "system", "contents", "forced"}) and per decision ({"jev"})
"""
import json
import os

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types


def _log(entry: dict) -> None:
    with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as f:
        f.write(json.dumps(entry) + "\n")


class StubLlm(BaseLlm):
    node: str = ""

    async def generate_content_async(self, llm_request, stream=False):
        config = llm_request.config
        system = str(config.system_instruction)
        calling = config.tool_config.function_calling_config if config.tool_config else None
        _log({"node": self.node, "system": system,
              "contents": "\n".join(p.text or "" for c in llm_request.contents for p in (c.parts or [])),
              "forced": [calling.mode.value, calling.allowed_function_names] if calling else None,
              "tools": sorted(llm_request.tools_dict)})
        if calling and os.environ.get("STUB_RAISE"):
            raise RuntimeError(os.environ["STUB_RAISE"])
        replies = json.loads(os.environ.get("STUB_REPLY") or "{}")
        text = next((t for marker, t in replies.items() if marker in system), None)
        route = os.environ.get("STUB_ROUTE")
        if text is None and calling and route:
            part = types.Part(function_call=types.FunctionCall(name="route_to", args=json.loads(route)))
        else:
            part = types.Part(text=text if text is not None else f"answer of {self.node}")
        yield LlmResponse(content=types.Content(role="model", parts=[part]))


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


def _fake(agent) -> None:
    if hasattr(agent, "model") and hasattr(agent, "instruction"):
        agent.model = StubLlm(model="stub", node=agent.name.split("_")[1])
    for sub in agent.sub_agents:
        _fake(sub)


def install(module, common=None) -> None:
    for m in (module, common):
        if m is None:
            continue
        m.run_playbook_node = _playbook
        if hasattr(m, "DECISION_ADAPTERS"):
            m.DECISION_ADAPTERS = {p: _adapter(m.DecisionResult) for p in m.DECISION_ADAPTERS}
    workflow = module if hasattr(module, "root_agent") else getattr(module, "W", None)
    if workflow is not None:
        _fake(workflow.root_agent)
