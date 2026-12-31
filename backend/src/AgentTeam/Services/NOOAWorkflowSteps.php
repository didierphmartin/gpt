<?php
declare(strict_types=1);

namespace AgentTeam\Services;

use RuntimeException;

/**
 * NOOA's side of Workflow nodes (nested workflows, spec 2026-12-12-workflow-node-design). The graph the generator
 * reads is already expanded (WorkflowNodeGraph): a passthrough entry, the used workflow's nodes (config.prompt_from,
 * config.path), a passthrough exit. The program follows the server runner: the entry and the exit are
 * GraphWorkflowRunner's passthrough, a copied node's "original user request" is its entry's input, and a failure or
 * an unreached exit is worded as there. A graph without Workflow nodes is compiled exactly as before.
 */
final class NOOAWorkflowSteps
{
    /** What a prompt_from node's instructions may say for "the user's request" (PromptTemplateProcessor). */
    private const PLACEHOLDER = '[user_prompt]';

    public static function has(array $analyzed): bool
    {
        return self::steps($analyzed) !== [];
    }

    /** The entries and exits, by id (ascending): [role, name (the Workflow node), workflow (B), entry, documents]. */
    public static function steps(array $analyzed): array
    {
        $out = [];
        foreach ((array) ($analyzed['byId'] ?? []) as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) !== 'passthrough') {
                continue;
            }
            $cfg = (array) ($node['config'] ?? []);
            $out[(string) $id] = ['role' => (string) ($cfg['role'] ?? ''), 'name' => (string) ($cfg['name'] ?? 'Workflow'),
                'workflow' => (string) ($cfg['workflow_name'] ?? ''), 'entry' => (string) ($cfg['entry_id'] ?? ''),
                'documents' => array_values((array) ($cfg['documents'] ?? []))];
        }
        ksort($out);
        return $out;
    }

    /**
     * What GRAPH's node $id carries for a workflow used as a step: the workflow it was copied from and the name a
     * failure gives it, the entry its user request comes from, the entry's documents. [] for a node of the workflow
     * itself.
     */
    public static function graphFields(array $analyzed, string $id, string $display): array
    {
        $cfg = (array) ($analyzed['byId'][$id]['config'] ?? []);
        $out = [];
        if ((string) ($cfg['workflow_name'] ?? '') !== '') {
            $out['workflow'] = (string) $cfg['workflow_name'];
            $out['label'] = trim((string) ($cfg['name'] ?? '')) ?: (trim((string) ($cfg['agent_name'] ?? '')) ?: $display);
        }
        if (isset($cfg['prompt_from'])) {
            $out['prompt_from'] = (string) $cfg['prompt_from'];
        }
        $step = self::steps($analyzed)[$id] ?? null;
        if ($step !== null && $step['role'] === 'entry') {
            $out['documents'] = array_map(fn($d) => ['name' => (string) ($d['name'] ?? 'Document'),
                'path' => (string) ($d['path'] ?? ''), 'mimeType' => (string) ($d['mimeType'] ?? '')], $step['documents']);
        }
        return $out;
    }

    /** GRAPH["exits"]: [[exit id, entry id, workflow, Workflow node], ...] -- an exit the run never reached fails it. */
    public static function exits(array $analyzed): array
    {
        $out = [];
        foreach (self::steps($analyzed) as $id => $s) {
            if ($s['role'] === 'exit') {
                $out[] = [(string) $id, $s['entry'], $s['workflow'], $s['name']];
            }
        }
        return $out;
    }

    /** Every document the program reads: the Start's, then each entry's (the used workflow's Start documents). */
    public static function documents(array $analyzed): array
    {
        $docs = array_values((array) ($analyzed['startDocuments'] ?? []));
        foreach (self::steps($analyzed) as $s) {
            array_push($docs, ...$s['documents']);
        }
        return $docs;
    }

    /**
     * A package's documents: the Start's and each entry's copied into start_documents/ in one pass (their names stay
     * apart), and $analyzed pointed at the copies. Returns [analyzed, the package files].
     */
    public static function packageDocuments(array $analyzed, ?StartDocumentStore $store): array
    {
        $all = LangGraphPackage::startDocuments(self::documents($analyzed), $store);
        $docs = $all['docs'];
        $analyzed['startDocuments'] = array_splice($docs, 0, count((array) ($analyzed['startDocuments'] ?? [])));
        foreach (self::steps($analyzed) as $id => $s) {
            if ($s['documents'] !== []) {
                $analyzed['byId'][$id]['config']['documents'] = array_splice($docs, 0, count($s['documents']));
            }
        }
        return [$analyzed, $all['files']];
    }

    /** Does $id's prompt, a node of a used workflow, name [user_prompt]? Its class then fills it at each run. */
    public static function fillsPrompt(array $analyzed, string $id): bool
    {
        return isset($analyzed['byId'][$id]['config']['prompt_from'])
            && str_contains((string) ($analyzed['agents'][$id]['systemPrompt'] ?? ''), self::PLACEHOLDER);
    }

    public static function fillsAnyPrompt(array $analyzed): bool
    {
        foreach (array_keys((array) ($analyzed['agents'] ?? [])) as $id) {
            if (self::fillsPrompt($analyzed, (string) $id)) {
                return true;
            }
        }
        return false;
    }

    /** The class lines that hold a prompt naming [user_prompt]: filled with the run's request to the workflow. */
    public static function filledPromptLines(string $prompt): array
    {
        return [
            '    "{self._node_prompt}"',
            '',
            '    # The system prompt, as written in the node form; [user_prompt] is what this run\'s Workflow node received.',
            '    _prompt_form = ' . PythonEmitHelpers::pyStr($prompt),
            '',
            '    @property',
            '    def _node_prompt(self) -> str:',
            '        return self._prompt_form.replace("[user_prompt]", _USER_PROMPT.get())',
        ];
    }

    /** The WorkflowSteps runtime class ($fills: and the run's request, for prompts naming [user_prompt]). */
    public static function runtimeBlock(bool $fills): string
    {
        $var = !$fills ? '' : "import contextvars\n\n"
            . "# What the running node's Workflow node received: [user_prompt] in a used workflow's instructions.\n"
            . "_USER_PROMPT = contextvars.ContextVar(\"user_prompt\", default=\"\")\n\n\n";
        return $var . <<<'PY'
class WorkflowSteps:
    """A workflow used as a step of this one (a Workflow node), compiled in: its entry and exit, and how its
    failures are worded -- the SynergyAI server runner's rules."""

    @staticmethod
    def documents(docs: list) -> str:
        """The used workflow's Start documents, as its Start puts them before its input ('' without any)."""
        parts, images = ["## Attached Documents\n"], 0
        for doc in docs:
            if doc.get("mimeType", "").startswith("image/"):
                images += 1
                continue
            path = doc.get("path", "")
            if path and not os.path.isabs(path):
                path = os.path.join(_HERE, path)
            try:
                content = _convert_doc_to_markdown(path)
                if content:
                    parts.append(f"### {doc['name']}\n```\n{content}\n```\n")
            except Exception as e:
                print(f"[warn] document {doc['name']!r} could not be read: {e}", flush=True)
                parts.append(f"### {doc['name']}\n[Error: Could not read document]\n")
        if images:
            parts.append(f"\n_Note: {images} image(s) attached (processed separately if model supports vision)_\n")
        return "\n".join(parts) if len(parts) > 1 else ""

    @staticmethod
    def received(nodes: dict, parents: list, texts: dict, routes: dict, seen: frozenset = frozenset()) -> list:
        """The texts an entry received from the parents that ran; a dispatcher that routed stands for its own."""
        got = []
        for p in parents:
            if p not in texts or p in seen:
                continue
            if nodes.get(p, {}).get("kind") == "dispatcher" and routes.get(p):
                got += WorkflowSteps.received(nodes, nodes[p]["parents"], texts, routes, seen | {p})
            elif texts[p]:
                got.append(texts[p])
        return got

    @staticmethod
    def entry_output(node: dict, request: str) -> str:
        """What the entry passes on: what the Workflow node received, after the used workflow's Start documents."""
        docs = WorkflowSteps.documents(node.get("documents", []))
        return docs + "\n\n---\n\n" + request if docs else request

    @staticmethod
    def exit_output(nodes: dict, nid: str, texts: dict, routes: dict) -> str:
        """What the exit passes on (the used workflow's Output): one sender's output as it is, several under
        their names. A sender that took another exit is left out."""
        inputs = []
        for p in dict.fromkeys(nodes[nid]["parents"]):
            kind = nodes.get(p, {}).get("kind", "start")
            if p not in texts or (kind != "dispatcher" and p in routes and nid not in routes[p]):
                continue
            source = kind if kind in ("start", "code", "playbook") else nodes[p]["name"]
            inputs.append((source, texts[p]))
        if len(inputs) == 1:
            return inputs[0][1]
        return "\n\n---\n\n".join(f"## 📄 {source}\n\n{text}" for source, text in inputs)

    @staticmethod
    def stop_line(text: str) -> str:
        """The reply's last non-empty line when it starts with `STOP:` (the node failed), else ''."""
        lines = [ln.strip() for ln in str(text).splitlines() if ln.strip()]
        return lines[-1] if lines and lines[-1].startswith("STOP:") else ""

    @staticmethod
    def failure(node: dict, error) -> RuntimeError:
        """A node of the used workflow failed: Workflow "<B>" failed at "<node>": <its first line>."""
        line = next((ln.strip() for ln in str(error).splitlines() if ln.strip()), "")
        line = line.removeprefix("Error:").lstrip()
        return RuntimeError(f'Workflow "{node["workflow"]}" failed at "{node["label"]}"' + (f": {line}" if line else ""))

    @staticmethod
    def check_exits(nodes: dict, exits: list, ran: list) -> None:
        """A used workflow that started and ended elsewhere than its Output fails the run."""
        for exit_id, entry_id, workflow, name in exits:
            if exit_id in ran or entry_id not in ran:
                continue
            last = next((nodes[n]["label"] for n in reversed(ran)
                         if n in nodes and nodes[n].get("prompt_from") == entry_id), name)
            raise RuntimeError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')
PY;
    }

    // -------------------------------------------------------------------------
    // The walk (single file and agents in separate files)
    // -------------------------------------------------------------------------

    /** The driver's walk (_run_graph, before its optional parts are cut) with the workflow steps. */
    public static function driver(string $py, bool $fills): string
    {
        $py = self::replaceOnce($py, "    async def run_node(nid: str) -> str:\n",
            <<<'PY'
    received = {}   # a workflow step's entry id -> what its Workflow node received

    def prompt_for(nid: str) -> str:
        """The "original user request" of a node: a used workflow's node has what its Workflow node received."""
        return received.get(nodes[nid].get("prompt_from"), prompt)

    async def run_canvas_node(nid: str) -> str:

PY, 'run_node');
        $py = self::replaceOnce($py, "        parent_texts = [out[p] for p in node[\"parents\"] if p in out]\n",
            "        parent_texts = [out[p] for p in node[\"parents\"] if p in out]\n"
            . "        prompt = prompt_for(nid)\n"
            . ($fills ? "        _USER_PROMPT.set(prompt)\n" : ''), 'parent_texts');
        $py = self::replaceOnce($py, "    try:\n        for layer in GRAPH[\"layers\"]:\n",
            <<<'PY'
    async def run_node(nid: str) -> str:
        node = nodes[nid]
        match node["kind"]:
            case "entry":
                texts = {p: t for p, (_, t) in out.items()}
                got = WorkflowSteps.received(nodes, node["parents"], texts, routes)
                received[nid] = "\n\n".join(got) if got else prompt_for(nid)
                _rec_start(nid)
                text = WorkflowSteps.entry_output(node, received[nid])
                _rec_done(nid, text)
            case "exit":
                _rec_start(nid)
                text = WorkflowSteps.exit_output(nodes, nid, {p: t for p, (_, t) in out.items()}, routes)
                _rec_done(nid, text)
            case kind:
                try:
                    text = await run_canvas_node(nid)
                    stop = WorkflowSteps.stop_line(text) if "workflow" in node and kind == "agent" else ""
                    if stop:
                        raise RuntimeError(stop)
                except Exception as e:
                    if "workflow" not in node:
                        raise
                    raise WorkflowSteps.failure(node, e) from e
        return text

    try:
        for layer in GRAPH["layers"]:

PY, 'the layer loop');
        // Before the Output: a used workflow that never reached its exit fails the run.
        foreach (['    #--ONE-OUTPUT--', '    #--SEVERAL-OUTPUTS--'] as $mark) {
            $py = self::replaceOnce($py, $mark . "\n",
                $mark . "\n    WorkflowSteps.check_exits(nodes, GRAPH[\"exits\"], list(out))\n", $mark);
        }
        return $py;
    }

    /** The run records of the entries and exits, and host_id/path on a used workflow's events (the live canvas). */
    public static function recordingBlock(array $analyzed): string
    {
        $events = [];
        $meta = [];
        foreach ((array) ($analyzed['order'] ?? []) as $id) {
            $id = (string) $id;
            $cfg = (array) ($analyzed['byId'][$id]['config'] ?? []);
            if (!isset($cfg['host_id'])) {
                continue;
            }
            $event = ['host_id' => (int) $cfg['host_id'], 'path' => array_values((array) ($cfg['path'] ?? []))];
            if (isset($cfg['role'])) {
                $event['role'] = (string) $cfg['role'];
                $meta["node_{$id}"] = [$id, 'passthrough', (string) ($cfg['name'] ?? 'Workflow')];
            }
            $events[$id] = $event;
        }
        return 'NODE_META.update(' . PythonEmitHelpers::jsonToPython($meta) . ")   # the workflow steps' entries and exits\n"
            . '# A used workflow\'s node -> the Workflow node it shows on (host_id), the way there, an entry\'s or exit\'s role.'
            . "\nSTEP_EVENTS = " . PythonEmitHelpers::jsonToPython($events) . "\n\n\n"
            . <<<'PY'
_set_plain_recorder = _set_recorder


def _set_recorder(recorder) -> None:
    """The run's recorder, stamping a used workflow's node events with their Workflow node."""
    if recorder is not None:
        emit = recorder.emit

        def stamped(type: str, **fields) -> dict:
            step = STEP_EVENTS.get(str(fields.get("node_id")))
            if step:
                fields = {**fields, **step, "agent_name": fields.get("node_name")}
            return emit(type, **fields)

        recorder.emit = stamped
    _set_plain_recorder(recorder)
PY;
    }

    // -------------------------------------------------------------------------
    // A2A
    // -------------------------------------------------------------------------

    /**
     * The A2A orchestrator with the workflow steps: the entries and exits have no server, so GRAPH gets them here
     * and the walk runs them itself.
     */
    public static function orchestrator(string $code, array $analyzed, array $graph): string
    {
        $code = (string) preg_replace_callback("/^GRAPH = .*?(   # the canvas: layers, each node's kind and parents)$/ms",
            fn(array $m): string => 'GRAPH = ' . PythonEmitHelpers::jsonToPython($graph) . $m[1], $code, 1, $n);
        if ($n !== 1) {
            throw new \LogicException('NOOA: the GRAPH of the A2A orchestrator no longer matches');
        }
        $code = self::replaceOnce($code, "# ==============================================================\n# THE GRAPH WALK",
            self::runtimeBlock(false) . "\n\n\n# ==============================================================\n# THE GRAPH WALK",
            'the graph walk banner');
        $code = self::replaceOnce($code, "    async def run_node(nid: str) -> str:\n",
            <<<'PY'
    received = {}   # a workflow step's entry id -> what its Workflow node received

    def prompt_for(nid: str) -> str:
        """The "original user request" of a node: a used workflow's node has what its Workflow node received."""
        return received.get(nodes[nid].get("prompt_from"), prompt)

    def ran_texts() -> dict:
        return {GRAPH["start"]: prompt, **{p: o["text"] for p, o in out.items()}}

    async def run_remote(nid: str) -> str:

PY, 'the A2A run_node');
        $code = self::replaceOnce($code, 'request = node_request(node, prompt, ', 'request = node_request(node, prompt_for(nid), ',
            'the A2A request');
        $code = self::replaceOnce($code, "    for layer in GRAPH[\"layers\"]:\n",
            <<<'PY'
    async def run_node(nid: str) -> str:
        node = nodes[nid]
        match node["kind"]:
            case "entry":
                got = WorkflowSteps.received(nodes, node["parents"], ran_texts(), routes)
                received[nid] = "\n\n".join(got) if got else prompt_for(nid)
                return WorkflowSteps.entry_output(node, received[nid])
            case "exit":
                return WorkflowSteps.exit_output(nodes, nid, ran_texts(), routes)
            case kind:
                try:
                    text = await run_remote(nid)
                    stop = WorkflowSteps.stop_line(text) if "workflow" in node and kind == "agent" else ""
                    if stop:
                        raise RuntimeError(stop)
                except Exception as e:
                    if "workflow" not in node:
                        raise
                    raise WorkflowSteps.failure(node, e) from e
                return text

    for layer in GRAPH["layers"]:

PY, 'the A2A layer loop');
        // A dispatcher that fails inside a step reaches main() worded as the step's failure: the same line, no traceback.
        if (WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'] !== []) {
            $code = self::replaceOnce($code, "    except DispatcherFailed as e:\n",
                "    except RuntimeError as e:\n"
                . "        if not (isinstance(e, DispatcherFailed) or isinstance(e.__cause__, DispatcherFailed)):\n"
                . "            raise\n", "the A2A main");
        }
        // After the walk: a used workflow that never reached its exit fails the run.
        return self::replaceOnce($code, "            out[nid] = {\"source\": nodes[nid][\"name\"], \"text\": text}\n",
            "            out[nid] = {\"source\": nodes[nid][\"name\"], \"text\": text}\n"
            . "    WorkflowSteps.check_exits(nodes, GRAPH[\"exits\"], list(out))\n", 'the A2A results');
    }

    /** A node server's run_node: [user_prompt] is the request its input opens with (build_context's first part). */
    public static function a2aRunNode(string $runNode): string
    {
        return self::replaceOnce($runNode, "    nid = NODE[\"id\"]\n",
            "    nid = NODE[\"id\"]\n"
            . "    opening, rest = 'Original user request: \"', '\"\\n\\nYou are receiving the following inputs from upstream agents'\n"
            . "    _USER_PROMPT.set(request_text.removeprefix(opening).split(rest, 1)[0])\n", 'the A2A node server');
    }

    /** A2A has no code node: the used workflow's are named. */
    public static function refuseA2A(array $analyzed): void
    {
        foreach ((array) ($analyzed['code'] ?? []) as $id => $cd) {
            $wf = (string) (($analyzed['byId'][$id]['config'] ?? [])['workflow_name'] ?? '');
            if ($wf !== '') {
                throw new RuntimeException("Code node '{$cd['display']}' of the workflow '{$wf}' used as a step: code nodes are "
                    . 'not supported by the A2A packaging yet. Compile this workflow as a single file or with agents in '
                    . 'separate files.');
            }
        }
    }

    // -------------------------------------------------------------------------
    // Documentation
    // -------------------------------------------------------------------------

    /** The header's node rows: an entry and an exit are named for what they are. */
    public static function docRows(array $rows, array $analyzed): array
    {
        $steps = self::steps($analyzed);
        return array_map(function (array $row) use ($steps): array {
            $s = $steps[(string) $row['id']] ?? null;
            if ($s !== null) {
                $row['type'] = "workflow {$s['role']}: {$s['workflow']}";
            }
            return $row;
        }, $rows);
    }

    /**
     * The package's README.md: the steps a used workflow adds are named, and a section says that each used workflow
     * is compiled in as it was.
     */
    public static function readme(string $readme, array $analyzed): string
    {
        $steps = self::steps($analyzed);
        $rows = array_values(array_filter(WorkflowGraphAnalyzer::docNodesFromAnalyzed($analyzed),
            fn($r) => !in_array($r['type'] ?? '', ['start', 'output'], true)));
        foreach ($rows as $i => $row) {
            $s = $steps[(string) $row['id']] ?? null;
            if ($s === null) {
                continue;
            }
            $what = $s['role'] === 'entry' ? "starts the workflow \"{$s['workflow']}\", used as a step"
                : "ends the workflow \"{$s['workflow']}\": passes on what its Output produces";
            $n = $i + 1;
            $readme = (string) preg_replace_callback('/^' . $n . '\. \*\*.*$/m',
                fn() => "{$n}. **{$s['name']}** -- {$what}.", $readme, 1);
        }
        $names = array_values(array_unique(array_column($steps, 'workflow')));
        $quoted = implode(', ', array_map(fn($w) => "\"{$w}\"", $names));
        $host = (string) $analyzed['workflow']['name'];
        $section = "## Workflows compiled in\n\n"
            . "This workflow uses " . (count($names) > 1 ? 'other workflows as steps' : 'another workflow as a step')
            . ": {$quoted}. " . (count($names) > 1 ? 'Each is' : 'It is') . " compiled into this program as it was when the\n"
            . "program was compiled. To pick up later changes to {$quoted}, compile \"{$host}\" again.\n\n";
        return self::replaceOnce($readme, "## This folder\n", $section . "## This folder\n", "the README's This folder");
    }

    /** $files ([path, code]) with the README above. */
    public static function withReadme(array $files, array $analyzed): array
    {
        return array_map(fn(array $f): array => $f['path'] === 'README.md'
            ? ['code' => self::readme($f['code'], $analyzed)] + $f : $f, $files);
    }

    private static function replaceOnce(string $code, string $anchor, string $with, string $what): string
    {
        if (substr_count($code, $anchor) !== 1) {
            throw new \LogicException("NOOA: {$what} no longer matches");
        }
        return str_replace($anchor, $with, $code);
    }
}
