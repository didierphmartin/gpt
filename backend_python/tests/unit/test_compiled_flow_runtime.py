"""Port of backend/tests/Unit/CompiledFlowRuntimeTest.php: the editor runner's scheduling rules (readiness, loops,
skips, Max loop runs) as the compiled programs carry them. WorkflowGraphAnalyzer.flowPlan() bakes the plan,
CompiledRuntimeEmit.flowBlock() runs it (the interpreter running the tests; the block is stdlib only), with a
sequential runner standing in for LangGraph."""
import json
import os
import subprocess
import sys
import tempfile

import pytest

from app.agent_team.services.compiled_runtime_emit import CompiledRuntimeEmit
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer as A


def limit_text(head: str, n: int, exit_: str) -> str:
    """The editor's text (workflow-loops.js:126-129), copied verbatim."""
    return (f'Loop stopped: "{head}" ran {n} times, its Max loop runs. '
            f'A loop ends when its code node takes the exit out of it (here {exit_}), or, for a node that loops on itself, '
            "on the first pass with no output. Check why it did not end (the last pass's input and output are in the node's window), "
            "or raise Max loop runs in the node's Settings if the work really needs more passes.")


def graph(nodes: dict, edges: list) -> dict:
    """nodes: id => (type, name[, config extra]); edges: (from, to, port = 1)."""
    ns = []
    for id_, spec in nodes.items():
        extra = spec[2] if len(spec) > 2 else {}
        ns.append({'id': str(id_), 'node_type': spec[0], 'config': {'name': spec[1], **extra}})
    es = [{'from': str(e[0]), 'to': str(e[1]), 'from_port': 'output_' + str(e[2] if len(e) > 2 else 1)} for e in edges]
    return {'nodes': ns, 'edges': es}


def plan(g: dict) -> dict:
    return A.flowPlan(A.analyzeGraph(g), g['edges'])


def wf10_editor(enum: dict | None = None) -> dict:
    """WF10's editor shape: Start -> Model -> Enumerator(item -> Process -> back; end -> Design) -> Output."""
    return graph({1: ('start', 'Start'), 2: ('agent', 'Model'),
                  3: ('code', 'Enumerator', {'exits': ['item', 'end'], **(enum or {})}),
                  4: ('agent', 'Process'), 5: ('agent', 'Design'), 6: ('output', 'Output')},
                 [(1, 2), (2, 3), (3, 4, 1), (4, 3), (3, 5, 2), (5, 6)])


PRELUDE = r'''
import json as _j
PLAN = _j.loads(__PLAN__)
FLOW = Flow(PLAN)


def nm(nid):
    return PLAN["nodes"][nid]["name"]


def simulate(act, flow=None, limit=500):
    flow = flow or FLOW
    order, passes, queue = [], {}, list(flow.start())
    while queue and len(order) < limit:
        nid = queue.pop(0)
        err = flow.begin(nid)
        if err is not None:
            order.append(nm(nid) + "!")
            queue += flow.finish(nid, ok=False, chosen=None, envelope=None, error=err)
            continue
        passes[nid] = passes.get(nid, 0) + 1
        order.append(nm(nid))
        ok, route, env = act(nid, passes[nid])
        chosen = route if isinstance(route, list) or route is None else (PLAN["nodes"][nid]["exit_targets"] or {}).get(route, [])
        queue += flow.finish(nid, ok=ok, chosen=chosen, envelope=env, error="" if ok else "failed")
    return order


def text(t):
    return (True, None, {"text": t})

'''


def py(p: dict, snippet: str):
    """Runs snippet after the handoff and flow blocks, with PLAN, FLOW = Flow(PLAN) and simulate(); the snippet
    prints one JSON value, returned decoded."""
    prelude = PRELUDE.replace('__PLAN__', json.dumps(json.dumps(p)))
    src = CompiledRuntimeEmit.handoffBlock() + '\n\n' + CompiledRuntimeEmit.flowBlock() + '\n\n' + prelude + '\n' + snippet + '\n'
    with tempfile.TemporaryDirectory() as d:
        f = os.path.join(d, 't.py')
        with open(f, 'w', encoding='utf-8') as fh:
            fh.write(src)
        proc = subprocess.run([sys.executable, '-I', f], capture_output=True, text=True, timeout=120)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    return json.loads(proc.stdout)


