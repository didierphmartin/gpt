/**
 * Workflow nodes (a workflow used as one step, WorkflowNodeGraph) in ADK programs: what the graph says about them,
 * and the Python they add. A graph without one gets nothing from here: its program is the same as before.
 * Port of backend/src/AgentTeam/Services/ADKWorkflowNodes.php; the Python constants are its nowdocs byte for byte.
 */
import { entries, keysOf, oarr, strval, toArr, toObject, trim, values } from './php';
import { GraphAnalyzer } from './GraphAnalyzer';
import { PythonEmitHelpers } from './PythonEmitHelpers';

const RUNTIME = String.raw`class WorkflowStepError(RuntimeError):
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
            parts.append(f"### {name}\n${'```'}\n{_convert_doc_to_markdown(path)}\n${'```'}\n")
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
        raise WorkflowStepError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')`;

const PARENTS_FROM = String.raw`        parents = [{"name": name, "text": str(st.get(key, "")), "start": bool(is_start)}
                   for key, name, is_start in self.parents if key in st]
        value = CODE_HARNESS.decode_input(parents, str(st.get("user_prompt", "")))`;

const PARENTS_TO = String.raw`        parents = [_with_envelope({"name": name, "text": str(st.get(key, "")), "start": bool(is_start)},
                                  st.get("envelope_" + key.removeprefix("node_")))
                   for key, name, is_start in self.parents if key in st]
        value = CODE_HARNESS.decode_input(parents, str(st.get(self.prompt_key, st.get("user_prompt", ""))))`;

const A2A_STEPS = String.raw`class WorkflowStepError(RuntimeError):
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
            parts.append(f"### {name}\n${'```'}\n{_convert_doc_to_markdown(path)}\n${'```'}\n")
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
`;

const A2A_REQUEST_FROM = String.raw`        request = node_request(node, prompt, [p for p in node["parents"] if p != GRAPH["start"]], out)
        res = await _run_remote_node(nid, request)
`;

const A2A_REQUEST_TO = String.raw`        if node["kind"] in ("entry", "exit"):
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
`;

const A2A_ENDS = String.raw`    for exit_id, entry_id, workflow, name in GRAPH["steps"]:   # a workflow that ran must have reached its Output
        if exit_id not in out and entry_id in out:
            inside = [n for n in out if nodes[n].get("from") == entry_id]
            last = nodes[inside[-1]].get("display", nodes[inside[-1]]["name"]) if inside else name
            raise WorkflowStepError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')
    if GRAPH["output"]:
`;

const py = (s: any): string => PythonEmitHelpers.pyStr(strval(s));
const config = (analyzed: any, id: string): any => analyzed['byId']?.[id]?.['config'] ?? {};
const given = (v: any): boolean => v !== null && v !== undefined;

export class ADKWorkflowNodes {
  /** {id: {role, name, workflow, documents, entry_id, prompt_from}} of the entry and exit steps. */
  static passthroughs(analyzed: any): any {
    const out: any = oarr();
    for (const [id, node] of entries<any>(analyzed['byId'] ?? [])) {
      if (GraphAnalyzer.typeOf(node) !== 'passthrough') continue;
      const c: any = node['config'] ?? {};
      out[id] = {
        role: strval(c['role'] ?? ''), name: strval(c['name'] ?? 'Workflow'),
        workflow: strval(c['workflow_name'] ?? ''), documents: values(toArr(c['documents'] ?? [])),
        entry_id: strval(c['entry_id'] ?? ''), prompt_from: strval(c['prompt_from'] ?? ''),
      };
    }
    return out;
  }

  static used(analyzed: any): boolean {
    return keysOf(ADKWorkflowNodes.passthroughs(analyzed)).length > 0;
  }

  static isRole(analyzed: any, id: string, role: string): boolean {
    return (ADKWorkflowNodes.passthroughs(analyzed)[id]?.role ?? '') === role;
  }

  /** The state key holding the request node `id` sees: what its workflow's entry received, else the run's own. */
  static promptKey(analyzed: any, id: string, own = 'user_prompt'): string {
    const from = strval(config(analyzed, id)['prompt_from'] ?? '');
    return from === '' ? own : 'prompt_' + from;
  }

