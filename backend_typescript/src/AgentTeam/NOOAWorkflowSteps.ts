/**
 * NOOA's side of Workflow nodes (nested workflows, spec 2026-12-12-workflow-node-design): the twin of
 * NOOAWorkflowSteps.php. The graph the generator reads is already expanded: a passthrough entry, the used
 * workflow's nodes (config.prompt_from, config.path), a passthrough exit. The program follows the server runner.
 * A graph without Workflow nodes is compiled exactly as before.
 */
import {
  count, entries, has, intval, is_array, ksort, oarr, str_replace, strval, toArr, toObject, trim, values,
} from './compiler/php';
import { GraphAnalyzer } from './compiler/GraphAnalyzer';
import { PythonEmitHelpers } from './compiler/PythonEmitHelpers';
import { LangGraphPackage, StartDocumentReader } from './compiler/LangGraphPackage';

/** What a prompt_from node's instructions may say for "the user's request" (PromptTemplateProcessor). */
const PLACEHOLDER = '[user_prompt]';

// The Python text blocks, copied verbatim from NOOAWorkflowSteps.php's nowdocs.
const RUNTIME_PY = [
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
].join('\n');

const PROMPT_FOR_PY = [
  "    received = {}   # a workflow step's entry id -> what its Workflow node received",
  "",
  "    def prompt_for(nid: str) -> str:",
  "        \"\"\"The \"original user request\" of a node: a used workflow's node has what its Workflow node received.\"\"\"",
  "        return received.get(nodes[nid].get(\"prompt_from\"), prompt)",
  "",
  "    async def run_canvas_node(nid: str) -> str:",
  "",
].join('\n');

const RUN_NODE_PY = [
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
].join('\n');

const SET_RECORDER_PY = [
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
].join('\n');

const A2A_PROMPT_FOR_PY = [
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
].join('\n');

const A2A_RUN_NODE_PY = [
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
].join('\n');
export interface WorkflowStep { role: string; name: string; workflow: string; entry: string; documents: any[] }

/** PHP `$a[$k1][$k2]... ?? null`. */
function dig(v: any, ...ks: string[]): any {
  let cur = v;
  for (const k of ks) {
    if (!has(cur, k)) return null;
    cur = cur[k];
  }
  return cur;
}

function replaceOnce(code: string, anchor: string, withText: string, what: string): string {
  const parts = code.split(anchor);
  if (parts.length - 1 !== 1) throw new Error(`NOOA: ${what} no longer matches`);
  return parts.join(withText);
}

export class NOOAWorkflowSteps {
  static has(analyzed: any): boolean {
    return count(NOOAWorkflowSteps.steps(analyzed)) !== 0;
  }

  /** The entries and exits, by id (ascending): role, name (the Workflow node), workflow (B), entry, documents. */
  static steps(analyzed: any): Record<string, WorkflowStep> {
    const out: any = oarr();
    for (const [id, node] of entries(toArr(dig(analyzed, 'byId') ?? []))) {
      if (GraphAnalyzer.typeOf(node) !== 'passthrough') continue;
      const cfg = toArr(dig(node, 'config') ?? []);
      out[strval(id)] = { role: strval(dig(cfg, 'role') ?? ''), name: strval(dig(cfg, 'name') ?? 'Workflow'),
        workflow: strval(dig(cfg, 'workflow_name') ?? ''), entry: strval(dig(cfg, 'entry_id') ?? ''),
        documents: values(toArr(dig(cfg, 'documents') ?? [])) };
    }
    return ksort(out);
  }

