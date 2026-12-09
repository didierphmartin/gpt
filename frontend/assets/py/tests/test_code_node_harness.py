"""The code node contract (spec §3), shared by the editor (Pyodide) and compiled LangGraph (CPython)."""
import json
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import code_node_harness as h  # noqa: E402


def ok_result(data):
    return {"content": [{"type": "text", "text": json.dumps(data)}], "structuredContent": data}


def run(source, input=None, exits=("next",), servers=(), transport=None, timeout_s=5, threaded=True, args=None,
        arg_decls=None, meta=None, loop=None):
    transport = transport or (lambda s, t, a: ok_result({}))
    return h.execute(source, input, list(exits), list(servers), transport, timeout_s, threaded=threaded, args=args,
                     arg_decls=arg_decls, meta=meta, loop=loop)


class DecodeInput(unittest.TestCase):
    def test_two_ordinary_parents_unchanged(self):
        got = h.decode_input([{"name": "A", "text": '{"a": 1}', "start": False},
                              {"name": "B", "text": "hi", "start": False}], "p")
        self.assertEqual(got, {"A": {"a": 1}, "B": "hi"})

    def test_parent_with_files_is_three_parts(self):
        f = [{"name": "m.json", "ref": "r1", "type": "application/json", "path": "/x/m.json"}]
        got = h.decode_input([{"name": "A", "text": "notes", "data": {"k": 1}, "files": f, "start": False}], "p")
        self.assertEqual(got, {"text": "notes", "data": {"k": 1}, "files": f})
        got = h.decode_input([{"name": "A", "text": "", "files": f, "start": False}], "p")
        self.assertEqual(got, {"files": f})
        got = h.decode_input([{"name": "A", "text": "t", "data": {"k": 1}, "start": False}], "p")
        self.assertEqual(got, {"text": "t", "data": {"k": 1}})

    def test_data_only_parent_is_the_object(self):
        self.assertEqual(h.decode_input([{"name": "A", "text": "", "data": {"k": 1}, "start": False}], "p"), {"k": 1})

    def test_received_meta_reads_data(self):
        self.assertEqual(h.received_meta([{"name": "A", "text": "", "data": {"meta": {"x": 1}}}]), {"x": 1})

    def test_no_parent_is_the_prompt(self):
        self.assertEqual(h.decode_input([], "hello"), "hello")

    def test_start_parent_stays_text_even_if_json(self):
        self.assertEqual(h.decode_input([{"name": "start", "text": "[1, 2]", "start": True}], "p"), "[1, 2]")

    def test_one_parent_json_is_decoded_else_text(self):
        self.assertEqual(h.decode_input([{"name": "A", "text": '{"a": 1}', "start": False}], "p"), {"a": 1})
        self.assertEqual(h.decode_input([{"name": "A", "text": "42", "start": False}], "p"), 42)
        self.assertEqual(h.decode_input([{"name": "A", "text": "plain words", "start": False}], "p"), "plain words")

    def test_several_parents_by_name_with_duplicates(self):
        got = h.decode_input([{"name": "A", "text": "1", "start": False},
                              {"name": "A", "text": "x", "start": False},
                              {"name": "B", "text": "null", "start": False}], "p")
        self.assertEqual(got, {"A": 1, "A (2)": "x", "B": None})


class ReturnRules(unittest.TestCase):
    def test_single_exit_any_value(self):
        r = run("def run(input, call_tool):\n    return {'n': input}", input=3)
        self.assertEqual((r["ok"], r["route"], r["output_text"]), (True, "next", '{"n": 3}'))

    def test_string_output_unchanged_and_none_is_null(self):
        self.assertEqual(run("def run(i, c):\n    return 'héllo'")["output_text"], "héllo")
        self.assertEqual(run("def run(i, c):\n    return None")["output_text"], "null")

    def test_multi_exit_needs_route(self):
        src = "def run(i, c):\n    return {'route': 'job', 'output': [1]}"
        r = run(src, exits=("job", "no_job"))
        self.assertEqual((r["route"], r["output_text"]), ("job", "[1]"))
        bad = run("def run(i, c):\n    return {'output': 1}", exits=("job", "no_job"))
        self.assertFalse(bad["ok"])
        self.assertIn("route", bad["error"])
        wrong = run("def run(i, c):\n    return {'route': 'nope', 'output': 1}", exits=("job", "no_job"))
        self.assertFalse(wrong["ok"])

    def test_single_exit_route_dict_accepted(self):
        r = run("def run(i, c):\n    return {'route': 'next', 'output': 'x'}")
        self.assertEqual((r["route"], r["output_text"]), ("next", "x"))

    def test_route_without_exits_is_ignored(self):
        # The no-exit state behaves like any node: a route the code still returns is ignored, its output passed on.
        r = run("def run(i, c):\n    return {'route': 'job', 'output': {'a': 1}}", exits=("next",))
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["route"], "next")
        self.assertEqual(json.loads(r["output_text"]), {"a": 1})

    def test_unserialisable_output_fails(self):
        r = run("def run(i, c):\n    return object()")
        self.assertFalse(r["ok"])
        self.assertIn("JSON", r["error"])


