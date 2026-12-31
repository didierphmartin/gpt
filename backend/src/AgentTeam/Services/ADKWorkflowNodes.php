<?php

declare(strict_types=1);

namespace AgentTeam\Services;

/**
 * Workflow nodes (a workflow used as one step, WorkflowNodeGraph) in ADK programs: what the graph says about them,
 * and the Python they add. A graph without one gets nothing from here: its program is the same as before.
 */
final class ADKWorkflowNodes
{
    /** The classes of the steps: entry, exit, a node inside a used workflow, and the end-of-run check. */
    public const RUNTIME = <<<'PY'
class WorkflowStepError(RuntimeError):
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
        raise WorkflowStepError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')
PY;

    /** _CodeAgent's parents, as it reads them without Workflow nodes */
    public const PARENTS_FROM = <<<'PY'
        parents = [{"name": name, "text": str(st.get(key, "")), "start": bool(is_start)}
                   for key, name, is_start in self.parents if key in st]
        value = CODE_HARNESS.decode_input(parents, str(st.get("user_prompt", "")))
PY;

    /** And with them: each with the data and files passed on, the fallback its workflow's input. */
    public const PARENTS_TO = <<<'PY'
        parents = [_with_envelope({"name": name, "text": str(st.get(key, "")), "start": bool(is_start)},
                                  st.get("envelope_" + key.removeprefix("node_")))
                   for key, name, is_start in self.parents if key in st]
        value = CODE_HARNESS.decode_input(parents, str(st.get(self.prompt_key, st.get("user_prompt", ""))))
PY;

    /** A2A: what the orchestrator needs for the steps, before run(). */
    public const A2A_STEPS = <<<'PY'
class WorkflowStepError(RuntimeError):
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

PY;

    /** The orchestrator's node request */
    public const A2A_REQUEST_FROM = <<<'PY'
        request = node_request(node, prompt, [p for p in node["parents"] if p != GRAPH["start"]], out)
        res = await _run_remote_node(nid, request)

PY;

    /** With the entry and exit steps walked here, and a used workflow's nodes on its input. */
    public const A2A_REQUEST_TO = <<<'PY'
        if node["kind"] in ("entry", "exit"):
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

PY;

    /** A2A: a used workflow that ran must have reached its Output. */
    public const A2A_ENDS = <<<'PY'
    for exit_id, entry_id, workflow, name in GRAPH["steps"]:   # a workflow that ran must have reached its Output
        if exit_id not in out and entry_id in out:
            inside = [n for n in out if nodes[n].get("from") == entry_id]
            last = nodes[inside[-1]].get("display", nodes[inside[-1]]["name"]) if inside else name
            raise WorkflowStepError(f'Workflow "{workflow}" ended at "{last}" without reaching its Output')
    if GRAPH["output"]:

PY;