ENUM_ACTS = r'''
def enum_act(nid, k):
    loop = FLOW.loop_value(nid)
    n = int(loop["text"].split(" ")[-1]) if loop else 0
    return (True, "end", {"text": "all done"}) if n >= 3 else (True, "item", {"text": f"item {n + 1}"})


def act(nid, k, process=None):
    if nm(nid) == "Enumerator":
        return enum_act(nid, k)
    if nm(nid) == "Process":
        return process(k) if process else text(f"done {k}")
    return text(nm(nid) + " out")

'''


# ---- workflow-loop-run.test.mjs ----

def test_the_loop_runs_process_three_times_the_enumerator_four_then_design_and_output_once():
    r = py(plan(wf10_editor()), ENUM_ACTS + '''
order = simulate(act)
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "failed": FLOW.failed()}))
''')
    assert r['order'] == ['Start', 'Model', 'Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator', 'Process',
                          'Enumerator', 'Design', 'Output']
    assert r['skipped'] == ['4'], 'Process is skipped by end; Design is not skipped by item'
    assert r['failed'] == []


def test_the_enumerator_gets_process_envelope_as_loop_none_on_its_first_pass():
    r = py(plan(wf10_editor()), ENUM_ACTS + '''
seen = []
def spy(nid, k):
    if nm(nid) == "Enumerator":
        seen.append({"loop": FLOW.loop_value(nid), "parents": FLOW.reached_parents(nid)})
    return act(nid, k)
simulate(spy)
print(_j.dumps(seen))
''')
    assert len(r) == 4
    assert r[0]['loop'] is None
    assert r[1]['loop']['text'] == 'done 1'
    assert r[3]['loop']['text'] == 'done 3'
    assert r[1]['parents'] == ['2'], 'Process is not one of its parents: only Model is'


def test_max_loop_runs_two_fails_the_run_with_the_limit_error_on_the_enumerator():
    r = py(plan(wf10_editor({'max_loop_runs': 2})), ENUM_ACTS + '''
order = simulate(act)
print(_j.dumps({"order": order, "failed": FLOW.failed(), "skipped": FLOW.skipped(), "limit": Flow.limit_error("Enumerator", 2, "end")}))
''')
    msg = limit_text('Enumerator', 2, 'end')
    assert r['limit'] == msg
    assert r['order'] == ['Start', 'Model', 'Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator!']
    assert r['failed'] == [['3', msg]]
    assert 'Design' not in r['order'], 'Design never runs'
    assert '5' in r['skipped']
    assert '6' in r['skipped']


def test_a_stop_from_process_on_item_two_fails_the_run_and_design_never_runs():
    r = py(plan(wf10_editor()), ENUM_ACTS + '''
order = simulate(lambda nid, k: act(nid, k, process=lambda k: (False, None, None) if k == 2 else text(f"done {k}")))
print(_j.dumps({"order": order, "failed": FLOW.failed(), "skipped": FLOW.skipped()}))
''')
    assert r['order'] == ['Start', 'Model', 'Enumerator', 'Process', 'Enumerator', 'Process']
    assert r['failed'] == [['4', 'failed']]
    assert r['skipped'] == ['5', '6']


def test_a_two_agent_cycle_is_refused_before_any_node_runs():
    g = graph({1: ('start', 'Start'), 2: ('agent', 'A'), 3: ('agent', 'B'), 4: ('output', 'Output')},
              [(1, 2), (2, 3), (3, 2), (3, 4)])
    with pytest.raises(RuntimeError) as e:
        plan(g)
    assert A.LOOP_NEEDS + ': A, B' in str(e.value)


def test_a_graph_with_no_loop_keeps_its_order_and_skips():
    g = graph({1: ('start', 'Start'), 2: ('code', 'Gate', {'exits': ['a', 'b']}), 3: ('agent', 'X'),
               4: ('agent', 'Y'), 5: ('output', 'Output')}, [(1, 2), (2, 3, 1), (2, 4, 2), (3, 5), (4, 5)])
    r = py(plan(g), '''
order = simulate(lambda nid, k: (True, "a", {"text": "go a"}) if nm(nid) == "Gate" else text(nm(nid) + " out"))
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "parents": FLOW.reached_parents("5")}))
''')
    assert r['order'] == ['Start', 'Gate', 'X', 'Output']
    assert r['skipped'] == ['4']
    assert r['parents'] == ['3']


