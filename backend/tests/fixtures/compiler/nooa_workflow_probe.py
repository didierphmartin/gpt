"""Runs a whole compiled NOOA program with every agent stubbed (no model, no key, no network).

  nooa_workflow_probe.py <program.py | package folder | a2a package folder> <spec JSON>

spec: {"prompt": str, "replies": {agent name: str | [str, ...]}, "playbook": "resolved" | "failed"}
  A reply may hold {instructions} (the first line of the system prompt the node sends), {n} (the call's number for
  that name, from 1) and {request} (the text in the input's `Original user request: "..."` line). A dispatcher's
  reply is the name it routes to (a route_to call); its turn is recorded with the system prompt's first line.
Prints {"answer": str | null, "error": str | null, "calls": [{"name", "instructions", "input"}]}.

The program's real modules run; only each node class's respond() (and the playbook interpreter) is replaced. NOOA
itself is used when the interpreter has it, else the stand-in below (PHPUnit runs without NOOA installed).
"""
import ast
import asyncio
import contextvars
import importlib.util
import json
import os
import re
import string
import sys
import types
import unittest.mock


def stand_in_nooa() -> None:
    """nooa, nooa.mcp and nooa.unifiedllm.registry: the names a compiled program imports, and 0.0.8's system
    prompt rule (the nearest class docstring, its {expr} evaluated with self and type)."""

    class Agent:
        def __init_subclass__(cls, llm=None, **kwargs):
            super().__init_subclass__(**kwargs)

        def __init__(self, llm=None):
            pass

        def _resolve_system_prompt(self) -> str:
            doc = next((c.__doc__ for c in type(self).__mro__ if c.__doc__), "")
            if "{" not in doc:
                return doc
            parts = []
            for literal, field, _spec, _conversion in string.Formatter().parse(doc):
                parts.append(literal)
                if field is not None:
                    parts.append(str(eval(field, {"self": self, "type": type})))
            return "".join(parts)

    nooa = types.ModuleType("nooa")
    nooa.Agent = Agent
    mcp = types.ModuleType("nooa.mcp")
    mcp.MCPManager = types.SimpleNamespace(create_from_server=lambda *a, **k: None)
    unified = types.ModuleType("nooa.unifiedllm")
    registry = types.ModuleType("nooa.unifiedllm.registry")
    registry.get_llm_client = lambda *a, **k: None
    client = types.ModuleType("nooa.unifiedllm.unifiedllm")
    client.Tool = types.SimpleNamespace   # a routing turn's tool: its fields as given
    sys.modules.update({"nooa": nooa, "nooa.mcp": mcp, "nooa.unifiedllm": unified, "nooa.unifiedllm.registry": registry,
                        "nooa.unifiedllm.unifiedllm": client})


stood_in: set = set()


def stand_in(*names: str) -> None:
    """Libraries a compiled program imports and these runs never call (the agent servers, the playbook
    interpreter): a module giving a mock for every name, for each whose package is not installed."""
    for name in names:
        root = name.partition(".")[0]
        if root not in stood_in and importlib.util.find_spec(root) is not None:
            continue
        stood_in.add(root)
        module = types.ModuleType(name)
        module.__getattr__ = lambda attr: unittest.mock.MagicMock(name=attr)
        module.__path__ = []
        sys.modules[name] = module
        parent, _, child = name.rpartition(".")
        if parent:
            setattr(sys.modules[parent], child, module)


