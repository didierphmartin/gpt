import { isUtf8 } from 'node:buffer';
import * as path from 'node:path';
import { CompiledA2AEmit } from './CompiledA2AEmit';
import { CompiledRuntimeEmit } from './CompiledRuntimeEmit';
import { CompiledTarget } from './CompiledPackage';
import { GraphAnalyzer } from './GraphAnalyzer';
import { StartDocumentReader } from './LangGraphPackage';
import { PythonEmitHelpers } from './PythonEmitHelpers';
import { PythonRequirements } from './PythonRequirements';
import { entries, has, is_array, keysOf, oarr, rtrim, stdObj, str_replace, strval, toArr, trim, values } from './php';

function dig(v: any, ...ks: string[]): any {
  for (const k of ks) {
    if (v === null || v === undefined || typeof v !== 'object') return null;
    v = v[k];
  }
  return v ?? null;
}

const POST_INIT = `    start_like: bool = False   # a Workflow node's entry without documents: its text is the request, as Start's is

    def __post_init__(self):
        """A node of a workflow used as a step has reported: note it; an agent's STOP: line fails it."""
        if self.skipped or self.source_id not in NESTED:
            return
        RUN_STATE["ran"].append(self.source_id)
        if self.source_id in AGENTS and not self.route_to:
            stop = _stop_line(self.text)
            if stop:
                raise RuntimeError(stop)
`;

const RUNTIME = `def _request(nid: str) -> str:
    """The original user request as node \`nid\` sees it: inside a workflow used as a step, what its Workflow node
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
    parts, images = ["## Attached Documents\\n"], 0
    for doc in documents:
        if doc["image"]:
            images += 1
            continue
        try:
            content = _convert_doc_to_markdown(os.path.join(PACKAGE_DIR, doc["path"]))
            if content:
                parts.append(f"### {doc['name']}\\n\`\`\`\\n{content}\\n\`\`\`\\n")
        except Exception:
            parts.append(f"### {doc['name']}\\n[Error: Could not read document]\\n")
    if images:
        parts.append(f"\\n_Note: {images} image(s) attached (processed separately if model supports vision)_\\n")
    return "\\n".join(parts) if len(parts) > 1 else ""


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
        text = "\\n\\n".join(texts) if texts else _request(self.node_id)
        RUN_STATE["requests"][self.node_id] = text
        documents = _documents_block(ENTRIES[self.node_id]["documents"])
        output = f"{documents}\\n\\n---\\n\\n{text}" if documents else text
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
        text = live[0].text if len(live) == 1 else "\\n\\n---\\n\\n".join(
            f"## \\U0001F4C4 {self._source(m)}\\n\\n{m.text}" for m in live)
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
`;

const A2A_SETTINGS = `def _a2a_settings(nid: str, request_text: str) -> dict:
    """The node's settings; [user_prompt] in its instructions is the request its task opens with (inside a workflow
    used as a step: that workflow's)."""
    ad = AGENTS[nid]
    opening = re.match(r'Original user request: "(.*?)"\\n\\nYou are receiving', request_text, re.S)
    if opening is None or not NESTED[nid]["prompt_from"]:
        return ad
    return {**ad, "instructions": ad["instructions"].replace("[user_prompt]", opening.group(1))}


_run_the_node = run_node


async def run_node(request_text: str, trace) -> dict:
    """run_node for a node inside a workflow used as a step: the orchestrator gets the failure's wording."""
    try:
        return await _run_the_node(request_text, trace)
    except Exception as e:
        return {"text": _nested_failure(NODE["id"], e), "route": "", "notes": "", "status": "failed"}`;

