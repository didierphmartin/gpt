"""Runs parts of a compiled NOOA program with stubs (no nooa, no model): shared by the PHP, TS and Python tests.

  nooa_checks.py prompts <program.py>
      {class name: the system prompt NOOA would send} for every agent class. The class is really executed (so
      Python's own docstring dedent applies), then NOOA 0.0.8's Agent._resolve_system_prompt rule is applied.

  nooa_checks.py run <program.py or orchestrator.py> <playbook status> [options]
      runs the emitted driver; every playbook ends with that status. {"ran": [...], "exits": {...}, "answer": ...}
      (a run that fails: "answer" null and "error").
      options (JSON): {"route": the child every dispatcher picks (none: it does not route), "texts": {node id: the
      agent's answer}}
"""
import ast
import asyncio
import contextvars
import json
import string
import sys


def system_prompt(cls) -> str:
    doc = cls.__doc__ or ""
    if "{" not in doc:
        return doc
    parts = []
    for literal, field, _spec, _conversion in string.Formatter().parse(doc):
        parts.append(literal)
        if field is not None:
            try:
                parts.append(str(eval(field, {"self": cls(), "type": type})))
            except Exception:
                parts.append("{" + field + "}")
    return "".join(parts)


def prompts(tree) -> dict:
    out = {}
    for node in tree.body:
        if isinstance(node, ast.ClassDef) and any(k.arg == "llm" for k in node.keywords):
            node.bases, node.keywords = [], []
            node.body = [s for s in node.body if not isinstance(s, ast.AsyncFunctionDef)
                         and not (isinstance(s, ast.Assign) and s.targets[0].id.startswith("mcp_"))]
            ns = {}
            exec(compile(ast.Module(body=[node], type_ignores=[]), "program", "exec"), ns)
            out[node.name] = system_prompt(ns[node.name])
    return out


class Quiet:
    def __getattr__(self, name):
        return lambda *a, **k: None


def run(tree, status: str, options: dict) -> dict:
    graph = next(ast.literal_eval(n.value) for n in tree.body
                 if isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") == "GRAPH")
    driver = next(n for n in tree.body if isinstance(n, ast.AsyncFunctionDef) and n.name in ("_run_graph", "run"))
    ran, exits = [], {}
    transcript = f"# Playbook: PB ({status})\n\n[playbook run: {status}]"

    chosen = options.get("route")
    unrouted = "Not classified: not routed"

    def text_of(nid):
        return options.get("texts", {}).get(nid, "answer of " + nid)

    async def run_agent(nid, parent_texts, request):
        ran.append(nid)
        return text_of(nid)

    async def route_dispatcher(nid, task, menu):
        ran.append(nid)
        return (chosen, "to " + chosen, "", False) if chosen else (None, unrouted, "", True)

    async def run_playbook_node(pb, request):
        ran.append(pb["nid"])
        return transcript

    async def run_remote_node(nid, request):
        ran.append(nid)
        match graph["nodes"][nid]["kind"]:
            case "dispatcher":
                return {"text": "to " + chosen if chosen else unrouted, "route": chosen or "",
                        "status": "ok" if chosen else "unrouted"}
            case "agent":
                return {"text": text_of(nid), "route": "", "status": "ok"}
        return {"text": transcript, "route": "", "status": "ok" if status == "resolved" else "failed"}

    def rec_done(nid, output, **extra):
        if "exit" in extra:
            exits[nid] = extra["exit"]

    ns = {"asyncio": asyncio, "GRAPH": graph, "START_NODE": None, "DEFAULT_PROMPT": "", "Progress": Quiet(),
          "PLAYBOOKS": {nid: {"nid": nid} for nid in graph["nodes"]}, "_RUN": {"open": {}, "unrouted": ""},
          "_run_reset": lambda: None, "_rec_start": lambda *a: None, "_rec_done": rec_done,
          "_rec_node_start": lambda *a, **k: None, "_rec_node_complete": lambda *a, **k: None,
          "_pb_request_text": lambda parent_texts, request: request, "run_agent": run_agent,
          "run_playbook_node": run_playbook_node, "_run_remote_node": run_remote_node,
          "_route_dispatcher": route_dispatcher, "_dispatch_task": lambda parents, request: request,
          "_routed_words": lambda *a: "", "ROUTED_WORDS": contextvars.ContextVar("routed_words", default=""),
          "_with_documents": lambda prompt: prompt, "build_context": lambda *a: "",
          "node_request": lambda *a: "", "DispatcherFailed": RuntimeError, "ROUTED_BY": contextvars.ContextVar("routed_by")}
    exec(compile(ast.Module(body=[driver], type_ignores=[]), "program", "exec"), ns)
    try:
        answer = asyncio.run(ns[driver.name]("go"))
    except RuntimeError as e:   # the run failed
        return {"ran": ran, "exits": exits, "answer": None, "error": str(e)}
    return {"ran": ran, "exits": exits, "answer": answer}


if __name__ == "__main__":
    with open(sys.argv[2], encoding="utf-8") as fh:
        program = ast.parse(fh.read())
    print(json.dumps(prompts(program) if sys.argv[1] == "prompts" else run(program, sys.argv[3], json.loads(sys.argv[4]) if len(sys.argv) > 4 else {})))
