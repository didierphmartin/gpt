"""Port of backend/tests/Unit/WorkflowGraphAnalyzerLoopsTest.php: the loops/plan cases of
frontend/tests/workflow-loops.test.mjs on the analyzer's {nodes, edges}."""
import pytest

from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer as A


def graph(types: dict, edges: list, names: dict | None = None) -> dict:
    """types: id => type; edges: (from, to, port = 1)."""
    nodes = []
    for id_, t in types.items():
        n = {'id': str(id_), 'node_type': t}
        if names and id_ in names:
            n['config'] = {'name': names[id_]}
        nodes.append(n)
    es = [{'from': str(e[0]), 'to': str(e[1]), 'from_port': 'output_' + str(e[2] if len(e) > 2 else 1)} for e in edges]
    return {'nodes': nodes, 'edges': es}


def wf10() -> dict:
    return graph({1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent', 6: 'output'},
                 [(1, 2), (2, 3), (2, 4), (3, 4, 1), (4, 3), (3, 5, 2), (5, 6)])


def test_closing_edge_is_the_one_back_to_the_code_node():
    loops = A.loops(wf10())
    assert len(loops) == 1
    l = loops[0]
    assert [l['from'], l['to'], l['output']] == ['4', '3', 'output_1']
    assert sorted(l['members']) == ['3', '4']
    assert l['error'] is None


def test_closing_link_ignores_drawing_order():
    g = graph({1: 'start', 2: 'agent', 3: 'code', 4: 'agent', 5: 'agent'},
              [(1, 2), (2, 4), (2, 3), (3, 4, 1), (4, 3), (3, 5, 2)])
    l = A.loops(g)[0]
    assert [l['from'], l['to']] == ['4', '3']


def test_no_cycle_no_loop():
    assert A.loops(graph({1: 'start', 2: 'agent', 3: 'agent'}, [(1, 2), (2, 3)])) == []


def test_cycles_that_cannot_run():
    a = A.loops(graph({1: 'start', 2: 'agent', 3: 'agent'}, [(1, 2), (2, 3), (3, 2)]))
    assert len(a) == 1
    assert a[0]['error'] == A.LOOP_NEEDS
    b = A.loops(graph({1: 'start', 2: 'code', 3: 'agent'}, [(1, 2), (2, 3), (3, 2)]))
    assert b[0]['error'] == A.LOOP_NEEDS


def test_node_no_start_reaches_makes_no_loop():
    assert A.loops(graph({1: 'start', 2: 'agent', 3: 'code', 4: 'agent'}, [(1, 2), (3, 4), (4, 3)])) == []


def test_analyze_graph_reports_closing_heads_and_keeps_topological_order():
    r = A.analyzeGraph(wf10())
    assert r['closing'] == {'4>3': True}
    assert [str(k) for k in r['loopHeads']] == ['3']
    assert r['loopHeads']['3']['from'] == '4'
    assert len(r['loops']) == 1
    assert len(r['order']) == 6
    assert r['order'].index('2') < r['order'].index('3')


def test_two_agent_cycle_throws_naming_members():
    g = graph({1: 'start', 2: 'agent', 3: 'agent'}, [(1, 2), (2, 3), (3, 2)], {2: 'Writer'})
    with pytest.raises(RuntimeError) as e:
        A.analyzeGraph(g)
    msg = str(e.value)
    assert msg.startswith('a loop needs a code node with an exit out of it: ')
    assert 'Writer' in msg
    assert 'node 3' in msg


def test_max_loop_runs():
    assert A.maxLoopRuns({}) == 200
    assert A.maxLoopRuns({'config': {'max_loop_runs': 0}}) == 200
    assert A.maxLoopRuns({'config': {'max_loop_runs': 'x'}}) == 200
    assert A.maxLoopRuns({'config': {'max_loop_runs': '7.9'}}) == 7
    assert A.maxLoopRuns({'config': {'max_loop_runs': 3}}) == 3


def test_real_wf10_shape():
    g = graph({1483: 'start', 1484: 'agent', 1485: 'agent', 1486: 'agent', 1487: 'agent', 1488: 'output',
               1489: 'code', 1490: 'agent', 1491: 'agent-template', 1492: 'output'},
              [(1483, 1484), (1484, 1489), (1484, 1485), (1484, 1491), (1485, 1487), (1485, 1489), (1486, 1488),
               (1487, 1488), (1489, 1490, 1), (1489, 1486, 2), (1490, 1489), (1491, 1492)])
    loops = A.loops(g)
    assert len(loops) == 1
    assert [loops[0]['from'], loops[0]['to']] == ['1490', '1489']
    assert sorted(loops[0]['members']) == ['1489', '1490']
    assert loops[0]['error'] is None

    r = A.analyzeGraph(g)
    assert len(r['order']) == 10
    assert r['order'].index('1489') > r['order'].index('1485')
    flat = {id_: i for i, ids in enumerate(r['layers']) for id_ in ids}
    assert flat['1490'] > flat['1489']
