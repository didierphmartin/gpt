"""Runs a compiled ADK script (or a package's workflow.py, or an A2A orchestrator.py) on the real google-adk with a fake model:
`python adk_fake_llm_run.py <script> <json>`.

json: {"replies": {node id: text}, "playbooks": "resolved" | "failed", "prompt": text}. Every LlmAgent's model is
replaced; each call is recorded with the node id of its agent, its instruction and the text of its contents.
A dispatcher's forced turn calls route_to: its reply's first line is the target, the other lines the notes.
A playbook node returns a canned transcript. Prints one line "RESULT " + {"calls", "playbooks", "final"}.
"""
import asyncio
import importlib.util
import json
import os
import sys

from google.adk.models.base_llm import BaseLlm
from google.adk.models.llm_response import LlmResponse
from google.genai import types

script, opts = sys.argv[1], json.loads(sys.argv[2])
sys.path.insert(0, os.path.dirname(os.path.abspath(script)))   # a package's common.py and agents/
spec = importlib.util.spec_from_file_location("compiled", script)
W = importlib.util.module_from_spec(spec)
spec.loader.exec_module(W)

calls, playbooks = [], []


class FakeLlm(BaseLlm):
    node: str = ""

    async def generate_content_async(self, llm_request, stream=False):
        contents = "\n".join(p.text or "" for c in llm_request.contents for p in (c.parts or []))
        calls.append({"node": self.node, "instruction": str(llm_request.config.system_instruction), "contents": contents})
        text = opts.get("replies", {}).get(self.node, f"answer of {self.node}")
        part = types.Part(text=text)
        if llm_request.config.tool_config:   # a dispatcher's chooser
            target, _, notes = text.partition("\n")
            part = types.Part(function_call=types.FunctionCall(name="route_to", args={"target": target, "notes": notes}))
        yield LlmResponse(content=types.Content(role="model", parts=[part]))


def fake(agent):
    if hasattr(agent, "model") and hasattr(agent, "instruction"):
        agent.model = FakeLlm(model="fake", node=agent.name.split("_")[1])
    for sub in agent.sub_agents:
        fake(sub)


async def run_playbook_node(pb, request_text):
    status = opts.get("playbooks", "resolved")
    playbooks.append({"name": pb["display"], "request": request_text})
    return f"# Playbook: {pb['display']} ({status})\n\n[playbook run: {status}]"




async def run_remote_node(nid, request):
    """An A2A node server's answer: replies[nid] is its text, or for a dispatcher the child id it routes to."""
    calls.append({"node": nid, "instruction": "", "contents": request})
    text = opts.get("replies", {}).get(nid, f"answer of {nid}")
    if W.GRAPH["nodes"][nid]["kind"] == "dispatcher":
        return {"text": request if text else "not routed", "route": text}
    return {"text": text, "route": ""}


if hasattr(W, "GRAPH"):   # an A2A package's orchestrator.py: its node servers are replaced
    W._run_remote_node = run_remote_node
    final = asyncio.run(W.run(opts.get("prompt", "THE REQUEST")))
    print("RESULT " + json.dumps({"calls": calls, "playbooks": playbooks, "final": final}))
    sys.exit(0)
for module in (W, sys.modules.get("common")):   # the package keeps _PlaybookAgent in common.py
    if module is not None:
        module.run_playbook_node = run_playbook_node
fake(W.root_agent)
final = asyncio.run(W.run_workflow(opts.get("prompt", "THE REQUEST")))
print("RESULT " + json.dumps({"calls": calls, "playbooks": playbooks, "final": final}))