def load(path: str, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


class Stubs:
    def __init__(self, spec: dict):
        self.spec, self.calls, self.count = spec, [], {}

    def reply(self, name: str, instructions: str, text: str) -> str:
        self.calls.append({"name": name, "instructions": instructions, "input": text})
        n = self.count[name] = self.count.get(name, 0) + 1
        said = self.spec.get("replies", {}).get(name, "answer of " + name)
        if isinstance(said, list):
            said = said[n - 1]
        request = re.search(r'Original user request: "(.*?)"\n', text, re.S)
        return (said.replace("{instructions}", instructions.split("\n")[0]).replace("{n}", str(n))
                .replace("{request}", request.group(1) if request else ""))

    def agents(self, agents: dict) -> None:
        for ad in agents.values():
            def respond(agent, prompt, _name=ad["name"]):
                async def run():
                    await asyncio.sleep(0)
                    return self.reply(_name, agent._resolve_system_prompt(), prompt)
                return run()
            type.__setattr__(ad["cls"], "respond", respond)   # NOOA refuses a plain assignment

    def routing(self, program) -> None:
        """A dispatcher's turn is a direct client call: it calls route_to with the dispatcher's reply. The dispatcher
        is the node whose instructions the system prompt holds after its date line."""
        def make_llm(provider, model, *args, **kwargs):
            async def acall(messages, tools=None, **kw):
                instructions = messages[0]["content"].split("\n\n")[1]
                name = next(ad["name"] for ad in program.AGENTS.values() if ad["cls"]()._node_prompt == instructions)
                said = self.reply(name, instructions, messages[1]["content"])
                call = types.SimpleNamespace(id="1", name="route_to", arguments=json.dumps({"target": said}))
                return types.SimpleNamespace(content="", tool_calls=[call])

            return types.SimpleNamespace(acall=acall)

        program.make_llm = make_llm

    async def playbook(self, pb: dict, request: str) -> str:
        status = self.spec.get("playbook", "resolved")
        self.calls.append({"name": pb.get("display", "playbook"), "instructions": "", "input": request})
        return f"# Playbook ({status})\n\n[playbook run: {status}]"


def a2a(folder: str, stubs: Stubs):
    """The orchestrator's walk, each node's run_node (from its server file) run in this process."""
    workflow = load(os.path.join(folder, "workflow.py"), "workflow")
    common = sys.modules["common"]
    stubs.agents(workflow.AGENTS)
    stubs.routing(common)
    stand_in("a2a", "a2a.types", "a2a.client", "a2a.helpers", "a2a.helpers.proto_helpers", "uvicorn")
    orchestrator = load(os.path.join(folder, "orchestrator.py"), "orchestrator")

    async def remote(nid: str, request: str) -> dict:
        with open(os.path.join(folder, orchestrator.AGENTS[nid]["file"]), encoding="utf-8") as fh:
            tree = ast.parse(fh.read())
        keep = [n for n in tree.body
                if (isinstance(n, ast.AsyncFunctionDef) and n.name == "run_node")
                or (isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "NODE")]
        ns = {**{k: getattr(common, k) for k in common.__all__}, "W": workflow, "run_playbook_node": stubs.playbook,
              "ROUTED_BY": contextvars.ContextVar("routed_by", default=None)}
        exec(compile(ast.Module(body=keep, type_ignores=[]), "server", "exec"), ns)
        return await ns["run_node"](request, None)

    orchestrator._run_remote_node = remote
    return orchestrator.run


def main() -> None:
    target, spec = sys.argv[1], json.loads(sys.argv[2])
    sys.dont_write_bytecode = True
    os.environ.setdefault("ANTHROPIC_API_KEY", "stub")
    os.environ.setdefault("OPENAI_API_KEY", "stub")
    if importlib.util.find_spec("nooa") is None:
        stand_in_nooa()
    stand_in("langchain_core", "langchain_core.messages", "langchain_core.tools", "langgraph", "langgraph.prebuilt")
    stubs = Stubs(spec)
    real_out, sys.stdout = sys.stdout, sys.stderr   # the program's console lines
    answer, error = None, None
    try:
        if os.path.isfile(target):
            program = load(target, "program")
            stubs.agents(program.AGENTS)
            stubs.routing(program)
            program.run_playbook_node = stubs.playbook
            run = program.run_workflow
        else:
            sys.path.insert(0, target)
            if os.path.exists(os.path.join(target, "orchestrator.py")):
                run = a2a(target, stubs)
            else:
                program = load(os.path.join(target, "workflow.py"), "workflow")
                stubs.agents(program.AGENTS)
                stubs.routing(sys.modules["common"])
                program.run_playbook_node = stubs.playbook
                run = program.run_workflow
        answer = asyncio.run(run(spec.get("prompt", "A-PROMPT")))
    except RuntimeError as e:   # the run failed
        error = str(e)
    real_out.write(json.dumps({"answer": answer, "error": error, "calls": stubs.calls}) + "\n")


if __name__ == "__main__":
    main()
