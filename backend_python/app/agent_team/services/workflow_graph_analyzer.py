"""Port of backend/src/AgentTeam/Services/WorkflowGraphAnalyzer.php (543 lines).

Shared DSL-analysis front half for workflow compilers (LangGraph, ADK, etc.).

Provides:
 - static analyzeGraph(graph: dict) -> dict  -- pure, DB-free; normalises
   nodes/edges, builds adjacency maps, topological layers, and locates the
   start node.
 - static typeOf(node: dict) -> str          -- canonical node type from any
   DSL variant.
 - analyze(workflowId, userId) -> dict       -- DB-backed; loads graph,
   enriches with agents/tools/servers from the database.

Input DSL is the {nodes, edges} shape produced by
WorkflowGraphRepository.getGraph(). Byte-identical contract to
LangGraphGenerator -- no reinterpretation of node/edge fields.
"""
from __future__ import annotations

import math
import re

from app.support.phpcompat import php_coalesce as _coalesce, php_empty, php_intval, php_strval, php_trim, is_numeric
from app.services import output_schema
from app.support.phpjson import php_json_decode

# PHP `preg_match('/^\s*(?:#+\s*|\*\*)?Title:\s*(.+?)\s*(?:\*\*)?$/mi', ...)`
# (no `/u` modifier -> ASCII \s, not PCRE_UCP; re.ASCII mirrors that).
_PLAYBOOK_TITLE_RE = re.compile(r'^\s*(?:#+\s*|\*\*)?Title:\s*(.+?)\s*(?:\*\*)?$', re.M | re.I | re.A)


