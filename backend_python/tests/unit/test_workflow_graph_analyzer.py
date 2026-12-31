"""Port of backend/tests/Unit/WorkflowGraphAnalyzerTest.php (Phase 6, Task 1)."""
from __future__ import annotations

import pytest

from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer


def _diamond() -> dict:
    """A diamond: start(1) -> a(2), start(1) -> b(3), a(2) -> out(4), b(3) -> out(4)."""
    return {
        'nodes': [
            {'id': '1', 'type': 'start', 'config': {'type': 'start', 'prompt': 'GO'}},
            {'id': '2', 'type': 'agent', 'config': {
                'type': 'agent', 'agent_name': 'A', 'systemPrompt': 'You are A',
                'provider': 'claude', 'model': 'claude-sonnet-4-6', 'selectedTools': [],
            }},
            {'id': '3', 'type': 'agent', 'config': {
                'type': 'agent', 'agent_name': 'B', 'systemPrompt': 'You are B',
                'provider': 'gemini', 'model': 'gemini-2.5-pro', 'selectedTools': [],
            }},
            {'id': '4', 'type': 'output', 'config': {'type': 'output'}},
        ],
        'edges': [
            {'from': '1', 'to': '2'}, {'from': '1', 'to': '3'},
            {'from': '2', 'to': '4'}, {'from': '3', 'to': '4'},
        ],
    }


def test_layers_group_independent_nodes():
    """PHP testLayersGroupIndependentNodes (lines 27-35)."""
    a = WorkflowGraphAnalyzer.analyzeGraph(_diamond())
    # level 0: [1]; level 1: [2,3] (independent, same depth); level 2: [4]
    assert a['layers'][0] == ['1']
    assert sorted(a['layers'][1]) == ['2', '3']
    assert a['layers'][2] == ['4']


def test_parents_and_children():
    """PHP testParentsAndChildren (lines 37-44)."""
    a = WorkflowGraphAnalyzer.analyzeGraph(_diamond())
    assert sorted(a['parents']['4']) == ['2', '3']
    assert sorted(a['children']['1']) == ['2', '3']


def test_start_node_and_order_guarantees():
    """PHP testStartNodeAndOrderGuarantees (lines 46-52)."""
    a = WorkflowGraphAnalyzer.analyzeGraph(_diamond())
    assert a['startNodeId'] == '1'
    assert '1' in a['order']
    assert all(isinstance(x, str) for x in a['order'])


def test_cycle_throws_runtime_exception():
    """PHP testCycleThrowsRuntimeException (lines 54-67)."""
    with pytest.raises(RuntimeError):
        WorkflowGraphAnalyzer.analyzeGraph({
            'nodes': [
                {'id': '1', 'type': 'agent'},
                {'id': '2', 'type': 'agent'},
            ],
            'edges': [
                {'from': '1', 'to': '2'},
                {'from': '2', 'to': '1'},
            ],
        })


def test_agent_surfaces_bound_skill_dir():
    """PHP testAgentSurfacesBoundSkillDir (lines 69-86). analyzeGraph is
    structural; skills come from the config-aware path. Assert the helper
    directly."""
    graph = {
        'nodes': [
            {'id': '1', 'type': 'start', 'config': {'type': 'start', 'prompt': 'GO'}},
            {'id': '2', 'type': 'agent', 'config': {
                'type': 'agent', 'agent_name': 'A', 'systemPrompt': 'do it',
                'provider': 'claude', 'model': 'm', 'selectedTools': [],
                'bound_skill': {'id': None, 'source': 'local', 'dir_name': 'GEO/geo-report', 'name': 'R'},
            }},
        ],
        'edges': [{'from': '1', 'to': '2'}],
    }
    WorkflowGraphAnalyzer.analyzeGraph(graph)
    skills = WorkflowGraphAnalyzer.skillsFromConfig(graph['nodes'][1]['config'])
    assert skills == [{'dir': 'GEO/geo-report', 'order': 1}]


def test_legacy_inline_skill_content_becomes_inline_entry():
    """PHP testLegacyInlineSkillContentBecomesInlineEntry (lines 88-92)."""
    cfg = {'type': 'agent', 'skill_content': 'legacy instructions'}
    assert WorkflowGraphAnalyzer.skillsFromConfig(cfg) == [{'inline': 'legacy instructions'}]


def test_no_skill_yields_empty_list():
    """PHP testNoSkillYieldsEmptyList (lines 94-97)."""
    assert WorkflowGraphAnalyzer.skillsFromConfig({'type': 'agent'}) == []