  /** A node copied from a used workflow that can fail: an agent, a code node or a playbook. */
  static isInside(analyzed: any, id: string): boolean {
    return strval(config(analyzed, id)['prompt_from'] ?? '') !== ''
      && (given(analyzed['agents']?.[id]) || given(analyzed['code']?.[id]) || given(analyzed['playbooks']?.[id]));
  }

  /** A node's name as the server runner names it in a failure. */
  static serverName(analyzed: any, id: string): string {
    const c: any = config(analyzed, id);
    return trim(strval(c['name'] ?? '')) || trim(strval(c['agent_name'] ?? ''))
      || GraphAnalyzer.typeOf(analyzed['byId']?.[id] ?? {});
  }

  /** "W › b1": the name of a node of a used workflow in the program's logs. */
  static logName(analyzed: any, id: string, name: string): string {
    const path = values<any>(toArr(config(analyzed, id)['path'] ?? []));
    return path.length === 0 || given(ADKWorkflowNodes.passthroughs(analyzed)[id])
      ? name : path.map(strval).join(' › ') + ' › ' + name;
  }

  /** The source heading an exit (the Output rule) gives a parent, as the server runner does. */
  static sourceName(analyzed: any, id: string): string {
    if (given(analyzed['agents']?.[id])) return strval(analyzed['agents'][id]['name']);
    const step = ADKWorkflowNodes.passthroughs(analyzed)[id];
    return given(step) ? step.name : GraphAnalyzer.typeOf(analyzed['byId']?.[id] ?? {});
  }

  /**
   * GraphAnalyzer's dispatch menus, plus the Workflow nodes (their entry steps) on a dispatcher's links, in edge
   * order: the server routes to them by their name too (DispatchRouting.targets).
   */
  static dispatchMenus(analyzed: any): any {
    const menus: any = GraphAnalyzer.dispatchMenus(analyzed)['menus'];
    const pass = ADKWorkflowNodes.passthroughs(analyzed);
    if (keysOf(pass).length === 0) return menus;
    for (const did of values<any>(analyzed['order'] ?? []).map(strval)) {
      const node: any = analyzed['byId']?.[did] ?? {};
      if (!['agent', 'agent-template'].includes(GraphAnalyzer.typeOf(node))
        || strval(node['config']?.['agent_type'] ?? '') !== 'dispatcher') continue;
      const known = new Map<string, any>(values<any>(menus[did] ?? []).map((t) => [strval(t['id']), t]));
      const targets: any[] = [];
      for (const e of values<any>(analyzed['edges'] ?? [])) {
        if (strval(e['from'] ?? '') !== did) continue;
        const to = strval(e['to']);
        if (known.has(to)) targets.push(known.get(to));
        else if ((pass[to]?.role ?? '') === 'entry') targets.push({ id: to, name: pass[to].name });
      }
      if (targets.length) menus[did] = targets;
    }
    return menus;
  }

  /**
   * The analysis as the run events' shared code must read it: a dispatcher whose only branches are Workflow nodes
   * is still a dispatcher that records itself (a stand-in code branch, outside the order, says so).
   */
  static forRecording(analyzed: any, menus: any): any {
    const out: any = oarr(entries(analyzed));
    const byId: any = oarr(entries(analyzed['byId'] ?? []));
    const code: any = oarr(entries(analyzed['code'] ?? []));
    const edges: any[] = [...values<any>(analyzed['edges'] ?? [])];
    for (const [did, targets] of entries<any>(menus)) {
      for (const t of values<any>(targets)) {
        if (ADKWorkflowNodes.isRole(analyzed, strval(t['id']), 'entry')) {
          const stand = `w${t['id']}`;
          byId[stand] = { node_type: 'code', config: { name: t['name'] } };
          code[stand] = { display: t['name'] };
          edges.push({ from: strval(did), to: stand });
        }
      }
    }
    out['byId'] = byId;
    out['code'] = code;
    out['edges'] = edges;
    return out;
  }

  /** The used workflows' names, in the order their steps appear. */
  static workflowNames(analyzed: any): string[] {
    return [...new Set(values<any>(ADKWorkflowNodes.passthroughs(analyzed)).map((p) => p.workflow as string))];
  }