    /** [id => ['role', 'name', 'workflow', 'documents', 'entry_id', 'prompt_from']] of the entry and exit steps. */
    public static function passthroughs(array $analyzed): array
    {
        $out = [];
        foreach ((array) ($analyzed['byId'] ?? []) as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) !== 'passthrough') {
                continue;
            }
            $c = (array) ($node['config'] ?? []);
            $out[(string) $id] = ['role' => (string) ($c['role'] ?? ''), 'name' => (string) ($c['name'] ?? 'Workflow'),
                'workflow' => (string) ($c['workflow_name'] ?? ''), 'documents' => array_values((array) ($c['documents'] ?? [])),
                'entry_id' => (string) ($c['entry_id'] ?? ''), 'prompt_from' => (string) ($c['prompt_from'] ?? '')];
        }
        return $out;
    }

    public static function used(array $analyzed): bool
    {
        return self::passthroughs($analyzed) !== [];
    }

    public static function isRole(array $analyzed, string $id, string $role): bool
    {
        return (self::passthroughs($analyzed)[$id]['role'] ?? '') === $role;
    }

    /** The state key holding the request node $id sees: what its workflow's entry received, else the run's own. */
    public static function promptKey(array $analyzed, string $id, string $own = 'user_prompt'): string
    {
        $from = (string) ($analyzed['byId'][$id]['config']['prompt_from'] ?? '');
        return $from === '' ? $own : 'prompt_' . $from;
    }

    /** A node copied from a used workflow that can fail: an agent, a code node or a playbook. */
    public static function isInside(array $analyzed, string $id): bool
    {
        return (string) ($analyzed['byId'][$id]['config']['prompt_from'] ?? '') !== ''
            && (isset($analyzed['agents'][$id]) || isset($analyzed['code'][$id]) || isset($analyzed['playbooks'][$id]));
    }

    /** A node's name as the server runner names it in a failure. */
    public static function serverName(array $analyzed, string $id): string
    {
        $c = (array) ($analyzed['byId'][$id]['config'] ?? []);
        return trim((string) ($c['name'] ?? '')) ?: trim((string) ($c['agent_name'] ?? ''))
            ?: WorkflowGraphAnalyzer::typeOf($analyzed['byId'][$id] ?? []);
    }

    /** "W › b1": the name of a node of a used workflow in the program's logs. */
    public static function logName(array $analyzed, string $id, string $name): string
    {
        $path = (array) ($analyzed['byId'][$id]['config']['path'] ?? []);
        return $path === [] || isset(self::passthroughs($analyzed)[$id]) ? $name : implode(' › ', $path) . ' › ' . $name;
    }

    /** The source heading an exit (the Output rule) gives a parent, as the server runner does. */
    public static function sourceName(array $analyzed, string $id): string
    {
        return match (true) {
            isset($analyzed['agents'][$id]) => (string) $analyzed['agents'][$id]['name'],
            isset(self::passthroughs($analyzed)[$id]) => self::passthroughs($analyzed)[$id]['name'],
            default => WorkflowGraphAnalyzer::typeOf($analyzed['byId'][$id] ?? []),
        };
    }

    /**
     * WorkflowGraphAnalyzer's dispatch menus, plus the Workflow nodes (their entry steps) on a dispatcher's links, in
     * edge order: the server routes to them by their name too (DispatchRouting::targets).
     */
    public static function dispatchMenus(array $analyzed): array
    {
        $menus = WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'];
        $pass = self::passthroughs($analyzed);
        if ($pass === []) {
            return $menus;
        }
        foreach ((array) ($analyzed['order'] ?? []) as $did) {
            $did = (string) $did;
            $node = $analyzed['byId'][$did] ?? [];
            if (!in_array(WorkflowGraphAnalyzer::typeOf($node), ['agent', 'agent-template'], true)
                || (string) (($node['config'] ?? [])['agent_type'] ?? '') !== 'dispatcher') {
                continue;
            }
            $known = array_column($menus[$did] ?? [], null, 'id');
            $targets = [];
            foreach ((array) ($analyzed['edges'] ?? []) as $e) {
                if ((string) ($e['from'] ?? '') !== $did) {
                    continue;
                }
                $to = (string) $e['to'];
                if (isset($known[$to])) {
                    $targets[] = $known[$to];
                } elseif (($pass[$to]['role'] ?? '') === 'entry') {
                    $targets[] = ['id' => $to, 'name' => $pass[$to]['name']];
                }
            }
            if ($targets !== []) {
                $menus[$did] = $targets;
            }
        }
        return $menus;
    }

    /**
     * $analyzed as the run events' shared code must read it: a dispatcher whose only branches are Workflow nodes is
     * still a dispatcher that records itself (a stand-in code branch, outside the order, says so).
     */
    public static function forRecording(array $analyzed, array $menus): array
    {
        foreach ($menus as $did => $targets) {
            foreach ($targets as $t) {
                if (self::isRole($analyzed, (string) $t['id'], 'entry')) {
                    $stand = "w{$t['id']}";
                    $analyzed['byId'][$stand] = ['node_type' => 'code', 'config' => ['name' => $t['name']]];
                    $analyzed['code'][$stand] = ['display' => $t['name']];
                    $analyzed['edges'][] = ['from' => (string) $did, 'to' => $stand];
                }
            }
        }
        return $analyzed;
    }

    /** The used workflows' names, in the order their steps appear. */
    public static function workflowNames(array $analyzed): array
    {
        return array_values(array_unique(array_column(self::passthroughs($analyzed), 'workflow')));
    }

    private static function quoted(array $names): string
    {
        return implode(', ', array_map(fn($n) => '"' . $n . '"', $names));
    }

    /** The note the module docstring and the README carry. */
    public static function compiledInNote(array $analyzed): string
    {
        $names = self::quoted(self::workflowNames($analyzed));
        return "The workflows used as steps ({$names}) are compiled in as they were at compile time:\n"
            . "compile \"{$analyzed['workflow']['name']}\" again to pick up later changes to them.";
    }

    /** The package files with the README saying which workflows are compiled in (before "## Run"). */
    public static function withReadmeNote(array $files, array $analyzed): array
    {
        if (!self::used($analyzed)) {
            return $files;
        }
        $note = "## Workflows compiled in\n\n" . self::compiledInNote($analyzed) . "\n\n";
        // "What this workflow does" lists the entry and exit steps as agents: say what they are.
        $lines = [];
        $pass = self::passthroughs($analyzed);
        $rows = array_values(array_filter(WorkflowGraphAnalyzer::docNodesFromAnalyzed($analyzed),
            fn($n) => !in_array($n['type'] ?? '', ['start', 'output'], true)));
        foreach ($rows as $i => $row) {
            $p = $pass[(string) $row['id']] ?? null;
            if ($p !== null) {
                $head = ($i + 1) . ". **{$row['name']}** -- ";
                $lines["\n{$head}agent.\n"] = "\n{$head}the " . ($p['role'] === 'entry' ? 'start' : 'end')
                    . " of workflow \"{$p['workflow']}\", used as one step.\n";
            }
        }
        return array_map(function (array $f) use ($note, $lines): array {
            if ($f['path'] === 'README.md') {
                $f['code'] = strtr($f['code'], $lines);
                $at = strpos($f['code'], "## Run\n");
                $f['code'] = $at === false ? $f['code'] . "\n" . $note : substr($f['code'], 0, $at) . $note . substr($f['code'], $at);
            }
            return $f;
        }, $files);
    }

    /** str_replace that fails loudly when the block it edits no longer has the text. */
    public static function patch(string $block, string $from, string $to): string
    {
        if (substr_count($block, $from) !== 1) {
            throw new \LogicException('ADK: a runtime block the Workflow nodes change no longer matches: ' . $from);
        }
        return str_replace($from, $to, $block);
    }

    /** _agent_instruction with [user_prompt] filled per workflow: the request that node sees. */
    public static function headerBlock(string $header): string
    {
        $header = self::patch($header, 'def _agent_instruction(prompt: str, parent_keys: list):',
            'def _agent_instruction(prompt: str, parent_keys: list, prompt_key: str = "raw_prompt"):');
        return self::patch($header, '"prefer your tools for current data over memory.\n\n" + prompt)',
            '"prefer your tools for current data over memory.\n\n"' . "\n"
            . '                + (prompt.replace("[user_prompt]", str(ctx.state.get(prompt_key, ""))) if prompt_key in ctx.state else prompt))');
    }

    /** _CodeAgent: the request of its workflow, and the data and files a code node passes on. */
    public static function codeAgentBlock(string $block): string
    {
        $block = self::patch($block, "    node_id: str = \"\"\n", "    node_id: str = \"\"\n    prompt_key: str = \"user_prompt\"   # the request it sees\n");
        $block = self::patch($block, self::PARENTS_FROM, self::PARENTS_TO);
        return self::patch($block, '"route_" + self.node_id: res["route"]}),',
            '"route_" + self.node_id: res["route"],' . "\n"
            . '                                             "envelope_" + self.node_id: _code_envelope(res, text)}),');
    }

    public static function playbookAgentBlock(string $block): string
    {
        $block = self::patch($block, "    source_keys: list = []     # parent state keys, in canvas order\n",
            "    source_keys: list = []     # parent state keys, in canvas order\n    prompt_key: str = \"user_prompt\"   # the request it sees\n");
        return self::patch($block, 'ctx.session.state.get("user_prompt", ""))',
            'ctx.session.state.get(self.prompt_key, ctx.session.state.get("user_prompt", "")))');
    }

    public static function dispatcherAgentBlock(string $block): string
    {
        $block = self::patch($block, "    task_keys: list = []     # [[parent state key, parent name]] in canvas order, Start left out; \"\" = a workflow's entry\n",
            "    task_keys: list = []     # [[parent state key, parent name]] in canvas order, Start left out; \"\" = a workflow's entry\n"
            . "    prompt_key: str = \"user_prompt\"   # the request it sees\n");
        return self::patch($block, 'request = str(st.get("user_prompt", ""))',
            'request = str(st.get(self.prompt_key, st.get("user_prompt", "")))');
    }

    public static function runtimeBlock(): string
    {
        return self::RUNTIME;
    }

    /** The entry and exit instances and WORKFLOW_STEPS, for the assembly section. $parents: id => codeParents() rows. */
    public static function stepsBlock(array $analyzed, array $parents, array $took): string
    {
        $pass = self::passthroughs($analyzed);
        $py = static fn(string $s): string => PythonEmitHelpers::pyStr($s);
        $out = [];
        foreach ($pass as $id => $p) {
            $id = (string) $id;
            $head = "# " . ($p['role'] === 'entry' ? 'Start' : 'Output') . " of workflow " . str_replace(["\n", '"'], [' ', "'"], $p['workflow'])
                . " used as the step " . str_replace(["\n", '"'], [' ', "'"], $p['name']) . "\n";
            if ($p['role'] === 'entry') {
                $keys = implode(', ', array_map(fn($r) => $py($r[0]), $parents[$id]));
                $docs = $p['documents'] === [] ? '[]' : PythonEmitHelpers::jsonToPython($p['documents']);
                $out[] = $head . "node_{$id} = _EntryStep(name=\"node_{$id}\", node_id=\"{$id}\", display=" . $py($p['name'])
                    . ", source_keys=[{$keys}], prompt_key=" . $py(self::promptKey($analyzed, $id)) . ", documents={$docs})";
                continue;
            }
            $sources = [];
            foreach ((array) ($analyzed['parents'][$id] ?? []) as $parent) {
                $sources[] = '[' . $py('node_' . $parent) . ', ' . $py(self::sourceName($analyzed, (string) $parent)) . ']';
            }
            $tookPy = ($took[$id] ?? []) === [] ? '' : ', took=' . PythonEmitHelpers::jsonToPython((object) $took[$id]);
            $out[] = $head . "node_{$id} = _ExitStep(name=\"node_{$id}\", node_id=\"{$id}\", display=" . $py($p['name'])
                . ', sources=[' . implode(', ', $sources) . "]{$tookPy})";
        }
        return implode("\n\n", $out);
    }

    /** WORKFLOW_STEPS = [[exit id, entry id, workflow, step name, {node id: name}]] for _check_workflow_ends. */
    public static function stepsTable(array $analyzed): string
    {
        $pass = self::passthroughs($analyzed);
        $py = static fn(string $s): string => PythonEmitHelpers::pyStr($s);
        $rows = [];
        foreach ($pass as $id => $p) {
            if ($p['role'] !== 'exit') {
                continue;
            }
            $nodes = [];
            foreach ((array) ($analyzed['byId'] ?? []) as $nid => $node) {
                $c = (array) ($node['config'] ?? []);
                if ((string) ($c['prompt_from'] ?? '') === $p['entry_id']) {
                    $nodes[] = $py((string) $nid) . ': ' . $py(trim((string) ($c['name'] ?? '')) ?: trim((string) ($c['agent_name'] ?? '')) ?: (string) $nid);
                }
            }
            $rows[] = '[' . $py((string) $id) . ', ' . $py($p['entry_id']) . ', ' . $py($p['workflow']) . ', ' . $py($p['name'])
                . ', {' . implode(', ', $nodes) . '}]';
        }
        return "# The workflows used as steps: exit id, entry id, workflow, step name, its nodes (id: name).\n"
            . 'WORKFLOW_STEPS = [' . implode(', ', $rows) . ']';
    }

    /** `wf_<id> = _InWorkflow(...)` around $var, the node's agent or its dispatcher. */
    public static function wrapper(array $analyzed, string $id, string $var, bool $dispatcher): string
    {
        $c = (array) ($analyzed['byId'][$id]['config'] ?? []);
        $py = static fn(string $s): string => PythonEmitHelpers::pyStr($s);
        $kind = match (true) {
            $dispatcher => '',
            isset($analyzed['playbooks'][$id]) => isset($analyzed['playbookExits'][$id]) ? '' : 'playbook',
            isset($analyzed['agents'][$id]) => 'agent',
            default => '',
        };
        return "wf_{$id} = _InWorkflow(name=\"wf_{$id}\", node_id=\"{$id}\", kind=\"{$kind}\", workflow=" . $py((string) ($c['workflow_name'] ?? ''))
            . ', display=' . $py(self::serverName($analyzed, $id)) . ', prompt_key=' . $py(self::promptKey($analyzed, $id))
            . ", sub_agents=[{$var}])";
    }

    /**
     * A2A: the orchestrator walks the entry and exit steps itself (they have no agent server), and the nodes of a used
     * workflow get its input as their request. $code is the shared orchestrator; its GRAPH line and node runner change.
     */
    public static function orchestrator(string $code, array $analyzed, array $layout): string
    {
        if (!self::used($analyzed)) {
            return $code;
        }
        $pass = self::passthroughs($analyzed);
        $menus = (array) ($analyzed['dispatchMenus'] ?? []);
        $start = (string) ($analyzed['startNodeId'] ?? '');
        $walked = fn(string $p): bool => $p === $start || isset($layout[$p]) || isset($pass[$p]);
        $eff = function (string $id) use ($analyzed, $walked, $start): array {
            $keep = array_values(array_filter(array_map('strval', (array) ($analyzed['parents'][$id] ?? [])), $walked));
            return $keep ?: ($start !== '' ? [$start] : []);
        };
        // What an entry takes: its parents, a dispatcher standing for its own parents.
        $takes = function (string $id, array $seen = []) use (&$takes, $eff, $menus, $start): array {
            $out = [];
            foreach ($eff($id) as $p) {
                if ($p === $start) {
                    continue;
                }
                if (isset($menus[$p])) {
                    if (!isset($seen[$p])) {
                        $out = array_merge($out, $takes($p, $seen + [$p => true]));
                    }
                } else {
                    $out[] = $p;
                }
            }
            return $out;
        };
        $nodes = [];
        $layers = [];
        foreach (array_values((array) $analyzed['layers']) as $layer) {
            $ids = array_values(array_filter(array_map('strval', (array) $layer), fn($n) => isset($layout[$n]) || isset($pass[$n])));
            foreach ($ids as $n) {
                $from = (string) ($analyzed['byId'][$n]['config']['prompt_from'] ?? '');
                if (isset($pass[$n])) {
                    $p = $pass[$n];
                    $node = ['kind' => $p['role'], 'name' => $p['name'], 'parents' => $eff($n), 'from' => $p['prompt_from']];
                    if ($p['role'] === 'entry') {
                        $node['takes'] = $takes($n);
                        $node['documents'] = $p['documents'];
                    } else {
                        $node['sources'] = array_map(fn($x) => [$x, self::sourceName($analyzed, $x)], $eff($n));
                    }
                } else {
                    $node = ['kind' => $layout[$n]['kind'], 'name' => $layout[$n]['display'], 'parents' => $eff($n)];
                    if (isset($analyzed['playbooks'][$n]['exit_targets'])) {
                        $node['exit_targets'] = $analyzed['playbooks'][$n]['exit_targets'];
                    }
                    if ($from !== '') {
                        $node += ['from' => $from, 'workflow' => (string) ($analyzed['byId'][$n]['config']['workflow_name'] ?? ''),
                            'display' => self::serverName($analyzed, $n)];
                    }
                }
                $nodes[$n] = $node;
            }
            if ($ids) {
                $layers[] = $ids;
            }
        }
        $outId = '';
        foreach ((array) $analyzed['byId'] as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') { $outId = (string) $id; break; }
        }
        $steps = [];
        foreach ($pass as $id => $p) {
            if ($p['role'] === 'exit') {
                $steps[] = [(string) $id, $p['entry_id'], $p['workflow'], $p['name']];
            }
        }
        $graph = ['start' => $start, 'output' => $outId, 'output_parents' => $outId !== '' ? $eff($outId) : [],
            'sinks' => $outId === '' && $layers ? end($layers) : [], 'layers' => $layers, 'nodes' => (object) $nodes,
            'steps' => $steps];
        $line = 'GRAPH = ' . PythonEmitHelpers::jsonToPython($graph) . '   # the canvas: layers, each node\'s kind and parents';
        $count = 0;
        $code = preg_replace_callback('/^GRAPH = .*?   # the canvas: layers, each node\'s kind and parents$/ms', fn() => $line, $code, 1, $count);
        if ($count !== 1) {
            throw new \LogicException('ADK A2A: the orchestrator\'s GRAPH line no longer matches');
        }
        $code = self::patch($code, "async def run(user_prompt: str, session: str | None = None) -> str:\n", self::A2A_STEPS);
        $code = self::patch($code, "    routes = {}     # dispatcher id -> the child ids its route lets run\n",
            "    routes = {}     # dispatcher id -> the child ids its route lets run\n"
            . "    prompts = {}    # entry id -> what that workflow used as a step received\n");
        $code = self::patch($code, self::A2A_REQUEST_FROM, self::A2A_REQUEST_TO);
        return self::patch($code, "    if GRAPH[\"output\"]:\n", self::A2A_ENDS);
    }
}
