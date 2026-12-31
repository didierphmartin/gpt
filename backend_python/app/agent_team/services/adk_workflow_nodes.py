"""Workflow nodes (a workflow used as one step, WorkflowNodeGraph) in ADK programs: what the graph says about them,
and the Python they add. A graph without one gets nothing from here: its program is the same as before.

Port of backend/src/AgentTeam/Services/ADKWorkflowNodes.php; the constants are its nowdocs byte for byte.
"""
# ruff: noqa: E501
from __future__ import annotations

import re

from app.agent_team.services.compiler_php import json_to_python, obj, py_str
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.support.phpcompat import php_strval

_TRIM = ' \t\n\r\x00\x0b'

RUNTIME = r'''class WorkflowStepError(RuntimeError):
    """A failure inside a workflow used as a step, worded as the SynergyAI server words it."""


def _step_failed(workflow: str, node: str, error: str) -> WorkflowStepError:
    line = next((ln.strip() for ln in str(error).splitlines() if ln.strip()), "").removeprefix("Error:").strip()
    return WorkflowStepError(f'Workflow "{workflow}" failed at "{node}"' + (f": {line}" if line else ""))


def _with_envelope(entry: dict, envelope: dict | None) -> dict:
    """A code node's parent entry with the text, data and files its sender passed on."""
    if not envelope:
        return entry
    entry = {**entry, "text": envelope.get("text", ""), "data": envelope.get("data")}
    if envelope.get("files"):
        entry["files"] = list(envelope["files"])
    return entry


def _code_envelope(result: dict, text: str) -> dict:
    given = result.get("envelope") or {}
    return {"text": text, "data": given.get("data"), "files": list(given.get("files") or [])}


def _workflow_documents(documents: list) -> str:
    """The Start documents of a workflow used as a step, as its Start puts them before its input."""
    parts = []
    for doc in documents:
        name, path = doc.get("name", "Document"), doc.get("path", "")
        if str(doc.get("mimeType", "")).startswith("image/"):
            continue
        if path and not os.path.isabs(path):
            path = os.path.join(PACKAGE_DIR, path)   # start_documents/ in the package
        try:
            parts.append(f"### {name}\n```\n{_convert_doc_to_markdown(path)}\n```\n")
        except Exception:
            parts.append(f"### {name}\n[Error: Could not read document]\n")
    return "\n".join(["## Attached Documents\n"] + parts) if parts else ""


class _EntryStep(BaseAgent):
    """The start of a workflow used as a step: passes on what the Workflow node received, after that workflow's Start
    documents. The input is also the request that workflow's nodes see (state["prompt_<id>"]), never the outer one."""
    node_id: str = ""
    display: str = ""
    source_keys: list = []     # parent state keys, in canvas order
    prompt_key: str = "user_prompt"
    documents: list = []

    async def _run_async_impl(self, ctx):
        st = ctx.session.state
        _rec_node_start(self.node_id, self.display, "passthrough")
        texts = [str(st.get(k, "")) for k in self.source_keys]
        text = "\n\n".join(t for t in texts if t) or str(st.get(self.prompt_key, st.get("user_prompt", "")))
        docs = _workflow_documents(self.documents)
        out = docs + "\n\n---\n\n" + text if docs else text
        _rec_node_complete(self.node_id, self.display, "passthrough", output=out)
        yield Event(
            author=self.name,
            content=types.Content(role="model", parts=[types.Part(text=out)]),
            actions=EventActions(state_delta={"node_" + self.node_id: out, "prompt_" + self.node_id: text}),
            turn_complete=True,
        )


class _ExitStep(BaseAgent):
    """The end of a workflow used as a step, by the Output rule: a lone parent's text verbatim (its data and files
    with it), several as "## source" blocks."""
    node_id: str = ""
    display: str = ""
    sources: list = []       # [[parent_state_key, source name], ...] in canvas order
    took: dict = {}          # parent key -> [route key, exits leading here]

    async def _run_async_impl(self, ctx):
        st = ctx.session.state
        _rec_node_start(self.node_id, self.display, "passthrough")
        got = [(k, name) for k, name in self.sources
               if k in st and (k not in self.took or st.get(self.took[k][0]) in self.took[k][1])]
        if len(got) == 1:
            text = str(st.get(got[0][0], ""))
        else:
            text = "\n\n---\n\n".join(f"## 📄 {name}\n\n{st.get(k, '')}" for k, name in got)
        lone = st.get("envelope_" + got[0][0].removeprefix("node_")) if len(self.sources) == 1 and got else None
        envelope = {**lone, "text": text} if lone else None
        _rec_node_complete(self.node_id, self.display, "passthrough", output=text)
        yield Event(
            author=self.name,
            content=types.Content(role="model", parts=[types.Part(text=text)]),
            actions=EventActions(state_delta={"node_" + self.node_id: text, "envelope_" + self.node_id: envelope}),
            turn_complete=True,
        )


def _sees_workflow_input(agent, key: str) -> None:
    """Every model call of a node inside a workflow used as a step gets what that workflow received as its user
    message (its own tool rounds are kept): never the outer run's prompt or the outer nodes' turns."""
    def _before(callback_context, llm_request):
        state = callback_context.state
        if key in state:
            turns = llm_request.contents
            own = next((i for i, c in enumerate(turns) if c.role == "model"), len(turns))
            llm_request.contents = [types.Content(role="user", parts=[types.Part(text=str(state[key]))])] + turns[own:]
        return None

    if isinstance(agent, LlmAgent):
        agent.before_model_callback = _before
    for sub in agent.sub_agents:
        if not isinstance(sub, _InWorkflow):
            _sees_workflow_input(sub, key)


class _InWorkflow(BaseAgent):
    """A node of a workflow used as a step: it sees that workflow's input, and its failure names the workflow."""
    node_id: str = ""
    kind: str = ""          # "agent", "playbook" (no exits: a run that does not resolve fails it) or ""
    workflow: str = ""
    display: str = ""
    prompt_key: str = ""

    async def _run_async_impl(self, ctx):
        _sees_workflow_input(self.sub_agents[0], self.prompt_key)
        try:
            async for ev in self.sub_agents[0].run_async(ctx):
                yield ev
        except WorkflowStepError:
            raise
        except Exception as e:
            raise _step_failed(self.workflow, self.display,
                               str(e).removeprefix(f"code node {self.display!r} failed: ")) from e
        text = str(ctx.session.state.get("node_" + self.node_id, ""))
        match self.kind:
            case "agent":
                lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
                if lines and lines[-1].startswith("STOP:"):
                    raise _step_failed(self.workflow, self.display, lines[-1])
            case "playbook" if ctx.session.state.get("route_" + self.node_id) == "failed":
                status = text.rstrip().rsplit("[playbook run: ", 1)[-1].rstrip("]")
                raise _step_failed(self.workflow, self.display, f"playbook node failed: {status}")


def _check_workflow_ends(state, steps: list) -> None:
    """A workflow used as a step that ran must have reached its Output (steps: WORKFLOW_STEPS)."""
    for exit_id, entry_id, workflow, name, nodes in steps:
        if "node_" + exit_id in state or "node_" + entry_id not in state:
            continue
        last = next((nodes[n] for n in reversed(_RUN["ran"]) if n in nodes), name)
        raise WorkflowStepError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')'''

