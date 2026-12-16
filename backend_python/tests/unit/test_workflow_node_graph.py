"""Twin of backend/tests/Unit/WorkflowNodeGraphTest.php: a Workflow node is replaced by entry -> its workflow's nodes
-> exit (spec 2026-12-12-workflow-node-design)."""
from __future__ import annotations

import json

import pytest

from app.agent_team.services.start_option_graph import StartOptionGraph
from app.agent_team.services.workflow_node_error import WorkflowNodeError
from app.agent_team.services.workflow_node_graph import WorkflowNodeGraph
from tests.unit.workflow_node_fixtures import g, loader, simpleB, wf

HOST = {'id': 1, 'name': 'A', 'user_id': 7}


def by_name(graph, name, type_=None):
    hits = [n for n in graph['nodes'] if n['config'].get('name') == name and (type_ is None or n['node_type'] == type_)]
    assert hits, f'no node named {name}'
    return hits


def role(graph, r):
    return [n for n in graph['nodes'] if n['node_type'] == 'passthrough' and n['config']['role'] == r]


def has_edge(graph, f, t):
    return any(str(e['from_node_id']) == f and str(e['to_node_id']) == t for e in graph['edges'])


def a_using(b_id=20):
    return g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': b_id}), (4, 'output', 'Out')], [(1, 2), (2, 4)])


def test_workflow_node_is_replaced_by_entry_copied_nodes_and_exit():
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20, 'description': 'uses B'}),
           (3, 'agent', 'a3'), (4, 'output', 'Out')], [(1, 2), (2, 3), (3, 4)])
    out = WorkflowNodeGraph.expand(a, HOST, loader([simpleB()]))

    assert [n for n in out['nodes'] if n['node_type'] == 'workflow'] == []
    assert len([n for n in out['nodes'] if n['node_type'] in ('start', 'output')]) == 2
    entry, = role(out, 'entry')
    exit_, = role(out, 'exit')
    b1, = by_name(out, 'b1')
    e, x, b = str(entry['id']), str(exit_['id']), str(b1['id'])
    assert has_edge(out, '1', e)
    assert has_edge(out, e, b)
    assert has_edge(out, b, x)
    assert has_edge(out, x, '3')
    assert entry['config']['name'] == 'W'
    assert entry['config']['description'] == 'uses B'
    assert entry['config']['workflow_name'] == 'B'
    assert b1['config']['prompt_from'] == int(e)
    assert b1['config']['host_id'] == 2
    assert b1['config']['path'] == ['W']
    assert b1['config']['workflow_name'] == 'B'
    assert b1['workflow_id'] == 1
    assert exit_['config']['entry_id'] == int(e)


def test_ids_are_deterministic_and_in_the_expanded_range():
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W', {'workflow_id': 20}), (4, 'output', 'Out')], [(1, 2), (2, 4)])
    one = WorkflowNodeGraph.expand(a, HOST, loader([simpleB()]))
    two = WorkflowNodeGraph.expand(a, HOST, loader([simpleB()]))
    assert one == two
    for n in one['nodes']:
        if str(n['id']) in ('1', '4'):
            continue
        assert WorkflowNodeGraph.isExpanded(n['id'])
        assert StartOptionGraph.ID_OFFSET > int(n['id']) >= WorkflowNodeGraph.ID_BASE
    assert WorkflowNodeGraph.isExpanded(4) is False
    assert WorkflowNodeGraph.isExpanded(StartOptionGraph.ID_OFFSET + 3) is False
    assert WorkflowNodeGraph.ID_BASE == 500_000_000 and WorkflowNodeGraph.MAX_DEPTH == 8


def test_the_same_workflow_used_twice_gets_distinct_copies():
    a = g([(1, 'start', 'Start'), (2, 'workflow', 'W1', {'workflow_id': 20}), (3, 'workflow', 'W2', {'workflow_id': 20}),
           (4, 'output', 'Out')], [(1, 2), (2, 3), (3, 4)])
    out = WorkflowNodeGraph.expand(a, HOST, loader([simpleB()]))
    entries = role(out, 'entry')
    assert len(entries) == 2
    b1s = by_name(out, 'b1')
    assert len(b1s) == 2
    assert b1s[0]['id'] != b1s[1]['id']
    assert sorted(int(e['id']) for e in entries) == sorted(b['config']['prompt_from'] for b in b1s)
    w2e = next(n for n in by_name(out, 'W2', 'passthrough') if n['config']['role'] == 'entry')
    w1exit = next(n for n in role(out, 'exit') if n['config']['name'] == 'W1')
    assert has_edge(out, str(w1exit['id']), str(w2e['id']))


def test_nested_workflow_keeps_outermost_host_and_grows_the_path():
    b = wf(20, 'B', g([(1, 'start', 'Start'), (2, 'workflow', 'V', {'workflow_id': 30}), (3, 'output', 'Out')], [(1, 2), (2, 3)], 20))
    c = wf(30, 'C', g([(1, 'start', 'Start'), (2, 'agent', 'c1'), (3, 'output', 'Out')], [(1, 2), (2, 3)], 30))
    out = WorkflowNodeGraph.expand(a_using(), HOST, loader([b, c]))
    c1, = by_name(out, 'c1')
    assert c1['config']['host_id'] == 2
    assert c1['config']['path'] == ['W', 'V']
    assert c1['config']['workflow_name'] == 'C'
    v_entry = next(n for n in role(out, 'entry') if n['config']['name'] == 'V')
    assert c1['config']['prompt_from'] == int(v_entry['id'])
    assert v_entry['config']['host_id'] == 2
    assert [n for n in out['nodes'] if n['node_type'] == 'workflow'] == []


