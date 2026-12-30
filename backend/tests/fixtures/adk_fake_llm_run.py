"""Runs a compiled ADK script (or a package's workflow.py) on the real google-adk with a fake model:
`python adk_fake_llm_run.py <script> <json>`.

json: {"replies": {node id: text}, "playbooks": "resolved" | "failed", "prompt": text}. Every LlmAgent's model is
replaced; each call is recorded with the node id of its agent, its instruction and the text of its contents.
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
        yield LlmResponse(content=types.Content(role="model", parts=[types.Part(text=text)]))


def fake(agent):
    if hasattr(agent, "model") and hasattr(agent, "instruction"):
        agent.model = FakeLlm(model="fake", node=agent.name.split("_")[1])
    for sub in agent.sub_agents:
        fake(sub)


async def run_playbook_node(pb, request_text):
    status = opts.get("playbooks", "resolved")
    playbooks.append({"name": pb["display"], "request": request_text})
    return f"# Playbook: {pb['display']} ({status})\n\n[playbook run: {status}]"


for module in (W, sys.modules.get("common")):   # the package keeps _PlaybookAgent in common.py
    if module is not None:
        module.run_playbook_node = run_playbook_node
fake(W.root_agent)
final = asyncio.run(W.run_workflow(opts.get("prompt", "THE REQUEST")))
print("RESULT " + json.dumps({"calls": calls, "playbooks": playbooks, "final": final}))
