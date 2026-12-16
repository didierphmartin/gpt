"""Digital Twin Step nodes, server side. Port of backend/src/AgentTeam/Services/TwinStep.php (itself the twin of
frontend/assets/js/twin-step.js): before a run each Step row is lowered into a node type the runner already executes."""
from __future__ import annotations

import json

from app.agent_team.services.code_node_emit import CodeNodeEmit
from app.support.phpcompat import php_strval, php_trim


def _json(v) -> str:
    """json_encode($v, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)."""
    return json.dumps(v, ensure_ascii=False, separators=(',', ':'))


def _get(d, k):
    """`$d[$k] ?? null` for a decoded JSON value."""
    return d.get(k) if isinstance(d, dict) else None


class TwinStep:
    @staticmethod
    def toolCode(run: dict) -> str:
        """Python source for a tool step: the harness injects the filled args as the global ARGS.
        call_tool takes the server's slug; mcp_servers keeps its name."""
        server = _get(run, 'server')
        return ('def run(input, call_tool):\n    return call_tool('
                + _json(CodeNodeEmit.slug(php_strval(server if server is not None else ''))) + ', ' + _json(_get(run, 'tool'))
                + ', ARGS)\n')

    @staticmethod
    def lower(node: dict) -> dict:
        """Lowers a workflow_nodes row; non-step rows come back unchanged."""
        if node.get('node_type') != 'step':
            return node
        config = node.get('config')
        config = config if config is not None else {}
        run = _get(config, 'run')

        extra: dict = {}
        type_ = 'twin-pause'
        kind = _get(run, 'kind') if isinstance(run, dict) else None
        if kind == 'code':
            rest = {k: v for k, v in run.items() if k != 'kind'}
            # A Step has one output port: one exit, whatever run.exits says.
            rest['exits'] = ['done']
            type_, extra = 'code', rest
        elif kind == 'component':
            type_, extra = 'code', {'code_component_id': run.get('code_component_id'), 'args': run.get('args')}
        elif kind == 'tool':
            type_, extra = 'code', {'code': TwinStep.toolCode(run), 'mcp_servers': [run.get('server')],
                                    'args': run.get('args'), 'exits': ['done']}
        elif kind in ('workflow', 'process'):
            type_, extra = 'workflow', {'workflow_id': run.get('workflow_id')}

        # PHP arrays are values: the caller's row is not changed.
        return {**node, 'node_type': type_, 'config': {**(config if isinstance(config, dict) else {}), **extra, 'type': type_}}

    @staticmethod
    def lowerGraph(graph: dict) -> dict:
        return {**graph, 'nodes': [TwinStep.lower(n) for n in (graph.get('nodes') or [])]}

    @staticmethod
    def undocumentedSteps(graph: dict) -> list:
        """Names of the Step rows with no run (documentation steps: a person does them), in graph order."""
        names = []
        for n in graph.get('nodes') or []:
            cfg = n.get('config')
            cfg = cfg if cfg is not None else {}
            if n.get('node_type') == 'step' and not isinstance(_get(cfg, 'run'), (dict, list)):
                name = _get(cfg, 'name')
                nm = php_trim(php_strval(name if name is not None else ''))
                names.append(nm if nm not in ('', '0') else f"node {n.get('id')}")
        return names

    @staticmethod
    def tagEnvelope(env: dict | None, tag: str) -> dict:
        e = env if env is not None else {}

        def g(k, d):
            v = e.get(k)
            return v if v is not None else d
        if tag == 'file':
            return {'text': '', 'data': None, 'files': g('files', [])}
        if tag == 'data':
            return {'text': g('text', ''), 'data': g('data', None), 'files': []}
        return {'text': '', 'data': None, 'files': []}