class WorkflowGraphAnalyzer:
    def __init__(self, db, workflowRepo, graphRepo, agentRepo):
        """PHP 24-29 (promoted constructor properties)."""
        self.db = db
        self.workflowRepo = workflowRepo
        self.graphRepo = graphRepo
        self.agentRepo = agentRepo

    # --------------------------------------------------------------------------
    # Public static: pure graph analysis (no DB, no side effects)
    # --------------------------------------------------------------------------

    @staticmethod
    def reachableGraph(graph: dict) -> dict:
        """The part of a {nodes, edges} graph a run reaches: the start node(s) and
        everything downstream of them. A node left unconnected on the canvas
        (kept for later, or to compare a run with and without it) is not part of
        the workflow, so it is dropped with its edges. A graph with no start node
        is returned unchanged. Other keys of graph are kept."""
        def end(e: dict, *keys) -> str:
            for k in keys:
                if e.get(k) is not None:
                    return php_strval(e[k])
            return ''

        nodes = graph.get('nodes') if graph.get('nodes') is not None else []
        edges = graph.get('edges') if graph.get('edges') is not None else []
        children: dict = {}
        seen: dict = {}
        for e in edges:
            frm = end(e, 'from', 'from_node_id', 'source')
            to = end(e, 'to', 'to_node_id', 'target')
            if frm != '' and to != '':
                children.setdefault(frm, []).append(to)
        queue = [php_strval(n.get('id') if n.get('id') is not None else '')
                 for n in nodes if WorkflowGraphAnalyzer.typeOf(n) == 'start']
        if not queue:
            return graph
        while queue:
            id_ = queue.pop(0)
            if id_ == '' or id_ in seen:
                continue
            seen[id_] = True
            queue.extend(children.get(id_, []))
        out = dict(graph)
        out['nodes'] = [n for n in nodes if php_strval(n.get('id') if n.get('id') is not None else '') in seen]
        out['edges'] = [e for e in edges if end(e, 'from', 'from_node_id', 'source') in seen]
        return out

    LOOP_NEEDS = 'a loop needs a code node with an exit out of it'
    DEFAULT_MAX_LOOP_RUNS = 200

    @staticmethod
    def maxLoopRuns(node: dict) -> int:
        """Max loop runs of a node: config.max_loop_runs truncated when >= 1, else 200."""
        cfg = node.get('config')
        v = cfg.get('max_loop_runs') if isinstance(cfg, dict) else None
        n = php_intval(v) if is_numeric(v) else 0
        return n if n >= 1 else WorkflowGraphAnalyzer.DEFAULT_MAX_LOOP_RUNS

    @staticmethod
    def refuseWorkflowNodes(graph: dict, target: str, compilesWorkflowNodes: bool = False) -> None:
        """Refuse a graph holding a workflow used as a step (WorkflowNodeGraph's entry node), for a target that cannot
        compile Workflow nodes yet. graph: the expanded {nodes, edges} getGraph() returns."""
        # A twin's documentation steps (TwinStep: twin-pause) are done by a person: no program can run them.
        pauses = []
        for n in graph.get('nodes') or []:
            if (n.get('node_type') if n.get('node_type') is not None else '') == 'twin-pause':
                cfg = n.get('config') if isinstance(n.get('config'), dict) else {}
                nm = php_trim(php_strval(cfg.get('name') if cfg.get('name') is not None else ''))
                pauses.append(nm if nm not in ('', '0') else f"node {php_strval(n.get('id'))}")
        if pauses:
            raise RuntimeError('Not automated yet: ' + ', '.join(pauses))
        # A checked (optional, model-chosen) skill has no compiled form yet: refused, never silently dropped.
        checked = []
        for n in graph.get('nodes') or []:
            cfg = n.get('config') if isinstance(n.get('config'), dict) else {}
            dirs = [s['dir'] for s in WorkflowGraphAnalyzer.checkedSkillsFromConfig(cfg)]
            if dirs:
                nm = php_trim(php_strval(_coalesce(cfg.get('name'), cfg.get('agent_name'), '')))
                checked.append((nm if nm not in ('', '0') else f"node {php_strval(n.get('id'))}") + ' (' + ', '.join(dirs) + ')')
        if checked:
            raise RuntimeError('Optional (checked) skills are not compiled yet: ' + ', '.join(checked)
                               + '. Give them a step number to run them in order, or run the workflow in the editor.')
        # A twin link tagged File or Trigger cuts what the next step receives; no emitter reads the tags yet.
        names = {}
        for n in graph.get('nodes') or []:
            cfg = n.get('config') if isinstance(n.get('config'), dict) else {}
            nid = php_strval(n.get('id') if n.get('id') is not None else '')
            nm = cfg.get('name') if cfg.get('name') is not None else cfg.get('agent_name')
            nm = php_trim(php_strval(nm if nm is not None else ''))
            names[nid] = nm if nm not in ('', '0') else f'node {nid}'
        tagged = []
        for e in graph.get('edges') or []:
            meta = e.get('meta')
            if isinstance(meta, str):
                meta = php_json_decode(meta)
            tag = meta.get('tag') if isinstance(meta, dict) else None
            if tag == 'file' or tag == 'trigger':
                f = e.get('from_node_id') if e.get('from_node_id') is not None else e.get('from')
                t = e.get('to_node_id') if e.get('to_node_id') is not None else e.get('to')
                f = php_strval(f if f is not None else '')
                t = php_strval(t if t is not None else '')
                tagged.append(names.get(f, f'node {f}') + ' \u2192 ' + names.get(t, f'node {t}') + f' ({tag})')
        if tagged:
            raise RuntimeError('Link tags are not compiled yet: ' + ', '.join(tagged))
        for n in graph.get('nodes') or []:
            cfg = n.get('config') if n.get('config') is not None else {}
            if not isinstance(cfg, dict):
                cfg = {}
            if not compilesWorkflowNodes and (n.get('node_type') if n.get('node_type') is not None else '') == 'passthrough' \
                    and (cfg.get('role') if cfg.get('role') is not None else '') == 'entry':
                raise RuntimeError('This workflow uses workflow "' + php_strval(cfg.get('workflow_name') if cfg.get('workflow_name') is not None else '')
                                   + '" (node "' + php_strval(cfg.get('name') if cfg.get('name') is not None else '') + '"). ' + target
                                   + ' programs cannot run Workflow nodes yet: run it in the editor or on the server.')

    @staticmethod
    def refuseLoops(analyzed: dict, target: str) -> None:
        """Refuse a workflow with a loop, for a target that cannot run loops yet. analyzed is analyzeGraph()'s
        result (or analyze()'s, which carries it); the loop is named by its members in order from the head."""
        loops = analyzed.get('loops') or []
        loop = loops[0] if loops else None
        if loop is None:
            return
        byId = analyzed.get('byId') or {}
        names = ['"' + WorkflowGraphAnalyzer._loopNameOf(byId, php_strval(m)) + '"' for m in loop['members']]
        raise RuntimeError('This workflow has a loop (' + ' \u2192 '.join(names) + ' \u2192 back to ' + names[0] + '). '
                           + target + ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.')

    @staticmethod
    def flowPlan(analyzed: dict, rawEdges: list) -> dict:
        """The plan a compiled program's Flow (CompiledRuntimeEmit.flowBlock) runs on, baked as JSON: only the nodes
        a Start reaches (the editor runs nothing else), in analyzeGraph()'s order. nodes and exit_targets are PhpObj
        so json_encode keeps them objects whatever the ids."""
        from app.agent_team.services.code_node_emit import CodeNodeEmit
        from app.agent_team.services.compiler_php import PhpObj
        byId = analyzed['byId']
        order = [php_strval(i) for i in analyzed['order']]
        start = [i for i in order if WorkflowGraphAnalyzer.typeOf(byId[i]) == 'start']
        reached: dict = {}
        todo = list(start)
        while todo:
            id_ = php_strval(todo.pop())
            if id_ in reached:
                continue
            reached[id_] = True
            for c in (analyzed.get('children') or {}).get(id_) or []:
                todo.append(php_strval(c))

        def only(ids):
            return [i for i in (php_strval(x) for x in ids) if i in reached]

        menus = WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']
        nodes = PhpObj()
        for id_ in order:
            if id_ not in reached:
                continue
            n = byId[id_]
            kind = WorkflowGraphAnalyzer.typeOf(n)
            cfg = n['config'] if isinstance(n.get('config'), dict) else {}
            raw = cfg.get('exits')
            exits = ([php_strval(x) for x in (raw.values() if isinstance(raw, dict) else raw)]
                     if isinstance(raw, (list, dict)) and len(raw) else None)
            if kind == 'code':
                if exits is None:
                    exits = ['next']
            elif kind not in ('playbook', 'start'):
                exits = None
            nodes[id_] = {
                'kind': kind,
                'name': WorkflowGraphAnalyzer._loopNameOf(byId, id_),
                'parents': only((analyzed.get('parents') or {}).get(id_) or []),
                'children': only((analyzed.get('children') or {}).get(id_) or []),
                'exit_targets': None if exits is None else PhpObj(
                    CodeNodeEmit.exitTargets(id_, exits, rawEdges, [php_strval(k) for k in reached])),
                'dispatch': [php_strval(t['id']) for t in menus[id_]] if id_ in menus else None,
                'max_loop_runs': WorkflowGraphAnalyzer.maxLoopRuns(n),
            }
        loops = []
        for l in analyzed.get('loops') or []:
            head = php_strval(l['to'])
            if head not in nodes:
                continue
            members = [php_strval(m) for m in l['members']]
            exitOut = ''
            for exit_, targets in (nodes[head]['exit_targets'] or {}).items():
                if [t for t in targets if t not in members]:
                    exitOut = php_strval(exit_)
                    break
            loops.append({'head': head, 'from': php_strval(l['from']), 'members': members, 'exit_out': exitOut})
        closing = [k for k in (php_strval(k) for k in (analyzed.get('closing') or {}))
                   if k.split('>', 1)[0] in reached]
        return {'start': start, 'nodes': nodes, 'loops': loops, 'closing': closing}

    @staticmethod
    def _loopNameOf(byId: dict, id_: str) -> str:
        """Display name of a node in messages (nameOf in workflow-loops.js)."""
        n = byId.get(id_)
        c = n.get('config') if isinstance(n, dict) and isinstance(n.get('config'), dict) else {}
        for v in (c.get('agent_name'), c.get('name')):
            if v is not None and php_strval(v) != '':
                return php_strval(v)
        return 'node ' + id_

    @staticmethod
    def loops(graph: dict) -> list:
        """The loops of a {nodes, edges} graph, walking from every Start (WorkflowLoops.loops): a link to a node
        still open closes a loop. Returns [{from, to, output, members, error}]; the closing link is moved to the
        member's link back into the loop's code node, and error is LOOP_NEEDS when no member code node has a
        link leaving the loop. Reads the raw edges, one link per edge."""
        byId: dict = {}
        for n in graph.get('nodes') or []:
            id_ = php_strval(n.get('id'))
            if id_ != '':
                byId[id_] = n
        links: dict = {id_: [] for id_ in byId}
        for e in graph.get('edges') or []:
            from_ = php_strval(_coalesce(e.get('from'), e.get('from_node_id'), e.get('source')))
            to_ = php_strval(_coalesce(e.get('to'), e.get('to_node_id'), e.get('target')))
            if from_ == '' or to_ == '' or from_ not in byId or to_ not in byId:
                continue
            links[from_].append({'to': to_, 'output': php_strval(_coalesce(e.get('from_port'), 'output_1'))})

        def reach(from_: str) -> dict:
            seen = {from_: True}
            todo = [from_]
            while todo:
                for l in links[todo.pop()]:
                    if l['to'] not in seen:
                        seen[l['to']] = True
                        todo.append(l['to'])
            return seen

        state: dict = {}
        closing: list = []

        def visit(id_: str) -> None:
            state[id_] = 'open'
            for l in links[id_]:
                st = state.get(l['to'])
                if st == 'open':
                    closing.append({'from': id_, **l})
                elif st is None:
                    visit(l['to'])
            state[id_] = 'done'

        for id_, n in byId.items():
            if WorkflowGraphAnalyzer.typeOf(n) == 'start' and id_ not in state:
                visit(id_)

        out: list = []
        for c in closing:
            fromHead = reach(c['to'])
            members = [id_ for id_ in fromHead if c['from'] in reach(id_)]
            inLoop = set(members)
            gate = None
            for m in members:
                if WorkflowGraphAnalyzer.typeOf(byId[m]) != 'code':
                    continue
                if any(l['to'] not in inLoop for l in links[m]):
                    gate = m
                    break
            if gate is None:
                out.append({'from': c['from'], 'to': c['to'], 'output': c['output'], 'members': members,
                            'error': WorkflowGraphAnalyzer.LOOP_NEEDS})
                continue
            entry = {'from': c['from'], 'to': c['to'], 'output': c['output'], 'members': members, 'error': None}
            done = False
            for m in members:
                for l in links[m]:
                    if l['to'] == gate:
                        entry = {'from': m, 'to': gate, 'output': l['output'], 'members': members, 'error': None}
                        done = True
                        break
                if done:
                    break
            out.append(entry)
        return out

    @staticmethod
    def analyzeGraph(graph: dict) -> dict:
        """PHP 51-145.

        Pure, DB-free analysis of a {nodes, edges} graph.

        Accepts all edge-field aliases used across the DSL:
          from / from_node_id / source  ->  from
          to   / to_node_id   / target  ->  to

        Returns: byId, order (topological, Kahn), edges (normalised),
        children, parents, layers (topological layers; layer 0 = roots),
        startNodeId (id of the first 'start' node found).
        """
        nodes = graph.get('nodes') or []
        edges = graph.get('edges') or []

        # Index nodes by string id.
        byId: dict[str, dict] = {}
        for n in nodes:
            id_ = php_strval(n.get('id'))
            if id_ == '':
                continue
            byId[id_] = n

        # Normalise edges; build adjacency maps.
        norm: list[dict] = []
        children: dict[str, list[str]] = {}
        parents: dict[str, list[str]] = {}
        for id_ in byId:
            children[id_] = []
            parents[id_] = []
        for e in edges:
            from_ = php_strval(_coalesce(e.get('from'), e.get('from_node_id'), e.get('source')))
            to_ = php_strval(_coalesce(e.get('to'), e.get('to_node_id'), e.get('target')))
            # Two exits of one node linked to the same node are one connection here (which exit leads
            # where is read from the raw edges: CodeNodeEmit.exitTargets).
            if from_ == '' or to_ == '' or from_ not in byId or to_ not in byId or to_ in children[from_]:
                continue
            norm.append({'from': from_, 'to': to_})
            children[from_].append(to_)
            parents[to_].append(from_)

        # Loops: their closing links are left out of the topological sort below.
        loops: list = []
        closing: dict = {}
        loopHeads: dict = {}
        for l in WorkflowGraphAnalyzer.loops(graph):
            if l['error'] is not None:
                raise RuntimeError(WorkflowGraphAnalyzer.LOOP_NEEDS + ': '
                                   + ', '.join(WorkflowGraphAnalyzer._loopNameOf(byId, php_strval(m)) for m in l['members']))
            loops.append(l)
            closing[l['from'] + '>' + l['to']] = True
            loopHeads[l['to']] = l

        # Topological layers via Kahn (longest-path level assignment).
        # Each node is assigned the maximum depth over all paths from any root.
        indeg: dict[str, int] = {}
        for id_ in byId:
            indeg[id_] = len(parents[id_])
        level: dict[str, int] = {}
        queue: list[str] = []
        for key in closing:
            cf, ct = key.split('>', 1)
            if ct in children.get(cf, []):
                indeg[ct] -= 1
        for id_, d in indeg.items():
            if d == 0:
                queue.append(id_)
                level[id_] = 0
        order: list[str] = []
        work = dict(indeg)
        while queue:
            id_ = queue.pop(0)
            order.append(id_)
            for c in children[id_]:
                if (id_ + '>' + c) in closing:
                    continue
                level[c] = max(level.get(c) or 0, (level.get(id_) or 0) + 1)
                work[c] -= 1
                if work[c] == 0:
                    queue.append(c)

        if len(order) != len(byId):
            raise RuntimeError('Workflow graph has a cycle that is not a loop (no code node exits it): '
                               + ', '.join(WorkflowGraphAnalyzer._loopNameOf(byId, i) for i in byId if i not in order))

        layers_map: dict[int, list[str]] = {}
        for id_, lv in level.items():
            layers_map.setdefault(lv, []).append(id_)
        layers = [layers_map[k] for k in sorted(layers_map.keys())]

        # Locate start node.
        startNodeId = ''
        for id_, n in byId.items():
            if WorkflowGraphAnalyzer.typeOf(n) == 'start':
                startNodeId = id_
                break

        return {
            'byId': byId,
            'order': order,
            'edges': norm,
            'children': children,
            'parents': parents,
            'layers': layers,
            'startNodeId': startNodeId,
            'loops': loops,
            'closing': closing,
            'loopHeads': loopHeads,
        }

    @staticmethod
    def typeOf(n: dict) -> str:
        """PHP 153-164.

        Canonical node type -- accepts the DSL fields used across all code
        paths: node['node_type'], node['type'], node['config']['type'].
        Field precedence mirrors LangGraphGenerator::nodeType(): node_type
        first.
        """
        config = n.get('config')
        config_type = config.get('type') if isinstance(config, dict) else None
        for t in (n.get('node_type'), n.get('type'), config_type):
            if t is not None and php_strval(t) != '':
                return php_strval(t)
        return 'agent'

    @staticmethod
    def dispatchMenus(analyzed: dict) -> dict:
        """Each dispatcher's menu and who owns each menu child.

        A dispatcher (an agent / agent-template node whose agent_type is 'dispatcher') routes to ONE of its
        agent, playbook or code children (in edge order); a child of another kind a dispatcher points at (an
        Output node, say) stays an ordinary edge and always runs.

        Returns {'menus': {dispatcher id: [{id, name}, ...]}, 'routedBy': {child id: dispatcher id}}.
        """
        byId = analyzed.get('byId') or {}
        order = analyzed.get('order') if analyzed.get('order') is not None else list(byId.keys())
        menus: dict = {}
        routedBy: dict = {}
        for nid in order:
            nid = php_strval(nid)
            node = byId.get(nid)
            if not isinstance(node, dict) or WorkflowGraphAnalyzer.typeOf(node) not in ('agent', 'agent-template'):
                continue
            cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
            if php_strval(_coalesce(cfg.get('agent_type'), '')) != 'dispatcher':
                continue
            targets = []
            for e in analyzed.get('edges') or []:
                frm = php_strval(_coalesce(e.get('from'), e.get('from_node_id'), ''))
                to = php_strval(_coalesce(e.get('to'), e.get('to_node_id'), ''))
                if frm != nid or to == '':
                    continue
                child = byId.get(to)
                # A Workflow node is a branch too: its entry (WorkflowNodeGraph) as DispatchRouting has it.
                isEntry = (isinstance(child, dict) and WorkflowGraphAnalyzer.typeOf(child) == 'passthrough'
                           and isinstance(child.get('config'), dict) and child['config'].get('role') == 'entry')
                if not isinstance(child, dict) or (not isEntry and WorkflowGraphAnalyzer.typeOf(child)
                                                   not in ('agent', 'agent-template', 'playbook', 'code')):
                    continue
                targets.append({'id': to, 'name': WorkflowGraphAnalyzer._displayNameOf(child, analyzed, to)})
                routedBy[to] = nid
            if targets:
                menus[nid] = targets
        return {'menus': menus, 'routedBy': routedBy}

    @staticmethod
    def _displayNameOf(node: dict, analyzed: dict, id_: str) -> str:
        """Display name for a node: the agents map first (it carries the resolved name), then config."""
        ag = (analyzed.get('agents') or {}).get(id_)
        fromAgents = php_strval((ag.get('name') if isinstance(ag, dict) else None) or '')
        if fromAgents not in ('', '0'):
            return fromAgents
        cfg = node.get('config') if isinstance(node.get('config'), dict) else {}
        for k in ('agent_name', 'name', 'label'):
            if php_strval(_coalesce(cfg.get(k), '')) != '':
                return php_strval(cfg[k])
        return php_strval(_coalesce(node.get('name'), id_))

    @staticmethod
    def docNodesFromAnalyzed(analyzed: dict, extra: dict | None = None,
                              runnable: list[str] | None = None) -> list[dict]:
        """PHP 185-197.

        docNodes() over an analyze()-shaped array. Hand-built fixtures
        (tests) may carry only 'agents': the graph is then reconstructed
        from them.
        """
        if extra is None:
            extra = {}
        if runnable is None:
            runnable = ['start', 'agent', 'agent-template', 'output']
        agents = analyzed.get('agents') or {}
        byId = dict(analyzed.get('byId') or {})
        if byId == {}:
            for id_, ag in agents.items():
                id_s = php_strval(id_)
                byId[id_s] = {'id': id_s, 'config': {'type': 'agent', 'agent_name': _coalesce(ag.get('name'), f'agent_{id_s}')}}
        order = analyzed.get('order')
        if order is None:
            order = list(byId.keys())
        return WorkflowGraphAnalyzer.docNodes(byId, order, analyzed.get('edges') or [], agents, extra, runnable)

    @staticmethod
    def docNodes(byId: dict, order: list, edges: list, agents: dict,
                 extra: dict | None = None, runnable: list[str] | None = None) -> list[dict]:
        """PHP 199-258."""
        if extra is None:
            extra = {}
        if runnable is None:
            runnable = ['start', 'agent', 'agent-template', 'output']
        agents = agents or {}

        children: dict[str, list[str]] = {}
        parents: dict[str, list[str]] = {}
        for e in edges:
            f = php_strval(_coalesce(e.get('from'), e.get('from_node_id')))
            t = php_strval(_coalesce(e.get('to'), e.get('to_node_id')))
            if f == '' or t == '':
                continue
            children.setdefault(f, []).append(t)
            parents.setdefault(t, []).append(f)

        def nameOf(id_: str) -> str:
            n = byId.get(id_) or {}
            c = n.get('config') if isinstance(n.get('config'), dict) else {}
            t = WorkflowGraphAnalyzer.typeOf(n)
            if t == 'start':
                return 'Start'
            if t == 'output':
                return 'Output'
            ag_entry = agents.get(id_)
            name = php_strval(_coalesce(
                ag_entry.get('name') if isinstance(ag_entry, dict) else None,
                c.get('agent_name'), c.get('name'), n.get('name'),
            ))
            return name if name != '' else f'node_{id_}'

        def label(id_: str) -> str:
            return nameOf(id_) + f' ({id_})'

        def _tool_name(x) -> str:
            if isinstance(x, dict):
                v = _coalesce(x.get('name'), '')
            else:
                v = x
            return php_strval(v)

        def _skill_label(s):
            if isinstance(s, dict):
                d = s.get('dir')
                if d is not None:
                    return d
                if s.get('inline') is not None:
                    return 'inline skill'
            return 'skill'

        out: list[dict] = []
        for raw_id in order:
            id_ = php_strval(raw_id)
            n = byId.get(id_) or {}
            c = n.get('config') if isinstance(n.get('config'), dict) else {}
            t = WorkflowGraphAnalyzer.typeOf(n)
            ag = agents.get(id_)
            settings = c.get('settings') if isinstance(c.get('settings'), dict) else None

            tools_raw = ag.get('tools') if isinstance(ag, dict) else None
            if tools_raw is None:
                tools_raw = []
            tools = [_tool_name(x) for x in (list(tools_raw.values()) if isinstance(tools_raw, dict) else tools_raw)]

            skills_raw = ag.get('skills') if isinstance(ag, dict) else None
            if skills_raw is None:
                skills_raw = WorkflowGraphAnalyzer.compilerSkills(c)
            skills = [_skill_label(s) for s in (list(skills_raw.values()) if isinstance(skills_raw, dict) else skills_raw)]

            d = {
                'id': id_, 'type': t, 'name': nameOf(id_),
                'provider': php_strval(_coalesce(
                    ag.get('provider') if isinstance(ag, dict) else None,
                    c.get('agent_provider'), c.get('provider'), c.get('llm_provider'),
                )),
                'model': php_strval(_coalesce(
                    ag.get('model') if isinstance(ag, dict) else None, c.get('model'),
                )),
                'temperature': _coalesce(
                    ag.get('temperature') if isinstance(ag, dict) else None,
                    settings.get('temperature') if settings else None,
                ),
                'max_tokens': _coalesce(
                    ag.get('max_tokens') if isinstance(ag, dict) else None,
                    settings.get('max_tokens') if settings else None,
                ),
                'thinking': _coalesce(
                    ag.get('thinking') if isinstance(ag, dict) else None,
                    settings.get('thinking') if settings else None,
                ),
                'tools': tools,
                'skills': skills,
                'dispatch': [], 'playbook': None,
                'supported': t in runnable,
                'parents': [label(p) for p in (parents.get(id_) or [])],
                'children': [label(ch) for ch in (children.get(id_) or [])],
                'prompt': php_strval(c.get('prompt')) if t == 'start' else '',
            }
            if t in ('start', 'output'):
                d['provider'] = ''
                d['model'] = ''
                d['temperature'] = None
                d['max_tokens'] = None
                d['thinking'] = None

            x = extra.get(id_) if isinstance(extra, dict) else None
            x = x if isinstance(x, dict) else {}
            if x.get('dispatch') is not None:
                dispatch_raw = x['dispatch']
                d['dispatch'] = list(dispatch_raw.values()) if isinstance(dispatch_raw, dict) else list(dispatch_raw)
            elif t in ('agent', 'agent-template') and php_strval(c.get('agent_type')) == 'dispatcher':
                filtered = [ch for ch in (children.get(id_) or [])
                            if WorkflowGraphAnalyzer.typeOf(byId.get(ch) or {}) in ('agent', 'agent-template', 'playbook', 'code')
                            or (WorkflowGraphAnalyzer.typeOf(byId.get(ch) or {}) == 'passthrough'
                                and ((byId.get(ch) or {}).get('config') or {}).get('role') == 'entry')]
                d['dispatch'] = [nameOf(ch) for ch in filtered]

            if t == 'playbook':
                text = c.get('playbook') if isinstance(c.get('playbook'), str) else ''
                m = _PLAYBOOK_TITLE_RE.search(text)
                title = php_trim(m.group(1)) if m else ''
                x_playbook = x.get('playbook')
                x_playbook = x_playbook if isinstance(x_playbook, dict) else {}
                defaults = {'title': title, 'writes': not php_empty(c.get('writes_enabled')), 'bound': None, 'unbound': None}
                d['playbook'] = {**defaults, **x_playbook}

            out.append(d)
        return out

    @staticmethod
    def skillEntries(config: dict) -> list[dict]:
        """A node's skills as entries, numbered ones (ascending) then checked ones: the
        `skills` list when the config has one, else the old single `bound_skill` as
        step 1. Same rules as SkillPick.normalize (skill-pick.js) and PHP skillEntries:
        an entry without a string dir_name is dropped, the first of a repeated dir_name
        wins, `order` is a positive integer or None (checked)."""
        out: list[dict] = []
        skills = config.get('skills')
        if isinstance(skills, (list, dict)):
            seen: set = set()
            for s in (skills.values() if isinstance(skills, dict) else skills):
                d = s.get('dir_name') if isinstance(s, dict) else None
                if not isinstance(d, str) or d == '' or d in seen:
                    continue
                seen.add(d)
                out.append({**s, 'order': WorkflowGraphAnalyzer._skillOrder(s.get('order'))})
        else:
            bs = config.get('bound_skill')
            if isinstance(bs, dict) and isinstance(bs.get('dir_name'), str) and bs['dir_name'] != '':
                out.append({**bs, 'order': 1})
        numbered = sorted([e for e in out if e['order'] is not None], key=lambda e: e['order'])
        return numbered + [e for e in out if e['order'] is None]

    @staticmethod
    def _skillOrder(v) -> int | None:
        """JS Math.floor(Number(v)) kept when positive and finite, else None (PHP skillOrder)."""
        if isinstance(v, bool):
            v = int(v)
        if not isinstance(v, (int, float)) and not (isinstance(v, str) and is_numeric(v)):
            return None
        try:
            n = math.floor(float(v))
        except (OverflowError, ValueError):
            return None
        return n if 0 < n < 9223372036854775807 else None

    @staticmethod
    def skillsFromConfig(config: dict) -> list[dict]:
        """The numbered skill steps of an agent node, in run order: [{'dir', 'order'}, ...],
        or the legacy inline skill_content string as [{'inline'}] when the node has no
        structured skills at all. Returns [] when it has neither (PHP skillsFromConfig)."""
        entries = WorkflowGraphAnalyzer.skillEntries(config)
        out: list[dict] = [{'dir': php_trim(e['dir_name']), 'order': e['order']} for e in entries if e['order'] is not None]
        if not out and not entries and php_trim(php_strval(config.get('skill_content'))) != '':
            out.append({'inline': php_strval(config.get('skill_content'))})
        return out

    @staticmethod
    def checkedSkillsFromConfig(config: dict) -> list[dict]:
        """The checked (optional, model-chosen) skills of an agent node: [{'dir'}, ...]."""
        return [{'dir': php_trim(e['dir_name'])} for e in WorkflowGraphAnalyzer.skillEntries(config) if e['order'] is None]

    @staticmethod
    def compilerSkills(config: dict) -> list[dict]:
        """skillsFromConfig() without `order`: the shape the compile generators emit."""
        return [{k: v for k, v in s.items() if k != 'order'} for s in WorkflowGraphAnalyzer.skillsFromConfig(config)]

    # --------------------------------------------------------------------------
    # Public instance: DB-backed full analysis
    # --------------------------------------------------------------------------

    def analyze(self, workflowId: int, userId: str | None = None) -> dict:
        """PHP 303-410.

        Load a workflow from the DB, run analyzeGraph(), and enrich the
        result with agent details, the MCP tool/server catalog filtered to
        only tools that agents in this workflow actually use, and
        start-node metadata.
        """
        wf = self.workflowRepo.findById(workflowId)
        if not wf:
            raise RuntimeError('Workflow not found')
        # Only what Start reaches is the workflow: unconnected canvas nodes stay out.
        graph = self.reachableGraph(self.graphRepo.getGraph(workflowId))
        base = self.analyzeGraph(graph)

        # Build the agents map -- only agent/agent-template nodes.
        agents: dict[str, dict] = {}
        for id_ in base['order']:
            n = base['byId'][id_]
            if self.typeOf(n) not in ('agent', 'agent-template'):
                continue
            c = n.get('config') if isinstance(n.get('config'), dict) else {}
            # Read agent_id from node root or config, matching LangGraphGenerator line 350.
            agentId = _coalesce(n.get('agent_id'), c.get('agent_id'))
            tools = _coalesce(c.get('selectedTools'), c.get('tools'))
            if isinstance(tools, dict):
                tools = list(tools.values())
            elif not isinstance(tools, list):
                tools = []
            # agent_id fallback: when inline tool list is empty, pull tools from
            # the agent DB record -- mirrors LangGraphGenerator lines 380-416.
            if agentId is not None and agentId != '':
                try:
                    agent = self.agentRepo.findById(php_intval(agentId))
                    if agent is not None:
                        agentArr = agent.toArray()
                        agentTools = agentArr.get('tools')
                        if php_empty(tools) and isinstance(agentTools, list):
                            for tool in agentTools:
                                tname = None
                                if isinstance(tool, str):
                                    tname = tool
                                elif isinstance(tool, dict):
                                    tname = _coalesce(tool.get('name'), tool.get('tool_name'))
                                if tname:
                                    if tname.startswith('mcp_'):
                                        tname = tname[4:]
                                    tools.append(tname)
                except Exception:
                    # Swallow: matches Python's broad except in LangGraphGenerator.
                    pass

            # The node's output schema (inline, else the saved one it names); a provider that cannot force it is refused.
            outputSchema = output_schema.of_node(c, self.db, php_intval(userId) if is_numeric(userId) else None,
                                                 php_strval(_coalesce(c.get('agent_name'), f'agent_{id_}')))
            output_schema.refuse_unsupported(
                outputSchema,
                php_strval(_coalesce(c.get('agent_provider'), c.get('provider'), c.get('llm_provider'), 'claude')),
                php_strval(_coalesce(c.get('agent_name'), f'agent_{id_}')))
            settings = c.get('settings') if isinstance(c.get('settings'), dict) else {}
            thinking_raw = settings.get('thinking')
            agents[id_] = {
                'name': php_strval(_coalesce(c.get('agent_name'), f'agent_{id_}')),
                'systemPrompt': php_strval(_coalesce(c.get('systemPrompt'), c.get('instructions'), '')),
                'provider': php_strval(_coalesce(c.get('agent_provider'), c.get('provider'), c.get('llm_provider'), 'claude')),
                'model': php_strval(c.get('model')),
                'temperature': settings.get('temperature'),
                'max_tokens': settings.get('max_tokens'),
                # Per-agent Thinking switch ('on'|'off'|None=provider default) --
                # the node form attribute added 2026-07-17; compile targets
                # honor it the same way AgentRunner/providers do in-platform.
                'thinking': thinking_raw if thinking_raw in ('on', 'off') else None,
                'tools': [php_strval(t) for t in tools],
                'skill_content': php_strval(c.get('skill_content')),
                'skills': self.compilerSkills(c),
                'output_schema_id': c.get('output_schema_id'),
                # { name, description, strict, schema } or None: the node's final answer must be this JSON.
                'output_schema': outputSchema,
                'documents': _coalesce(c.get('documents'), []),
            }

        # Resolve empty models to the provider's default (system_llm_settings.model) --
        # the same source LangGraphGenerator uses and the "Default: <name>" the editor
        # shows. A provider-only node (blank model) then compiles to a real model
        # instead of an empty one (which produced e.g. LiteLlm(model="kimi/") at runtime).
        providerDefaults: dict[str, str] = {}
        try:
            for rowP in self.db.fetch_all("SELECT provider_key, model FROM system_llm_settings WHERE enabled = 1"):
                providerDefaults[php_strval(rowP.get('provider_key')).lower()] = php_strval(rowP.get('model'))
        except Exception:
            # Table missing/unreadable: leave models blank; _make_model raises loudly at runtime.
            pass
        for aid, ag in agents.items():
            if php_strval(ag.get('model')) == '':
                agents[aid]['model'] = providerDefaults.get(php_strval(ag.get('provider')).lower(), '')

        # Reuse the exact same tool/server catalog logic LangGraphGenerator uses.
        usedCatalog, usedServers = self._buildToolCatalog(agents, userId)

        startNode = base['byId'].get(base['startNodeId']) or {}
        startConfig = startNode.get('config') if isinstance(startNode.get('config'), dict) else {}
        result = dict(base)
        result.update({
            'workflow': {'id': workflowId, 'name': (wf.getName() if not php_empty(wf.getName()) else f'workflow_{workflowId}')},
            'agents': agents,
            'usedCatalog': usedCatalog,
            'usedServers': usedServers,
            'startPrompt': php_strval(startConfig.get('prompt')),
            'startDocuments': _coalesce(startConfig.get('documents'), []),
            # Output-node storage setting: whether to persist the final result and where.
            # The compiled script honours these so its result lands in the same place the
            # browser interpreter uses (the Output node's advertised storage location).
            'outputStorageEnabled': wf.isOutputStorageEnabled(),
            'outputFolder': wf.getOutputFolder(),
        })
        return result

    # --------------------------------------------------------------------------
    # Private: tool/server catalog assembly (lifted verbatim from
    # LangGraphGenerator::loadMcpToolsWithServers + the catalog-filter block in
    # LangGraphGenerator::generate, lines ~220-244 and ~305-548).
    # --------------------------------------------------------------------------

    def serverIndex(self, userId: str | None = None) -> dict:
        """slug => {url, name} for every MCP server the user can call (CodeNodeEmit.slug of the name)."""
        from app.agent_team.services.code_node_emit import CodeNodeEmit
        out: dict = {}
        for t in self._loadMcpToolsWithServers(userId):
            url = php_strval(_coalesce(t.get('server_url'), ''))
            name = php_strval(_coalesce(t.get('server_name'), ''))
            if url != '' and name != '':
                out[CodeNodeEmit.slug(name)] = {'url': url, 'name': name}
        return out

    def availableToolsById(self, userId: str | None = None) -> dict:
        """Playbook binding ids ("<server slug>.<tool>") over the MCP registry, keyed the way
        LoaderMcpExecutor::availableTools() keys them -- what a playbook's #Action bindings resolve against."""
        from app.agent_team.services.compiler_php import PhpObj
        out: dict = {}
        for t in self._loadMcpToolsWithServers(userId):
            surl = php_strval(_coalesce(t.get('server_url'), ''))
            tname = php_strval(_coalesce(t.get('tool_name'), t.get('name'), ''))
            if surl == '' or tname == '':
                continue
            # EXACTLY LangGraphGenerator::serverSlug() -- no trimming.
            slug = re.sub(r'[^a-z0-9]+', '_', php_strval(_coalesce(t.get('server_name'), '')), flags=re.IGNORECASE | re.ASCII).lower()
            schema = t.get('input_schema')
            out[slug + '.' + tname] = {
                'server_url': surl,
                'tool': tname,
                'description': php_strval(_coalesce(t.get('tool_description'), t.get('description'), '')),
                'input_schema': PhpObj() if schema is None else schema,
            }
        return out

    def _loadMcpToolsWithServers(self, userId: str | None = None) -> list[dict]:
        """PHP 424-456 (`private function loadMcpToolsWithServers`).

        Fetch MCP tools with server info (url, name, headers), matching the
        Python loader.list_mcp_tools_with_servers() shape.

        Global servers plus the caller's own registrations -- the registry
        chat and the browser runner see (mirrors LangGraphGenerator). The
        PHP source builds this via `$this->db->prepare()->execute()`; the
        backend_python `Db` wrapper collapses that into one `fetch_all()`
        call (see WorkflowRepository/AgentRepository for the established
        convention), so this ports as a single parameterised query.
        """
        sql = ("SELECT t.*, s.name AS server_name, s.url AS server_url\n"
               "                FROM mcp_server_tools t\n"
               "                JOIN mcp_servers s ON t.server_id = s.id\n"
               "                WHERE s.enabled = 1 AND (s.user_id IS NULL"
               + (" OR s.user_id = :uid" if userId is not None and userId != '' else '')
               + ")")
        params = {'uid': userId} if userId is not None and userId != '' else {}
        rows = self.db.fetch_all(sql, params)

        out: list[dict] = []
        for row in rows:
            row = dict(row)
            schemaRaw = row.get('input_schema')
            schema = None
            if isinstance(schemaRaw, str) and schemaRaw != '':
                # ASSOCIATIVE decode is load-bearing: the generators walk the
                # schema with is_array() checks -- an object decode made every
                # check fail, silently stripping ALL tool parameters from the
                # ADK/MAF exports (models called search tools with keywords
                # that never reached the MCP server: "keyword parameter is
                # required" despite a correct call).
                schema = php_json_decode(schemaRaw)
            row['input_schema'] = schema
            out.append(row)
        return out

    def _buildToolCatalog(self, agents: dict, userId: str | None = None) -> tuple[dict, dict]:
        """PHP 469-542 (`private function buildToolCatalog`).

        Build the MCP tool/server catalogs filtered to only tools
        referenced by agents. `agents` is the map built by analyze(); each
        entry has a 'tools' key (raw names, may include mcp_ prefix).
        Returns (usedCatalog, usedServers).
        """
        # Load the enabled MCP tools (global + the user's own) with their server info.
        mcpTools = self._loadMcpToolsWithServers(userId)

        # Build the full server registry and tool catalog (same logic as LangGraphGenerator).
        serverRegistry: dict[str, dict] = {}
        toolCatalog: dict[str, dict] = {}
        for t in mcpTools:
            surl = php_strval(t.get('server_url'))
            sname = php_strval(t.get('server_name'))
            tname = php_strval(_coalesce(t.get('tool_name'), t.get('name')))
            if surl == '' or tname == '':
                continue
            if surl not in serverRegistry:
                serverRegistry[surl] = {'name': sname}
            desc = t.get('tool_description')
            if desc is None:
                desc = t.get('description')
            if desc is None:
                desc = ''
            schema = t.get('input_schema')
            if schema is None:
                schema = {}
            toolCatalog[tname] = {
                'server_url': surl,
                'description': desc,
                'input_schema': schema,
            }

        # Collect all tool names referenced by agents across the workflow.
        # Strip the mcp_ prefix so names match the catalog keys (same normalisation
        # LangGraphGenerator applies during agent-data resolution).
        allNeededTools: dict[str, bool] = {}
        for agentEntry in agents.values():
            rawTools = agentEntry.get('tools') or []
            for tool in rawTools:
                if isinstance(tool, str):
                    tname = tool
                elif isinstance(tool, dict):
                    tname = _coalesce(tool.get('name'), tool.get('tool_name'))
                else:
                    tname = None
                if tname is not None and tname != '':
                    if tname.startswith('mcp_'):
                        tname = tname[4:]
                    allNeededTools[tname] = True

        # Filter catalog to only tools actually used by agents.
        usedCatalog: dict[str, dict] = {}
        for k, v in toolCatalog.items():
            if k in allNeededTools:
                usedCatalog[k] = v

        # Filter servers to only those whose tools are used.
        usedServers: dict[str, dict] = {}
        for entry in usedCatalog.values():
            surl = entry.get('server_url') or ''
            if surl != '' and surl in serverRegistry:
                usedServers[surl] = serverRegistry[surl]

        return usedCatalog, usedServers
