<?php
declare(strict_types=1);

namespace AgentTeam\Services;

use LogicException;
use RuntimeException;

/**
 * MAF: Workflow nodes (spec 2026-12-12-workflow-node-design). The analyzed graph is already expanded
 * (WorkflowNodeGraph): a Workflow node is an 'entry' passthrough, a copy of its workflow's nodes and an 'exit'
 * passthrough. This class is what the compiled program adds for them; a graph without them compiles unchanged.
 */
final class MAFWorkflowNodeEmit
{
    /**
     * @return array{nested: array<string,array>, entries: array<string,array>, exits: list<array>}
     *   nested: every node the expansion added, by id: its workflow, the name a failure gives it, its prompt_from;
     *   entries: entry id => {name, documents}; exits: [exit id, entry id, workflow, node name], innermost first.
     */
    public static function facts(array $analyzed): array
    {
        $out = ['nested' => [], 'entries' => [], 'exits' => []];
        foreach ((array) ($analyzed['order'] ?? []) as $id) {
            $id = (string) $id;
            $node = (array) ($analyzed['byId'][$id] ?? []);
            $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
            if ((string) ($cfg['workflow_name'] ?? '') === '') {
                continue;
            }
            $name = trim((string) ($cfg['name'] ?? '')) ?: trim((string) ($cfg['agent_name'] ?? ''))
                ?: CompiledRuntimeEmit::displayName($analyzed, $id);
            $out['nested'][$id] = ['workflow' => (string) $cfg['workflow_name'], 'name' => $name,
                'prompt_from' => isset($cfg['prompt_from']) ? (string) $cfg['prompt_from'] : ''];
        }
        // Graph order, not run order: the expansion puts an inner workflow's exit before its outer one's.
        foreach ((array) ($analyzed['byId'] ?? []) as $id => $node) {
            $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
            if (($node['node_type'] ?? '') !== 'passthrough') {
                continue;
            }
            $id = (string) $id;
            match ((string) ($cfg['role'] ?? '')) {
                'entry' => $out['entries'][$id] = ['name' => (string) ($cfg['name'] ?? 'Workflow'),
                    'documents' => array_values((array) ($analyzed['nestedDocs'][$id] ?? []))],
                'exit' => $out['exits'][] = [$id, (string) ($cfg['entry_id'] ?? ''), (string) ($cfg['workflow_name'] ?? ''),
                    (string) ($cfg['name'] ?? 'Workflow')],
                default => throw new RuntimeException("MAF: node {$id} is a passthrough with no role."),
            };
        }
        return $out;
    }

    public static function has(array $analyzed): bool
    {
        foreach ((array) ($analyzed['byId'] ?? []) as $node) {
            if (($node['node_type'] ?? '') === 'passthrough') {
                return true;
            }
        }
        return false;
    }

    /** The script header's node list: a Workflow node's entry and exit are run, and named for what they are. */
    public static function docNodes(array $nodes, array $analyzed): array
    {
        return array_map(function (array $n) use ($analyzed): array {
            if ($n['type'] !== 'passthrough') {
                return $n;
            }
            $role = (string) ($analyzed['byId'][$n['id']]['config']['role'] ?? '');
            return ['type' => "workflow {$role}", 'supported' => true] + $n;
        }, $nodes);
    }