def test_reachable_graph_drops_nodes_start_does_not_reach():
    """PHP testReachableGraphDropsNodesStartDoesNotReach: a node left unconnected on the canvas is not part of the workflow."""
    graph = {'nodes': [
        {'id': 1, 'node_type': 'start'}, {'id': 2, 'node_type': 'agent'},
        {'id': 3, 'node_type': 'output'}, {'id': 9, 'node_type': 'agent'},   # 9: kept on the canvas
    ], 'edges': [
        {'from_node_id': 1, 'to_node_id': 2}, {'from_node_id': 2, 'to_node_id': 3},
        {'from_node_id': 9, 'to_node_id': 3},   # a stray arrow into the flow
    ], 'workflow_id': 64}

    out = WorkflowGraphAnalyzer.reachableGraph(graph)

    assert [n['id'] for n in out['nodes']] == [1, 2, 3]
    assert len(out['edges']) == 2, 'the stray arrow goes with its node'
    assert out['workflow_id'] == 64
    # The trimmed graph analyses without the "disconnected node" error.
    assert WorkflowGraphAnalyzer.analyzeGraph(out)['order'] == ['1', '2', '3']


def test_reachable_graph_without_a_start_is_unchanged():
    graph = {'nodes': [{'id': 1, 'node_type': 'agent'}], 'edges': []}
    assert WorkflowGraphAnalyzer.reachableGraph(graph) == graph


# ---------------------------------------------------------------- PHP WorkflowGraphAnalyzerSkillsTest

def test_numbered_steps_run_in_order_and_checked_ones_are_apart():
    c = {'skills': [{'dir_name': 'b', 'order': 2}, {'dir_name': 'p', 'order': None}, {'dir_name': 'a', 'order': 1}]}
    assert WorkflowGraphAnalyzer.skillsFromConfig(c) == [{'dir': 'a', 'order': 1}, {'dir': 'b', 'order': 2}]
    assert WorkflowGraphAnalyzer.checkedSkillsFromConfig(c) == [{'dir': 'p'}]


def test_bound_skill_reads_as_step_one():
    c = {'bound_skill': {'dir_name': 'docx'}}
    assert WorkflowGraphAnalyzer.skillsFromConfig(c) == [{'dir': 'docx', 'order': 1}]
    assert WorkflowGraphAnalyzer.checkedSkillsFromConfig(c) == []


def test_skills_win_over_bound_skill_even_when_only_checked():
    c = {'bound_skill': {'dir_name': 'old'}, 'skills': [{'dir_name': 'p', 'order': None}], 'skill_content': 'x'}
    assert WorkflowGraphAnalyzer.skillsFromConfig(c) == []
    assert WorkflowGraphAnalyzer.checkedSkillsFromConfig(c) == [{'dir': 'p'}]


def test_inline_legacy_only_when_no_structured_skills():
    assert WorkflowGraphAnalyzer.skillsFromConfig({'skill_content': 'x'}) == [{'inline': 'x'}]
    assert WorkflowGraphAnalyzer.checkedSkillsFromConfig({'skill_content': 'x'}) == []


def test_normalising_drops_bad_entries_and_duplicates():
    c = {'skills': [{'dir_name': 'a', 'order': '3'}, {'dir_name': 'a', 'order': 1}, {'name': 'x'}, 'junk', {'dir_name': 'z', 'order': 0}]}
    assert WorkflowGraphAnalyzer.skillsFromConfig(c) == [{'dir': 'a', 'order': 3}]
    assert WorkflowGraphAnalyzer.checkedSkillsFromConfig(c) == [{'dir': 'z'}]


def test_analyzed_agents_keep_the_compilers_shape_without_order():
    assert WorkflowGraphAnalyzer.compilerSkills({'bound_skill': {'dir_name': 'docx'}}) == [{'dir': 'docx'}]


def test_a_dispatchers_menu_offers_no_playbook():
    """PHP testADispatchersMenuOffersNoPlaybook."""
    a = WorkflowGraphAnalyzer.analyzeGraph({
        'nodes': [
            {'id': '1', 'type': 'start', 'config': {'type': 'start'}},
            {'id': '2', 'type': 'agent', 'config': {'type': 'agent', 'agent_type': 'dispatcher', 'agent_name': 'D'}},
            {'id': '3', 'type': 'agent', 'config': {'type': 'agent', 'agent_name': 'A'}},
            {'id': '4', 'type': 'playbook', 'config': {'type': 'playbook', 'name': 'P'}},
            {'id': '5', 'type': 'code', 'config': {'type': 'code', 'name': 'C'}},
        ],
        'edges': [{'from': '1', 'to': '2'}, {'from': '2', 'to': '3'}, {'from': '2', 'to': '4'}, {'from': '2', 'to': '5'}],
    })
    m = WorkflowGraphAnalyzer.dispatchMenus(a)
    assert [t['name'] for t in m['menus']['2']] == ['A', 'C']
    assert list(m['routedBy']) == ['3', '5']
    docs = {d['id']: d for d in WorkflowGraphAnalyzer.docNodesFromAnalyzed(a)}
    assert len(docs['2']['dispatch']) == 2
