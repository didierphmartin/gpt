"""MAF: Workflow nodes -- port of MAFWorkflowNodeEmit.php, byte for byte. The analyzed graph is already expanded
(WorkflowNodeGraph); this is what the compiled program adds for its entries, exits and nodes."""
from __future__ import annotations

import base64
import posixpath
import re

from app.agent_team.services.compiled_a2a_emit import CompiledA2AEmit
from app.agent_team.services.compiled_runtime_emit import CompiledRuntimeEmit
from app.agent_team.services.compiler_php import json_to_python, obj
from app.agent_team.services.python_requirements import PythonRequirements
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.support.phpcompat import php_strval

_POST_INIT = r'''    start_like: bool = False   # a Workflow node's entry without documents: its text is the request, as Start's is

    def __post_init__(self):
        """A node of a workflow used as a step has reported: note it; an agent's STOP: line fails it."""
        if self.skipped or self.source_id not in NESTED:
            return
        RUN_STATE["ran"].append(self.source_id)
        if self.source_id in AGENTS and not self.route_to:
            stop = _stop_line(self.text)
            if stop:
                raise RuntimeError(stop)
'''

_RUNTIME = r'''def _request(nid: str) -> str:
    """The original user request as node `nid` sees it: inside a workflow used as a step, what its Workflow node
    received, never the outer workflow's prompt."""
    return RUN_STATE["requests"].get(NESTED.get(nid, {}).get("prompt_from"), RUN_STATE["user_prompt"])


def _instructions(nid: str, ad: dict) -> str:
    """A node's instructions; inside a workflow used as a step, [user_prompt] is that workflow's request."""
    if NESTED.get(nid, {}).get("prompt_from"):
        return ad["instructions"].replace("[user_prompt]", _request(nid))
    return ad["instructions"]


def _stop_line(text: str) -> str:
    """The reply's last non-empty line when it starts with STOP: (the node failed), else ""."""
    last = next((ln.strip() for ln in reversed(text.splitlines()) if ln.strip()), "")
    return last if last.startswith("STOP:") else ""


def _nested_failure(nid: str, error: Exception) -> str:
    """Workflow "<B>" failed at "<node>": <the error's first line>."""
    line = next((ln.strip() for ln in str(error).splitlines() if ln.strip()), "")
    line = line.removeprefix("Error:").strip()
    info = NESTED[nid]
    return f'Workflow "{info["workflow"]}" failed at "{info["name"]}"' + (f": {line}" if line else "")


def _unreached_exit() -> str:
    """Why the run failed when a workflow used as a step started and never reached its Output, else ""."""
    for exit_id, entry_id, workflow, name in EXITS:
        if exit_id in RUN_STATE["ran"] or entry_id not in RUN_STATE["requests"]:
            continue
        last = next((NESTED[n]["name"] for n in reversed(RUN_STATE["ran"]) if NESTED[n]["prompt_from"] == entry_id), name)
        return f'Workflow "{workflow}" ended at "{last}" without reaching its Output'
    return ""


def _documents_block(documents: list) -> str:
    """The Start documents of a workflow used as a step, as the server puts them in front of its input."""
    parts, images = ["## Attached Documents\n"], 0
    for doc in documents:
        if doc["image"]:
            images += 1
            continue
        try:
            content = _convert_doc_to_markdown(os.path.join(PACKAGE_DIR, doc["path"]))
            if content:
                parts.append(f"### {doc['name']}\n```\n{content}\n```\n")
        except Exception:
            parts.append(f"### {doc['name']}\n[Error: Could not read document]\n")
    if images:
        parts.append(f"\n_Note: {images} image(s) attached (processed separately if model supports vision)_\n")
    return "\n".join(parts) if len(parts) > 1 else ""


class WorkflowEntryExecutor(Executor):
    """Where a workflow used as a step begins: passes on what the Workflow node received, after that workflow's
    Start documents. That input is the "original request" of every node inside."""

    def __init__(self, node_id: str, parents: list, id: str):
        super().__init__(id=id)
        self.node_id = node_id
        self.parents = [str(p) for p in parents]
        self._inbox = {}

    @handler
    async def on_parent_output(self, msg: NodeMessage, ctx: WorkflowContext[NodeMessage]) -> None:
        name = str(ENTRIES[self.node_id]["name"])
        self._inbox[msg.source_id] = msg
        if len(self._inbox) < max(1, len(self.parents)):
            ProgressReporter.waiting(name, len(self._inbox), max(1, len(self.parents)))
            return
        if _skip_node(list(self._inbox.values()), self.node_id):
            ProgressReporter.note(f"{name}: skipped (its branch was not taken)")
            await ctx.send_message(NodeMessage(self.node_id, name, "", skipped=True))
            return
        # A dispatcher parent hands on its own input, not its choice.
        texts = [m.task or m.text for m in (self._inbox.get(p) for p in self.parents)
                 if m is not None and _delivers(m, self.node_id) and (m.task or m.text)]
        text = "\n\n".join(texts) if texts else _request(self.node_id)
        RUN_STATE["requests"][self.node_id] = text
        documents = _documents_block(ENTRIES[self.node_id]["documents"])
        output = f"{documents}\n\n---\n\n{text}" if documents else text
        _RUN["outs"][self.node_id] = output
        ProgressReporter.note(f"{name}: workflow started ({len(output)} chars)")
        await ctx.send_message(NodeMessage(self.node_id, name, output, start_like=not documents))


class WorkflowExitExecutor(Executor):
    """Where a workflow used as a step ends, by the Output rule: a lone parent verbatim, several parents as
    "## <source>" blocks."""

    def __init__(self, node_id: str, parents: list, id: str, name: str):
        super().__init__(id=id)
        self.node_id = node_id
        self.name = name
        self.parents = [str(p) for p in parents]
        self._inbox = {}

    @handler
    async def on_parent_output(self, msg: NodeMessage, ctx: WorkflowContext[NodeMessage]) -> None:
        self._inbox[msg.source_id] = msg
        if len(self._inbox) < max(1, len(self.parents)):
            return
        live = [m for m in (self._inbox.get(p) for p in self.parents) if m is not None and _delivers(m, self.node_id)]
        if not live:
            await ctx.send_message(NodeMessage(self.node_id, self.name, "", skipped=True))
            return
        text = live[0].text if len(live) == 1 else "\n\n---\n\n".join(
            f"## \U0001F4C4 {self._source(m)}\n\n{m.text}" for m in live)
        _RUN["outs"][self.node_id] = text
        ProgressReporter.note(f"{self.name}: workflow finished ({len(text)} chars)")
        await ctx.send_message(NodeMessage(self.node_id, self.name, text))

    @staticmethod
    def _source(m: NodeMessage) -> str:
        """The server's block title: the node's name; a code or playbook node goes by its kind."""
        match m.source_id:
            case nid if nid in globals().get("CODE_NODES", {}):
                return "code"
            case nid if nid in globals().get("PLAYBOOKS", {}):
                return "playbook"
            case _:
                return m.source_name
'''