const WALK = `def _stop_line(text: str) -> str:
    """The reply's last non-empty line when it starts with STOP: (the node failed), else ""."""
    last = next((ln.strip() for ln in reversed(text.splitlines()) if ln.strip()), "")
    return last if last.startswith("STOP:") else ""


def _nested_failure(nid: str, line: str) -> str:
    """Workflow "<B>" failed at "<node>": <line>."""
    info = NESTED[nid]
    return f'Workflow "{info["workflow"]}" failed at "{info["name"]}"' + (f": {line}" if line else "")


def _documents_block(documents: list) -> str:
    """The Start documents of a workflow used as a step, as the server puts them in front of its input."""
    parts, images = ["## Attached Documents\\n"], 0
    for doc in documents:
        if doc["image"]:
            images += 1
            continue
        try:
            content = _convert_doc_to_markdown(os.path.join(_HERE, doc["path"]))
            if content:
                parts.append(f"### {doc['name']}\\n\`\`\`\\n{content}\\n\`\`\`\\n")
        except Exception:
            parts.append(f"### {doc['name']}\\n[Error: Could not read document]\\n")
    if images:
        parts.append(f"\\n_Note: {images} image(s) attached (processed separately if model supports vision)_\\n")
    return "\\n".join(parts) if len(parts) > 1 else ""


async def run(user_prompt: str, session: str | None = None) -> str:
    """Run the workflow once on \`user_prompt\` over the agent servers (already serving). The answer is the first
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
        """The original request as node \`nid\` sees it: never the outer prompt inside a workflow used as a step."""
        return requests.get(NESTED.get(nid, {}).get("prompt_from"), prompt)

    def received(nid: str) -> list:
        """The texts \`nid\` receives from its parents, a dispatcher standing for its own parents."""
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
                text = "\\n\\n".join(received(nid)) or request_of(nid)
                requests[nid] = text
                documents = _documents_block(ENTRIES[nid]["documents"])
                return f"{documents}\\n\\n---\\n\\n{text}" if documents else text
            case "exit":
                live = [p for p in node["parents"] if p in out and delivers(p, nid)]
                if len(live) == 1:
                    return out[live[0]]["text"]
                return "\\n\\n---\\n\\n".join(
                    f"## \\U0001F4C4 {'playbook' if nodes[p]['kind'] == 'playbook' else out[p]['source']}\\n\\n{out[p]['text']}"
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
            answers.append(parts[0] if len(parts) == 1 else "\\n\\n---\\n\\n".join(parts))
    answered = next((a for a in answers if a), None)
    if answered is not None:
        return answered
    return unrouted or (answers[0] if answers else "")`;

/**
 * MAF: Workflow nodes -- port of MAFWorkflowNodeEmit.php, byte for byte. The analyzed graph is already expanded
 * (WorkflowNodeGraph); this is what the compiled program adds for its entries, exits and nodes.
 */
export class MAFWorkflowNodeEmit {
  /** {nested, entries, exits}: see the PHP. */
  static facts(analyzed: any): { nested: any; entries: any; exits: any[] } {
    const out = { nested: oarr(), entries: oarr(), exits: [] as any[] };
    for (const id0 of values(analyzed['order'] ?? [])) {
      const id = strval(id0);
      const node = toArr(dig(analyzed, 'byId', id) ?? []);
      const cfg: any = is_array(node['config']) ? node['config'] : {};
      if (strval(cfg['workflow_name'] ?? '') === '') continue;
      const name = trim(strval(cfg['name'] ?? '')) || trim(strval(cfg['agent_name'] ?? '')) || CompiledRuntimeEmit.displayName(analyzed, id);
      out.nested[id] = { workflow: strval(cfg['workflow_name']), name,
        prompt_from: cfg['prompt_from'] !== undefined && cfg['prompt_from'] !== null ? strval(cfg['prompt_from']) : '' };
    }
    // Graph order, not run order: the expansion puts an inner workflow's exit before its outer one's.
    for (const [id, node] of entries<any>(toArr(analyzed['byId'] ?? []))) {
      const cfg: any = is_array(node?.['config']) ? node['config'] : {};
      if ((node?.['node_type'] ?? '') !== 'passthrough') continue;
      switch (strval(cfg['role'] ?? '')) {
        case 'entry':
          out.entries[strval(id)] = { name: strval(cfg['name'] ?? 'Workflow'),
            documents: values(toArr(dig(analyzed, 'nestedDocs', strval(id)) ?? [])) };
          break;
        case 'exit':
          out.exits.push([strval(id), strval(cfg['entry_id'] ?? ''), strval(cfg['workflow_name'] ?? ''), strval(cfg['name'] ?? 'Workflow')]);
          break;
        default:
          throw new Error(`MAF: node ${id} is a passthrough with no role.`);
      }
    }
    return out;
  }