  /** What GRAPH's node id carries for a workflow used as a step; {} for a node of the workflow itself. */
  static graphFields(analyzed: any, id: string, display: string): Record<string, any> {
    const cfg = toArr(dig(analyzed, 'byId', id, 'config') ?? []);
    const out: Record<string, any> = {};
    if (strval(dig(cfg, 'workflow_name') ?? '') !== '') {
      out['workflow'] = strval(cfg['workflow_name']);
      out['label'] = trim(strval(dig(cfg, 'name') ?? '')) || (trim(strval(dig(cfg, 'agent_name') ?? '')) || display);
    }
    if (dig(cfg, 'prompt_from') !== null) {
      out['prompt_from'] = strval(cfg['prompt_from']);
    }
    const step = dig(NOOAWorkflowSteps.steps(analyzed), id);
    if (step !== null && step.role === 'entry') {
      out['documents'] = step.documents.map((d: any) => ({ name: strval(dig(d, 'name') ?? 'Document'),
        path: strval(dig(d, 'path') ?? ''), mimeType: strval(dig(d, 'mimeType') ?? '') }));
    }
    return out;
  }

  /** GRAPH["exits"]: [[exit id, entry id, workflow, Workflow node], ...]. */
  static exits(analyzed: any): string[][] {
    const out: string[][] = [];
    for (const [id, s] of entries<WorkflowStep>(NOOAWorkflowSteps.steps(analyzed))) {
      if (s.role === 'exit') out.push([strval(id), s.entry, s.workflow, s.name]);
    }
    return out;
  }

  /** Every document the program reads: the Start's, then each entry's (the used workflow's Start documents). */
  static documents(analyzed: any): any[] {
    const docs = [...values(toArr(dig(analyzed, 'startDocuments') ?? []))];
    for (const s of values(NOOAWorkflowSteps.steps(analyzed)) as WorkflowStep[]) docs.push(...s.documents);
    return docs;
  }

  /** A package's documents copied in one pass, analyzed pointed at the copies (in place). Returns the package files. */
  static packageDocuments(analyzed: any, store: StartDocumentReader): any[] {
    const all = LangGraphPackage.startDocuments(NOOAWorkflowSteps.documents(analyzed), store);
    const docs = [...all.docs];
    const steps = NOOAWorkflowSteps.steps(analyzed);
    analyzed['startDocuments'] = docs.splice(0, count(toArr(analyzed['startDocuments'] ?? [])));
    for (const [id, s] of entries<WorkflowStep>(steps)) {
      if (s.documents.length > 0) {
        analyzed['byId'][id]['config']['documents'] = docs.splice(0, s.documents.length);
      }
    }
    return all.files;
  }

  /** Does id's prompt, a node of a used workflow, name [user_prompt]? Its class then fills it at each run. */
  static fillsPrompt(analyzed: any, id: string): boolean {
    return dig(analyzed, 'byId', id, 'config', 'prompt_from') !== null
      && strval(dig(analyzed, 'agents', id, 'systemPrompt') ?? '').includes(PLACEHOLDER);
  }

  static fillsAnyPrompt(analyzed: any): boolean {
    return entries(toArr(dig(analyzed, 'agents') ?? [])).some(([id]) => NOOAWorkflowSteps.fillsPrompt(analyzed, strval(id)));
  }

  /** The class lines that hold a prompt naming [user_prompt]: filled with the run's request to the workflow. */
  static filledPromptLines(prompt: string): string[] {
    return [
      '    "{self._node_prompt}"',
      '',
      '    # The system prompt, as written in the node form; [user_prompt] is what this run\'s Workflow node received.',
      '    _prompt_form = ' + PythonEmitHelpers.pyStr(prompt),
      '',
      '    @property',
      '    def _node_prompt(self) -> str:',
      '        return self._prompt_form.replace("[user_prompt]", _USER_PROMPT.get())',
    ];
  }

  /** The WorkflowSteps runtime class (fills: and the run's request, for prompts naming [user_prompt]). */
  static runtimeBlock(fills: boolean): string {
    const v = !fills ? '' : 'import contextvars\n\n'
      + "# What the running node's Workflow node received: [user_prompt] in a used workflow's instructions.\n"
      + '_USER_PROMPT = contextvars.ContextVar("user_prompt", default="")\n\n\n';
    return v + RUNTIME_PY;
  }