  /** The note the module docstring and the README carry. */
  static compiledInNote(analyzed: any): string {
    const names = ADKWorkflowNodes.workflowNames(analyzed).map((n) => '"' + n + '"').join(', ');
    return `The workflows used as steps (${names}) are compiled in as they were at compile time:\n`
      + `compile "${strval(analyzed['workflow']['name'])}" again to pick up later changes to them.`;
  }

  /** The package files with the README saying which workflows are compiled in (before "## Run"). */
  static withReadmeNote(files: any, analyzed: any): any {
    if (!ADKWorkflowNodes.used(analyzed)) return files;
    const note = '## Workflows compiled in\n\n' + ADKWorkflowNodes.compiledInNote(analyzed) + '\n\n';
    // "What this workflow does" lists the entry and exit steps as agents: say what they are.
    const lines: Array<[string, string]> = [];
    const pass = ADKWorkflowNodes.passthroughs(analyzed);
    const rows = GraphAnalyzer.docNodesFromAnalyzed(analyzed).filter((n: any) => !['start', 'output'].includes(n['type'] ?? ''));
    rows.forEach((row: any, i: number) => {
      const p = pass[strval(row['id'])];
      if (given(p)) {
        const head = `${i + 1}. **${row['name']}** -- `;
        lines.push([`\n${head}agent.\n`,
          `\n${head}the ${p.role === 'entry' ? 'start' : 'end'} of workflow "${p.workflow}", used as one step.\n`]);
      }
    });
    return values<any>(files).map((f) => {
      if (f['path'] !== 'README.md') return f;
      let code: string = f['code'];
      for (const [from, to] of lines) code = code.split(from).join(to);
      const at = code.indexOf('## Run\n');
      return { ...f, code: at < 0 ? code + '\n' + note : code.slice(0, at) + note + code.slice(at) };
    });
  }

  /** A replace that fails loudly when the block it edits no longer has the text. */
  static patch(block: string, from: string, to: string): string {
    const parts = block.split(from);
    if (parts.length !== 2) {
      throw new Error('ADK: a runtime block the Workflow nodes change no longer matches: ' + from);
    }
    return parts[0] + to + parts[1];
  }

  /** _agent_instruction with [user_prompt] filled per workflow: the request that node sees. */
  static headerBlock(header: string): string {
    header = ADKWorkflowNodes.patch(header, 'def _agent_instruction(prompt: str, parent_keys: list):',
      'def _agent_instruction(prompt: str, parent_keys: list, prompt_key: str = "raw_prompt"):');
    return ADKWorkflowNodes.patch(header, String.raw`"prefer your tools for current data over memory.\n\n" + prompt)`,
      String.raw`"prefer your tools for current data over memory.\n\n"` + '\n'
      + '                + (prompt.replace("[user_prompt]", str(ctx.state.get(prompt_key, ""))) if prompt_key in ctx.state else prompt))');
  }

  /** _CodeAgent: the request of its workflow, and the data and files a code node passes on. */
  static codeAgentBlock(block: string): string {
    block = ADKWorkflowNodes.patch(block, '    node_id: str = ""\n', '    node_id: str = ""\n    prompt_key: str = "user_prompt"   # the request it sees\n');
    block = ADKWorkflowNodes.patch(block, PARENTS_FROM, PARENTS_TO);
    return ADKWorkflowNodes.patch(block, '"route_" + self.node_id: res["route"]}),',
      '"route_" + self.node_id: res["route"],' + '\n'
      + '                                             "envelope_" + self.node_id: _code_envelope(res, text)}),');
  }

  static playbookAgentBlock(block: string): string {
    block = ADKWorkflowNodes.patch(block, '    source_keys: list = []     # parent state keys, in canvas order\n',
      '    source_keys: list = []     # parent state keys, in canvas order\n    prompt_key: str = "user_prompt"   # the request it sees\n');
    return ADKWorkflowNodes.patch(block, 'ctx.session.state.get("user_prompt", ""))',
      'ctx.session.state.get(self.prompt_key, ctx.session.state.get("user_prompt", "")))');
  }