class CallTool(unittest.TestCase):
    SRC = "def run(i, call_tool):\n    return call_tool('servicenow', 'poll_jobs', {'tag': 'x'})"

    def test_declared_tool_returns_structured_content(self):
        seen = []
        r = run(self.SRC, servers=("servicenow",),
                transport=lambda s, t, a: seen.append((s, t, a)) or ok_result({"job": None}))
        self.assertEqual(json.loads(r["output_text"]), {"job": None})
        self.assertEqual(seen, [("servicenow", "poll_jobs", {"tag": "x"})])
        self.assertEqual([(c["server"], c["tool"], c["ok"]) for c in r["tool_calls"]], [("servicenow", "poll_jobs", True)])

    def test_text_result_decoded_when_json(self):
        r = run(self.SRC, servers=("servicenow",),
                transport=lambda s, t, a: {"content": [{"type": "text", "text": '{"a": 2}'}]})
        self.assertEqual(json.loads(r["output_text"]), {"a": 2})

    def test_unchecked_server_is_refused_without_calling(self):
        seen = []
        r = run(self.SRC, servers=("okta",), transport=lambda s, t, a: seen.append(1) or ok_result({}))
        self.assertFalse(r["ok"])
        self.assertIn("ToolError", r["error"])
        self.assertIn("MCP server servicenow is not checked on this node", r["error"])
        self.assertEqual(seen, [])

    def test_any_tool_of_a_checked_server_is_allowed(self):
        src = "def run(i, call_tool):\n    return [call_tool('servicenow', 'poll_jobs'), call_tool('servicenow', 'claim_job', {'task': 't'})]"
        r = run(src, servers=("servicenow",), transport=lambda s, t, a: ok_result({"t": t}))
        self.assertTrue(r["ok"], r)
        self.assertEqual(json.loads(r["output_text"]), [{"t": "poll_jobs"}, {"t": "claim_job"}])

    def test_is_error_raises_tool_error(self):   # review focus 3
        r = run(self.SRC, servers=("servicenow",),
                transport=lambda s, t, a: {"isError": True, "content": [{"type": "text", "text": "not_claimable: closed"}]})
        self.assertFalse(r["ok"])
        self.assertIn("not_claimable: closed", r["error"])
        self.assertFalse(r["tool_calls"][0]["ok"])

    def test_transport_exception_becomes_tool_error(self):
        def boom(s, t, a):
            raise OSError("connection refused")
        r = run(self.SRC, servers=("servicenow",), transport=boom)
        self.assertIn("ToolError", r["error"])
        self.assertIn("connection refused", r["error"])


