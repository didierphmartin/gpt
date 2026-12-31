"""NOOA's side of Workflow nodes (nested workflows, spec 2026-12-12-workflow-node-design): the twin of
NOOAWorkflowSteps.php. The graph the generator reads is already expanded: a passthrough entry, the used workflow's
nodes (config.prompt_from, config.path), a passthrough exit. The program follows the server runner. A graph without
Workflow nodes is compiled exactly as before.
"""
from __future__ import annotations

import re

from app.agent_team.services.compiler_php import PhpObj, json_to_python, py_str
from app.agent_team.services.lang_graph_package import LangGraphPackage
from app.agent_team.services.workflow_graph_analyzer import WorkflowGraphAnalyzer
from app.support.phpcompat import php_intval, php_strval

# What a prompt_from node's instructions may say for "the user's request" (PromptTemplateProcessor).
PLACEHOLDER = '[user_prompt]'
_TRIM = ' \t\n\r\x00\x0b'

# The Python text blocks, copied verbatim from NOOAWorkflowSteps.php's nowdocs.
RUNTIME_PY = '\n'.join([
    "class WorkflowSteps:",
    "    \"\"\"A workflow used as a step of this one (a Workflow node), compiled in: its entry and exit, and how its",
    "    failures are worded -- the SynergyAI server runner's rules.\"\"\"",
    "",
    "    @staticmethod",
    "    def documents(docs: list) -> str:",
    "        \"\"\"The used workflow's Start documents, as its Start puts them before its input ('' without any).\"\"\"",
    "        parts, images = [\"## Attached Documents\\n\"], 0",
    "        for doc in docs:",
    "            if doc.get(\"mimeType\", \"\").startswith(\"image/\"):",
    "                images += 1",
    "                continue",
    "            path = doc.get(\"path\", \"\")",
    "            if path and not os.path.isabs(path):",
    "                path = os.path.join(_HERE, path)",
    "            try:",
    "                content = _convert_doc_to_markdown(path)",
    "                if content:",
    "                    parts.append(f\"### {doc['name']}\\n```\\n{content}\\n```\\n\")",
    "            except Exception as e:",
    "                print(f\"[warn] document {doc['name']!r} could not be read: {e}\", flush=True)",
    "                parts.append(f\"### {doc['name']}\\n[Error: Could not read document]\\n\")",
    "        if images:",
    "            parts.append(f\"\\n_Note: {images} image(s) attached (processed separately if model supports vision)_\\n\")",
    "        return \"\\n\".join(parts) if len(parts) > 1 else \"\"",
    "",
    "    @staticmethod",
    "    def received(nodes: dict, parents: list, texts: dict, routes: dict, seen: frozenset = frozenset()) -> list:",
    "        \"\"\"The texts an entry received from the parents that ran; a dispatcher that routed stands for its own.\"\"\"",
    "        got = []",
    "        for p in parents:",
    "            if p not in texts or p in seen:",
    "                continue",
    "            if nodes.get(p, {}).get(\"kind\") == \"dispatcher\" and routes.get(p):",
    "                got += WorkflowSteps.received(nodes, nodes[p][\"parents\"], texts, routes, seen | {p})",
    "            elif texts[p]:",
    "                got.append(texts[p])",
    "        return got",
    "",
    "    @staticmethod",
    "    def entry_output(node: dict, request: str) -> str:",
    "        \"\"\"What the entry passes on: what the Workflow node received, after the used workflow's Start documents.\"\"\"",
    "        docs = WorkflowSteps.documents(node.get(\"documents\", []))",
    "        return docs + \"\\n\\n---\\n\\n\" + request if docs else request",
    "",
    "    @staticmethod",
    "    def exit_output(nodes: dict, nid: str, texts: dict, routes: dict) -> str:",
    "        \"\"\"What the exit passes on (the used workflow's Output): one sender's output as it is, several under",
    "        their names. A sender that took another exit is left out.\"\"\"",
    "        inputs = []",
    "        for p in dict.fromkeys(nodes[nid][\"parents\"]):",
    "            kind = nodes.get(p, {}).get(\"kind\", \"start\")",
    "            if p not in texts or (kind != \"dispatcher\" and p in routes and nid not in routes[p]):",
    "                continue",
    "            source = kind if kind in (\"start\", \"code\", \"playbook\") else nodes[p][\"name\"]",
    "            inputs.append((source, texts[p]))",
    "        if len(inputs) == 1:",
    "            return inputs[0][1]",
    "        return \"\\n\\n---\\n\\n\".join(f\"## 📄 {source}\\n\\n{text}\" for source, text in inputs)",
    "",
    "    @staticmethod",
    "    def stop_line(text: str) -> str:",
    "        \"\"\"The reply's last non-empty line when it starts with `STOP:` (the node failed), else ''.\"\"\"",
    "        lines = [ln.strip() for ln in str(text).splitlines() if ln.strip()]",
    "        return lines[-1] if lines and lines[-1].startswith(\"STOP:\") else \"\"",
    "",
    "    @staticmethod",
    "    def failure(node: dict, error) -> RuntimeError:",
    "        \"\"\"A node of the used workflow failed: Workflow \"<B>\" failed at \"<node>\": <its first line>.\"\"\"",
    "        line = next((ln.strip() for ln in str(error).splitlines() if ln.strip()), \"\")",
    "        line = line.removeprefix(\"Error:\").lstrip()",
    "        return RuntimeError(f'Workflow \"{node[\"workflow\"]}\" failed at \"{node[\"label\"]}\"' + (f\": {line}\" if line else \"\"))",
    "",
    "    @staticmethod",
    "    def check_exits(nodes: dict, exits: list, ran: list) -> None:",
    "        \"\"\"A used workflow that started and ended elsewhere than its Output fails the run.\"\"\"",
    "        for exit_id, entry_id, workflow, name in exits:",
    "            if exit_id in ran or entry_id not in ran:",
    "                continue",
    "            last = next((nodes[n][\"label\"] for n in reversed(ran)",
    "                         if n in nodes and nodes[n].get(\"prompt_from\") == entry_id), name)",
    "            raise RuntimeError(f'Workflow \"{workflow}\" ended at \"{last}\" without reaching its Output')",
])

