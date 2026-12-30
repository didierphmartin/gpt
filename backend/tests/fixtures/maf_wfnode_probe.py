"""Runs a compiled MAF program once (form single | modular | a2a) and prints RESULT=<json {answer | error}>."""
import asyncio
import json
import os
import sys

form, folder, prompt = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path.insert(0, folder)
supervisor = None
try:
    match form:
        case "a2a":
            import orchestrator
            supervisor = orchestrator.AgentSupervisor(spawn=True)
            supervisor.start()
            run = orchestrator.run
        case _:
            import workflow
            run = workflow.run_workflow
    try:
        result = {"answer": asyncio.run(run(prompt))}
    except Exception as e:
        result = {"error": str(e)}
finally:
    if supervisor:
        supervisor.stop()
print("RESULT=" + json.dumps(result), flush=True)
os._exit(0)   # the progress heartbeat of a failed run must not keep the probe