_A2A_SETTINGS = r'''def _a2a_settings(nid: str, request_text: str) -> dict:
    """The node's settings; [user_prompt] in its instructions is the request its task opens with (inside a workflow
    used as a step: that workflow's)."""
    ad = AGENTS[nid]
    opening = re.match(r'Original user request: "(.*?)"\n\nYou are receiving', request_text, re.S)
    if opening is None or not NESTED[nid]["prompt_from"]:
        return ad
    return {**ad, "instructions": ad["instructions"].replace("[user_prompt]", opening.group(1))}


_run_the_node = run_node


async def run_node(request_text: str, trace) -> dict:
    """run_node for a node inside a workflow used as a step: the orchestrator gets the failure's wording."""
    try:
        return await _run_the_node(request_text, trace)
    except Exception as e:
        return {"text": _nested_failure(NODE["id"], e), "route": "", "notes": "", "status": "failed"}'''

_WALK = r'''def _stop_line(text: str) -> str:
    """The reply's last non-empty line when it starts with STOP: (the node failed), else ""."""
    last = next((ln.strip() for ln in reversed(text.splitlines()) if ln.strip()), "")
    return last if last.startswith("STOP:") else ""


def _nested_failure(nid: str, line: str) -> str:
    """Workflow "<B>" failed at "<node>": <line>."""
    info = NESTED[nid]
    return f'Workflow "{info["workflow"]}" failed at "{info["name"]}"' + (f": {line}" if line else "")


def _documents_block(documents: list) -> str:
    """The Start documents of a workflow used as a step, as the server puts them in front of its input."""
    parts, images = ["## Attached Documents\n"], 0
    for doc in documents:
        if doc["image"]:
            images += 1
            continue
        try:
            content = _convert_doc_to_markdown(os.path.join(_HERE, doc["path"]))
            if content:
                parts.append(f"### {doc['name']}\n```\n{content}\n```\n")
        except Exception:
            parts.append(f"### {doc['name']}\n[Error: Could not read document]\n")
    if images:
        parts.append(f"\n_Note: {images} image(s) attached (processed separately if model supports vision)_\n")
    return "\n".join(parts) if len(parts) > 1 else ""


async def run(user_prompt: str, session: str | None = None) -> str:
    """Run the workflow once on `user_prompt` over the agent servers (already serving). The answer is the first
    Output node by id that answered, else why a dispatcher did not route."""
    prompt = _with_documents(str(user_prompt or DEFAULT_PROMPT or "Hello"))
    nodes = GRAPH["nodes"]
    start = GRAPH["start"]
    out = {}        # node id -> {"source", "text"}: the nodes that ran
    routes = {}     # dispatcher / playbook id -> the child ids its route lets run
    notes = {}      # dispatcher id -> the notes of its route
    requests = {}   # entry id -> what its Workflow node received
    ran = []        # the nodes of workflows used as steps that ran, in order
    unrouted = ""

    def delivers(parent: str, nid: str) -> bool:
        return (parent == start or parent in out) and (parent not in routes or nid in routes[parent])

    def request_of(nid: str) -> str:
        """The original request as node `nid` sees it: never the outer prompt inside a workflow used as a step."""
        return requests.get(NESTED.get(nid, {}).get("prompt_from"), prompt)

    def received(nid: str) -> list:
        """The texts `nid` receives from its parents, a dispatcher standing for its own parents."""
        texts = []
        for p in nodes[nid]["parents"]:
            if not delivers(p, nid):
                continue
            if p == start:
                texts.append(prompt)
            elif nodes[p]["kind"] == "dispatcher":
                texts += received(p)
            elif out[p]["text"]:
                texts.append(out[p]["text"])
        return texts

    async def run_node(nid: str) -> str:
        nonlocal unrouted
        node = nodes[nid]
        match node["kind"]:
            case "entry":
                text = "\n\n".join(received(nid)) or request_of(nid)
                requests[nid] = text
                documents = _documents_block(ENTRIES[nid]["documents"])
                return f"{documents}\n\n---\n\n{text}" if documents else text
            case "exit":
                live = [p for p in node["parents"] if p in out and delivers(p, nid)]
                if len(live) == 1:
                    return out[live[0]]["text"]
                return "\n\n---\n\n".join(
                    f"## \U0001F4C4 {'playbook' if nodes[p]['kind'] == 'playbook' else out[p]['source']}\n\n{out[p]['text']}"
                    for p in live)
        ROUTED_BY.set(next(((nodes[p]["name"], notes.get(p, "")) for p in node["parents"]
                            if p in out and nodes[p]["kind"] == "dispatcher" and nid in routes.get(p, ())), None))
        if node["kind"] == "dispatcher":   # its task, a workflow's entry included
            parents = [p for p in node["parents"] if p != start and delivers(p, nid)]
        else:
            parents = [p for p in node["parents"] if p != start and not (p in out and out[p].get("start_like"))]
        res = await _run_remote_node(nid, node_request(node, request_of(nid), parents, out))
        if res["status"] == "failed":
            raise RuntimeError(res["text"])
        if nid in NESTED and node["kind"] == "agent" and _stop_line(res["text"]):
            raise RuntimeError(_nested_failure(nid, _stop_line(res["text"])))
        if node["kind"] == "dispatcher":
            if res.get("status") == "error":
                line = res["text"].removeprefix("Error:").strip()
                raise DispatcherFailed(_nested_failure(nid, line) if nid in NESTED else res["text"])
            notes[nid] = res.get("notes", "")
            routes[nid] = {res["route"]} if res["route"] else set()
            if not res["route"]:
                unrouted = res["text"]
        if "exit_targets" in node:
            routes[nid] = set(node["exit_targets"].get(res["route"], []))
        return res["text"]

    for layer in GRAPH["layers"]:
        ready = [nid for nid in layer if any(delivers(p, nid) for p in nodes[nid]["parents"])]
        texts = await asyncio.gather(*(run_node(nid) for nid in ready))
        for nid, text in zip(ready, texts):
            out[nid] = {"source": nodes[nid]["name"], "text": text}
            if nodes[nid]["kind"] == "entry":
                out[nid]["start_like"] = not ENTRIES[nid]["documents"]
            if nid in NESTED:
                ran.append(nid)
    for exit_id, entry_id, workflow, name in EXITS:
        if exit_id not in out and entry_id in requests:
            last = next((NESTED[n]["name"] for n in reversed(ran) if NESTED[n]["prompt_from"] == entry_id), name)
            raise RuntimeError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')
    answers = []   # the merge of each Output a branch reached, by node id (numbers held as text)
    for oid, parents in sorted(GRAPH["outputs"].items(), key=lambda kv: (len(kv[0]), kv[0])):
        live = [p for p in parents if delivers(p, oid)]
        if live:
            parts = [out[p]["text"] for p in live if p in out and out[p]["text"]]
            answers.append(parts[0] if len(parts) == 1 else "\n\n---\n\n".join(parts))
    answered = next((a for a in answers if a), None)
    if answered is not None:
        return answered
    return unrouted or (answers[0] if answers else "")'''