  static dispatcherAgentBlock(block: string): string {
    block = ADKWorkflowNodes.patch(block, "    task_keys: list = []     # [[parent state key, parent name]] in canvas order, Start left out; \"\" = a workflow\'s entry\n",
      "    task_keys: list = []     # [[parent state key, parent name]] in canvas order, Start left out; \"\" = a workflow\'s entry\n"
      + '    prompt_key: str = "user_prompt"   # the request it sees\n');
    return ADKWorkflowNodes.patch(block, 'request = str(st.get("user_prompt", ""))',
      'request = str(st.get(self.prompt_key, st.get("user_prompt", "")))');
  }

  static runtimeBlock(): string {
    return RUNTIME;
  }

  /** The entry and exit instances, for the assembly section. parents: id => codeParents() rows. */
  static stepsBlock(analyzed: any, parents: any, took: any): string {
    const out: string[] = [];
    for (const [id, p] of entries<any>(ADKWorkflowNodes.passthroughs(analyzed))) {
      const plain = (s: string): string => s.split('\n').join(' ').split('"').join("'");
      const head = `# ${p.role === 'entry' ? 'Start' : 'Output'} of workflow ${plain(p.workflow)} used as the step ${plain(p.name)}\n`;
      if (p.role === 'entry') {
        const keys = values<any>(parents[id]).map((r) => py(r[0])).join(', ');
        const docs = p.documents.length === 0 ? '[]' : PythonEmitHelpers.jsonToPython(p.documents);
        out.push(head + `node_${id} = _EntryStep(name="node_${id}", node_id="${id}", display=` + py(p.name)
          + `, source_keys=[${keys}], prompt_key=` + py(ADKWorkflowNodes.promptKey(analyzed, id)) + `, documents=${docs})`);
        continue;
      }
      const sources = values<any>(analyzed['parents']?.[id] ?? [])
        .map((x) => '[' + py('node_' + strval(x)) + ', ' + py(ADKWorkflowNodes.sourceName(analyzed, strval(x))) + ']');
      const tookPy = keysOf(took[id] ?? []).length === 0 ? '' : ', took=' + PythonEmitHelpers.jsonToPython(toObject(took[id]));
      out.push(head + `node_${id} = _ExitStep(name="node_${id}", node_id="${id}", display=` + py(p.name)
        + ', sources=[' + sources.join(', ') + `]${tookPy})`);
    }
    return out.join('\n\n');
  }

  /** WORKFLOW_STEPS = [[exit id, entry id, workflow, step name, {node id: name}]] for _check_workflow_ends. */
  static stepsTable(analyzed: any): string {
    const rows: string[] = [];
    for (const [id, p] of entries<any>(ADKWorkflowNodes.passthroughs(analyzed))) {
      if (p.role !== 'exit') continue;
      const nodes: string[] = [];
      for (const [nid, node] of entries<any>(analyzed['byId'] ?? [])) {
        const c: any = node['config'] ?? {};
        if (strval(c['prompt_from'] ?? '') === p.entry_id) {
          nodes.push(py(nid) + ': ' + py(trim(strval(c['name'] ?? '')) || trim(strval(c['agent_name'] ?? '')) || nid));
        }
      }
      rows.push('[' + py(id) + ', ' + py(p.entry_id) + ', ' + py(p.workflow) + ', ' + py(p.name) + ', {' + nodes.join(', ') + '}]');
    }
    return '# The workflows used as steps: exit id, entry id, workflow, step name, its nodes (id: name).\n'
      + 'WORKFLOW_STEPS = [' + rows.join(', ') + ']';
  }

  /** `wf_<id> = _InWorkflow(...)` around `variable`, the node's agent or its dispatcher. */
  static wrapper(analyzed: any, id: string, variable: string, dispatcher: boolean): string {
    const c: any = config(analyzed, id);
    let kind = '';
    if (!dispatcher) {
      if (given(analyzed['playbooks']?.[id])) kind = given(analyzed['playbookExits']?.[id]) ? '' : 'playbook';
      else if (given(analyzed['agents']?.[id])) kind = 'agent';
    }
    return `wf_${id} = _InWorkflow(name="wf_${id}", node_id="${id}", kind="${kind}", workflow=` + py(c['workflow_name'] ?? '')
      + ', display=' + py(ADKWorkflowNodes.serverName(analyzed, id)) + ', prompt_key=' + py(ADKWorkflowNodes.promptKey(analyzed, id))
      + `, sub_agents=[${variable}])`;
  }