def gated_wf10() -> dict:
    """Start -> Gate(a -> Model -> WF10 loop -> Design; b -> Other) -> Output (fed by Design and Other)."""
    g = wf10_editor()
    g['nodes'].append({'id': '7', 'node_type': 'code', 'config': {'name': 'Gate', 'exits': ['a', 'b']}})
    g['nodes'].append({'id': '8', 'node_type': 'agent', 'config': {'name': 'Other'}})
    g['edges'] = [e for e in g['edges'] if e['from'] != '1']
    for f, t, p in [(1, 7, 1), (7, 2, 1), (7, 8, 2), (8, 6, 1)]:
        g['edges'].append({'from': str(f), 'to': str(t), 'from_port': 'output_' + str(p)})
    return g


def test_untaken_branch_skips_the_loop():
    r = py(plan(gated_wf10()), ENUM_ACTS + '''
order = simulate(lambda nid, k: (True, "b", {"text": "go b"}) if nm(nid) == "Gate" else act(nid, k))
print(_j.dumps({"order": order, "skipped": sorted(FLOW.skipped()), "failed": FLOW.failed()}))
''')
    assert r['order'] == ['Start', 'Gate', 'Other', 'Output']
    assert r['skipped'] == ['2', '3', '4', '5'], 'the loop (Enumerator, Process), Model and Design are skipped, not the Output'
    assert r['failed'] == [], 'the run ends normally'


def test_a_skipped_loop_head_does_not_hold_back_a_child_another_parent_feeds():
    """The editor would wait forever here: a skipped loop head never routes, so its exit-out child kept waiting."""
    g = graph({1: ('start', 'Start'), 7: ('code', 'Gate', {'exits': ['a', 'b']}),
               3: ('code', 'Enumerator', {'exits': ['item', 'end']}), 4: ('agent', 'Process'), 8: ('agent', 'Other'),
               6: ('output', 'Output')}, [(1, 7), (7, 3, 1), (7, 8, 2), (3, 4, 1), (4, 3), (3, 6, 2), (8, 6)])
    r = py(plan(g), ENUM_ACTS + '''
order = simulate(lambda nid, k: (True, "b", {"text": "go b"}) if nm(nid) == "Gate" else act(nid, k))
print(_j.dumps({"order": order, "skipped": sorted(FLOW.skipped())}))
''')
    assert r['order'] == ['Start', 'Gate', 'Other', 'Output']
    assert r['skipped'] == ['3', '4']


def test_a_broken_loop_start_does_not_reach_is_left_out():
    g = wf10_editor()
    g['nodes'].append({'id': '7', 'node_type': 'agent', 'config': {'name': 'A'}})
    g['nodes'].append({'id': '8', 'node_type': 'agent', 'config': {'name': 'B'}})
    g['edges'].append({'from': '7', 'to': '8', 'from_port': 'output_1'})
    g['edges'].append({'from': '8', 'to': '7', 'from_port': 'output_1'})
    p = plan(A.reachableGraph(g))
    assert '7' not in p['nodes']
    r = py(p, ENUM_ACTS + 'print(_j.dumps(simulate(act)))')
    assert r[-1] == 'Output'
    assert 'A' not in r


def test_each_pass_into_the_loop_reports_position_count_and_label_else_its_pass_number():
    r = py(plan(wf10_editor()), ENUM_ACTS + '''
def run(with_data):
    global FLOW
    FLOW = Flow(PLAN)
    seen = []
    def a(nid, k):
        r = act(nid, k)
        if with_data and nm(nid) == "Enumerator" and r[1] == "item":
            loop = FLOW.loop_value(nid)
            n = int(loop["text"].split(" ")[-1]) if loop else 0
            r = (True, "item", {"data": {"position": n, "count": 3, "label": f"  REC-{n + 1}\\n "}})
        return r
    fin = FLOW.finish
    def spy(nid, **kw):
        out = fin(nid, **kw)
        p = FLOW.progress(nid)
        if p is not None:
            seen.append([nm(nid), p["pass"], p["position"], p["count"], p["label"]])
        return out
    FLOW.finish = spy
    simulate(a)
    return seen
print(_j.dumps([run(True), run(False)]))
''')
    assert r[0] == [['Enumerator', 1, 1, 3, 'REC-1'], ['Enumerator', 2, 2, 3, 'REC-2'], ['Enumerator', 3, 3, 3, 'REC-3']]
    assert r[1] == [['Enumerator', 1, None, None, ''], ['Enumerator', 2, None, None, ''], ['Enumerator', 3, None, None, '']]