    /**
     * The Start documents of the workflows used as steps, copied into the package (start_documents/, named by the
     * entry's id). An image is only counted, as on the server. A document that cannot be copied is refused: the
     * program could not read it, and would answer differently.
     *
     * @return array{0: array, 1: list<array>} the analysis (nestedDocs by entry id) and the package files
     */
    public static function documents(array $analyzed, ?StartDocumentStore $store): array
    {
        $files = [];
        foreach ((array) ($analyzed['byId'] ?? []) as $id => $node) {
            $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
            if (($node['node_type'] ?? '') !== 'passthrough' || ($cfg['role'] ?? '') !== 'entry') {
                continue;
            }
            $docs = [];
            foreach (array_values((array) ($cfg['documents'] ?? [])) as $i => $doc) {
                $doc = (array) $doc;
                $name = (string) ($doc['name'] ?? 'Document');
                if (str_starts_with((string) ($doc['mimeType'] ?? ''), 'image/')) {
                    $docs[] = ['name' => $name, 'path' => '', 'image' => true];
                    continue;
                }
                $bytes = $store?->read($doc);
                if ($bytes === null) {
                    throw new RuntimeException('Workflow node "' . ($cfg['name'] ?? 'Workflow') . "\": the Start document \"{$name}\" of workflow \""
                        . ($cfg['workflow_name'] ?? '') . '" cannot be copied into the program. Attach it from your online storage, or remove it.');
                }
                $path = "start_documents/{$id}_{$i}_" . basename((string) $doc['path']);
                $files[] = ['path' => $path] + (mb_check_encoding($bytes, 'UTF-8')
                    ? ['code' => $bytes] : ['code' => base64_encode($bytes), 'encoding' => 'base64']);
                $docs[] = ['name' => $name, 'path' => $path, 'image' => false];
            }
            $analyzed['nestedDocs'][(string) $id] = $docs;
        }
        return [$analyzed, $files];
    }

    /** $target with the libraries the copied documents are read with. */
    public static function target(array $target, array $analyzed): array
    {
        $docs = array_merge([], ...array_values((array) ($analyzed['nestedDocs'] ?? [])));
        $target['framework'] = array_merge($target['framework'],
            PythonRequirements::documentNames(array_filter($docs, fn($d) => !$d['image'])));
        return $target;
    }

    /** The executors' text, changed for nodes that sit inside a workflow used as a step. */
    public static function executors(string $block): string
    {
        // What a node calls the original request, and its instructions.
        $block = (string) preg_replace('/RUN_STATE\["user_prompt"\](?! = )/', '_request(self.node_id)', $block);
        $block = str_replace('ad["instructions"]', '_instructions(self.node_id, ad)', $block);
        $edits = [
            'RUN_STATE = {"user_prompt": ""}' => 'RUN_STATE = {"user_prompt": "", "requests": {}, "ran": []}',
            "        RUN_STATE[\"user_prompt\"] = str(prompt)\n" => "        RUN_STATE[\"user_prompt\"] = str(prompt)\n"
                . "        RUN_STATE[\"requests\"], RUN_STATE[\"ran\"] = {}, []\n",
            "what a code branch below it receives\n" => "what a code branch below it receives\n" . <<<'PY'
    start_like: bool = False   # a Workflow node's entry without documents: its text is the request, as Start's is

    def __post_init__(self):
        """A node of a workflow used as a step has reported: note it; an agent's STOP: line fails it."""
        if self.skipped or self.source_id not in NESTED:
            return
        RUN_STATE["ran"].append(self.source_id)
        if self.source_id in AGENTS and not self.route_to:
            stop = _stop_line(self.text)
            if stop:
                raise RuntimeError(stop)

PY,
            'and self._inbox[p].source_name != "Start"]' => 'and self._inbox[p].source_name != "Start"' . "\n"
                . '                 and not self._inbox[p].start_like]',
        ];
        foreach ($edits as $anchor => $with) {
            if (substr_count($block, $anchor) !== 1) {
                throw new LogicException('MAF: the executors no longer match: ' . trim($anchor));
            }
            $block = str_replace($anchor, $with, $block);
        }
        return $block;
    }