class ErrorsAndLimits(unittest.TestCase):
    def test_error_exit_takes_exceptions(self):
        r = run("def run(i, c):\n    raise ValueError('boom')", exits=("job", "error"))
        self.assertTrue(r["ok"])
        self.assertEqual(r["route"], "error")
        self.assertEqual(json.loads(r["output_text"]), {"error": "ValueError: boom"})

    def test_without_error_exit_the_node_fails(self):
        r = run("def run(i, c):\n    raise ValueError('boom')")
        self.assertEqual((r["ok"], r["error"]), (False, "ValueError: boom"))

    def test_missing_run_and_syntax_error(self):
        self.assertIn("run(input, call_tool)", run("x = 1")["error"])
        self.assertIn("syntax error", run("def run(:\n")["error"])

    def test_imports_are_checked(self):
        self.assertTrue(run("import json, re\ndef run(i, c):\n    return json.dumps([1])")["ok"])
        for mod in ("requests", "subprocess", "socket", "urllib.request", "threading"):
            r = run(f"import {mod}\ndef run(i, c):\n    return 1")
            self.assertFalse(r["ok"], mod)
            self.assertIn(mod.split(".")[0], r["error"])
        self.assertFalse(run("from http import client\ndef run(i, c):\n    return 1")["ok"])

    def test_stdout_is_captured_and_capped(self):
        r = run("def run(i, c):\n    print('x' * 30000)\n    return 1")
        self.assertEqual(len(r["stdout"]), h.STDOUT_LIMIT)

    def test_threaded_timeout_stops_waiting(self):   # review focus 4
        t0 = time.monotonic()
        r = run("def run(i, c):\n    while True:\n        pass", timeout_s=1)
        self.assertLess(time.monotonic() - t0, 3)
        self.assertFalse(r["ok"])
        self.assertIn("timed out", r["error"])

    def test_unthreaded_deadline_checked_after_run(self):
        r = run("import time\ndef run(i, c):\n    time.sleep(1.2)\n    return 1", timeout_s=1, threaded=False)
        self.assertFalse(r["ok"])
        self.assertIn("timed out", r["error"])

    def test_system_exit_without_error_exit_fails(self):
        r = run("def run(i, c):\n    import sys\n    sys.exit(3)")
        self.assertFalse(r["ok"])
        self.assertTrue(r["error"].startswith("SystemExit"))

    def test_system_exit_with_error_exit_routes_to_error(self):
        r = run("def run(i, c):\n    import sys\n    sys.exit(3)", exits=("next", "error"))
        self.assertTrue(r["ok"])
        self.assertEqual(r["route"], "error")
        self.assertIn("SystemExit", json.loads(r["output_text"])["error"])

    def test_print_is_captured_per_call(self):
        r = run("def run(i, c):\n    print('hello')\n    return 'ok'")
        self.assertTrue(r["ok"])
        self.assertEqual(r["stdout"], "hello\n")

    def test_concurrent_print_isolation(self):
        """Two code nodes running in parallel threads should each capture only their own prints."""
        import threading as th
        results = [None, None]

        def run_node(idx, marker):
            r = run(f"def run(i, c):\n    import time\n    for _ in range(20):\n        print('{marker}')\n        time.sleep(0.001)\n    return 'ok'")
            results[idx] = r

        t1 = th.Thread(target=run_node, args=(0, "A"))
        t2 = th.Thread(target=run_node, args=(1, "B"))
        t1.start()
        t2.start()
        t1.join()
        t2.join()

        # Each should have 20 lines of their own marker, no mixing
        self.assertEqual(results[0]["stdout"].count("A\n"), 20)
        self.assertEqual(results[1]["stdout"].count("B\n"), 20)
        self.assertNotIn("B", results[0]["stdout"])
        self.assertNotIn("A", results[1]["stdout"])


class PollOutlookTemplate(unittest.TestCase):
    """The shipped template, read from code-node.js, under a fake call_tool."""

    @classmethod
    def setUpClass(cls):
        import re
        js = (Path(__file__).resolve().parents[2] / "js" / "code-node.js").read_text()
        block = js[js.index("poll_outlook:"):]
        lines = re.findall(r"^\s*'(.*)',$", block[:block.index("].join")], re.M)
        cls.source = "\n".join(l.replace("\\'", "'") for l in lines) + "\n"

    def run_with(self, poll_result):
        calls = []

        def transport(server, tool, args):
            # As outlook_mcp's server._wrap: {"error": ...} is a tool error (isError) whose text is the JSON.
            calls.append(tool)
            if "error" in poll_result:
                return {"content": [{"type": "text", "text": json.dumps(poll_result)}], "isError": True}
            return ok_result(poll_result)
        res = run(self.source, input="", exits=("new_mail", "no_mail", "error"), servers=("outlook",), transport=transport)
        return res, calls

    def test_new_mail_passes_metadata_only_and_never_opens_attachments(self):
        mail = {"id": "m1", "subject": "Invoice", "attachments": [{"id": "a1", "name": "x.pdf", "content_type": "application/pdf", "size": 9}]}
        res, calls = self.run_with({"mail": mail})
        self.assertEqual(res["route"], "new_mail")
        self.assertEqual(json.loads(res["output_text"]), mail)
        self.assertEqual(calls, ["poll_new_mail"])

    def test_no_mail_and_error(self):
        self.assertEqual(self.run_with({"mail": None})[0]["route"], "no_mail")
        for code in ("not_connected", "reconnect_needed", "network_error", "throttled"):
            with self.subTest(code=code):
                res, calls = self.run_with({"error": code, "message": "m"})
                self.assertEqual(res["route"], "error")
                self.assertIn(code, json.loads(res["output_text"])["error"])
                self.assertEqual(calls, ["poll_new_mail"])