# ---- added for the compiled programs ----

def test_join_runs_once_after_both_parents():
    g = graph({1: ('start', 'Start'), 2: ('agent', 'A'), 3: ('agent', 'B'), 4: ('agent', 'C'),
               5: ('agent', 'C2'), 6: ('agent', 'D')}, [(1, 2), (2, 3), (2, 4), (4, 5), (3, 6), (5, 6)])
    r = py(plan(g), 'print(_j.dumps(simulate(lambda nid, k: text(nm(nid)))))')
    assert r == ['Start', 'A', 'B', 'C', 'C2', 'D']


def wf10(enum: dict | None = None) -> dict:
    """Plan Task 1's wf10: Start->Model; Model->{Enumerator, Design, Template}; Design->{Client, Enumerator};
    Enumerator item->Process, end->Backend; Process->Enumerator."""
    return graph({1: ('start', 'Start'), 2: ('agent', 'Model'),
                  3: ('code', 'Enumerator', {'exits': ['item', 'end'], **(enum or {})}),
                  4: ('agent', 'Process'), 5: ('agent', 'Design'), 6: ('agent', 'Template'), 7: ('agent', 'Client'),
                  8: ('agent', 'Backend'), 9: ('output', 'Output')},
                 [(1, 2), (2, 3), (2, 5), (2, 6), (5, 7), (5, 3), (3, 4, 1), (3, 8, 2), (4, 3), (8, 9), (7, 9)])


def test_wf10_shape():
    r = py(plan(wf10()), ENUM_ACTS + '''
order = simulate(act)
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "failed": FLOW.failed(), "parents": FLOW.reached_parents("3")}))
''')
    o = r['order']
    loop = [n for n in o if n in ('Enumerator', 'Process', 'Backend')]
    assert loop == ['Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator', 'Backend']
    for once in ('Start', 'Model', 'Design', 'Template', 'Client', 'Output'):
        assert o.count(once) == 1, once
    assert o.index('Enumerator') > o.index('Design'), 'the Enumerator waits for Design'
    last_enum = max(i for i, n in enumerate(o) if n == 'Enumerator')
    assert o.index('Backend') > last_enum
    assert o[-1] == 'Output'
    assert r['parents'] == ['2', '5']
    assert r['failed'] == []


def test_limit_stops_with_the_editor_text():
    g = graph({1: ('start', 'Start'), 2: ('code', 'Enum', {'exits': ['item', 'end'], 'max_loop_runs': 3}),
               3: ('agent', 'Work'), 4: ('agent', 'After'), 5: ('output', 'Output')},
              [(1, 2), (2, 3, 1), (3, 2), (2, 4, 2), (4, 5)])
    r = py(plan(g), '''
errs = []
_begin = FLOW.begin
def spy(nid):
    e = _begin(nid)
    if e is not None:
        errs.append(e)
    return e
FLOW.begin = spy
order = simulate(lambda nid, k: (True, "item", {"text": "again"}) if nm(nid) == "Enum" else text(nm(nid)))
print(_j.dumps({"order": order, "errs": errs, "failed": FLOW.failed(), "skipped": FLOW.skipped(), "guard": FLOW.guard_limit()}))
''')
    msg = limit_text('Enum', 3, 'end')
    assert msg.startswith('Loop stopped: "Enum" ran 3 times, its Max loop runs.')
    assert r['errs'] == [msg]
    assert r['order'] == ['Start', 'Enum', 'Work', 'Enum', 'Work', 'Enum', 'Work', 'Enum!']
    assert r['failed'] == [['2', msg]]
    assert r['skipped'] == ['3', '4', '5'], 'nothing after it runs'
    assert r['guard'] == 100 + 3 * 2