PARENTS_FROM = r'''        parents = [{"name": name, "text": str(st.get(key, "")), "start": bool(is_start)}
                   for key, name, is_start in self.parents if key in st]
        value = CODE_HARNESS.decode_input(parents, str(st.get("user_prompt", "")))'''

PARENTS_TO = r'''        parents = [_with_envelope({"name": name, "text": str(st.get(key, "")), "start": bool(is_start)},
                                  st.get("envelope_" + key.removeprefix("node_")))
                   for key, name, is_start in self.parents if key in st]
        value = CODE_HARNESS.decode_input(parents, str(st.get(self.prompt_key, st.get("user_prompt", ""))))'''

A2A_STEPS = r'''class WorkflowStepError(RuntimeError):
    """A failure inside a workflow used as a step, worded as the SynergyAI server words it."""


def _step_failed(workflow: str, node: str, error: str) -> WorkflowStepError:
    line = next((ln.strip() for ln in str(error).splitlines() if ln.strip()), "").removeprefix("Error:").strip()
    return WorkflowStepError(f'Workflow "{workflow}" failed at "{node}"' + (f": {line}" if line else ""))


def _workflow_documents(documents: list) -> str:
    """The Start documents of a workflow used as a step, as its Start puts them before its input."""
    parts = []
    for doc in documents:
        name, path = doc.get("name", "Document"), doc.get("path", "")
        if str(doc.get("mimeType", "")).startswith("image/"):
            continue
        if path and not os.path.isabs(path):
            path = os.path.join(_HERE, path)
        try:
            parts.append(f"### {name}\n```\n{_convert_doc_to_markdown(path)}\n```\n")
        except Exception:
            parts.append(f"### {name}\n[Error: Could not read document]\n")
    return "\n".join(["## Attached Documents\n"] + parts) if parts else ""


def _pass_step(nid: str, node: dict, prompt: str, prompts: dict, out: dict, routes: dict) -> str:
    """The entry (what the Workflow node received, after the used workflow's Start documents; also the request its
    nodes see) or the exit (the Output rule) of a workflow used as a step."""
    match node["kind"]:
        case "entry":
            text = "\n\n".join(out[p]["text"] for p in node["takes"] if p in out and out[p]["text"])
            text = text or prompts.get(node["from"], prompt)
            prompts[nid] = text
            docs = _workflow_documents(node["documents"])
            return docs + "\n\n---\n\n" + text if docs else text
        case _:
            got = [(p, name) for p, name in node["sources"] if p in out and (p not in routes or nid in routes[p])]
            if len(got) == 1:
                return out[got[0][0]]["text"]
            return "\n\n---\n\n".join(f"## 📄 {name}\n\n{out[p]['text']}" for p, name in got)


async def run(user_prompt: str, session: str | None = None) -> str:
'''