    /** NESTED / ENTRIES / EXITS and the classes over them, after the executors. */
    public static function block(array $analyzed): string
    {
        $f = self::facts($analyzed);
        $classes = self::runtime();
        $classes .= self::nestedClass('AgentNodeExecutor') . self::nestedClass('DispatcherNodeExecutor')
            . self::nestedClass('PlaybookNodeExecutor')
            . (empty($analyzed['code']) ? '' : self::nestedClass('CodeNodeExecutor'));
        return "# The workflows used as steps, compiled in as they were at compile time.\n"
            . 'NESTED = ' . PythonEmitHelpers::jsonToPython((object) $f['nested'])
            . "   # node id -> its workflow, its name in a failure, prompt_from (the entry whose input it calls the request)\n"
            . 'ENTRIES = ' . PythonEmitHelpers::jsonToPython((object) $f['entries']) . "   # entry id -> the Workflow node's name, its Start documents\n"
            . 'EXITS = ' . PythonEmitHelpers::jsonToPython($f['exits']) . "   # [exit id, entry id, workflow, node name], inner first\n\n\n"
            . rtrim($classes, "\n");
    }

    private static function nestedClass(string $base): string
    {
        return "\n\nclass Nested{$base}({$base}):\n"
            . "    \"\"\"{$base} for a node inside a workflow used as a step: a failure names both.\"\"\"\n\n"
            . "    @handler\n"
            . "    async def on_parent_output(self, msg: NodeMessage, ctx: WorkflowContext[NodeMessage]) -> None:\n"
            . "        try:\n"
            . "            await super().on_parent_output(msg, ctx)\n"
            . "        except Exception as e:\n"
            . "            raise RuntimeError(_nested_failure(self.node_id, e)) from e\n";
    }

    private static function runtime(): string
    {
        return <<<'PY'
def _request(nid: str) -> str:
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

PY;
    }

    /** run_workflow: a workflow used as a step that never reached its Output fails the run. */
    public static function runWorkflow(string $block): string
    {
        $anchor = "    ProgressReporter.end(len(_text))\n";
        if (substr_count($block, $anchor) !== 1) {
            throw new LogicException('MAF: run_workflow no longer matches');
        }
        return str_replace($anchor, "    _unreached = _unreached_exit()\n    if _unreached:\n"
            . "        raise RuntimeError(_unreached)\n" . $anchor, $block);
    }

    /** A node server inside a workflow used as a step: its request's [user_prompt], and a failure answered. */
    public static function a2aRunNode(string $runNode): string
    {
        $anchor = "    ad = AGENTS[nid]\n";
        if (substr_count($runNode, $anchor) !== 1) {
            throw new LogicException('MAF: the A2A run_node no longer matches');
        }
        return rtrim(str_replace($anchor, "    ad = _a2a_settings(nid, request_text)\n", $runNode), "\n") . "\n\n\n" . <<<'PY'
def _a2a_settings(nid: str, request_text: str) -> dict:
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
        return {"text": _nested_failure(NODE["id"], e), "route": "", "notes": "", "status": "failed"}
PY;
    }

