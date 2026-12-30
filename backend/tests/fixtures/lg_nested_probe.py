"""Run a compiled workflow as compiled (only the chat model is the fake langchain_openai) and print its answer.

  lg_nested_probe.py <single|modular|a2a> <program folder>

Prints the program's console lines, then one line: RESULT {"output": ..., "error": ..., "events": [...]}.
"""
import asyncio, importlib, json, sys

form, root = sys.argv[1:]
sys.path.insert(0, root)
module = importlib.import_module("orchestrator" if form == "a2a" else "workflow")

events = []
supervisor = None
if form == "a2a":
    graph = module.build_graph()
    supervisor = module.AgentSupervisor(spawn=True)
    supervisor.start()
else:
    recorder = module.RunRecorder(None, 1, "A", listeners=[events.append])
    graph = module.build_graph(recorder)
    if hasattr(module, "GRAPH_RECORDER"):
        module.GRAPH_RECORDER = recorder
result = {"output": None, "error": None}
try:
    result["output"] = asyncio.run(graph.run("A-PROMPT"))
except Exception as e:  # noqa: BLE001
    result["error"] = str(e)
finally:
    if supervisor:
        supervisor.stop()
result["events"] = [e for e in events if "host_id" in e]
print("RESULT " + json.dumps(result))