class NodeName(unittest.TestCase):
    """NODE_NAME: the node's name on the canvas, e.g. for a branch filing mail into the folder named like it."""

    SRC = "def run(input, call_tool):\n    return 'Inbox/' + NODE_NAME\n"

    def test_the_code_reads_its_node_name(self):
        for threaded in (True, False):
            with self.subTest(threaded=threaded):
                res = h.execute(self.SRC, None, ["next"], [], None, 5, threaded=threaded, node_name="claims")
                self.assertEqual(res["output_text"], "Inbox/claims")

    def test_without_a_name_it_is_empty(self):
        self.assertEqual(run(self.SRC)["output_text"], "Inbox/")


class ArgsGlobal(unittest.TestCase):
    """ARGS: the node's start/component arguments as a module global; {} when none."""
    SRC = "def run(input, call_tool):\n    return ARGS.get('tag')\n"

    def test_args_are_readable_and_keep_their_json_types(self):
        r = run(self.SRC, args={"tag": "okta-reset", "version": 2})
        self.assertEqual((r["ok"], r["output_text"]), (True, "okta-reset"))
        r = run("def run(i, c):\n    return type(ARGS['version']).__name__\n", args={"version": 2})
        self.assertEqual(r["output_text"], "int")

    def test_no_args_is_an_empty_dict(self):
        self.assertEqual(run(self.SRC)["output_text"], "null")
        self.assertEqual(run("def run(i, c):\n    return ARGS == {}\n", args=[])["output_text"], "true")
        self.assertEqual(run("def run(i, c):\n    return ARGS == {}\n", args=None, threaded=False)["output_text"], "true")


P = lambda name, obj, start=False: {"name": name, "text": json.dumps(obj), "start": start}
ECHO = "def run(i, c):\n    return {'args': ARGS}\n"