    /**
     * orchestrator.py (shared with the other targets) walks agents only: MAF's copy gets a graph with the entries
     * and exits in it, and a walk that runs them itself.
     */
    public static function orchestrator(string $code, array $analyzed): string
    {
        $f = self::facts($analyzed);
        $layout = CompiledA2AEmit::layout($analyzed);
        $startId = (string) ($analyzed['startNodeId'] ?? '');
        $known = fn(string $id): bool => isset($layout[$id]) || isset($f['entries'][$id])
            || in_array($id, array_column($f['exits'], 0), true);
        $parentsOf = fn(string $id): array => array_values(array_filter(array_map('strval', (array) ($analyzed['parents'][$id] ?? [])),
            fn($p) => $p === $startId || $known($p))) ?: [$startId];
        $exitNames = array_column($f['exits'], 3, 0);
        $nodes = [];
        $layers = [];
        foreach (array_values((array) $analyzed['layers']) as $layer) {
            $ids = array_values(array_filter(array_map('strval', (array) $layer), $known));
            foreach ($ids as $n) {
                $nodes[$n] = match (true) {
                    isset($f['entries'][$n]) => ['kind' => 'entry', 'name' => $f['entries'][$n]['name']],
                    isset($exitNames[$n]) => ['kind' => 'exit', 'name' => $exitNames[$n]],
                    default => ['kind' => $layout[$n]['kind'], 'name' => $layout[$n]['display']],
                } + ['parents' => $parentsOf($n)];
                if (isset($analyzed['playbooks'][$n]['exit_targets'])) {
                    $nodes[$n]['exit_targets'] = $analyzed['playbooks'][$n]['exit_targets'];
                }
            }
            if ($ids) {
                $layers[] = $ids;
            }
        }
        $outputs = [];
        foreach ((array) $analyzed['byId'] as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') {
                $outputs[(string) $id] = $parentsOf((string) $id);
            }
        }
        $graph = ['start' => $startId, 'layers' => $layers, 'nodes' => (object) $nodes, 'outputs' => (object) $outputs];
        $tables = 'GRAPH = ' . PythonEmitHelpers::jsonToPython($graph) . "   # the canvas: layers, each node's kind and parents, the Outputs\n"
            . "# The workflows used as steps, compiled in as they were at compile time.\n"
            . 'NESTED = ' . PythonEmitHelpers::jsonToPython((object) $f['nested']) . "   # node id -> workflow, name in a failure, prompt_from\n"
            . 'ENTRIES = ' . PythonEmitHelpers::jsonToPython((object) $f['entries']) . "   # entry id -> name, Start documents\n"
            . 'EXITS = ' . PythonEmitHelpers::jsonToPython($f['exits']) . "   # [exit id, entry id, workflow, node name], inner first\n";

        $graphEnd = "# the canvas: layers, each node's kind and parents\n";
        $from = strpos($code, "\nGRAPH = ");
        $to = strpos($code, $graphEnd);
        $run = strpos($code, 'async def run(user_prompt: str');
        $main = strpos($code, "def main() -> None:\n");
        if ($from === false || $to === false || $run === false || $main === false) {
            throw new LogicException('MAF: the A2A orchestrator no longer matches its graph walk');
        }
        return substr($code, 0, $from + 1) . $tables . substr($code, $to + strlen($graphEnd), $run - $to - strlen($graphEnd))
            . self::walk() . "\n\n" . substr($code, $main);
    }

    private static function walk(): string
    {
        return <<<'PY'
def _stop_line(text: str) -> str:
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
    return unrouted or (answers[0] if answers else "")
PY;
    }

    /** README.md and ARCHITECTURE.md: which workflows are compiled in, as they were at compile time. */
    public static function readme(array $files, array $analyzed): array
    {
        $facts = self::facts($analyzed);
        $names = array_values(array_unique(array_column($facts['nested'], 'workflow')));
        if ($names === []) {
            return $files;
        }
        // The README's step list knows no Workflow node: its entry and exit would read as agents.
        $labels = array_values(array_unique(array_column($facts['entries'], 'name')));
        $list = implode(', ', array_map(fn($n) => "`{$n}`", $names));
        $section = "\n## Workflows used as steps\n\n{$list} "
            . (count($names) === 1 ? 'is compiled into this program as it was' : 'are compiled into this program as they were')
            . " at compile time. To pick up later changes to {$list}, compile this workflow again.\n";
        $design = "\nA workflow used as a step is a `WorkflowEntryExecutor`, `Nested*` executors over its nodes and a "
            . "`WorkflowExitExecutor` (in an A2A package the orchestrator runs the entry and the exit itself).\n";
        return array_map(fn($f) => match ($f['path']) {
            'README.md' => ['code' => str_replace(array_map(fn($n) => "**{$n}** -- agent.\n", $labels),
                array_map(fn($n) => "**{$n}** -- a workflow used as a step.\n", $labels), $f['code']) . $section] + $f,
            'ARCHITECTURE.md' => ['code' => $f['code'] . $section . $design] + $f,
            default => $f,
        }, $files);
    }
}