  /** The driver's walk (_run_graph, before its optional parts are cut) with the workflow steps. */
  static driver(py: string, fills: boolean): string {
    py = replaceOnce(py, '    async def run_node(nid: str) -> str:\n', PROMPT_FOR_PY, 'run_node');
    py = replaceOnce(py, '        parent_texts = [out[p] for p in node["parents"] if p in out]\n',
      '        parent_texts = [out[p] for p in node["parents"] if p in out]\n'
      + '        prompt = prompt_for(nid)\n'
      + (fills ? '        _USER_PROMPT.set(prompt)\n' : ''), 'parent_texts');
    py = replaceOnce(py, '    try:\n        for layer in GRAPH["layers"]:\n', RUN_NODE_PY, 'the layer loop');
    // Before the Output: a used workflow that never reached its exit fails the run.
    for (const mark of ['    #--ONE-OUTPUT--', '    #--SEVERAL-OUTPUTS--']) {
      py = replaceOnce(py, mark + '\n', mark + '\n    WorkflowSteps.check_exits(nodes, GRAPH["exits"], list(out))\n', mark);
    }
    return py;
  }

  /** The run records of the entries and exits, and host_id/path on a used workflow's events (the live canvas). */
  static recordingBlock(analyzed: any): string {
    const events: any = oarr();
    const meta: any = oarr();
    for (const id0 of values(toArr(dig(analyzed, 'order') ?? []))) {
      const id = strval(id0);
      const cfg = toArr(dig(analyzed, 'byId', id, 'config') ?? []);
      if (dig(cfg, 'host_id') === null) continue;
      const event: Record<string, any> = { host_id: intval(cfg['host_id']), path: values(toArr(dig(cfg, 'path') ?? [])) };
      if (dig(cfg, 'role') !== null) {
        event['role'] = strval(cfg['role']);
        meta[`node_${id}`] = [id, 'passthrough', strval(dig(cfg, 'name') ?? 'Workflow')];
      }
      events[id] = event;
    }
    return 'NODE_META.update(' + PythonEmitHelpers.jsonToPython(toObject(meta)) + ")   # the workflow steps' entries and exits\n"
      + '# A used workflow\'s node -> the Workflow node it shows on (host_id), the way there, an entry\'s or exit\'s role.'
      + '\nSTEP_EVENTS = ' + PythonEmitHelpers.jsonToPython(toObject(events)) + '\n\n\n'
      + SET_RECORDER_PY;
  }