class ArgsAndMetaTest(unittest.TestCase):
    def test_received_meta_none_without_parents(self):
        self.assertIsNone(h.received_meta([]))

    def test_received_meta_merges_later_wins_and_skips_text(self):
        got = h.received_meta([P("A", {"meta": {"a": "1", "x": "A"}}), {"name": "B", "text": "plain", "start": False},
                               P("C", {"meta": {"x": "C"}})])
        self.assertEqual(got, {"a": "1", "x": "C"})

    def test_received_meta_reads_start_parent(self):
        self.assertEqual(h.received_meta([P("start", {"meta": {"m": "v"}}, start=True)]), {"m": "v"})

    def test_fill(self):
        self.assertEqual(h.fill_args({"folder": "VIP/{mailbox_name}"}, [], {"mailbox_name": "Albert"}), {"folder": "VIP/Albert"})

    def test_default_used_and_filled(self):
        d = [{"name": "sub", "default": "{received} - {from}"}]
        self.assertEqual(h.fill_args({}, d, {"received": "2026-10-28 0930", "from": "a@x"}), {"sub": "2026-10-28 0930 - a@x"})
        self.assertEqual(h.fill_args({"sub": ""}, d, {"received": "r", "from": "f"}), {"sub": "r - f"})

    def test_escapes(self):
        self.assertEqual(h.fill_args({"v": "{{x}} {y}"}, [], {"y": "1"}), {"v": "{x} 1"})

    def test_value_without_placeholder_unchanged(self):
        v = '{"a":{"b":1}} {{ }} {not an id}'
        self.assertEqual(h.fill_args({"v": v}, [], {}), {"v": v})

    def test_non_text_untouched(self):
        self.assertEqual(h.fill_args({"n": 3, "b": True}, [], {}), {"n": 3, "b": True})

    def test_no_fill_when_meta_none(self):
        self.assertEqual(h.fill_args({"v": "{x}"}, [], None), {"v": "{x}"})

    def test_missing_placeholder_message(self):
        with self.assertRaises(h.ArgumentError) as cm:
            h.fill_args({"v": "{mailbox_name}"}, [], {"from": "a", "subject": "s"})
        self.assertEqual(str(cm.exception), "placeholder {mailbox_name} has no value (provided before this node: from, subject)")
        with self.assertRaises(h.ArgumentError) as cm:
            h.fill_args({"v": "{x}"}, [], {})
        self.assertEqual(str(cm.exception), "placeholder {x} has no value (nothing is provided before this node)")

    def test_required(self):
        with self.assertRaises(h.ArgumentError) as cm:
            h.fill_args({}, [{"name": "folder", "required": True}], {})
        self.assertEqual(str(cm.exception), "argument folder is required")

    def test_missing_placeholder_takes_error_exit_and_skips_code(self):
        src = "def run(i, c):\n    c('s', 't', {})\n    return {'route': 'ok', 'output': {}}\n"
        for threaded in (True, False):
            r = run(src, {}, ["ok", "error"], servers=["s"], args={"v": "{x}"}, meta={"m": "1"}, threaded=threaded)
            self.assertEqual(r["route"], "error")
            self.assertEqual(r["tool_calls"], [])
            out = json.loads(r["output_text"])
            self.assertTrue(out["error"].startswith("ArgumentError: placeholder {x} has no value"))
            self.assertEqual(out["meta"], {"m": "1"})

    def test_missing_placeholder_fails_without_error_exit(self):
        r = run(ECHO, {}, ["next"], args={"v": "{x}"}, meta={})
        self.assertFalse(r["ok"])
        self.assertTrue(r["error"].startswith("ArgumentError: placeholder {x} has no value"))

    def test_non_dict_own_meta_left_untouched(self):
        for m in (None, {"a": "1"}):
            r = run("def run(i, c):\n    return {'meta': 'x'}\n", {}, ["next"], meta=m)
            self.assertEqual(r["output_text"], json.dumps({"meta": "x"}))

    def test_meta_carried_through_plain_output(self):
        r = run("def run(i, c):\n    return {'files': []}\n", {}, ["next"], meta={"from": "a"})
        self.assertEqual(json.loads(r["output_text"]), {"files": [], "meta": {"from": "a"}})

    def test_meta_overlaid_by_own(self):
        r = run("def run(i, c):\n    return {'meta': {'from': 'b', 'k': 'v'}}\n", {}, ["next"], meta={"from": "a", "s": "1"})
        self.assertEqual(json.loads(r["output_text"])["meta"], {"from": "b", "s": "1", "k": "v"})

    def test_meta_on_code_error_route(self):
        r = run("def run(i, c):\n    return {'route': 'error', 'output': {'reason': 'x'}}\n", {}, ["ok", "error"], meta={"a": "1"})
        self.assertEqual(json.loads(r["output_text"]), {"reason": "x", "meta": {"a": "1"}})

    def test_no_meta_key_added_when_empty(self):
        r = run("def run(i, c):\n    return {'x': 1}\n", {}, ["next"], meta={})
        self.assertEqual(json.loads(r["output_text"]), {"x": 1})

    def test_text_output_untouched(self):
        r = run("def run(i, c):\n    return 'hi'\n", {}, ["next"], meta={"a": "1"})
        self.assertEqual(r["output_text"], "hi")



