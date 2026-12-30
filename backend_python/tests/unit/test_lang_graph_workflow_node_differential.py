"""Differential test: a workflow with Workflow nodes compiles to PHP's bytes in LangGraph.

The expanded graph (WorkflowNodeGraph) of an A that uses B twice -- B with a dispatcher, a nested C, a code
node and Start documents -- is written as a compiler fixture and compiled by both, as
test_lang_graph_compiler_differential.py compiles the committed ones. Skipped without a PHP binary.
"""
from __future__ import annotations

import json
import re

import pytest

from app.agent_team.services.workflow_node_graph import WorkflowNodeGraph
from tests.unit import compiler_fixtures as cf
from tests.unit.test_lang_graph_compiler_differential import _first_difference

pytestmark = pytest.mark.skipif(cf.php_binary() is None, reason='no PHP binary')


def _files(result: dict) -> dict:
    """cf.file_map, without the README's "What this workflow does" section: only PHP writes it so far
    (compiled README docs are PHP-only in the port, a gap older than Workflow nodes)."""
    return {path: re.sub(r'(## What this workflow does\n.*?)?## This folder\n\n', '', text, flags=re.S)
            if path.endswith('README.md') else text for path, text in cf.file_map(result).items()}


def _graph(nodes: list, edges: list, wf: int) -> dict:
    rows = [{'id': i, 'workflow_id': wf, 'node_type': t, 'agent_id': None, 'config': {'type': t, 'name': n, **extra},
             'pos_x': 0, 'pos_y': 0, 'drawflow_node_id': str(i)} for i, t, n, extra in nodes]
    links = [{'id': 100 + i, 'workflow_id': wf, 'from_node_id': a, 'to_node_id': b, 'from_port': 'output_1',
              'to_port': 'input_1', 'condition_expr': None} for i, (a, b) in enumerate(edges)]
    return {'nodes': rows, 'edges': links}


def _agent(i: int, name: str, **extra) -> tuple:
    return (i, 'agent', name, {'agent_name': name, 'instructions': f'You are {name}. [user_prompt]',
                               'agent_provider': 'openai', 'model': 'gpt-test', 'tools': [], **extra})


def _fixture(orchestration: str, code: bool) -> dict:
    c = _graph([(1, 'start', 'Start', {}), _agent(2, 'Writer'), (3, 'output', 'Out', {})], [(1, 2), (2, 3)], 30)
    nodes = [(1, 'start', 'Start', {'documents': [{'name': 'guide.md', 'path': '/tmp/guide "ü".md', 'note': None}]}),
             _agent(2, 'Triage', agent_type='dispatcher', settings={'routing_mode': 'llm'}), _agent(3, 'Writer'),
             (4, 'workflow', 'V', {'workflow_id': 30}), (5, 'output', 'Out', {})]
    edges = [(1, 2), (2, 3), (2, 4), (3, 5), (4, 5)]
    if code:
        nodes.append((6, 'code', 'Calc', {'code': "def run(input, call_tool):\n    return {'route': 'next', 'output': input}\n",
                                          'exits': ['next'], 'tools': []}))
        edges = [(1, 2), (2, 3), (2, 4), (3, 6), (6, 5), (4, 5)]
    b = _graph(nodes, edges, 20)
    a = _graph([(1, 'start', 'Start', {}), _agent(2, 'Writer'), (3, 'workflow', 'Use B', {'workflow_id': 20}),
                (4, 'workflow', 'Again', {'workflow_id': 20}), (5, 'output', 'Out', {})], [(1, 2), (2, 3), (3, 4), (4, 5)], 1)
    workflows = {20: {'id': 20, 'name': 'B', 'user_id': 3, 'orchestration': 'workflow', 'graph': b},
                 30: {'id': 30, 'name': 'C', 'user_id': 3, 'orchestration': 'workflow', 'graph': c}}
    graph = WorkflowNodeGraph.expand(a, {'id': 1, 'name': 'A', 'user_id': 3}, workflows.get)
    return {'workflow': {'id': 1, 'name': 'A', 'user_id': '3', 'orchestration': orchestration}, 'graph': graph}


@pytest.mark.parametrize('orchestration,code', [('workflow', False), ('workflow', True), ('swarm', False)],
                         ids=['agents', 'code node', 'swarm refusal'])
def test_workflow_nodes_compile_to_php_bytes(tmp_path, monkeypatch, orchestration, code):
    monkeypatch.setenv('PHP_TIMEZONE', 'UTC')
    path = tmp_path / 'nested.json'
    path.write_text(json.dumps(_fixture(orchestration, code)), encoding='utf-8')
    php = cf.compile_php([path])['nested']
    py = cf.compile_python(cf.load(path))
    assert list(php) == list(py)
    problems = [f'[{mode}] {diff}' for mode in php
                if (diff := _first_difference(_files(php[mode]), _files(py[mode])))]
    assert not problems, '\n\n'.join(problems)
    for mode in php:
        files = cf.file_map(php[mode])
        if orchestration == 'swarm':
            assert 'a Workflow node is not supported by the swarm packaging' in files['<error>']
        elif not (code and mode == 'a2a'):
            assert '<error>' not in files, files.get('<error>')
            assert any('NestedWorkflowGraph(steps=WORKFLOW_STEPS, ' in (text or '') for text in files.values())
