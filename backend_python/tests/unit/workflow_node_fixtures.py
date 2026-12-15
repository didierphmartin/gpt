"""Graph builders shared by the Workflow node tests (twins of WorkflowNodeGraphTest's static helpers)."""
from __future__ import annotations


def g(nodes: list, edges: list, wf: int = 1) -> dict:
    """Rows as getGraph() reads them. nodes: (id, type, name, extra config); edges: (from, to)."""
    rows = []
    for n in nodes:
        id_, type_, name = n[0], n[1], n[2]
        rows.append({'id': id_, 'workflow_id': wf, 'node_type': type_, 'agent_id': None,
                     'config': {'type': type_, 'name': name, **(n[3] if len(n) > 3 else {})},
                     'pos_x': 0, 'pos_y': 0, 'drawflow_node_id': str(id_)})
    es = [{'id': 100 + i, 'workflow_id': wf, 'from_node_id': f, 'to_node_id': t, 'from_port': 'output_1',
           'to_port': 'input_1', 'condition_expr': None} for i, (f, t) in enumerate(edges)]
    return {'nodes': rows, 'edges': es}


def wf(id_: int, name: str, graph: dict, owner: int = 7, orch: str = 'workflow') -> dict:
    return {'id': id_, 'name': name, 'user_id': owner, 'orchestration': orch, 'graph': graph}


def simpleB(id_: int = 20, name: str = 'B') -> dict:
    """B(20): Start(1) -> b1(2) -> Out(3)"""
    return wf(id_, name, g([(1, 'start', 'Start'), (2, 'agent', 'b1'), (3, 'output', 'Out')], [(1, 2), (2, 3)], id_))


def loader(wfs: list):
    by = {w['id']: w for w in wfs}
    return lambda id_: by.get(id_)
