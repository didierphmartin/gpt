"""Stubs for a compiled program run from its own command line (LangGraphDispatchRunTest): no model, no network.

The test adds `lg_dispatch_stub.install(...)` above each emitted `if __name__ == "__main__":`. The chat model is
lg_run_probe's StubChatModel ($STUB_SCRIPT, $STUB_REPLY, $STUB_LOG). $STUB_JEV=<choice> answers the decision
model with that choice; $STUB_JEV=raise makes its request fail. Each decision request body is logged to
$STUB_LOG as {"jev": body}.
"""
import io
import json
import os
import urllib.request

from lg_run_probe import StubChatModel


def _jev(req, timeout=None, context=None):
    body = json.loads(req.data)
    if os.environ.get("STUB_LOG"):
        with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as f:
            f.write(json.dumps({"jev": body}) + "\n")
    choice = os.environ["STUB_JEV"]
    if choice == "raise":
        raise OSError("router down")
    return io.BytesIO(json.dumps({"answers": {"route": {"choice": choice, "confidence": 0.99,
                                                       "probabilities": {choice: 0.99}}}}).encode())


def install(*modules):
    for module in modules:
        if module is not None:
            module._make_llm = lambda *a, **k: StubChatModel()
    if os.environ.get("STUB_JEV"):
        urllib.request.urlopen = _jev
