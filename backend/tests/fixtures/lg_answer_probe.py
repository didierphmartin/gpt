"""Run a compiled workflow's graph with every agent node stubbed, and print the run's answer.

  lg_answer_probe.py <single|modular|a2a> <program folder> <target a dispatcher routes to, or "">

The emitted WorkflowGraph, Flow and Output node run as compiled; only run_node is replaced: each agent
answers "from <its name>", and a dispatcher routes to the named target (no name: it did not classify
the request, "Not classified: ...").
Prints the program's console lines, then one line: RESULT <json>.
"""
import asyncio, json, sys

form, root, target = sys.argv[1:]
sys.path.insert(0, root)
import importlib

graph = importlib.import_module("orchestrator" if form == "a2a" else "workflow").build_graph()


async def stub(nid: str, request: str) -> dict:
    entry = graph.agents[nid]
    route = next((t["id"] for t in entry.get("dispatch") or [] if t["name"] == target), "")
    if entry.get("dispatch") and not route:
        return {"text": f'Not classified: dispatcher "{entry["display"]}" did not route the request.', "route": "", "notes": "",
                "status": "unrouted"}
    return {"text": f"from {entry['display']}", "route": route, "notes": "", "status": "ok"}


graph.run_node = stub
print("RESULT " + json.dumps({"output": asyncio.run(graph.run("go"))}))