def test_code_self_loop_ends_on_exit_out():
    g = graph({1: ('start', 'Start'), 2: ('code', 'Poll', {'exits': ['again', 'done']}), 3: ('output', 'Output')},
              [(1, 2), (2, 2, 1), (2, 3, 2)])
    p = plan(g)
    assert p['loops'] == [{'head': '2', 'from': '2', 'members': ['2'], 'exit_out': 'done'}]
    r = py(p, '''
order = simulate(lambda nid, k: (True, "again" if k < 3 else "done", {"text": f"poll {k}"}) if nm(nid) == "Poll" else text("out"))
loops = []
f = Flow(PLAN)
f.start(); f.finish("1", ok=True, chosen=None, envelope=None)
f.begin("2"); f.finish("2", ok=True, chosen=["2"], envelope={"text": "p1"})
loops.append(f.loop_value("2"))
print(_j.dumps({"order": order, "failed": FLOW.failed(), "skipped": FLOW.skipped(), "loops": loops,
  "after_out": f.finish("2", ok=True, chosen=["3"], envelope={"text": "p2"}), "again": f.finish("3", ok=True, chosen=None, envelope=None)}))
''')
    assert r['order'] == ['Start', 'Poll', 'Poll', 'Poll', 'Output'], 'it ends when it takes its exit out'
    assert r['failed'] == []
    assert r['skipped'] == []
    assert r['loops'] == [{'text': 'p1'}]
    assert r['after_out'] == ['3'], 'the exit out releases Output and does not rearm Poll'
    assert r['again'] == []


def test_concurrent_finish_releases_join_once():
    g = graph({1: ('start', 'Start'), 2: ('agent', 'A'), 3: ('agent', 'B'), 4: ('agent', 'C'), 5: ('agent', 'D')},
              [(1, 2), (2, 3), (2, 4), (3, 5), (4, 5)])
    r = py(plan(g), '''
import sys
sys.setswitchinterval(1e-6)
bad = []
for i in range(1500):
    f = Flow(PLAN)
    assert f.start() == ["1"]
    assert f.finish("1", ok=True, chosen=None, envelope=None) == ["2"]
    assert f.finish("2", ok=True, chosen=None, envelope=None) == ["3", "4"]
    bar = threading.Barrier(2)
    out = []
    def go(n):
        bar.wait()
        out.append(f.finish(n, ok=True, chosen=None, envelope={"text": n}))
    ts = [threading.Thread(target=go, args=(n,)) for n in ("3", "4")]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    got = [x for r in out for x in r]
    if got != ["5"]:
        bad.append(got)
print(_j.dumps(bad[:5]))
''')
    assert r == [], 'D is returned exactly once'


def test_a_dispatcher_skips_its_unchosen_children_and_an_output_another_branch_feeds_runs():
    g = graph({1: ('start', 'Start'), 2: ('agent', 'Router', {'agent_type': 'dispatcher'}),
               3: ('agent', 'Billing'), 4: ('agent', 'Support'), 5: ('output', 'Output')},
              [(1, 2), (2, 3), (2, 4), (2, 5), (3, 5), (4, 5)])
    p = plan(g)
    assert p['nodes']['2']['dispatch'] == ['3', '4']
    assert p['nodes']['3']['dispatch'] is None
    r = py(p, '''
order = simulate(lambda nid, k: (True, ["4"], {"text": "route"}) if nm(nid) == "Router" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped()}))
''')
    assert r['order'] == ['Start', 'Router', 'Support', 'Output']
    assert r['skipped'] == ['3']


def test_a_playbook_with_exits_routes_like_a_code_node():
    g = graph({1: ('start', 'Start'), 2: ('playbook', 'Book', {'exits': ['done', 'failed']}),
               3: ('agent', 'Next'), 4: ('agent', 'Fix'), 5: ('playbook', 'Plain')},
              [(1, 2), (2, 3, 1), (2, 4, 2), (1, 5)])
    p = plan(g)
    assert p['nodes']['2']['exit_targets'] == {'done': ['3'], 'failed': ['4']}
    assert p['nodes']['5']['exit_targets'] is None
    r = py(p, '''
order = simulate(lambda nid, k: (True, "failed", {"text": "x"}) if nm(nid) == "Book" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped()}))
''')
    assert r['order'] == ['Start', 'Book', 'Plain', 'Fix']
    assert r['skipped'] == ['3']