def _values(x) -> list:
    return list(x.values()) if isinstance(x, dict) else list(x or [])


def _cfg(node) -> dict:
    return node.get('config') if isinstance(node, dict) and isinstance(node.get('config'), dict) else {}


def _text(value, default: str = '') -> str:
    return php_strval(default if value is None else value)


def _trimmed(value) -> str:
    return _text(value).strip(' \t\n\r\0\x0b')


class MAFWorkflowNodeEmit:

    @staticmethod
    def facts(analyzed: dict) -> dict:
        """{nested, entries, exits}: see the PHP."""
        out = {'nested': {}, 'entries': {}, 'exits': []}
        byId = {php_strval(k): v for k, v in dict(analyzed.get('byId') or {}).items()}
        for id0 in _values(analyzed.get('order')):
            id_ = php_strval(id0)
            cfg = _cfg(byId.get(id_))
            if _text(cfg.get('workflow_name')) == '':
                continue
            name = _trimmed(cfg.get('name')) or _trimmed(cfg.get('agent_name')) or CompiledRuntimeEmit.displayName(analyzed, id_)
            promptFrom = cfg.get('prompt_from')
            out['nested'][id_] = {'workflow': php_strval(cfg['workflow_name']), 'name': name,
                                  'prompt_from': '' if promptFrom is None else php_strval(promptFrom)}
        # Graph order, not run order: the expansion puts an inner workflow's exit before its outer one's.
        for id_, node in byId.items():
            cfg = _cfg(node)
            if node.get('node_type') != 'passthrough':
                continue
            match _text(cfg.get('role')):
                case 'entry':
                    out['entries'][id_] = {'name': _text(cfg.get('name'), 'Workflow'),
                                           'documents': _values((analyzed.get('nestedDocs') or {}).get(id_))}
                case 'exit':
                    out['exits'].append([id_, _text(cfg.get('entry_id')), _text(cfg.get('workflow_name')),
                                         _text(cfg.get('name'), 'Workflow')])
                case _:
                    raise RuntimeError(f'MAF: node {id_} is a passthrough with no role.')
        return out

    @staticmethod
    def has(analyzed: dict) -> bool:
        return any((n or {}).get('node_type') == 'passthrough' for n in _values(analyzed.get('byId')))

    @classmethod
    def docNodes(cls, nodes, analyzed: dict) -> list:
        """The script header's node list: a Workflow node's entry and exit are run, and named for what they are."""
        byId = {php_strval(k): v for k, v in dict(analyzed.get('byId') or {}).items()}
        out = []
        for n in _values(nodes):
            if n['type'] == 'passthrough':
                role = _text(_cfg(byId.get(php_strval(n['id']))).get('role'))
                n = {**n, 'type': f'workflow {role}', 'supported': True}
            out.append(n)
        return out

    @staticmethod
    def documents(analyzed: dict, store) -> tuple:
        """The used workflows' Start documents as package files: (analysis with nestedDocs, files)."""
        files = []
        for id_, node in dict(analyzed.get('byId') or {}).items():
            cfg = _cfg(node)
            if node.get('node_type') != 'passthrough' or cfg.get('role') != 'entry':
                continue
            id_ = php_strval(id_)
            docs = []
            for i, doc in enumerate(_values(cfg.get('documents'))):
                name = _text(doc.get('name'), 'Document')
                if _text(doc.get('mimeType')).startswith('image/'):
                    docs.append({'name': name, 'path': '', 'image': True})
                    continue
                data = None if store is None else store.read(doc)
                if data is None:
                    raise RuntimeError(f'Workflow node "{_text(cfg.get("name"), "Workflow")}": the Start document "{name}" of workflow "'
                                       f'{_text(cfg.get("workflow_name"))}" cannot be copied into the program. '
                                       'Attach it from your online storage, or remove it.')
                data = data.encode('utf-8') if isinstance(data, str) else data
                path = f'start_documents/{id_}_{i}_' + posixpath.basename(php_strval(doc['path']))
                try:
                    files.append({'path': path, 'code': data.decode('utf-8')})
                except UnicodeDecodeError:
                    files.append({'path': path, 'code': base64.b64encode(data).decode('ascii'), 'encoding': 'base64'})
                docs.append({'name': name, 'path': path, 'image': False})
            analyzed['nestedDocs'] = {**(analyzed.get('nestedDocs') or {}), id_: docs}
        return analyzed, files

    @staticmethod
    def target(target: dict, analyzed: dict) -> dict:
        """target with the libraries the copied documents are read with."""
        docs = [d for ds in _values(analyzed.get('nestedDocs')) for d in ds if not d['image']]
        return {**target, 'framework': list(target['framework']) + list(PythonRequirements.documentNames(docs))}

    @staticmethod
    def executors(block: str) -> str:
        """The executors' text, changed for nodes that sit inside a workflow used as a step."""
        block = re.sub(r'RUN_STATE\["user_prompt"\](?! = )', '_request(self.node_id)', block)
        block = block.replace('ad["instructions"]', '_instructions(self.node_id, ad)')
        edits = [
            ('RUN_STATE = {"user_prompt": ""}', 'RUN_STATE = {"user_prompt": "", "requests": {}, "ran": []}'),
            ('        RUN_STATE["user_prompt"] = str(prompt)\n', '        RUN_STATE["user_prompt"] = str(prompt)\n'
             '        RUN_STATE["requests"], RUN_STATE["ran"] = {}, []\n'),
            ('what a code branch below it receives\n', 'what a code branch below it receives\n' + _POST_INIT),
            ('and self._inbox[p].source_name != "Start"]', 'and self._inbox[p].source_name != "Start"\n'
             '                 and not self._inbox[p].start_like]'),
        ]
        for anchor, with_ in edits:
            if block.count(anchor) != 1:
                raise RuntimeError('MAF: the executors no longer match: ' + anchor.strip())
            block = block.replace(anchor, with_)
        return block

    @classmethod
    def block(cls, analyzed: dict) -> str:
        """NESTED / ENTRIES / EXITS and the classes over them, after the executors."""
        f = cls.facts(analyzed)
        classes = _RUNTIME + cls._nestedClass('AgentNodeExecutor') + cls._nestedClass('DispatcherNodeExecutor') \
            + cls._nestedClass('PlaybookNodeExecutor') \
            + (cls._nestedClass('CodeNodeExecutor') if analyzed.get('code') else '')
        return ('# The workflows used as steps, compiled in as they were at compile time.\n'
                'NESTED = ' + json_to_python(obj(f['nested']))
                + '   # node id -> its workflow, its name in a failure, prompt_from (the entry whose input it calls the request)\n'
                'ENTRIES = ' + json_to_python(obj(f['entries'])) + "   # entry id -> the Workflow node's name, its Start documents\n"
                'EXITS = ' + json_to_python(f['exits']) + '   # [exit id, entry id, workflow, node name], inner first\n\n\n'
                + classes.rstrip('\n'))

    @staticmethod
    def _nestedClass(base: str) -> str:
        return (f'\n\nclass Nested{base}({base}):\n'
                f'    """{base} for a node inside a workflow used as a step: a failure names both."""\n\n'
                '    @handler\n'
                '    async def on_parent_output(self, msg: NodeMessage, ctx: WorkflowContext[NodeMessage]) -> None:\n'
                '        try:\n'
                '            await super().on_parent_output(msg, ctx)\n'
                '        except Exception as e:\n'
                '            raise RuntimeError(_nested_failure(self.node_id, e)) from e\n')

    @staticmethod
    def runWorkflow(block: str) -> str:
        """run_workflow: a workflow used as a step that never reached its Output fails the run."""
        anchor = '    ProgressReporter.end(len(_text))\n'
        if block.count(anchor) != 1:
            raise RuntimeError('MAF: run_workflow no longer matches')
        return block.replace(anchor, '    _unreached = _unreached_exit()\n    if _unreached:\n        raise RuntimeError(_unreached)\n' + anchor)

    @staticmethod
    def a2aRunNode(runNode: str) -> str:
        """A node server inside a workflow used as a step: its request's [user_prompt], and a failure answered."""
        anchor = '    ad = AGENTS[nid]\n'
        if runNode.count(anchor) != 1:
            raise RuntimeError('MAF: the A2A run_node no longer matches')
        return runNode.replace(anchor, '    ad = _a2a_settings(nid, request_text)\n').rstrip('\n') + '\n\n\n' + _A2A_SETTINGS

    @classmethod
    def orchestrator(cls, code: str, analyzed: dict) -> str:
        """orchestrator.py: a graph with the entries and exits in it, and a walk that runs them itself."""
        f = cls.facts(analyzed)
        layout = {php_strval(k): v for k, v in CompiledA2AEmit.layout(analyzed).items()}
        startId = _text(analyzed.get('startNodeId'))
        exitNames = {e[0]: e[3] for e in f['exits']}
        parents = {php_strval(k): v for k, v in dict(analyzed.get('parents') or {}).items()}
        playbooks = {php_strval(k): v for k, v in dict(analyzed.get('playbooks') or {}).items()}

        def known(id_: str) -> bool:
            return id_ in layout or id_ in f['entries'] or id_ in exitNames

        def parentsOf(id_: str) -> list:
            keep = [p for p in map(php_strval, _values(parents.get(id_))) if p == startId or known(p)]
            return keep or [startId]

        nodes, layers = {}, []
        for layer in _values(analyzed['layers']):
            ids = [n for n in map(php_strval, _values(layer)) if known(n)]
            for n in ids:
                if n in f['entries']:
                    head = {'kind': 'entry', 'name': f['entries'][n]['name']}
                elif n in exitNames:
                    head = {'kind': 'exit', 'name': exitNames[n]}
                else:
                    head = {'kind': layout[n]['kind'], 'name': layout[n]['display']}
                nodes[n] = {**head, 'parents': parentsOf(n)}
                targets = (playbooks.get(n) or {}).get('exit_targets')
                if targets is not None:
                    nodes[n]['exit_targets'] = targets
            if ids:
                layers.append(ids)
        outputs = {php_strval(i): parentsOf(php_strval(i)) for i, node in dict(analyzed['byId']).items()
                   if WorkflowGraphAnalyzer.typeOf(node) == 'output'}
        graph = {'start': startId, 'layers': layers, 'nodes': obj(nodes), 'outputs': obj(outputs)}
        tables = ('GRAPH = ' + json_to_python(graph) + "   # the canvas: layers, each node's kind and parents, the Outputs\n"
                  '# The workflows used as steps, compiled in as they were at compile time.\n'
                  'NESTED = ' + json_to_python(obj(f['nested'])) + '   # node id -> workflow, name in a failure, prompt_from\n'
                  'ENTRIES = ' + json_to_python(obj(f['entries'])) + '   # entry id -> name, Start documents\n'
                  'EXITS = ' + json_to_python(f['exits']) + '   # [exit id, entry id, workflow, node name], inner first\n')

        graphEnd = "# the canvas: layers, each node's kind and parents\n"
        start_ = code.find('\nGRAPH = ')
        to = code.find(graphEnd)
        run = code.find('async def run(user_prompt: str')
        main = code.find('def main() -> None:\n')
        if min(start_, to, run, main) < 0:
            raise RuntimeError('MAF: the A2A orchestrator no longer matches its graph walk')
        return code[:start_ + 1] + tables + code[to + len(graphEnd):run] + _WALK + '\n\n' + code[main:]

    @classmethod
    def readme(cls, files, analyzed: dict) -> list:
        """README.md and ARCHITECTURE.md: which workflows are compiled in, as they were at compile time."""
        facts = cls.facts(analyzed)
        names = list(dict.fromkeys(n['workflow'] for n in facts['nested'].values()))
        if not names:
            return files
        # The README's step list knows no Workflow node: its entry and exit would read as agents.
        labels = list(dict.fromkeys(e['name'] for e in facts['entries'].values()))
        listed = ', '.join(f'`{n}`' for n in names)
        section = (f'\n## Workflows used as steps\n\n{listed} '
                   + ('is compiled into this program as it was' if len(names) == 1 else 'are compiled into this program as they were')
                   + f' at compile time. To pick up later changes to {listed}, compile this workflow again.\n')
        design = ('\nA workflow used as a step is a `WorkflowEntryExecutor`, `Nested*` executors over its nodes and a '
                  '`WorkflowExitExecutor` (in an A2A package the orchestrator runs the entry and the exit itself).\n')
        out = []
        for f in _values(files):
            match f['path']:
                case 'README.md':
                    code = f['code']
                    for n in labels:
                        code = code.replace(f'**{n}** -- agent.\n', f'**{n}** -- a workflow used as a step.\n')
                    f = {**f, 'code': code + section}
                case 'ARCHITECTURE.md':
                    f = {**f, 'code': f['code'] + section + design}
            out.append(f)
        return out