  static has(analyzed: any): boolean {
    return values<any>(toArr(analyzed['byId'] ?? [])).some((n) => (n?.['node_type'] ?? '') === 'passthrough');
  }

  /** The script header's node list: a Workflow node's entry and exit are run, and named for what they are. */
  static docNodes(nodes: any, analyzed: any): any[] {
    return values<any>(nodes).map((n: any) => {
      if (n['type'] !== 'passthrough') return n;
      const role = strval(dig(analyzed, 'byId', strval(n['id']), 'config', 'role') ?? '');
      return { ...n, type: `workflow ${role}`, supported: true };
    });
  }

  /** The used workflows' Start documents as package files: [analysis with nestedDocs, files]. */
  static documents(analyzed: any, store: StartDocumentReader): [any, any[]] {
    const files: any[] = [];
    for (const [id, node] of entries<any>(toArr(analyzed['byId'] ?? []))) {
      const cfg: any = is_array(node?.['config']) ? node['config'] : {};
      if ((node?.['node_type'] ?? '') !== 'passthrough' || (cfg['role'] ?? '') !== 'entry') continue;
      const docs: any[] = [];
      values<any>(toArr(cfg['documents'] ?? [])).forEach((doc: any, i: number) => {
        const name = strval(doc?.['name'] ?? 'Document');
        if (strval(doc?.['mimeType'] ?? '').startsWith('image/')) {
          docs.push({ name, path: '', image: true });
          return;
        }
        const read = store === null ? null : store.read(doc);
        if (read === null) {
          throw new Error(`Workflow node "${strval(cfg['name'] ?? 'Workflow')}": the Start document "${name}" of workflow "`
            + `${strval(cfg['workflow_name'] ?? '')}" cannot be copied into the program. Attach it from your online storage, or remove it.`);
        }
        const bytes = Buffer.isBuffer(read) ? read : Buffer.from(read, 'utf8');
        const file = `start_documents/${id}_${i}_` + path.posix.basename(strval(doc['path']));
        files.push({ path: file, ...(isUtf8(bytes) ? { code: bytes.toString('utf8') } : { code: bytes.toString('base64'), encoding: 'base64' }) });
        docs.push({ name, path: file, image: false });
      });
      analyzed['nestedDocs'] = analyzed['nestedDocs'] ?? oarr();
      analyzed['nestedDocs'][strval(id)] = docs;
    }
    return [analyzed, files];
  }

  /** target with the libraries the copied documents are read with. */
  static target(target: CompiledTarget, analyzed: any): CompiledTarget {
    const docs = values<any>(toArr(analyzed['nestedDocs'] ?? [])).flatMap((d) => values<any>(d));
    return { ...target, framework: [...target.framework, ...PythonRequirements.documentNames(docs.filter((d) => !d['image']))] };
  }

  /** The executors' text, changed for nodes that sit inside a workflow used as a step. */
  static executors(block: string): string {
    block = block.replace(/RUN_STATE\["user_prompt"\](?! = )/g, () => '_request(self.node_id)');
    block = str_replace('ad["instructions"]', '_instructions(self.node_id, ad)', block);
    const edits: Array<[string, string]> = [
      ['RUN_STATE = {"user_prompt": ""}', 'RUN_STATE = {"user_prompt": "", "requests": {}, "ran": []}'],
      ['        RUN_STATE["user_prompt"] = str(prompt)\n', '        RUN_STATE["user_prompt"] = str(prompt)\n'
        + '        RUN_STATE["requests"], RUN_STATE["ran"] = {}, []\n'],
      ['what a code branch below it receives\n', 'what a code branch below it receives\n' + POST_INIT],
      ['and self._inbox[p].source_name != "Start"]', 'and self._inbox[p].source_name != "Start"\n'
        + '                 and not self._inbox[p].start_like]'],
    ];
    for (const [anchor, withText] of edits) {
      if (block.split(anchor).length - 1 !== 1) throw new Error('MAF: the executors no longer match: ' + anchor.trim());
      block = block.split(anchor).join(withText);
    }
    return block;
  }

