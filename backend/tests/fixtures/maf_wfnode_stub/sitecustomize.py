"""Stands in for MAF's Agent in a compiled program (MafWorkflowNodeTest): no model. Put on PYTHONPATH, so every
process of the program (A2A servers included) gets it. The node's instructions say what it does:
ROLE=<x>; REQ=<<[user_prompt]>> (answers "x<request>"), ROUTE=<name> (a dispatcher: its route_to call), BOOM,
STOPLINE."""
import json
import os
import re

import agent_framework


class _Reply:
    def __init__(self, text, route=None):
        self.text = text
        calls = [] if route is None else [agent_framework.Content.from_function_call(
            call_id="call_1", name="route_to", arguments={"target": route})]
        self.messages = [agent_framework.Message(role="assistant", contents=calls)]


class _FakeAgent:
    def __init__(self, client=None, instructions="", name="", tools=None, default_options=None, **kw):
        self.instructions = instructions

    async def run(self, text, **kw):
        role = re.search(r"ROLE=(\w+);", self.instructions).group(1)
        with open(os.environ["CALLS_LOG"], "a", encoding="utf-8") as fh:
            fh.write(json.dumps({"role": role, "input": text, "routed": "## Routed request" in self.instructions}) + "\n")
        route = re.search(r"ROUTE=(\w+);", self.instructions)
        if route:
            return _Reply("", route.group(1))
        if "BOOM" in self.instructions:
            raise ValueError("boom happened\nsecond line")
        if "STOPLINE" in self.instructions:
            return _Reply("tried\nSTOP: no data")
        request = re.search(r"REQ=<<(.*?)>>", self.instructions, re.S)
        return _Reply(role + (f"<{request.group(1)}>" if request else ""))


agent_framework.Agent = _FakeAgent