  /** The A2A orchestrator with the workflow steps: GRAPH gets the entries and exits, the walk runs them itself. */
  static orchestrator(code: string, analyzed: any, graph: any): string {
    const re = /^GRAPH = .*?(   # the canvas: layers, each node's kind and parents)$/ms;
    if (!re.test(code)) throw new Error('NOOA: the GRAPH of the A2A orchestrator no longer matches');
    code = code.replace(re, (_m, tail) => 'GRAPH = ' + PythonEmitHelpers.jsonToPython(graph) + tail);
    code = replaceOnce(code, '# ==============================================================\n# THE GRAPH WALK',
      NOOAWorkflowSteps.runtimeBlock(false) + '\n\n\n# ==============================================================\n# THE GRAPH WALK',
      'the graph walk banner');
    code = replaceOnce(code, '    async def run_node(nid: str) -> str:\n', A2A_PROMPT_FOR_PY, 'the A2A run_node');
    code = replaceOnce(code, 'request = node_request(node, prompt, ', 'request = node_request(node, prompt_for(nid), ', 'the A2A request');
    code = replaceOnce(code, '    for layer in GRAPH["layers"]:\n', A2A_RUN_NODE_PY, 'the A2A layer loop');
    // A dispatcher that fails inside a step reaches main() worded as the step's failure: the same line, no traceback.
    if (count(GraphAnalyzer.dispatchMenus(analyzed)['menus']) !== 0) {
      code = replaceOnce(code, '    except DispatcherFailed as e:\n',
        '    except RuntimeError as e:\n'
        + '        if not (isinstance(e, DispatcherFailed) or isinstance(e.__cause__, DispatcherFailed)):\n'
        + '            raise\n', 'the A2A main');
    }
    // After the walk: a used workflow that never reached its exit fails the run.
    return replaceOnce(code, '            out[nid] = {"source": nodes[nid]["name"], "text": text}\n',
      '            out[nid] = {"source": nodes[nid]["name"], "text": text}\n'
      + '    WorkflowSteps.check_exits(nodes, GRAPH["exits"], list(out))\n', 'the A2A results');
  }

  /** A node server's run_node: [user_prompt] is the request its input opens with (build_context's first part). */
  static a2aRunNode(runNode: string): string {
    return replaceOnce(runNode, '    nid = NODE["id"]\n',
      '    nid = NODE["id"]\n'
      + '    opening, rest = \'Original user request: "\', \'"\\n\\nYou are receiving the following inputs from upstream agents\'\n'
      + '    _USER_PROMPT.set(request_text.removeprefix(opening).split(rest, 1)[0])\n', 'the A2A node server');
  }

  /** A2A has no code node: the used workflow's are named. */
  static refuseA2A(analyzed: any): void {
    for (const [id, cd] of entries(toArr(dig(analyzed, 'code') ?? []))) {
      const wf = strval(dig(analyzed, 'byId', strval(id), 'config', 'workflow_name') ?? '');
      if (wf !== '') {
        throw new Error(`Code node '${strval(dig(cd, 'display'))}' of the workflow '${wf}' used as a step: code nodes are `
          + 'not supported by the A2A packaging yet. Compile this workflow as a single file or with agents in '
          + 'separate files.');
      }
    }
  }

  /** The header's node rows: an entry and an exit are named for what they are. */
  static docRows(rows: any[], analyzed: any): any[] {
    const steps = NOOAWorkflowSteps.steps(analyzed);
    return rows.map((row: any) => {
      const s = dig(steps, strval(row['id']));
      return s === null ? row : { ...row, type: `workflow ${s.role}: ${s.workflow}` };
    });
  }

  /** The package's README.md: the steps a used workflow adds are named, and each used workflow is compiled in as it was. */
  static readme(readme: string, analyzed: any): string {
    const steps = NOOAWorkflowSteps.steps(analyzed);
    const rows = values(GraphAnalyzer.docNodesFromAnalyzed(analyzed))
      .filter((r: any) => !['start', 'output'].includes(r['type'] ?? ''));
    rows.forEach((row: any, i: number) => {
      const s = dig(steps, strval(row['id']));
      if (s === null) return;
      const what = s.role === 'entry' ? `starts the workflow "${s.workflow}", used as a step`
        : `ends the workflow "${s.workflow}": passes on what its Output produces`;
      const n = i + 1;
      readme = readme.replace(new RegExp('^' + n + '\\. \\*\\*.*$', 'm'), () => `${n}. **${s.name}** -- ${what}.`);
    });
    const names = [...new Set((values(steps) as WorkflowStep[]).map((s) => s.workflow))];
    const quoted = names.map((w) => `"${w}"`).join(', ');
    const host = strval(analyzed['workflow']['name']);
    const section = '## Workflows compiled in\n\n'
      + 'This workflow uses ' + (names.length > 1 ? 'other workflows as steps' : 'another workflow as a step')
      + `: ${quoted}. ` + (names.length > 1 ? 'Each is' : 'It is') + ' compiled into this program as it was when the\n'
      + `program was compiled. To pick up later changes to ${quoted}, compile "${host}" again.\n\n`;
    return replaceOnce(readme, '## This folder\n', section + '## This folder\n', "the README's This folder");
  }

  /** files ({path, code}) with the README above. */
  static withReadme(files: any, analyzed: any): any[] {
    return values(files).map((f: any) => {
      if (f['path'] !== 'README.md') return f;
      const { code, ...rest } = f;
      return { code: NOOAWorkflowSteps.readme(code, analyzed), ...rest };
    });
  }
}