A2A_REQUEST_FROM = r'''        request = node_request(node, prompt, [p for p in node["parents"] if p != GRAPH["start"]], out)
        res = await _run_remote_node(nid, request)
'''

A2A_REQUEST_TO = r'''        if node["kind"] in ("entry", "exit"):
            return _pass_step(nid, node, prompt, prompts, out, routes)
        asked = prompts.get(node.get("from"), prompt)   # inside a workflow used as a step: what that step received
        request = node_request(node, asked, [p for p in node["parents"] if p != GRAPH["start"]], out)
        try:
            res = await _run_remote_node(nid, request)
        except Exception as e:
            if "workflow" not in node:
                raise
            raise _step_failed(node["workflow"], node["display"], str(e)) from e
        if "workflow" in node:
            if res.get("status") == "error":   # its dispatcher failed
                raise _step_failed(node["workflow"], node["display"], res["text"])
            lines = [ln.strip() for ln in res["text"].splitlines() if ln.strip()]
            match node["kind"]:
                case "agent" if lines and lines[-1].startswith("STOP:"):
                    raise _step_failed(node["workflow"], node["display"], lines[-1])
                case "playbook" if "exit_targets" not in node and lines and lines[-1].startswith("[playbook run: ") \
                        and lines[-1] != "[playbook run: resolved]":
                    status = lines[-1].removeprefix("[playbook run: ").rstrip("]")
                    raise _step_failed(node["workflow"], node["display"], f"playbook node failed: {status}")
'''

A2A_ENDS = r'''    for exit_id, entry_id, workflow, name in GRAPH["steps"]:   # a workflow that ran must have reached its Output
        if exit_id not in out and entry_id in out:
            inside = [n for n in out if nodes[n].get("from") == entry_id]
            last = nodes[inside[-1]].get("display", nodes[inside[-1]]["name"]) if inside else name
            raise WorkflowStepError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')
    if GRAPH["output"]:
'''


def _d(v) -> dict:
    return v if isinstance(v, dict) else {}


def _l(v) -> list:
    if isinstance(v, dict):
        return list(v.values())
    return list(v) if isinstance(v, (list, tuple)) else []


def _s(v) -> str:
    return '' if v is None else php_strval(v)


def _config(analyzed: dict, id_: str) -> dict:
    return _d(_d(_d(analyzed.get('byId')).get(id_)).get('config'))


def _given(analyzed: dict, key: str, id_: str) -> bool:
    return _d(analyzed.get(key)).get(id_) is not None