PROMPT_FOR_PY = '\n'.join([
    "    received = {}   # a workflow step's entry id -> what its Workflow node received",
    "",
    "    def prompt_for(nid: str) -> str:",
    "        \"\"\"The \"original user request\" of a node: a used workflow's node has what its Workflow node received.\"\"\"",
    "        return received.get(nodes[nid].get(\"prompt_from\"), prompt)",
    "",
    "    async def run_canvas_node(nid: str) -> str:",
    "",
])

RUN_NODE_PY = '\n'.join([
    "    async def run_node(nid: str) -> str:",
    "        node = nodes[nid]",
    "        match node[\"kind\"]:",
    "            case \"entry\":",
    "                texts = {p: t for p, (_, t) in out.items()}",
    "                got = WorkflowSteps.received(nodes, node[\"parents\"], texts, routes)",
    "                received[nid] = \"\\n\\n\".join(got) if got else prompt_for(nid)",
    "                _rec_start(nid)",
    "                text = WorkflowSteps.entry_output(node, received[nid])",
    "                _rec_done(nid, text)",
    "            case \"exit\":",
    "                _rec_start(nid)",
    "                text = WorkflowSteps.exit_output(nodes, nid, {p: t for p, (_, t) in out.items()}, routes)",
    "                _rec_done(nid, text)",
    "            case kind:",
    "                try:",
    "                    text = await run_canvas_node(nid)",
    "                    stop = WorkflowSteps.stop_line(text) if \"workflow\" in node and kind == \"agent\" else \"\"",
    "                    if stop:",
    "                        raise RuntimeError(stop)",
    "                except Exception as e:",
    "                    if \"workflow\" not in node:",
    "                        raise",
    "                    raise WorkflowSteps.failure(node, e) from e",
    "        return text",
    "",
    "    try:",
    "        for layer in GRAPH[\"layers\"]:",
    "",
])