  /** NESTED / ENTRIES / EXITS and the classes over them, after the executors. */
  static block(analyzed: any): string {
    const f = MAFWorkflowNodeEmit.facts(analyzed);
    const classes = RUNTIME + MAFWorkflowNodeEmit.nestedClass('AgentNodeExecutor') + MAFWorkflowNodeEmit.nestedClass('DispatcherNodeExecutor')
      + MAFWorkflowNodeEmit.nestedClass('PlaybookNodeExecutor')
      + (keysOf(analyzed['code'] ?? []).length === 0 ? '' : MAFWorkflowNodeEmit.nestedClass('CodeNodeExecutor'));
    return '# The workflows used as steps, compiled in as they were at compile time.\n'
      + 'NESTED = ' + PythonEmitHelpers.jsonToPython(stdObj(f.nested))
      + '   # node id -> its workflow, its name in a failure, prompt_from (the entry whose input it calls the request)\n'
      + 'ENTRIES = ' + PythonEmitHelpers.jsonToPython(stdObj(f.entries)) + '   # entry id -> the Workflow node\'s name, its Start documents\n'
      + 'EXITS = ' + PythonEmitHelpers.jsonToPython(f.exits) + '   # [exit id, entry id, workflow, node name], inner first\n\n\n'
      + rtrim(classes, '\n');
  }

  private static nestedClass(base: string): string {
    return `\n\nclass Nested${base}(${base}):\n`
      + `    """${base} for a node inside a workflow used as a step: a failure names both."""\n\n`
      + '    @handler\n'
      + '    async def on_parent_output(self, msg: NodeMessage, ctx: WorkflowContext[NodeMessage]) -> None:\n'
      + '        try:\n'
      + '            await super().on_parent_output(msg, ctx)\n'
      + '        except Exception as e:\n'
      + '            raise RuntimeError(_nested_failure(self.node_id, e)) from e\n';
  }

  /** run_workflow: a workflow used as a step that never reached its Output fails the run. */
  static runWorkflow(block: string): string {
    const anchor = '    ProgressReporter.end(len(_text))\n';
    if (block.split(anchor).length - 1 !== 1) throw new Error('MAF: run_workflow no longer matches');
    return block.split(anchor).join('    _unreached = _unreached_exit()\n    if _unreached:\n        raise RuntimeError(_unreached)\n' + anchor);
  }

  /** A node server inside a workflow used as a step: its request's [user_prompt], and a failure answered. */
  static a2aRunNode(runNode: string): string {
    const anchor = '    ad = AGENTS[nid]\n';
    if (runNode.split(anchor).length - 1 !== 1) throw new Error('MAF: the A2A run_node no longer matches');
    return rtrim(runNode.split(anchor).join('    ad = _a2a_settings(nid, request_text)\n'), '\n') + '\n\n\n' + A2A_SETTINGS;
  }