class ADKWorkflowNodes:

    @staticmethod
    def passthroughs(analyzed: dict) -> dict:
        """{id: {role, name, workflow, documents, entry_id, prompt_from}} of the entry and exit steps."""
        out: dict = {}
        for id_, node in _d(analyzed.get('byId')).items():
            if WorkflowGraphAnalyzer.typeOf(node) != 'passthrough':
                continue
            c = _d(node.get('config'))
            out[_s(id_)] = {'role': _s(c.get('role')), 'name': _s(c.get('name') if c.get('name') is not None else 'Workflow'),
                            'workflow': _s(c.get('workflow_name')), 'documents': _l(c.get('documents')),
                            'entry_id': _s(c.get('entry_id')), 'prompt_from': _s(c.get('prompt_from'))}
        return out

    @classmethod
    def used(cls, analyzed: dict) -> bool:
        return cls.passthroughs(analyzed) != {}

    @classmethod
    def isRole(cls, analyzed: dict, id_: str, role: str) -> bool:
        return (cls.passthroughs(analyzed).get(id_) or {}).get('role', '') == role

    @staticmethod
    def promptKey(analyzed: dict, id_: str, own: str = 'user_prompt') -> str:
        """The state key holding the request node id_ sees: what its workflow's entry received, else the run's own."""
        from_ = _s(_config(analyzed, id_).get('prompt_from'))
        return own if from_ == '' else 'prompt_' + from_

    @staticmethod
    def isInside(analyzed: dict, id_: str) -> bool:
        """A node copied from a used workflow that can fail: an agent, a code node or a playbook."""
        return (_s(_config(analyzed, id_).get('prompt_from')) != ''
                and any(_given(analyzed, k, id_) for k in ('agents', 'code', 'playbooks')))

    @staticmethod
    def serverName(analyzed: dict, id_: str) -> str:
        """A node's name as the server runner names it in a failure."""
        c = _config(analyzed, id_)
        return (_s(c.get('name')).strip(_TRIM) or _s(c.get('agent_name')).strip(_TRIM)
                or WorkflowGraphAnalyzer.typeOf(_d(analyzed.get('byId')).get(id_) or {}))

    @classmethod
    def logName(cls, analyzed: dict, id_: str, name: str) -> str:
        """"W › b1": the name of a node of a used workflow in the program's logs."""
        path = _l(_config(analyzed, id_).get('path'))
        if not path or id_ in cls.passthroughs(analyzed):
            return name
        return ' › '.join(_s(p) for p in path) + ' › ' + name

    @classmethod
    def sourceName(cls, analyzed: dict, id_: str) -> str:
        """The source heading an exit (the Output rule) gives a parent, as the server runner does."""
        if _given(analyzed, 'agents', id_):
            return _s(analyzed['agents'][id_]['name'])
        step = cls.passthroughs(analyzed).get(id_)
        return step['name'] if step else WorkflowGraphAnalyzer.typeOf(_d(analyzed.get('byId')).get(id_) or {})

    @classmethod
    def dispatchMenus(cls, analyzed: dict) -> dict:
        """WorkflowGraphAnalyzer's dispatch menus, plus the Workflow nodes (their entry steps) on a dispatcher's
        links, in edge order: the server routes to them by their name too (DispatchRouting::targets)."""
        menus = WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']
        pass_ = cls.passthroughs(analyzed)
        if not pass_:
            return menus
        menus = {_s(k): v for k, v in _d(menus).items()}
        for did in _l(analyzed.get('order')):
            did = _s(did)
            node = _d(analyzed.get('byId')).get(did) or {}
            if (WorkflowGraphAnalyzer.typeOf(node) not in ('agent', 'agent-template')
                    or _s(_d(node.get('config')).get('agent_type')) != 'dispatcher'):
                continue
            known = {_s(t['id']): t for t in _l(menus.get(did))}
            targets = []
            for e in _l(analyzed.get('edges')):
                if _s(e.get('from')) != did:
                    continue
                to = _s(e['to'])
                if to in known:
                    targets.append(known[to])
                elif (pass_.get(to) or {}).get('role', '') == 'entry':
                    targets.append({'id': to, 'name': pass_[to]['name']})
            if targets:
                menus[did] = targets
        return menus

    @classmethod
    def forRecording(cls, analyzed: dict, menus: dict) -> dict:
        """The analysis as the run events' shared code must read it: a dispatcher whose only branches are Workflow
        nodes is still a dispatcher that records itself (a stand-in code branch, outside the order, says so)."""
        out = dict(analyzed)
        byId = dict(_d(analyzed.get('byId')))
        code = dict(_d(analyzed.get('code')))
        edges = list(_l(analyzed.get('edges')))
        for did, targets in menus.items():
            for t in targets:
                if cls.isRole(analyzed, _s(t['id']), 'entry'):
                    stand = f"w{t['id']}"
                    byId[stand] = {'node_type': 'code', 'config': {'name': t['name']}}
                    code[stand] = {'display': t['name']}
                    edges.append({'from': _s(did), 'to': stand})
        out['byId'], out['code'], out['edges'] = byId, code, edges
        return out

    @classmethod
    def workflowNames(cls, analyzed: dict) -> list:
        """The used workflows' names, in the order their steps appear."""
        return list(dict.fromkeys(p['workflow'] for p in cls.passthroughs(analyzed).values()))

    @classmethod
    def compiledInNote(cls, analyzed: dict) -> str:
        """The note the module docstring and the README carry."""
        names = ', '.join('"' + n + '"' for n in cls.workflowNames(analyzed))
        return (f'The workflows used as steps ({names}) are compiled in as they were at compile time:\n'
                f'compile "{_s(analyzed["workflow"]["name"])}" again to pick up later changes to them.')

    @classmethod
    def withReadmeNote(cls, files: list, analyzed: dict) -> list:
        """The package files with the README saying which workflows are compiled in (before "## Run")."""
        if not cls.used(analyzed):
            return files
        note = '## Workflows compiled in\n\n' + cls.compiledInNote(analyzed) + '\n\n'
        # "What this workflow does" lists the entry and exit steps as agents: say what they are.
        lines = []
        pass_ = cls.passthroughs(analyzed)
        rows = [n for n in WorkflowGraphAnalyzer.docNodesFromAnalyzed(analyzed) if (n.get('type') or '') not in ('start', 'output')]
        for i, row in enumerate(rows):
            p = pass_.get(_s(row['id']))
            if p:
                head = f"{i + 1}. **{row['name']}** -- "
                lines.append((f'\n{head}agent.\n', f"\n{head}the {'start' if p['role'] == 'entry' else 'end'}"
                              f" of workflow \"{p['workflow']}\", used as one step.\n"))
        out = []
        for f in _l(files):
            if f['path'] == 'README.md':
                code = f['code']
                for from_, to in lines:
                    code = code.replace(from_, to)
                at = code.find('## Run\n')
                f = {**f, 'code': code + '\n' + note if at < 0 else code[:at] + note + code[at:]}
            out.append(f)
        return out

    @staticmethod
    def patch(block: str, from_: str, to: str) -> str:
        """A replace that fails loudly when the block it edits no longer has the text."""
        if block.count(from_) != 1:
            raise RuntimeError('ADK: a runtime block the Workflow nodes change no longer matches: ' + from_)
        return block.replace(from_, to)

    @classmethod
    def headerBlock(cls, header: str) -> str:
        """_agent_instruction with [user_prompt] filled per workflow: the request that node sees."""
        header = cls.patch(header, 'def _agent_instruction(prompt: str, parent_keys: list):',
                           'def _agent_instruction(prompt: str, parent_keys: list, prompt_key: str = "raw_prompt"):')
        return cls.patch(header, r'"prefer your tools for current data over memory.\n\n" + prompt)',
                         r'"prefer your tools for current data over memory.\n\n"' + '\n'
                         + '                + (prompt.replace("[user_prompt]", str(ctx.state.get(prompt_key, ""))) if prompt_key in ctx.state else prompt))')

    @classmethod
    def codeAgentBlock(cls, block: str) -> str:
        """_CodeAgent: the request of its workflow, and the data and files a code node passes on."""
        block = cls.patch(block, '    node_id: str = ""\n', '    node_id: str = ""\n    prompt_key: str = "user_prompt"   # the request it sees\n')
        block = cls.patch(block, PARENTS_FROM, PARENTS_TO)
        return cls.patch(block, '"route_" + self.node_id: res["route"]}),',
                         '"route_" + self.node_id: res["route"],' + '\n'
                         + '                                             "envelope_" + self.node_id: _code_envelope(res, text)}),')

    @classmethod
    def playbookAgentBlock(cls, block: str) -> str:
        block = cls.patch(block, '    source_keys: list = []     # parent state keys, in canvas order\n',
                          '    source_keys: list = []     # parent state keys, in canvas order\n    prompt_key: str = "user_prompt"   # the request it sees\n')
        return cls.patch(block, 'ctx.session.state.get("user_prompt", ""))',
                         'ctx.session.state.get(self.prompt_key, ctx.session.state.get("user_prompt", "")))')

    @classmethod
    def dispatcherAgentBlock(cls, block: str) -> str:
        block = cls.patch(block, "    task_keys: list = []     # [[parent state key, parent name]] in canvas order, Start left out; \"\" = a workflow's entry\n",
                          "    task_keys: list = []     # [[parent state key, parent name]] in canvas order, Start left out; \"\" = a workflow's entry\n"
                          '    prompt_key: str = "user_prompt"   # the request it sees\n')
        return cls.patch(block, 'request = str(st.get("user_prompt", ""))',
                         'request = str(st.get(self.prompt_key, st.get("user_prompt", "")))')

    @staticmethod
    def runtimeBlock() -> str:
        return RUNTIME

    @classmethod
    def stepsBlock(cls, analyzed: dict, parents: dict, took: dict) -> str:
        """The entry and exit instances, for the assembly section. parents: id => codeParents() rows."""
        def plain(s: str) -> str:
            return s.replace('\n', ' ').replace('"', "'")

        out = []
        for id_, p in cls.passthroughs(analyzed).items():
            head = (f"# {'Start' if p['role'] == 'entry' else 'Output'} of workflow {plain(p['workflow'])}"
                    f" used as the step {plain(p['name'])}\n")
            if p['role'] == 'entry':
                keys = ', '.join(py_str(r[0]) for r in parents[id_])
                docs = json_to_python(p['documents']) if p['documents'] else '[]'
                out.append(head + f'node_{id_} = _EntryStep(name="node_{id_}", node_id="{id_}", display=' + py_str(p['name'])
                           + f', source_keys=[{keys}], prompt_key=' + py_str(cls.promptKey(analyzed, id_)) + f', documents={docs})')
                continue
            sources = ['[' + py_str('node_' + _s(x)) + ', ' + py_str(cls.sourceName(analyzed, _s(x))) + ']'
                       for x in _l(_d(analyzed.get('parents')).get(id_))]
            tookPy = ', took=' + json_to_python(obj(took[id_])) if took.get(id_) else ''
            out.append(head + f'node_{id_} = _ExitStep(name="node_{id_}", node_id="{id_}", display=' + py_str(p['name'])
                       + ', sources=[' + ', '.join(sources) + f']{tookPy})')
        return '\n\n'.join(out)

    @classmethod
    def stepsTable(cls, analyzed: dict) -> str:
        """WORKFLOW_STEPS = [[exit id, entry id, workflow, step name, {node id: name}]] for _check_workflow_ends."""
        rows = []
        for id_, p in cls.passthroughs(analyzed).items():
            if p['role'] != 'exit':
                continue
            nodes = []
            for nid, node in _d(analyzed.get('byId')).items():
                c = _d(node.get('config'))
                if _s(c.get('prompt_from')) == p['entry_id']:
                    nodes.append(py_str(_s(nid)) + ': ' + py_str(_s(c.get('name')).strip(_TRIM)
                                 or _s(c.get('agent_name')).strip(_TRIM) or _s(nid)))
            rows.append('[' + py_str(id_) + ', ' + py_str(p['entry_id']) + ', ' + py_str(p['workflow']) + ', '
                        + py_str(p['name']) + ', {' + ', '.join(nodes) + '}]')
        return ('# The workflows used as steps: exit id, entry id, workflow, step name, its nodes (id: name).\n'
                + 'WORKFLOW_STEPS = [' + ', '.join(rows) + ']')

    @classmethod
    def wrapper(cls, analyzed: dict, id_: str, var: str, dispatcher: bool) -> str:
        """`wf_<id> = _InWorkflow(...)` around var, the node's agent or its dispatcher."""
        c = _config(analyzed, id_)
        kind = ''
        if not dispatcher:
            if _given(analyzed, 'playbooks', id_):
                kind = '' if _given(analyzed, 'playbookExits', id_) else 'playbook'
            elif _given(analyzed, 'agents', id_):
                kind = 'agent'
        return (f'wf_{id_} = _InWorkflow(name="wf_{id_}", node_id="{id_}", kind="{kind}", workflow=' + py_str(_s(c.get('workflow_name')))
                + ', display=' + py_str(cls.serverName(analyzed, id_)) + ', prompt_key=' + py_str(cls.promptKey(analyzed, id_))
                + f', sub_agents=[{var}])')

    @classmethod
    def orchestrator(cls, code: str, analyzed: dict, layout: dict) -> str:
        """A2A: the orchestrator walks the entry and exit steps itself (they have no agent server), and the nodes of
        a used workflow get its input as their request. code is the shared orchestrator; its GRAPH line and node
        runner change."""
        if not cls.used(analyzed):
            return code
        pass_ = cls.passthroughs(analyzed)
        menus = _d(analyzed.get('dispatchMenus'))
        start = _s(analyzed.get('startNodeId'))
        layout = {_s(k): v for k, v in layout.items()}

        def walked(p: str) -> bool:
            return p == start or p in layout or p in pass_

        def eff(id_: str) -> list:
            keep = [p for p in map(_s, _l(_d(analyzed.get('parents')).get(id_))) if walked(p)]
            return keep or ([start] if start != '' else [])

        # What an entry takes: its parents, a dispatcher standing for its own parents.
        def takes(id_: str, seen: frozenset = frozenset()) -> list:
            out: list = []
            for p in eff(id_):
                if p == start:
                    continue
                if p in menus:
                    if p not in seen:
                        out += takes(p, seen | {p})
                else:
                    out.append(p)
            return out

        nodes: dict = {}
        layers: list = []
        for layer in _l(analyzed['layers']):
            ids = [n for n in map(_s, _l(layer)) if n in layout or n in pass_]
            for n in ids:
                from_ = _s(_config(analyzed, n).get('prompt_from'))
                if n in pass_:
                    p = pass_[n]
                    node = {'kind': p['role'], 'name': p['name'], 'parents': eff(n), 'from': p['prompt_from']}
                    if p['role'] == 'entry':
                        node['takes'] = takes(n)
                        node['documents'] = p['documents']
                    else:
                        node['sources'] = [[x, cls.sourceName(analyzed, x)] for x in eff(n)]
                else:
                    node = {'kind': layout[n]['kind'], 'name': layout[n]['display'], 'parents': eff(n)}
                    targets = _d(_d(analyzed.get('playbooks')).get(n)).get('exit_targets')
                    if targets is not None:
                        node['exit_targets'] = targets
                    if from_ != '':
                        node.update({'from': from_, 'workflow': _s(_config(analyzed, n).get('workflow_name')),
                                     'display': cls.serverName(analyzed, n)})
                nodes[n] = node
            if ids:
                layers.append(ids)
        outId = next((_s(id_) for id_, node in _d(analyzed.get('byId')).items()
                      if WorkflowGraphAnalyzer.typeOf(node) == 'output'), '')
        steps = [[id_, p['entry_id'], p['workflow'], p['name']] for id_, p in pass_.items() if p['role'] == 'exit']
        graph = {'start': start, 'output': outId, 'output_parents': eff(outId) if outId != '' else [],
                 'sinks': layers[-1] if outId == '' and layers else [], 'layers': layers, 'nodes': obj(nodes),
                 'steps': steps}
        line = 'GRAPH = ' + json_to_python(graph) + "   # the canvas: layers, each node's kind and parents"
        code, count = re.subn(r"^GRAPH = .*?   # the canvas: layers, each node's kind and parents$", lambda m: line,
                              code, count=1, flags=re.M | re.S)
        if count != 1:
            raise RuntimeError("ADK A2A: the orchestrator's GRAPH line no longer matches")
        code = cls.patch(code, 'async def run(user_prompt: str, session: str | None = None) -> str:\n', A2A_STEPS)
        code = cls.patch(code, '    routes = {}     # dispatcher id -> the child ids its route lets run\n',
                         '    routes = {}     # dispatcher id -> the child ids its route lets run\n'
                         '    prompts = {}    # entry id -> what that workflow used as a step received\n')
        code = cls.patch(code, A2A_REQUEST_FROM, A2A_REQUEST_TO)
        return cls.patch(code, '    if GRAPH["output"]:\n', A2A_ENDS)