def test_an_unreached_workflow_node_is_left_alone_and_not_loaded():
    a = g([(1, 'start', 'Start'), (3, 'agent', 'a3'), (4, 'output', 'Out'), (2, 'workflow', 'W', {'workflow_id': 20})], [(1, 3), (3, 4)])

    def boom(_id):
        raise AssertionError('B must not be loaded')
    assert WorkflowNodeGraph.expand(a, HOST, boom) == a


def test_expand_leaves_its_input_graph_and_the_loaded_rows_untouched():
    a = a_using()
    b = simpleB()
    before = json.dumps([a, b])
    WorkflowNodeGraph.expand(a, HOST, loader([b]))
    assert json.dumps([a, b]) == before


def test_entry_carries_b_start_documents():
    docs = [{'doc_id': 'd1', 'name': 'guide.md'}]
    b = wf(20, 'B', g([(1, 'start', 'Start', {'documents': docs}), (2, 'agent', 'b1'), (3, 'output', 'Out')], [(1, 2), (2, 3)], 20))
    out = WorkflowNodeGraph.expand(a_using(), HOST, loader([b]))
    assert role(out, 'entry')[0]['config']['documents'] == docs


def refused(wfs, message, a=None):
    with pytest.raises(WorkflowNodeError) as e:
        WorkflowNodeGraph.expand(a or a_using(), HOST, loader(wfs))
    assert message in str(e.value)
    assert isinstance(e.value, RuntimeError)


def test_missing_workflow():
    refused([], 'Workflow node "W": the workflow it uses (id 20) no longer exists.')


def test_no_output():
    refused([wf(20, 'B', g([(1, 'start', 'Start'), (2, 'agent', 'b1')], [(1, 2)], 20))],
            'Workflow node "W": workflow "B" must have exactly one Output node (it has 0).')


def test_two_outputs():
    refused([wf(20, 'B', g([(1, 'start', 'Start'), (2, 'agent', 'b1'), (3, 'output', 'O1'), (4, 'output', 'O2')],
                           [(1, 2), (2, 3), (2, 4)], 20))],
            'Workflow node "W": workflow "B" must have exactly one Output node (it has 2).')


def test_other_owner():
    b = simpleB()
    b['user_id'] = 99
    refused([b], 'Workflow node "W": workflow "B" belongs to another owner than "A".')


def test_swarm():
    b = simpleB()
    b['orchestration'] = 'swarm'
    refused([b], 'Workflow node "W": workflow "B" is a swarm workflow and cannot be used as a step.')


def test_realtime():
    refused([wf(20, 'B', g([(1, 'start', 'Start', {'runtime_mode': 'realtime'}), (2, 'agent', 'b1'), (3, 'output', 'Out')],
                           [(1, 2), (2, 3)], 20))],
            'Workflow node "W": workflow "B" is a realtime (voice) workflow and cannot be used as a step.')


def test_ingestion():
    refused([wf(20, 'B', g([(1, 'start', 'Start'), (2, 'loader', 'L'), (3, 'output', 'Out')], [(1, 2), (2, 3)], 20))],
            'Workflow node "W": workflow "B" is an ingestion workflow and cannot be used as a step.')


def test_start_option():
    refused([wf(20, 'B', g([(1, 'start', 'Start', {'start_option': 5}), (2, 'agent', 'b1'), (3, 'output', 'Out')],
                           [(1, 2), (2, 3)], 20))],
            'Workflow node "W": workflow "B" starts on a Start option and cannot be used as a step.')


def test_cycle_names_the_chain():
    b = wf(20, 'B', g([(1, 'start', 'Start'), (2, 'workflow', 'Back', {'workflow_id': 1}), (3, 'output', 'Out')], [(1, 2), (2, 3)], 20))
    refused([wf(1, 'A', a_using()), b],
            'Workflow node "Back": workflow "A" leads back to a workflow already running (A → B → A).')


def chain_of(n):
    """Workflows 20..(20+n-1), each using the next; the last is a plain B."""
    wfs = []
    for i in range(n):
        id_ = 20 + i
        if i == n - 1:
            wfs.append(simpleB(id_, f'B{i}'))
        else:
            wfs.append(wf(id_, f'B{i}', g([(1, 'start', 'Start'), (2, 'workflow', f'W{i}', {'workflow_id': id_ + 1}), (3, 'output', 'Out')],
                                          [(1, 2), (2, 3)], id_)))
    return wfs


def test_eight_deep_is_allowed():
    out = WorkflowNodeGraph.expand(a_using(), HOST, loader(chain_of(8)))
    assert by_name(out, 'b1')


def test_nine_deep_is_refused():
    refused(chain_of(9), 'workflows are nested more than 8 deep (A → B0 → B1 → B2 → B3 → B4 → B5 → B6 → B7 → B8)')