def test_a_failed_node_stops_its_descendants_only_and_begin_counts_only_heads():
    g = graph({1: ('start', 'Start'), 2: ('agent', 'A'), 3: ('agent', 'B'), 4: ('agent', 'A2'),
               5: ('agent', 'B2'), 6: ('output', 'Output')}, [(1, 2), (1, 3), (2, 4), (3, 5), (4, 6), (5, 6)])
    r = py(plan(g), '''
order = simulate(lambda nid, k: (False, None, None) if nm(nid) == "A" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "failed": FLOW.failed(), "begin": FLOW.begin("5"),
  "env": FLOW.envelope_of("5"), "none": FLOW.envelope_of("2"), "progress": FLOW.progress("5"), "loop": FLOW.loop_value("5"), "guard": FLOW.guard_limit()}))
''')
    assert r['order'] == ['Start', 'A', 'B', 'B2'], 'the other branch runs on; Output is cut off by the failure'
    assert r['skipped'] == ['4', '6']
    assert r['failed'] == [['2', 'failed']]
    assert r['begin'] is None
    assert r['env'] == {'text': 'B2'}
    assert r['none'] is None
    assert r['progress'] is None
    assert r['loop'] is None
    assert r['guard'] == 100


def test_the_flow_plan_of_wf10():
    p = plan(wf10({'max_loop_runs': 7}))
    assert p['start'] == ['1']
    assert p['loops'] == [{'head': '3', 'from': '4', 'members': ['3', '4'], 'exit_out': 'end'}]
    assert p['closing'] == ['4>3']
    n = p['nodes']
    assert [str(k) for k in n] == ['1', '2', '5', '6', '7', '3', '4', '8', '9']
    assert n['3'] == {'kind': 'code', 'name': 'Enumerator', 'parents': ['2', '5', '4'], 'children': ['4', '8'],
                      'exit_targets': {'item': ['4'], 'end': ['8']}, 'dispatch': None, 'max_loop_runs': 7}
    assert list(n['3'].keys()) == ['kind', 'name', 'parents', 'children', 'exit_targets', 'dispatch', 'max_loop_runs']
    assert n['2']['max_loop_runs'] == 200
    assert n['2']['kind'] == 'agent'
    assert n['2']['exit_targets'] is None
    # JSON: nodes and exit_targets stay objects whatever the ids.
    from app.agent_team.services.compiler_php import json_encode
    assert json_encode(p).startswith('{"start":["1"],"nodes":{"1":{')


# ---- fix round 1: the editor's decisions ----

def test_a_closing_node_that_is_not_the_head_rearms_the_loop_as_the_editor_does():
    """The editor rearms whenever the closing node passes, whatever exit it took (WE 19658)."""
    g = graph({1: ('start', 'Start'), 2: ('code', 'Head', {'exits': ['item', 'end']}),
               3: ('code', 'Check', {'exits': ['retry', 'ok']}), 4: ('output', 'Out1'), 5: ('output', 'Out2')},
              [(1, 2), (2, 3, 1), (3, 2, 1), (3, 4, 2), (2, 5, 2)])
    p = plan(g)
    assert p['loops'] == [{'head': '2', 'from': '3', 'members': ['2', '3'], 'exit_out': 'end'}]
    r = py(p, '''
order = simulate(lambda nid, k: (True, "item" if k == 1 else "end", {"text": "h"}) if nm(nid) == "Head"
                 else (True, "ok", {"text": "c"}) if nm(nid) == "Check" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "waiting": FLOW.waiting()}))
''')
    assert r['order'] == ['Start', 'Head', 'Check', 'Head', 'Out2']
    assert r['skipped'] == ['3', '4']
    assert r['waiting'] == []


def test_a_dispatcher_skips_every_unchosen_child_even_off_its_menu():
    """A dispatcher skips every child but the chosen one (WE ~19608, GraphWorkflowRunner): its lone Output too."""
    g = graph({1: ('start', 'Start'), 2: ('agent', 'Router', {'agent_type': 'dispatcher'}),
               3: ('agent', 'Billing'), 4: ('agent', 'Support'), 5: ('output', 'Output')},
              [(1, 2), (2, 3), (2, 4), (2, 5)])
    r = py(plan(g), '''
order = simulate(lambda nid, k: (True, ["4"], {"text": "route"}) if nm(nid) == "Router" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped()}))
''')
    assert r['order'] == ['Start', 'Router', 'Support']
    assert r['skipped'] == ['3', '5']


