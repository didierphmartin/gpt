"""Port of backend/src/AgentTeam/Services/WorkflowNodeGraph.php.

A Workflow node (node_type 'workflow', config.workflow_id = B) IS workflow B used as one step (spec
2026-12-12-workflow-node-design). Runners and compilers know no such node, so the graph they read
(WorkflowGraphRepository.getGraph) has it replaced by: entry -> a copy of B's nodes -> exit. The entry takes B's
Start's place and the node's incoming links; the exit takes B's Output's place and the node's outgoing links. Both
are 'passthrough' nodes. The editor never sees the expansion.
"""
from __future__ import annotations

import copy
from collections.abc import Callable

from app.agent_team.services.start_option_graph import StartOptionGraph
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.agent_team.services.workflow_node_error import WorkflowNodeError
from app.support.phpcompat import php_intval, php_strval


def _cfg(n: dict) -> dict:
    c = n.get('config')
    return c if isinstance(c, dict) else {}


class WorkflowNodeGraph:
    # Expanded ids start here, below StartOptionGraph.ID_OFFSET, so every "< ID_OFFSET" check sees a real node.
    ID_BASE = 500_000_000
    MAX_DEPTH = 8

    @staticmethod
    def isExpanded(id) -> bool:
        n = php_intval(id)
        return WorkflowNodeGraph.ID_BASE <= n < StartOptionGraph.ID_OFFSET

    @classmethod
    def expand(cls, graph: dict, host: dict, load: Callable[[int], dict | None]) -> dict:
        """graph: {nodes, edges} rows as getGraph() reads them (after StartOptionGraph.expand).
        host: workflow A, {'id': int, 'name': str, 'user_id': int}.
        load(id): {'id', 'name', 'user_id', 'orchestration', 'graph': {nodes, edges}} (B's unexpanded rows) or None.
        Only Workflow nodes reached from Start are expanded; without one, graph is returned as it is.
        The input graph and the loaded rows are never modified."""
        if not cls._reachedWorkflowNodes(graph):
            return graph
        nxt = [cls.ID_BASE]
        ctx = {'host': host, 'load': load,
               'chain': [{'id': php_intval(host['id']), 'name': php_strval(host['name'])}],
               'path': [], 'host_id': None}
        return cls._splice(graph, ctx, nxt)

    @staticmethod
    def _reachedWorkflowNodes(graph: dict) -> list:
        """The Workflow nodes Start reaches, in id order."""
        reached = WorkflowGraphAnalyzer.reachableGraph(graph).get('nodes') or []
        ws = [n for n in reached if (n.get('node_type') if n.get('node_type') is not None else '') == 'workflow']
        return sorted(ws, key=lambda n: php_intval(n['id']))

    @classmethod
    def _splice(cls, graph: dict, ctx: dict, nxt: list) -> dict:
        """Replaces every reached Workflow node of graph by its workflow, depth first."""
        for w in cls._reachedWorkflowNodes(graph):
            graph = cls._replace(graph, w, ctx, nxt)
        return graph

    @classmethod
    def _replace(cls, graph: dict, w: dict, ctx: dict, nxt: list) -> dict:
        cfg = _cfg(w)
        wName = php_strval(cfg['name'] if cfg.get('name') is not None else 'Workflow')
        b = cls._loadChecked(w, wName, ctx)
        bGraph = WorkflowGraphAnalyzer.reachableGraph(b['graph'])
        start = cls._onlyOfType(bGraph, 'start')
        output = cls._onlyOfType(bGraph, 'output')

        hostId = ctx['host_id'] if ctx['host_id'] is not None else php_intval(w['id'])
        path = ctx['path'] + [wName]
        hostWf = php_intval(ctx['host']['id'])
        entryId = nxt[0]
        nxt[0] += 1

        # B's own Workflow nodes first (depth first): their nodes get ids before B's nodes do.
        inner = cls._splice(bGraph, {**ctx, 'chain': ctx['chain'] + [{'id': php_intval(b['id']), 'name': php_strval(b['name'])}],
                                     'path': path, 'host_id': hostId}, nxt)

        mapping = {php_strval(start['id']): entryId}
        own = [n for n in inner['nodes'] if not cls.isExpanded(n['id'])]
        own.sort(key=lambda n: php_intval(n['id']))
        nodes = []
        for n in own:
            if php_strval(n['id']) == php_strval(start['id']) or php_strval(n['id']) == php_strval(output['id']):
                continue
            n = dict(n)
            nid = nxt[0]
            nxt[0] += 1
            mapping[php_strval(n['id'])] = nid
            n['id'] = nid
            n['workflow_id'] = hostWf
            n['drawflow_node_id'] = None
            n['config'] = {**copy.deepcopy(_cfg(n)), 'host_id': hostId, 'path': list(path),
                           'workflow_name': php_strval(b['name']), 'prompt_from': entryId}
            nodes.append(n)
        exitId = nxt[0]
        nxt[0] += 1
        mapping[php_strval(output['id'])] = exitId
        for n in inner['nodes']:
            if not cls.isExpanded(n['id']):
                continue   # already renamed by the inner splice
            n = dict(n)
            n['config'] = copy.deepcopy(_cfg(n))
            # An inner entry or exit has no prompt of its own: it falls back to what this workflow's entry received.
            if n['config'].get('prompt_from') is None:
                n['config']['prompt_from'] = entryId
            nodes.append(n)

        def passthrough(id_: int, role: str, extra: dict) -> dict:
            return {'id': id_, 'workflow_id': hostWf, 'node_type': 'passthrough', 'agent_id': None,
                    'config': {'type': 'passthrough', 'role': role, 'name': wName, 'workflow_name': php_strval(b['name']),
                               'host_id': hostId, 'path': list(path), **extra},
                    'pos_x': php_intval(w.get('pos_x') if w.get('pos_x') is not None else 0),
                    'pos_y': php_intval(w.get('pos_y') if w.get('pos_y') is not None else 0), 'drawflow_node_id': None}

        docs = _cfg(start).get('documents')
        entry = passthrough(entryId, 'entry', {'description': php_strval(cfg.get('description') if cfg.get('description') is not None else ''),
                                               'documents': copy.deepcopy(docs) if isinstance(docs, (list, dict)) else []})
        exit_ = passthrough(exitId, 'exit', {'entry_id': entryId})

        bEdges = sorted(inner['edges'], key=lambda e: php_intval(e['id']))
        edges = []
        for e in bEdges:
            e = dict(e)
            e['id'] = nxt[0]
            nxt[0] += 1
            e['workflow_id'] = hostWf
            e['from_node_id'] = mapping.get(php_strval(e['from_node_id']), e['from_node_id'])
            e['to_node_id'] = mapping.get(php_strval(e['to_node_id']), e['to_node_id'])
            edges.append(e)

        wid = php_strval(w['id'])
        outNodes = []
        for n in graph['nodes']:
            if php_strval(n['id']) == wid:
                outNodes.append(entry)
                outNodes.extend(nodes)
                outNodes.append(exit_)
            else:
                outNodes.append(n)
        outEdges = []
        for e in graph['edges']:
            e = dict(e)
            if php_strval(e['to_node_id']) == wid:
                e['to_node_id'] = entryId
            if php_strval(e['from_node_id']) == wid:
                e['from_node_id'] = exitId
            outEdges.append(e)
        return {'nodes': outNodes, 'edges': outEdges + edges}

    @classmethod
    def _loadChecked(cls, w: dict, wName: str, ctx: dict) -> dict:
        """B's row, checked: it may be used as a step here."""
        bId = php_intval(_cfg(w).get('workflow_id') if _cfg(w).get('workflow_id') is not None else 0)
        say = f'Workflow node "{wName}": '
        b = ctx['load'](bId) if bId > 0 else None
        if b is None:
            raise WorkflowNodeError(f'{say}the workflow it uses (id {bId}) no longer exists.')
        bName = php_strval(b['name'])
        names = [c['name'] for c in ctx['chain']]
        if php_intval(b['id']) in [c['id'] for c in ctx['chain']]:
            back = ' → '.join(names + [bName])
            raise WorkflowNodeError(f'{say}workflow "{bName}" leads back to a workflow already running ({back}).')
        if len(ctx['chain']) > cls.MAX_DEPTH:
            deep = ' → '.join(names + [bName])
            raise WorkflowNodeError(f'{say}workflows are nested more than {cls.MAX_DEPTH} deep ({deep}).')
        host = ctx['host']
        if php_intval(b['user_id']) != php_intval(host['user_id']):
            raise WorkflowNodeError(f'{say}workflow "{bName}" belongs to another owner than "{host["name"]}".')
        reached = WorkflowGraphAnalyzer.reachableGraph(b['graph']).get('nodes') or []
        types = [php_strval(n.get('node_type') if n.get('node_type') is not None else '') for n in reached]
        start = next((n for n in reached if (n.get('node_type') if n.get('node_type') is not None else '') == 'start'), None)
        orch = b.get('orchestration') if b.get('orchestration') is not None else 'workflow'
        mode = _cfg(start).get('runtime_mode') if start is not None else None
        if orch == 'swarm':
            kind = 'a swarm'
        elif (mode if mode is not None else 'batch') == 'realtime' or any(t.startswith('realtime-') for t in types):
            kind = 'a realtime (voice)'
        elif any(t in ('loader', 'splitter', 'vectorstore') for t in types):
            kind = 'an ingestion'
        else:
            kind = None
        if kind is not None:
            raise WorkflowNodeError(f'{say}workflow "{bName}" is {kind} workflow and cannot be used as a step.')
        if start is not None and StartOptionGraph.optionId(start) is not None:
            raise WorkflowNodeError(f'{say}workflow "{bName}" starts on a Start option and cannot be used as a step.')
        outputs = types.count('output')
        if start is None or outputs != 1:
            raise WorkflowNodeError(f'{say}workflow "{bName}" must have exactly one Output node (it has {outputs}).')
        return b

    @staticmethod
    def _onlyOfType(graph: dict, type_: str) -> dict:
        """The node of type in B's reached graph (the checks guarantee there is exactly one)."""
        for n in graph['nodes']:
            if (n.get('node_type') if n.get('node_type') is not None else '') == type_:
                return n
        raise RuntimeError(f'Workflow has no {type_} node.')