SET_RECORDER_PY = '\n'.join([
    "_set_plain_recorder = _set_recorder",
    "",
    "",
    "def _set_recorder(recorder) -> None:",
    "    \"\"\"The run's recorder, stamping a used workflow's node events with their Workflow node.\"\"\"",
    "    if recorder is not None:",
    "        emit = recorder.emit",
    "",
    "        def stamped(type: str, **fields) -> dict:",
    "            step = STEP_EVENTS.get(str(fields.get(\"node_id\")))",
    "            if step:",
    "                fields = {**fields, **step, \"agent_name\": fields.get(\"node_name\")}",
    "            return emit(type, **fields)",
    "",
    "        recorder.emit = stamped",
    "    _set_plain_recorder(recorder)",
])

A2A_PROMPT_FOR_PY = '\n'.join([
    "    received = {}   # a workflow step's entry id -> what its Workflow node received",
    "",
    "    def prompt_for(nid: str) -> str:",
    "        \"\"\"The \"original user request\" of a node: a used workflow's node has what its Workflow node received.\"\"\"",
    "        return received.get(nodes[nid].get(\"prompt_from\"), prompt)",
    "",
    "    def ran_texts() -> dict:",
    "        return {GRAPH[\"start\"]: prompt, **{p: o[\"text\"] for p, o in out.items()}}",
    "",
    "    async def run_remote(nid: str) -> str:",
    "",
])

A2A_RUN_NODE_PY = '\n'.join([
    "    async def run_node(nid: str) -> str:",
    "        node = nodes[nid]",
    "        match node[\"kind\"]:",
    "            case \"entry\":",
    "                got = WorkflowSteps.received(nodes, node[\"parents\"], ran_texts(), routes)",
    "                received[nid] = \"\\n\\n\".join(got) if got else prompt_for(nid)",
    "                return WorkflowSteps.entry_output(node, received[nid])",
    "            case \"exit\":",
    "                return WorkflowSteps.exit_output(nodes, nid, ran_texts(), routes)",
    "            case kind:",
    "                try:",
    "                    text = await run_remote(nid)",
    "                    stop = WorkflowSteps.stop_line(text) if \"workflow\" in node and kind == \"agent\" else \"\"",
    "                    if stop:",
    "                        raise RuntimeError(stop)",
    "                except Exception as e:",
    "                    if \"workflow\" not in node:",
    "                        raise",
    "                    raise WorkflowSteps.failure(node, e) from e",
    "                return text",
    "",
    "    for layer in GRAPH[\"layers\"]:",
    "",
])

def _dig(v, *ks):
    """PHP `$a[$k1][$k2]... ?? null`."""
    for k in ks:
        if not isinstance(v, dict) or v.get(k) is None:
            return None
        v = v[k]
    return v


def _values(v) -> list:
    if not v:
        return []
    return list(v.values()) if isinstance(v, dict) else list(v)


def _replace_once(code: str, anchor: str, with_: str, what: str) -> str:
    if code.count(anchor) != 1:
        raise RuntimeError(f'NOOA: {what} no longer matches')
    return code.replace(anchor, with_)