  /**
   * A2A: the orchestrator walks the entry and exit steps itself (they have no agent server), and the nodes of a used
   * workflow get its input as their request. `code` is the shared orchestrator; its GRAPH line and node runner change.
   */
  static orchestrator(code: string, analyzed: any, layout: any): string {
    if (!ADKWorkflowNodes.used(analyzed)) return code;
    const pass = ADKWorkflowNodes.passthroughs(analyzed);
    const menus: any = analyzed['dispatchMenus'] ?? [];
    const start = strval(analyzed['startNodeId'] ?? '');
    const walked = (p: string): boolean => p === start || given(layout[p]) || given(pass[p]);
    const eff = (id: string): string[] => {
      const keep = values<any>(analyzed['parents']?.[id] ?? []).map(strval).filter(walked);
      return keep.length ? keep : (start !== '' ? [start] : []);
    };
    // What an entry takes: its parents, a dispatcher standing for its own parents.
    const takes = (id: string, seen: Set<string> = new Set()): string[] => {
      const out: string[] = [];
      for (const p of eff(id)) {
        if (p === start) continue;
        if (given(menus[p])) {
          if (!seen.has(p)) out.push(...takes(p, new Set([...seen, p])));
        } else {
          out.push(p);
        }
      }
      return out;
    };
    const nodes: any = oarr();
    const layers: string[][] = [];
    for (const layer of values<any>(analyzed['layers'])) {
      const ids = values<any>(layer).map(strval).filter((n) => given(layout[n]) || given(pass[n]));
      for (const n of ids) {
        const from = strval(config(analyzed, n)['prompt_from'] ?? '');
        let node: any;
        if (given(pass[n])) {
          const p = pass[n];
          node = { kind: p.role, name: p.name, parents: eff(n), from: p.prompt_from };
          if (p.role === 'entry') {
            node['takes'] = takes(n);
            node['documents'] = p.documents;
          } else {
            node['sources'] = eff(n).map((x) => [x, ADKWorkflowNodes.sourceName(analyzed, x)]);
          }
        } else {
          node = { kind: layout[n]['kind'], name: layout[n]['display'], parents: eff(n) };
          const targets = analyzed['playbooks']?.[n]?.['exit_targets'];
          if (given(targets)) node['exit_targets'] = targets;
          if (from !== '') {
            node['from'] = from;
            node['workflow'] = strval(config(analyzed, n)['workflow_name'] ?? '');
            node['display'] = ADKWorkflowNodes.serverName(analyzed, n);
          }
        }
        nodes[n] = node;
      }
      if (ids.length) layers.push(ids);
    }
    let outId = '';
    for (const [id, node] of entries<any>(analyzed['byId'])) {
      if (GraphAnalyzer.typeOf(node) === 'output') { outId = id; break; }
    }
    const steps: string[][] = [];
    for (const [id, p] of entries<any>(pass)) {
      if (p.role === 'exit') steps.push([id, p.entry_id, p.workflow, p.name]);
    }
    const graph = {
      start, output: outId, output_parents: outId !== '' ? eff(outId) : [],
      sinks: outId === '' && layers.length ? layers[layers.length - 1] : [], layers, nodes: toObject(nodes), steps,
    };
    const line = 'GRAPH = ' + PythonEmitHelpers.jsonToPython(graph) + '   # the canvas: layers, each node\'s kind and parents';
    const pattern = /^GRAPH = [\s\S]*?   # the canvas: layers, each node's kind and parents$/m;
    if (!pattern.test(code)) {
      throw new Error("ADK A2A: the orchestrator's GRAPH line no longer matches");
    }
    code = code.replace(pattern, () => line);
    code = ADKWorkflowNodes.patch(code, 'async def run(user_prompt: str, session: str | None = None) -> str:\n', A2A_STEPS);
    code = ADKWorkflowNodes.patch(code, '    routes = {}     # dispatcher id -> the child ids its route lets run\n',
      '    routes = {}     # dispatcher id -> the child ids its route lets run\n'
      + '    prompts = {}    # entry id -> what that workflow used as a step received\n');
    code = ADKWorkflowNodes.patch(code, A2A_REQUEST_FROM, A2A_REQUEST_TO);
    return ADKWorkflowNodes.patch(code, '    if GRAPH["output"]:\n', A2A_ENDS);
  }
}