class LoopAndThreeParts(unittest.TestCase):
    def test_loop_global(self):
        src = "def run(input, call_tool):\n    return {'loop': LOOP}\n"
        self.assertEqual(json.loads(run(src)["output_text"]), {"loop": None})
        lp = {"text": "t", "data": {"position": 1}, "files": []}
        self.assertEqual(json.loads(run(src, loop=lp)["output_text"]), {"loop": lp})

    def test_tool_files(self):
        raw = {"content": [{"type": "text", "text": "{}"}], "_meta": {"synergyai/node_output": {"files": [
            {"path": "a.json", "uri": "x://1/a.json", "mimeType": "application/json"}, {"path": "b.txt", "uri": "x://1/b.txt"}]}}}
        src = ("def run(input, call_tool):\n    call_tool('srv', 't')\n"
               "    return {'route': 'next', 'files': [f for f in TOOL_FILES if f['name'] == 'a.json']}\n")
        r = h.execute(src, {}, ["next"], ["srv"], lambda *a: raw, 5)
        a = {"name": "a.json", "ref": "mcp-resource://srv/x://1/a.json", "type": "application/json"}
        self.assertEqual((r["envelope"]["files"], r["tool_files"]), ([a], [a]))
        r = h.execute("def run(input, call_tool):\n    call_tool('srv', 't')\n    return 'x'\n", {}, ["next"], ["srv"], lambda *a: raw, 5)
        self.assertNotIn("tool_files", r)

    def test_returns_text_data_files(self):
        src = ("def run(input, call_tool):\n    return {'route': 'item', 'text': 'hello', 'data': {'n': 1},"
               " 'files': [{'name': 'a.txt', 'ref': 'r', 'type': 'text/plain'}]}\n")
        r = run(src, exits=("item", "end"))
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["route"], "item")
        self.assertEqual(r["output_text"], "hello")
        self.assertEqual(r["envelope"], {"text": "hello", "data": {"n": 1},
                                         "files": [{"name": "a.txt", "ref": "r", "type": "text/plain"}]})

    def test_data_only_output_text_is_json_and_meta_carries(self):
        src = "def run(input, call_tool):\n    return {'route': 'next', 'data': {'n': 1}}\n"
        r = run(src, meta={"m": 2})
        self.assertEqual(r["envelope"], {"data": {"n": 1, "meta": {"m": 2}}})
        self.assertEqual(json.loads(r["output_text"]), {"n": 1, "meta": {"m": 2}})

    def test_bad_file_entry_refused(self):
        for bad in ("[{'name': 'a'}]", "['a']", "[{'name': '', 'ref': 'r'}]", "'x'"):
            src = f"def run(input, call_tool):\n    return {{'route': 'next', 'text': 't', 'files': {bad}}}\n"
            r = run(src)
            self.assertFalse(r["ok"], bad)
            self.assertIn("CodeNodeError", r["error"])

    def test_mixing_output_with_parts_refused(self):
        r = run("def run(input, call_tool):\n    return {'route': 'next', 'output': 1, 'text': 't'}\n")
        self.assertFalse(r["ok"])
        self.assertIn("CodeNodeError", r["error"])

    def test_route_output_unchanged(self):
        r = run("def run(input, call_tool):\n    return {'route': 'b', 'output': {'x': 1}}\n", exits=("a", "b"))
        self.assertEqual((r["route"], r["output_text"]), ("b", '{"x": 1}'))
        self.assertNotIn("envelope", r)
        r = run("def run(input, call_tool):\n    return {'route': 'c', 'text': 't'}\n", exits=("a", "b"))
        self.assertFalse(r["ok"])

    def test_enumerator_example(self):
        import tempfile
        root = Path(__file__).resolve().parents[4]
        src = (root / "docs/superpowers/specs/wf10/enumerator.py").read_text(encoding="utf-8")
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / "model.json").write_text(json.dumps({"languages": ["cobol"]}))
            (d / "order.json").write_text(json.dumps({"steps": [{"items": ["A", "B"]}, {"items": ["C"]}]}))
            files = [{"name": n, "ref": "ref-" + n, "type": "application/json", "path": str(d / n)}
                     for n in ("model.json", "order.json")]
            inp = {"text": "m", "data": {"repo": "r", "package": "p"}, "files": files}
            r = run(src, inp, exits=("item", "end"))
            self.assertTrue(r["ok"], r)
            self.assertEqual(r["route"], "item")
            self.assertEqual(r["envelope"]["data"]["position"], 0)
            self.assertEqual(r["envelope"]["data"]["item"], "A")
            self.assertTrue(all("path" not in f for f in r["envelope"]["files"]))
            self.assertEqual([f["ref"] for f in r["envelope"]["files"]], ["ref-model.json", "ref-order.json"])
            lp = {"text": "summary lines", "data": {"position": 2, "item": "C", "status": "ok"}}
            r = run(src, inp, exits=("item", "end"), loop=lp)
            self.assertEqual(r["route"], "end")
            self.assertEqual(r["envelope"]["text"], "summary lines")
            self.assertEqual(r["output_text"], "summary lines")
            # Behind the design node: {sender name: parts}; the model is the sender with order.json.
            two = {"1 · Model": inp, "3 · Design": {"text": "APPROVED", "data": {"repo": "x"}}}
            r = run(src, two, exits=("item", "end"))
            self.assertEqual((r["route"], r["envelope"]["data"]["settings"]["repo"]), ("item", "r"), r)
            r = run(src, {**two, "3 · Design": {"text": "STOP: approve: 2 problems"}}, exits=("item", "end"))
            self.assertFalse(r["ok"])
            self.assertIn("STOP: approve: 2 problems", r["error"])


def test_decode_input_data_only_parent_is_the_object():
    assert h.decode_input([{"name": "A", "text": "", "data": {"k": 1}}], "p") == {"k": 1}


if __name__ == "__main__":
    unittest.main()