def test_skips_from_separate_routes_do_not_add_up():
    """Each route skips from an empty set (_wfSkipSet, DispatchRouting::skipSet): parents skipped by two calls do not add up."""
    g = graph({1: ('start', 'Start'), 2: ('code', 'G1', {'exits': ['a', 'b']}), 3: ('code', 'G2', {'exits': ['c', 'd']}),
               4: ('agent', 'P1'), 5: ('agent', 'X'), 6: ('agent', 'P2'), 7: ('agent', 'Y'), 8: ('agent', 'J')},
              [(1, 2), (1, 3), (2, 4, 1), (2, 5, 2), (3, 6, 1), (3, 7, 2), (4, 8), (6, 8)])
    r = py(plan(g), '''
order = simulate(lambda nid, k: (True, "b", None) if nm(nid) == "G1" else (True, "d", None) if nm(nid) == "G2" else text(nm(nid)))
print(_j.dumps({"order": sorted(order), "skipped": FLOW.skipped(), "parents": FLOW.reached_parents("8")}))
''')
    assert r['order'] == ['G1', 'G2', 'J', 'Start', 'X', 'Y'], 'the editor runs J'
    assert r['skipped'] == ['4', '6']
    assert r['parents'] == []


def test_finish_of_a_node_not_running_releases_nothing_and_waiting_lists_what_was_never_released():
    g = graph({1: ('start', 'Start'), 2: ('agent', 'A'), 3: ('agent', 'B')}, [(1, 2), (2, 3)])
    r = py(plan(g), '''
early = FLOW.finish("2", ok=True, chosen=None, envelope=None)
FLOW.start()
first = FLOW.finish("1", ok=True, chosen=None, envelope=None)
twice = FLOW.finish("1", ok=True, chosen=None, envelope=None)
print(_j.dumps({"early": early, "first": first, "twice": twice, "waiting": FLOW.waiting(), "env": FLOW.envelope_of("2")}))
''')
    assert r['early'] == []
    assert r['first'] == ['2']
    assert r['twice'] == []
    assert r['waiting'] == ['3']
    assert r['env'] is None


def test_a_start_with_exits_gets_exit_targets():
    g = graph({1: ('start', 'Start', {'exits': ['go', 'stop']}), 2: ('agent', 'A'), 3: ('agent', 'B'),
               4: ('start', 'Plain'), 5: ('agent', 'C')}, [(1, 2, 1), (1, 3, 2), (4, 5)])
    p = plan(g)
    assert p['nodes']['1']['exit_targets'] == {'go': ['2'], 'stop': ['3']}
    assert p['nodes']['4']['exit_targets'] is None


def test_the_flow_block_defines_only_flow_and_both_langgraph_forms_embed_it():
    snippet = 'FLOW_SRC = ' + json.dumps(CompiledRuntimeEmit.flowBlock()) + '\n' + '''
import ast
names = []
for n in ast.parse(FLOW_SRC).body:
    if isinstance(n, (ast.ClassDef, ast.FunctionDef)):
        names.append(n.name)
    elif isinstance(n, ast.Import):
        names += [a.asname or a.name for a in n.names]
    elif isinstance(n, ast.Assign):
        names += [t.id for t in n.targets if isinstance(t, ast.Name)]
print(_j.dumps({"names": names, "start": FLOW.start(), "guard": FLOW.guard_limit()}))
'''
    r = py({'start': [], 'nodes': {}, 'loops': [], 'closing': []}, snippet)
    assert r['names'] == ['threading', 'Flow'], 'no handoff name is redefined or shadowed'
    assert r['start'] == []
    assert r['guard'] == 100
    from pathlib import Path
    svc = Path(__file__).resolve().parents[2] / 'app' / 'agent_team' / 'services'
    # the single file (generator), common.py and the A2A orchestrator.py (layouts; whose WorkflowGraph uses it too)
    n = sum((svc / f).read_text(encoding='utf-8').count('CompiledRuntimeEmit.flowBlock()')
            for f in ('lang_graph_generator.py', 'lang_graph_layouts.py'))
    assert n == 3