  /** orchestrator.py: a graph with the entries and exits in it, and a walk that runs them itself. */
  static orchestrator(code: string, analyzed: any): string {
    const f = MAFWorkflowNodeEmit.facts(analyzed);
    const layout = CompiledA2AEmit.layout(analyzed);
    const startId = strval(analyzed['startNodeId'] ?? '');
    const exitNames = new Map<string, string>(f.exits.map((e: any[]) => [e[0], e[3]]));
    const known = (id: string): boolean => has(layout, id) || has(f.entries, id) || exitNames.has(id);
    const parentsOf = (id: string): string[] => {
      const keep = values<any>(toArr(dig(analyzed, 'parents', id) ?? [])).map(strval).filter((p) => p === startId || known(p));
      return keep.length ? keep : [startId];
    };
    const nodes: any = oarr();
    const layers: string[][] = [];
    for (const layer of values(analyzed['layers'])) {
      const ids = values<any>(toArr(layer)).map(strval).filter(known);
      for (const n of ids) {
        const head = has(f.entries, n) ? { kind: 'entry', name: f.entries[n]['name'] }
          : exitNames.has(n) ? { kind: 'exit', name: exitNames.get(n) }
            : { kind: layout[n]['kind'], name: layout[n]['display'] };
        nodes[n] = { ...head, parents: parentsOf(n) };
        const targets = dig(analyzed, 'playbooks', n, 'exit_targets');
        if (targets !== null && targets !== undefined) nodes[n]['exit_targets'] = targets;
      }
      if (ids.length) layers.push(ids);
    }
    const outputs: any = oarr();
    for (const [id, node] of entries<any>(toArr(analyzed['byId'] ?? []))) {
      if (GraphAnalyzer.typeOf(node) === 'output') outputs[strval(id)] = parentsOf(strval(id));
    }
    const graph = { start: startId, layers, nodes: stdObj(nodes), outputs: stdObj(outputs) };
    const tables = 'GRAPH = ' + PythonEmitHelpers.jsonToPython(graph) + '   # the canvas: layers, each node\'s kind and parents, the Outputs\n'
      + '# The workflows used as steps, compiled in as they were at compile time.\n'
      + 'NESTED = ' + PythonEmitHelpers.jsonToPython(stdObj(f.nested)) + '   # node id -> workflow, name in a failure, prompt_from\n'
      + 'ENTRIES = ' + PythonEmitHelpers.jsonToPython(stdObj(f.entries)) + '   # entry id -> name, Start documents\n'
      + 'EXITS = ' + PythonEmitHelpers.jsonToPython(f.exits) + '   # [exit id, entry id, workflow, node name], inner first\n';

    const graphEnd = '# the canvas: layers, each node\'s kind and parents\n';
    const from = code.indexOf('\nGRAPH = ');
    const to = code.indexOf(graphEnd);
    const run = code.indexOf('async def run(user_prompt: str');
    const main = code.indexOf('def main() -> None:\n');
    if (from < 0 || to < 0 || run < 0 || main < 0) throw new Error('MAF: the A2A orchestrator no longer matches its graph walk');
    return code.slice(0, from + 1) + tables + code.slice(to + graphEnd.length, run) + WALK + '\n\n' + code.slice(main);
  }

  /** README.md and ARCHITECTURE.md: which workflows are compiled in, as they were at compile time. */
  static readme(files: any, analyzed: any): any {
    const facts = MAFWorkflowNodeEmit.facts(analyzed);
    const names = [...new Set(values<any>(facts.nested).map((n) => n['workflow']))];
    if (names.length === 0) return files;
    // The README's step list knows no Workflow node: its entry and exit would read as agents.
    const labels = [...new Set(values<any>(facts.entries).map((e) => strval(e['name'])))];
    const list = names.map((n) => `\`${n}\``).join(', ');
    const section = `\n## Workflows used as steps\n\n${list} `
      + (names.length === 1 ? 'is compiled into this program as it was' : 'are compiled into this program as they were')
      + ` at compile time. To pick up later changes to ${list}, compile this workflow again.\n`;
    const design = '\nA workflow used as a step is a `WorkflowEntryExecutor`, `Nested*` executors over its nodes and a '
      + '`WorkflowExitExecutor` (in an A2A package the orchestrator runs the entry and the exit itself).\n';
    return values<any>(files).map((f) => {
      switch (f['path']) {
        case 'README.md': return { ...f, code: str_replace(labels.map((n) => `**${n}** -- agent.\n`),
          labels.map((n) => `**${n}** -- a workflow used as a step.\n`), f['code']) + section };
        case 'ARCHITECTURE.md': return { ...f, code: f['code'] + section + design };
        default: return f;
      }
    });
  }
}