class NOOAWorkflowSteps:
    @staticmethod
    def has(analyzed: dict) -> bool:
        return bool(NOOAWorkflowSteps.steps(analyzed))

    @staticmethod
    def steps(analyzed: dict) -> dict:
        """The entries and exits, by id (ascending): role, name (the Workflow node), workflow (B), entry, documents."""
        out = {}
        for id_, node in (analyzed.get('byId') or {}).items():
            if WorkflowGraphAnalyzer.typeOf(node) != 'passthrough':
                continue
            cfg = node.get('config') or {}
            out[php_strval(id_)] = {
                'role': php_strval(_dig(cfg, 'role') or ''),
                'name': php_strval('Workflow' if _dig(cfg, 'name') is None else cfg['name']),
                'workflow': php_strval(_dig(cfg, 'workflow_name') or ''),
                'entry': php_strval(_dig(cfg, 'entry_id') or ''),
                'documents': _values(_dig(cfg, 'documents'))}
        return dict(sorted(out.items(), key=lambda kv: (len(kv[0]), kv[0])))

    @staticmethod
    def graphFields(analyzed: dict, id_: str, display: str) -> dict:
        """What GRAPH's node id carries for a workflow used as a step; {} for a node of the workflow itself."""
        cfg = _dig(analyzed, 'byId', id_, 'config') or {}
        out = {}
        if php_strval(_dig(cfg, 'workflow_name') or '') != '':
            out['workflow'] = php_strval(cfg['workflow_name'])
            out['label'] = (php_strval(_dig(cfg, 'name') or '').strip(_TRIM)
                            or php_strval(_dig(cfg, 'agent_name') or '').strip(_TRIM) or display)
        if _dig(cfg, 'prompt_from') is not None:
            out['prompt_from'] = php_strval(cfg['prompt_from'])
        step = NOOAWorkflowSteps.steps(analyzed).get(id_)
        if step is not None and step['role'] == 'entry':
            out['documents'] = [{'name': php_strval('Document' if _dig(d, 'name') is None else d['name']),
                                 'path': php_strval(_dig(d, 'path') or ''),
                                 'mimeType': php_strval(_dig(d, 'mimeType') or '')} for d in step['documents']]
        return out

    @staticmethod
    def exits(analyzed: dict) -> list:
        """GRAPH["exits"]: [[exit id, entry id, workflow, Workflow node], ...]."""
        return [[id_, s['entry'], s['workflow'], s['name']]
                for id_, s in NOOAWorkflowSteps.steps(analyzed).items() if s['role'] == 'exit']

    @staticmethod
    def documents(analyzed: dict) -> list:
        """Every document the program reads: the Start's, then each entry's (the used workflow's Start documents)."""
        docs = _values(analyzed.get('startDocuments'))
        for s in NOOAWorkflowSteps.steps(analyzed).values():
            docs += s['documents']
        return docs

    @staticmethod
    def packageDocuments(analyzed: dict, store) -> list:
        """A package's documents copied in one pass, analyzed pointed at the copies (in place; the caller's nested
        dicts are not changed). Returns the package files."""
        all_ = LangGraphPackage.startDocuments(NOOAWorkflowSteps.documents(analyzed), store)
        docs = list(all_['docs'])
        steps = NOOAWorkflowSteps.steps(analyzed)
        n = len(_values(analyzed.get('startDocuments')))
        analyzed['startDocuments'], docs = docs[:n], docs[n:]
        for id_, s in steps.items():
            if s['documents']:
                k = len(s['documents'])
                taken, docs = docs[:k], docs[k:]
                key = next(i for i in analyzed['byId'] if php_strval(i) == id_)
                node = analyzed['byId'][key]
                analyzed['byId'] = {**analyzed['byId'], key: {**node, 'config': {**node['config'], 'documents': taken}}}
        return all_['files']

    @staticmethod
    def fillsPrompt(analyzed: dict, id_: str) -> bool:
        """Does id's prompt, a node of a used workflow, name [user_prompt]? Its class then fills it at each run."""
        return (_dig(analyzed, 'byId', id_, 'config', 'prompt_from') is not None
                and PLACEHOLDER in php_strval(_dig(analyzed, 'agents', id_, 'systemPrompt') or ''))

    @staticmethod
    def fillsAnyPrompt(analyzed: dict) -> bool:
        return any(NOOAWorkflowSteps.fillsPrompt(analyzed, php_strval(i)) for i in (analyzed.get('agents') or {}))

    @staticmethod
    def filledPromptLines(prompt: str) -> list:
        """The class lines that hold a prompt naming [user_prompt]: filled with the run's request to the workflow."""
        return [
            '    "{self._node_prompt}"',
            '',
            "    # The system prompt, as written in the node form; [user_prompt] is what this run's Workflow node received.",
            '    _prompt_form = ' + py_str(prompt),
            '',
            '    @property',
            '    def _node_prompt(self) -> str:',
            '        return self._prompt_form.replace("[user_prompt]", _USER_PROMPT.get())',
        ]

    @staticmethod
    def runtimeBlock(fills: bool) -> str:
        """The WorkflowSteps runtime class (fills: and the run's request, for prompts naming [user_prompt])."""
        var = '' if not fills else (
            'import contextvars\n\n'
            "# What the running node's Workflow node received: [user_prompt] in a used workflow's instructions.\n"
            '_USER_PROMPT = contextvars.ContextVar("user_prompt", default="")\n\n\n')
        return var + RUNTIME_PY

    @staticmethod
    def driver(py: str, fills: bool) -> str:
        """The driver's walk (_run_graph, before its optional parts are cut) with the workflow steps."""
        py = _replace_once(py, '    async def run_node(nid: str) -> str:\n', PROMPT_FOR_PY, 'run_node')
        py = _replace_once(py, '        parent_texts = [out[p] for p in node["parents"] if p in out]\n',
                           '        parent_texts = [out[p] for p in node["parents"] if p in out]\n'
                           '        prompt = prompt_for(nid)\n'
                           + ('        _USER_PROMPT.set(prompt)\n' if fills else ''), 'parent_texts')
        py = _replace_once(py, '    try:\n        for layer in GRAPH["layers"]:\n', RUN_NODE_PY, 'the layer loop')
        # Before the Output: a used workflow that never reached its exit fails the run.
        for mark in ('    #--ONE-OUTPUT--', '    #--SEVERAL-OUTPUTS--'):
            py = _replace_once(py, mark + '\n',
                               mark + '\n    WorkflowSteps.check_exits(nodes, GRAPH["exits"], list(out))\n', mark)
        return py

    @staticmethod
    def recordingBlock(analyzed: dict) -> str:
        """The run records of the entries and exits, and host_id/path on a used workflow's events (the live canvas)."""
        events = {}
        meta = {}
        for id_ in _values(analyzed.get('order')):
            id_ = php_strval(id_)
            cfg = _dig(analyzed, 'byId', id_, 'config') or {}
            if _dig(cfg, 'host_id') is None:
                continue
            event = {'host_id': php_intval(cfg['host_id']), 'path': _values(_dig(cfg, 'path'))}
            if _dig(cfg, 'role') is not None:
                event['role'] = php_strval(cfg['role'])
                meta[f'node_{id_}'] = [id_, 'passthrough',
                                       php_strval('Workflow' if _dig(cfg, 'name') is None else cfg['name'])]
            events[id_] = event
        return ('NODE_META.update(' + json_to_python(PhpObj(meta)) + ")   # the workflow steps' entries and exits\n"
                + "# A used workflow's node -> the Workflow node it shows on (host_id), the way there, an entry's or exit's role."
                + '\nSTEP_EVENTS = ' + json_to_python(PhpObj(events)) + '\n\n\n'
                + SET_RECORDER_PY)

    @staticmethod
    def orchestrator(code: str, analyzed: dict, graph: dict) -> str:
        """The A2A orchestrator with the workflow steps: GRAPH gets the entries and exits, the walk runs them itself."""
        pattern = re.compile(r'^GRAPH = .*?(   # the canvas: layers, each node\'s kind and parents)$', re.M | re.S)
        if not pattern.search(code):
            raise RuntimeError('NOOA: the GRAPH of the A2A orchestrator no longer matches')
        code = pattern.sub(lambda m: 'GRAPH = ' + json_to_python(graph) + m.group(1), code, count=1)
        banner = '# ==============================================================\n# THE GRAPH WALK'
        code = _replace_once(code, banner, NOOAWorkflowSteps.runtimeBlock(False) + '\n\n\n' + banner,
                             'the graph walk banner')
        code = _replace_once(code, '    async def run_node(nid: str) -> str:\n', A2A_PROMPT_FOR_PY, 'the A2A run_node')
        code = _replace_once(code, 'request = node_request(node, prompt, ', 'request = node_request(node, prompt_for(nid), ',
                             'the A2A request')
        code = _replace_once(code, '    for layer in GRAPH["layers"]:\n', A2A_RUN_NODE_PY, 'the A2A layer loop')
        # A dispatcher that fails inside a step reaches main() worded as the step's failure: the same line, no traceback.
        if WorkflowGraphAnalyzer.dispatchMenus(analyzed)['menus']:
            code = _replace_once(code, '    except DispatcherFailed as e:\n',
                                 '    except RuntimeError as e:\n'
                                 '        if not (isinstance(e, DispatcherFailed) or isinstance(e.__cause__, DispatcherFailed)):\n'
                                 '            raise\n', 'the A2A main')
        # After the walk: a used workflow that never reached its exit fails the run.
        return _replace_once(code, '            out[nid] = {"source": nodes[nid]["name"], "text": text}\n',
                             '            out[nid] = {"source": nodes[nid]["name"], "text": text}\n'
                             '    WorkflowSteps.check_exits(nodes, GRAPH["exits"], list(out))\n', 'the A2A results')

    @staticmethod
    def a2aRunNode(runNode: str) -> str:
        """A node server's run_node: [user_prompt] is the request its input opens with (build_context's first part)."""
        return _replace_once(
            runNode, '    nid = NODE["id"]\n',
            '    nid = NODE["id"]\n'
            '    opening, rest = \'Original user request: "\', \'"\\n\\nYou are receiving the following inputs from upstream agents\'\n'
            '    _USER_PROMPT.set(request_text.removeprefix(opening).split(rest, 1)[0])\n', 'the A2A node server')

    @staticmethod
    def refuseA2A(analyzed: dict) -> None:
        """A2A has no code node: the used workflow's are named."""
        for id_, cd in (analyzed.get('code') or {}).items():
            wf = php_strval(_dig(analyzed, 'byId', php_strval(id_), 'config', 'workflow_name') or '')
            if wf != '':
                raise RuntimeError(
                    f"Code node '{php_strval(_dig(cd, 'display'))}' of the workflow '{wf}' used as a step: code nodes are "
                    'not supported by the A2A packaging yet. Compile this workflow as a single file or with agents in '
                    'separate files.')

    @staticmethod
    def docRows(rows: list, analyzed: dict) -> list:
        """The header's node rows: an entry and an exit are named for what they are."""
        steps = NOOAWorkflowSteps.steps(analyzed)
        out = []
        for row in rows:
            s = steps.get(php_strval(row['id']))
            out.append(row if s is None else {**row, 'type': f"workflow {s['role']}: {s['workflow']}"})
        return out

    @staticmethod
    def readme(readme: str, analyzed: dict) -> str:
        """The package's README.md: the steps a used workflow adds are named, and each used workflow is compiled in as
        it was."""
        steps = NOOAWorkflowSteps.steps(analyzed)
        rows = [r for r in WorkflowGraphAnalyzer.docNodesFromAnalyzed(analyzed)
                if r.get('type') not in ('start', 'output')]
        for i, row in enumerate(rows):
            s = steps.get(php_strval(row['id']))
            if s is None:
                continue
            what = (f'starts the workflow "{s["workflow"]}", used as a step' if s['role'] == 'entry'
                    else f'ends the workflow "{s["workflow"]}": passes on what its Output produces')
            line = f"{i + 1}. **{s['name']}** -- {what}."
            readme = re.sub(rf'^{i + 1}\. \*\*.*$', lambda _m: line, readme, count=1, flags=re.M)
        names = list(dict.fromkeys(s['workflow'] for s in steps.values()))
        quoted = ', '.join(f'"{w}"' for w in names)
        host = php_strval(analyzed['workflow']['name'])
        section = ('## Workflows compiled in\n\n'
                   'This workflow uses ' + ('other workflows as steps' if len(names) > 1 else 'another workflow as a step')
                   + f': {quoted}. ' + ('Each is' if len(names) > 1 else 'It is')
                   + ' compiled into this program as it was when the\n'
                   f'program was compiled. To pick up later changes to {quoted}, compile "{host}" again.\n\n')
        return _replace_once(readme, '## This folder\n', section + '## This folder\n', "the README's This folder")

    @staticmethod
    def withReadme(files: list, analyzed: dict) -> list:
        """files ({path, code}) with the README above."""
        return [{'code': NOOAWorkflowSteps.readme(f['code'], analyzed), **{k: v for k, v in f.items() if k != 'code'}}
                if f['path'] == 'README.md' else f for f in files]
