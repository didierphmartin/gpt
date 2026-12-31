<?php
declare(strict_types=1);

namespace AgentTeam\Services;

use RuntimeException;
use PDO;

/**
 * Compiles a workflow DSL into a self-contained NVIDIA OO Agents (NOOA)
 * Python program. Fourth backend beside LangGraphGenerator / ADKGenerator /
 * MAFGenerator; reuses WorkflowGraphAnalyzer + PythonEmitHelpers.
 *
 * NOOA (github.com/NVIDIA-NeMo/labs-OO-Agents, PyPI `nooa`) has no graph
 * orchestration API — agents are plain Python classes and orchestration is
 * ordinary asyncio code. The compiled file therefore emits:
 *   - one `class <Node>(Agent, llm=make_llm(...))` per editor agent node
 *     (_node_prompt = the node's system prompt, one respond() generation
 *     method the LLM fulfils via NOOA's CodeAct strategy),
 *   - MCP servers attached natively via nooa.mcp.MCPManager (streamable-http),
 *   - mandatory skill post-steps on the shared _run_skill_script machinery,
 *   - a node's output schema as its generation method's return type (OutputSchema:
 *     the schema in NOOA's return_result tool, validated, retried on a mismatch;
 *     the last skill step carries it when the node has skills),
 *   - a main() driver that awaits each topological layer, with
 *     asyncio.gather for layers holding several nodes (canvas fan-out) and a
 *     verbatim text merge for the Output node (fan-in).
 */
class NOOAGenerator
{
    use CompiledServerSettings;   // the README's "MCP server settings"
    use CompiledLlmAccess;        // keys or GitHub Copilot (CopilotCompile)

    /** The package's framework requirements (CompiledPackage adds the MCP client, .env and the run server). */
    public const FRAMEWORK = ['nooa[mcp]', 'mcp'];

    /** The compile target, as CompiledPackage reads it. */
    public const TARGET = ['key' => 'nooa', 'title' => 'NVIDIA NOOA', 'framework' => self::FRAMEWORK];

    public function __construct(
        private PDO $db,
        private WorkflowRepository $workflowRepo,
        private WorkflowGraphRepository $graphRepo,
        private AgentRepository $agentRepo,
        private string|\Closure|null $skillsRoot = null,        // the package copies the used skills from here
        private ?StartDocumentStore $startDocuments = null      // the package copies the Start's documents from here
    ) {}

    public function generate(int $workflowId, ?string $userId = null): array
    {
        $analyzed = $this->analyzeWorkflow($workflowId, $userId);
        $filename = self::filename($analyzed);
        $packageFiles = CompiledPackage::singleFiles(self::withAllDocuments($analyzed), self::TARGET, $filename);
        return CompiledArchitectureDoc::attach([
            'filename' => $filename,
            'code'     => self::emitNooa($analyzed),
            'package_files' => NOOAWorkflowSteps::has($analyzed)
                ? NOOAWorkflowSteps::withReadme($packageFiles, $analyzed) : $packageFiles,
        ], $analyzed, 'nooa', 'single');
    }

    /** The single file's name: <workflow>_nooa.py. */
    private static function filename(array $analyzed): string
    {
        return strtolower((string) preg_replace('/[^a-z0-9_]+/i', '_', (string) $analyzed['workflow']['name'])) . '_nooa.py';
    }

    /** $analyzed for the files that list what the program reads: the used workflows' Start documents included. */
    private static function withAllDocuments(array $analyzed): array
    {
        return ['startDocuments' => NOOAWorkflowSteps::documents($analyzed)] + $analyzed;
    }

    /** Everything emitNooa() needs, read from the database at compile time (the program itself never reads it). */
    private function analyzeWorkflow(int $workflowId, ?string $userId, string $loopTarget = 'NVIDIA OO Agents'): array
    {
        // A swarm is a different architecture, not a packaging choice: one active
        // agent at a time with control moving by hand-off, against this target's
        // topological walk. Compiling it here would silently emit Start's fan-out
        // as concurrent execution -- the DAG reading of a canvas that means
        // something else. NOOA is excluded: at 0.0.8 it has no multi-agent primitives to build one from (spec §9).
        $wfForArch = $this->workflowRepo->findById($workflowId);
        if ($wfForArch && $wfForArch->getOrchestration() === 'swarm') {
            throw new RuntimeException(
                'This workflow is set to swarm orchestration, which NOOA cannot compile. '
                . 'Compile it with LangGraph, or switch the workflow to "workflow" orchestration.'
            );
        }
        WorkflowGraphAnalyzer::refuseWorkflowNodes($this->graphRepo->getGraph($workflowId), $loopTarget, true);
        $analyzer = new WorkflowGraphAnalyzer($this->db, $this->workflowRepo, $this->graphRepo, $this->agentRepo);
        $analyzed = $analyzer->analyze($workflowId, $userId);
        WorkflowGraphAnalyzer::refuseLoops($analyzed, $loopTarget);
        // The workflow's "MLflow tracing" setting (MlflowTracing in the emitted header).
        $analyzed['mlflowTracing'] = $wfForArch !== null && $wfForArch->isMlflowTracing();
        // The README's first section and its MCP server settings (PackageDocs::head's $about).
        $analyzed['workflow']['description'] = $wfForArch !== null ? $wfForArch->getDescription() : '';
        $analyzed['serverSettings'] = $this->serverSettings;

        // Platform default model per provider (system_llm_settings) — the
        // analyzer resolves blank models but does NOT alias 'anthropic'->'claude'
        // or 'google'->'gemini', so a node saved with the alias provider stays
        // empty. Same belt-and-braces pass MAFGenerator carries (NOOA classes
        // build their llm at import time, so an empty model fails immediately).
        $defaults = [];
        try {
            $rows = $this->db->query("SELECT provider_key, model FROM system_llm_settings WHERE enabled = 1");
            foreach ($rows as $row) {
                if (!empty($row['model'])) {
                    $defaults[strtolower((string) $row['provider_key'])] = (string) $row['model'];
                }
            }
        } catch (\Throwable $e) {
            error_log('[NOOAGenerator] could not load provider default models: ' . $e->getMessage());
        }
        foreach ($analyzed['agents'] as $id => $ag) {
            if ((string) ($ag['model'] ?? '') === '') {
                $prov  = strtolower((string) ($ag['provider'] ?? 'claude'));
                $canon = ['anthropic' => 'claude', 'google' => 'gemini'][$prov] ?? $prov;
                $analyzed['agents'][$id]['model'] = (string) ($defaults[$canon] ?? $defaults[$prov] ?? '');
            }
        }

        // Playbook nodes: resolved ONCE here (the #Action bindings need the MCP
        // catalog and the analyzer) and carried on $analyzed, so the static
        // emitters below stay pure. PlaybookEmit is shared with every other
        // target, so the same playbook binds to the same tools everywhere.
        $analyzed['playbooks'] = [];
        foreach ((array) ($analyzed['byId'] ?? []) as $pid => $pnode) {
            if (WorkflowGraphAnalyzer::typeOf($pnode) !== 'playbook') {
                continue;
            }
            PlaybookEmit::refuseLangGraphOnly($pnode, $this->graphRepo->getGraph($workflowId)['edges'] ?? []);
            $analyzed['playbooks'][(string) $pid] =
                PlaybookEmit::nodeData($pnode, $analyzer->availableToolsById($userId), $defaults, $userId);
        }

        // Code nodes, MCP server slugs (headers), decision routing, the Start's mode: CompiledRuntimeEmit's rules.
        return $this->withLlmAccessApplied(CompiledRuntimeEmit::analyzeRuntime($analyzed, $analyzer, $this->db, $this->agentRepo,
            $this->graphRepo->getGraph($workflowId), $workflowId, $userId));
    }

    /**
     * A2A: one A2A agent server per node plus an orchestrator -- LangGraph's A2A design, copied (CompiledA2AEmit).
     * The package also carries the agents-in-separate-files runtime (common.py, agents/), which each server
     * imports to run its node. Same scope as LangGraph's A2A: code nodes and Start options are refused.
     */
    public function generateA2A(int $workflowId, ?string $userId = null): array
    {
        $analyzed = $this->analyzeWorkflow($workflowId, $userId, 'A2A');
        NOOAWorkflowSteps::refuseA2A($analyzed);
        CompiledA2AEmit::refuse($analyzed);
        [$analyzed, $documentFiles] = NOOAWorkflowSteps::packageDocuments($analyzed, $this->startDocuments);
        return self::a2aPackage($analyzed, $documentFiles, $this->skillsRoot ?? LangGraphPackage::defaultSkillsRoot());
    }

    /** The A2A package of an analysis (no database): servers/, orchestrator.py, api.py, the runtime, the package files. */
    public static function a2aPackage(array $analyzed, array $documentFiles = [], string|\Closure|null $skillsRoot = null): array
    {
        NOOAWorkflowSteps::refuseA2A($analyzed);
        CompiledA2AEmit::refuse($analyzed);
        $analyzed['package'] = true;
        $steps = NOOAWorkflowSteps::steps($analyzed);
        $runNode = self::schemaNodes($analyzed) !== [] ? self::withOutputSchema(self::A2A_RUN_NODE, 'the A2A run_node')
            : self::A2A_RUN_NODE;
        if (WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'] !== []) {
            $runNode = self::withA2ADispatch($runNode);
        }
        if (NOOAWorkflowSteps::fillsAnyPrompt($analyzed)) {
            $runNode = NOOAWorkflowSteps::a2aRunNode($runNode);
        }
        $runNodes = array_map(fn() => $runNode, CompiledA2AEmit::layout($analyzed));
        $files = CompiledPackage::files(self::withAllDocuments($analyzed), $skillsRoot ?? LangGraphPackage::defaultSkillsRoot(), $documentFiles,
            self::TARGET, 'a2a');
        $pkg = CompiledA2AEmit::package($analyzed, self::packageFiles($analyzed), $runNodes, $files,
            preg_replace('/[^a-z0-9_]+/i', '_', strtolower((string) $analyzed['workflow']['name'])) . '_nooa_a2a', 'NVIDIA NOOA');
        if (!empty($analyzed['playbooks'])) {
            $withExits = array_values(array_filter(array_map('strval', array_keys($analyzed['playbooks'])),
                fn(string $id): bool => self::hasExits($analyzed, $id)));
            $pkg['files'] = array_map(fn($f) => $f['path'] === 'orchestrator.py'
                ? ['code' => self::withPlaybookFailure($f['code'], $withExits)] + $f : $f, $pkg['files']);
        }
        $layout = CompiledA2AEmit::layout($analyzed);
        $startId = (string) ($analyzed['startNodeId'] ?? '');
        $outputs = self::severalOutputs($analyzed,
            fn(string $p): bool => $p === $startId || isset($layout[$p]) || isset($steps[$p]));
        if ($steps !== []) {
            $pkg['files'] = array_map(fn($f) => $f['path'] === 'orchestrator.py' ? ['code' => NOOAWorkflowSteps::orchestrator(
                $f['code'], $analyzed, self::a2aGraph($analyzed, $layout))] + $f : $f, $pkg['files']);
            $pkg['files'] = NOOAWorkflowSteps::withReadme($pkg['files'], $analyzed);
        }
        if ($outputs !== []) {
            $pkg['files'] = array_map(fn($f) => $f['path'] === 'orchestrator.py'
                ? ['code' => self::withSeveralOutputs($f['code'], $outputs)] + $f : $f, $pkg['files']);
        }
        if (CopilotCompile::isCopilot($analyzed)) {
            // The launcher (orchestrator.py; api.py imports it) starts the bridge once. AgentSupervisor spawns the
            // agent servers with this process's environment, COPILOT_BASE_URL included, so their common.py skips
            // its own start (kept as the fallback for a server started alone).
            $pkg['files'] = array_map(fn($f) => $f['path'] === 'orchestrator.py'
                ? ['code' => self::withCopilotBridgeStart($f['code'], 'the A2A orchestrator')] + $f : $f, $pkg['files']);
        }
        return CompiledArchitectureDoc::attach($pkg, $analyzed, 'nooa', 'a2a');
    }

    /**
     * The A2A orchestrator's GRAPH when a workflow is used as a step: CompiledA2AEmit::orchestrator()'s, with the
     * steps' entries and exits (they have no server) and each copied node's fields.
     */
    private static function a2aGraph(array $analyzed, array $layout): array
    {
        $steps = NOOAWorkflowSteps::steps($analyzed);
        $startId = (string) ($analyzed['startNodeId'] ?? '');
        $outId = '';
        foreach ((array) $analyzed['byId'] as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') { $outId = (string) $id; break; }
        }
        $eff = function (string $id) use ($analyzed, $layout, $steps, $startId): array {
            $keep = [];
            foreach ((array) ($analyzed['parents'][$id] ?? []) as $p) {
                $p = (string) $p;
                if ($p === $startId || isset($layout[$p]) || isset($steps[$p])) {
                    $keep[] = $p;
                }
            }
            return $keep ?: ($startId !== '' ? [$startId] : []);
        };
        $nodes = [];
        $layers = [];
        foreach (array_values((array) $analyzed['layers']) as $layer) {
            $ids = array_values(array_filter(array_map('strval', (array) $layer),
                fn($n) => isset($layout[$n]) || isset($steps[$n])));
            foreach ($ids as $n) {
                $name = (string) ($steps[$n]['name'] ?? $layout[$n]['display']);
                $nodes[$n] = ['kind' => (string) ($steps[$n]['role'] ?? $layout[$n]['kind']), 'name' => $name,
                    'parents' => $eff($n)] + NOOAWorkflowSteps::graphFields($analyzed, $n, $name);
            }
            if ($ids) {
                $layers[] = $ids;
            }
        }
        return ['start' => $startId, 'output' => $outId, 'output_parents' => $outId !== '' ? $eff($outId) : [],
            'sinks' => $outId === '' && $layers ? end($layers) : [], 'layers' => $layers, 'nodes' => (object) $nodes,
            'exits' => NOOAWorkflowSteps::exits($analyzed)];
    }

    /** Does the playbook node have exits (done / failed)? Without them a failure fails the run. */
    private static function hasExits(array $analyzed, string $nid): bool
    {
        $exits = $analyzed['byId'][$nid]['config']['exits'] ?? null;
        return is_array($exits) && $exits !== [];
    }

    /** The A2A orchestrator with a failed playbook's rule (run_node's "failed"), $withExits the nodes with exits. */
    private static function withPlaybookFailure(string $code, array $withExits): string
    {
        $anchor = "                unrouted = res[\"text\"]\n        return res[\"text\"]\n";
        if (substr_count($code, $anchor) !== 1) {
            throw new \LogicException('NOOA: the run_node of the A2A orchestrator no longer matches');
        }
        $rule = <<<'PY'
                unrouted = res["text"]
        if res["status"] == "failed":   # a playbook did not resolve
            if nid not in WITH_EXITS:   # without exits, it fails the run
                status = res["text"].rsplit("[playbook run: ", 1)[-1].rstrip("]")
                raise RuntimeError(f"playbook node failed: status:{status}")
            routes[nid] = set()   # it took "failed", which nothing here is wired to
        return res["text"]

PY;
        $ids = '[' . implode(', ', array_map([PythonEmitHelpers::class, 'pyStr'], $withExits)) . ']';
        return str_replace($anchor, str_replace('WITH_EXITS', $ids, $rule), $code);
    }

    /**
     * A workflow with several Output nodes: [[id, its parents that run], ...], by id (node ids are numbers held
     * as text). With one Output or none, [] (the program is then the single-Output one). An Output with no such
     * parent never runs: it does not fall back to the Start.
     */
    private static function severalOutputs(array $analyzed, \Closure $runs): array
    {
        $ids = [];
        foreach ((array) $analyzed['byId'] as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') { $ids[] = (string) $id; }
        }
        if (count($ids) < 2) {
            return [];
        }
        usort($ids, fn(string $a, string $b): int => [strlen($a), $a] <=> [strlen($b), $b]);
        return array_map(fn(string $id): array => [$id, array_values(array_filter(
            array_map('strval', array_values((array) ($analyzed['parents'][$id] ?? []))), $runs))], $ids);
    }

    /** The A2A orchestrator of a workflow with several Output nodes: the driver's rule for the run's answer. */
    private static function withSeveralOutputs(string $code, array $outputs): string
    {
        $from = strpos($code, "    if GRAPH[\"output\"]:\n");
        $last = "    return merged or unrouted\n";
        $to = strpos($code, $last);
        if ($from === false || $to === false || $to < $from) {
            throw new \LogicException('NOOA: the Output merge of the A2A orchestrator no longer matches');
        }
        $literal = implode(', ', array_map(fn(array $o): string => '[' . PythonEmitHelpers::pyStr($o[0]) . ', ['
            . implode(', ', array_map([PythonEmitHelpers::class, 'pyStr'], $o[1])) . ']]', $outputs));
        $pick = <<<'PY'
    answers = []
    for oid, parents in outputs:
        merge = [p for p in parents if p in out and (p not in routes or oid in routes[p])]
        if merge:   # a branch reached this Output: it ran
            parts = [out[p]["text"] for p in merge if out[p]["text"]]
            answers.append(parts[0] if len(parts) == 1 else "\n\n---\n\n".join(parts))
    return next((a for a in answers if a), "") or unrouted

PY;
        return substr($code, 0, $from)
            . "    # Several Output nodes, by id: the run's answer is the first one that ran and gave a non-empty answer;\n"
            . "    # with none, why a dispatcher did not route; else empty.\n"
            . "    outputs = [{$literal}]\n" . $pick . substr($code, $to + strlen($last));
    }

    /**
     * Copilot mode: $code with the lines that give COPILOT_BASE_URL a value inserted right after its .env is read
     * (COPILOT_GITHUB_TOKEN), before nooa is imported and any model client is built: copilot_bridge.py, in the
     * program folder, read by path and started on a free local port -- unless the environment already names one
     * (an A2A agent server spawned by its launcher inherits the launcher's). Every name it binds is deleted again:
     * NOOA's common.py exports its _ names too (`from common import *`).
     */
    private static function withCopilotBridgeStart(string $code, string $where): string
    {
        $anchor = "load_dotenv(os.path.join(_HERE, \".env\"))   # this program folder only, never the runner python/.env\n";
        if (substr_count($code, $anchor) !== 1) {
            throw new \LogicException("NOOA: the load_dotenv line of {$where} no longer matches");
        }
        return str_replace($anchor, $anchor . <<<'PY'
if not os.environ.get("COPILOT_BASE_URL"):
    # GitHub Copilot: every model client goes through copilot_bridge.py, in this program folder, started once per run.
    import importlib.util as _importlib_util
    _copilot_spec = _importlib_util.spec_from_file_location("copilot_bridge", os.path.join(_HERE, "copilot_bridge.py"))
    _copilot_bridge = sys.modules["copilot_bridge"] = _importlib_util.module_from_spec(_copilot_spec)
    _copilot_spec.loader.exec_module(_copilot_bridge)
    os.environ["COPILOT_BASE_URL"] = _copilot_bridge.start_background()
    del _importlib_util, _copilot_spec, _copilot_bridge

PY, $code);
    }

    /**
     * Copilot mode: make_llm() with a `copilot` entry in OPENAI_COMPATIBLE. Its base URL is COPILOT_BASE_URL (the
     * <PREFIX>_BASE_URL of its key variable's name), its key "copilot" (the bridge needs none, the client requires
     * one). An empty COPILOT_BASE_URL stops the run: without a base the client would call OpenAI's own endpoint,
     * and a Copilot program never reaches a provider directly.
     */
    private static function withCopilotClient(string $block): string
    {
        $edits = [
            "    \"glm\":      (\"GLM_API_KEY\",      \"https://api.z.ai/api/paas/v4\"),\n" =>
                "    \"glm\":      (\"GLM_API_KEY\",      \"https://api.z.ai/api/paas/v4\"),\n"
                . "    # GitHub Copilot: the program's copilot_bridge.py, at COPILOT_BASE_URL (set at program start).\n"
                . "    \"copilot\":  (\"COPILOT_API_KEY\",  None),\n",
            "        base = os.environ.get(env_key.replace(\"_API_KEY\", \"_BASE_URL\")) or base\n"
            . "        if base:\n"
            . "            return get_llm_client(\"openai/\" + str(model), api_base=base,\n"
            . "                                  api_key=os.environ.get(env_key), **kwargs)\n" => <<<'PY'
        base = os.environ.get(env_key.replace("_API_KEY", "_BASE_URL")) or base
        if p == "copilot" and not base:
            # Without a base the client would call OpenAI's own endpoint: a Copilot program never does.
            raise RuntimeError(
                "GitHub Copilot: COPILOT_BASE_URL is empty, so no model can be reached. The program sets it "
                "when it starts copilot_bridge.py (in its folder); no provider is ever called directly.")
        if base:
            # GitHub Copilot's bridge takes no key; the OpenAI-compatible client requires one.
            return get_llm_client("openai/" + str(model), api_base=base,
                                  api_key="copilot" if p == "copilot" else os.environ.get(env_key), **kwargs)

PY,
        ];
        foreach ($edits as $anchor => $with) {
            if (substr_count($block, $anchor) !== 1) {
                throw new \LogicException('NOOA: make_llm no longer matches: ' . trim(strtok($anchor, "\n")));
            }
            $block = str_replace($anchor, $with, $block);
        }
        return $block;
    }

    /**
     * Copilot mode: the playbook interpreter's model factory (_make_llm, in NOOA's copy of PlaybookEmit's support
     * block) with its `copilot` arm -- a ChatOpenAI on the bridge, never without its base URL -- in its docstring
     * and its error text too.
     */
    private static function withCopilotPlaybookArm(string $support): string
    {
        $edits = [
            "      glm        → ChatOpenAI on https://api.z.ai/api/paas/v4\n" =>
                "      glm        → ChatOpenAI on https://api.z.ai/api/paas/v4\n"
                . "      copilot    → ChatOpenAI on the program's copilot_bridge.py (COPILOT_BASE_URL)\n",
            "        case _:\n            raise RuntimeError(\n                f\"Unknown provider {provider!r}. Supported:" => <<<'PY'
        case "copilot":
            # GitHub Copilot: OpenAI-compatible, through the bridge this program started (COPILOT_BASE_URL).
            if not os.environ.get("COPILOT_BASE_URL"):
                raise RuntimeError(
                    "GitHub Copilot: COPILOT_BASE_URL is empty, so no model can be reached. The program sets it "
                    "when it starts copilot_bridge.py (in its folder); no provider is ever called directly.")
            from langchain_openai import ChatOpenAI
            return ChatOpenAI(model=model, base_url=os.environ["COPILOT_BASE_URL"], api_key="copilot",
                              temperature=temperature, max_tokens=max_tokens)
        case _:
            raise RuntimeError(
                f"Unknown provider {provider!r}. Supported:
PY,
            "Supported: claude, openai, gemini, grok, deepseek, kimi, glm.\"" =>
                "Supported: claude, openai, gemini, grok, deepseek, kimi, glm, copilot.\"",
        ];
        foreach ($edits as $anchor => $with) {
            if (substr_count($support, $anchor) !== 1) {
                throw new \LogicException('NOOA: the playbook model factory no longer matches: ' . trim(strtok($anchor, "\n")));
            }
            $support = str_replace($anchor, $with, $support);
        }
        return $support;
    }

    /** An A2A server's run_node: runs this server's node (NODE["id"]) with the runtime in common.py and workflow.py. */
    private const A2A_RUN_NODE = <<<'PY'
async def run_node(request_text: str, trace) -> dict:
    """Run this server's node on NOOA: an agent's class on the request (then its skills), a dispatcher's
    choice (its decision model, else one forced route_to call), a playbook's interpreter."""
    nid = NODE["id"]
    if NODE["kind"] == "playbook":
        text = await run_playbook_node(PLAYBOOKS[nid], request_text)
        status = "ok" if text.endswith("[playbook run: resolved]") else "failed"
        return {"text": text, "route": "", "notes": "", "status": status}
    ad = AGENTS[nid]
    text = str(await ad["cls"]().respond(request_text) or "")
    for skill in ad.get("skills", []):
        text = await run_skill(skill, text, request_text, ad)
    return {"text": text, "route": "", "notes": "", "status": "ok"}
PY;

    /** The A2A run_node of a workflow with a dispatcher: who chose this node, and a dispatcher's own turn. */
    private static function withA2ADispatch(string $runNode): string
    {
        $anchor = "    if NODE[\"kind\"] == \"playbook\":\n";
        if (substr_count($runNode, $anchor) !== 1) {
            throw new \LogicException('NOOA: the A2A run_node no longer matches');
        }
        return str_replace($anchor, <<<'PY'
    routed = ROUTED_BY.get()   # (dispatcher name, its notes) when a dispatcher chose this node
    ROUTED_WORDS.set("\n\n" + _routed_words(routed[0], NODE["display"], routed[1]) if routed else "")
    if NODE["kind"] == "dispatcher":
        try:   # the request is already the dispatcher's task, as the orchestrator words it
            chosen, text, notes, _not_classified = await W._route_dispatcher(nid, request_text, NODE["menu"])
        except DispatcherFailed as e:   # the orchestrator fails the run with it
            return {"text": str(e), "route": "", "notes": "", "status": "error"}
        return {"text": text, "route": chosen or "", "notes": notes, "status": "ok" if chosen else "unrouted"}

PY . $anchor, $runNode);
    }

    /**
     * The compiled package: the same script, plus the run server that makes it
     * conversational. The single-file generate() is unchanged and still the
     * only way to run this outside the editor.
     */
    public function generatePackage(int $workflowId, ?string $userId = null): array
    {
        $wf = $this->workflowRepo->findById($workflowId);
        $name = $wf ? $wf->getName() : 'workflow';

        $analyzed = $this->analyzeWorkflow($workflowId, $userId);
        $analyzed['package'] = true;
        [$analyzed, $documentFiles] = NOOAWorkflowSteps::packageDocuments($analyzed, $this->startDocuments);
        [$workflowPy, $commonPy, $nodeFiles] = self::packageFiles($analyzed);
        $pkg = RunServerEmitter::package(
            ['code' => $workflowPy],
            $name,
            'nooa',
            'NOOA run server (Python) -- serves the run protocol the SynergyAI frontend speaks',
            $commonPy,
            true   // api.py also runs the Start's cron / watch loop: POST /listen, GET /live
        );
        $pkg['files'] = array_merge($pkg['files'], $nodeFiles, CompiledPackage::files(self::withAllDocuments($analyzed),
            $this->skillsRoot ?? LangGraphPackage::defaultSkillsRoot(), $documentFiles, self::TARGET));
        if (NOOAWorkflowSteps::has($analyzed)) {
            $pkg['files'] = NOOAWorkflowSteps::withReadme($pkg['files'], $analyzed);
        }
        return CompiledArchitectureDoc::attach($pkg, $analyzed, 'nooa', 'modular');
    }

    public static function emitNooa(array $analyzed): string
    {
        [$common, $workflow] = self::nooaParts($analyzed);
        return implode("\n\n", array_merge($common, $workflow)) . "\n";
    }

    /** The script as [runtime parts, assembly parts]: the package's common.py and workflow.py, in the single file's order. */
    private static function nooaParts(array $analyzed): array
    {
        // Web SAPI serialize_precision quirk — same guard as the other targets:
        // without it temperatures emit as 0.59999999999999997779…
        ini_set('serialize_precision', '-1');

        $hasMcp    = !empty($analyzed['usedCatalog']);
        $hasSkills = false;
        foreach ($analyzed['agents'] as $ag) {
            if (!empty($ag['skills'])) { $hasSkills = true; break; }
        }
        $hasDocs = NOOAWorkflowSteps::documents($analyzed) !== [];
        $hasSteps = NOOAWorkflowSteps::has($analyzed);

        $copilot = CopilotCompile::isCopilot($analyzed);
        $parts = [];
        $parts[] = $copilot ? self::withCopilotBridgeStart(self::headerBlock($analyzed, $hasMcp), 'the program header')
            : self::headerBlock($analyzed, $hasMcp);
        $parts[] = self::banner('PROVIDER CLIENT FACTORY',
            'make_llm() builds the NOOA UnifiedLLM client (litellm routing) for',
            'each agent node. Every provider-specific detail lives here:',
            'endpoints, credential env vars, and the hard API constraints',
            '(kimi/deepseek/glm sampling rules). The node form Thinking',
            'attribute is honored here. To support a new provider: add it to',
            'OPENAI_COMPATIBLE (or a dedicated branch in make_llm).');
        $parts[] = $copilot ? self::withCopilotClient(self::llmFactoryBlock()) : self::llmFactoryBlock();
        if ($hasMcp || !empty($analyzed['code']) || !empty($analyzed['playbooks']) || !empty($analyzed['package'])) {
            $parts[] = self::banner('MCP CLIENT',
                'HTTP JSON-RPC client for the code nodes, playbook #Actions and the',
                'event trigger, and each server\'s headers / URL from .env',
                '(MCP_HEADERS_<SLUG>, MCP_URL_<SLUG>), which the agents\' native',
                'MCP connections below use too.');
            $parts[] = CompiledRuntimeEmit::mcpClientBlock($analyzed);
        }
        if ($hasMcp) {
            $parts[] = self::banner('MCP SERVERS (native NOOA integration)',
                'One MCPManager.create_from_server per server used by any node,',
                'baked at generation time from the workflow editor config.',
                'The returned object exposes every server tool as a method;',
                'agent classes attach it as a class attribute (tools via self).',
                'If a server moves, update the URL here.');
            $parts[] = self::mcpBlock($analyzed);
        }
        if ($hasDocs) {
            $parts[] = self::banner('DOCUMENT CONVERTER',
                'Turns a start-node attachment into markdown for the prompt.');
            $parts[] = PythonEmitHelpers::documentConverterBlock();
        }
        if ($hasSkills) {
            $parts[] = self::banner('SKILL RUNTIME',
                'Runs folder-backed skills (SKILL.md + scripts) as mandatory',
                'post-agent steps. Single-phase by design: NOOA\'s CodeAct',
                'strategy lets the model stage content and run scripts from',
                'generated code, so the two-phase author/stage/render split the',
                'MAF target needs is unnecessary here. A failed step degrades',
                'to "skill skipped" — it can never destroy the node output.');
            $parts[] = PythonEmitHelpers::skillDepsBlock();
            if (!empty($analyzed['package'])) {
                $parts[] = 'SKILLS_DIR = os.environ.get("SYNERGYAI_SKILLS_DIR") or os.path.join(PACKAGE_DIR, "skills")   # the package\'s own skills/';
            }
            $parts[] = self::skillBlock();
        }
        $parts[] = self::banner('PROGRESS REPORTING',
            'Console liveness: run banner, per-node start/done lines, a 15s',
            'heartbeat naming in-flight nodes, and the closing RUN SUMMARY.');
        $parts[] = self::progressBlock();
        if ($hasSteps) {
            $parts[] = self::banner('WORKFLOW STEPS',
                'Workflows used as steps of this one, compiled in: their entry and',
                'exit, what their nodes see as the user request, and the failures.');
            $parts[] = NOOAWorkflowSteps::runtimeBlock(NOOAWorkflowSteps::fillsAnyPrompt($analyzed));
        }
        $schemaNodes = self::schemaNodes($analyzed);
        if ($schemaNodes !== []) {
            $parts[] = self::banner('OUTPUT SCHEMAS',
                'A node with an output schema ends with a JSON answer matching it.',
                'NOOA\'s own way: the generation method\'s return type. The type',
                'carries the schema (the return_result tool shows it to the model)',
                'and validates the value; on a mismatch NOOA hands the error back',
                'and the model retries. The node\'s output is the answer\'s JSON.');
            $parts[] = self::outputSchemaBlock($hasSkills);
        }
        $parts[] = self::banner('AGENT NODE CLASSES + FROZEN METADATA',
            'One NOOA Agent class per editor node: _node_prompt is the node\'s',
            'system prompt (verbatim from the form; the class docstring, which',
            'NOOA reads as a template, only names it), respond() is the',
            'generation method the LLM fulfils. AGENTS maps node id -> class +',
            'the form\'s sampling settings and bound skills. To change a node:',
            'edit the workflow in the editor and re-generate.');
        $parts[] = self::agentsBlock($analyzed, $hasMcp);
        $parts[] = self::banner('NODE RUNNER',
            'run_agent(): frames the node input (original request + labelled',
            'parent outputs, date-grounded), runs the node class, then applies',
            'each bound skill as a MANDATORY post-step.');
        $parts[] = $schemaNodes !== [] ? self::withOutputSchema(self::runnerBlock($hasSkills), 'run_agent')
            : self::runnerBlock($hasSkills);
        if (WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'] !== []) {
            $parts[] = self::banner('DISPATCHER',
                'run_dispatcher(): a dispatcher node\'s outgoing edges are a MENU,',
                'not a fan-out. One forced route_to call names ONE child; only that',
                'child runs, on the dispatcher\'s input plus its notes. No route, or',
                'a model that fails, fails the run.');
            $parts[] = self::dispatcherBlock();
        }
        if (!empty($analyzed['playbooks'])) {
            $parts[] = self::banner('PLAYBOOK NODES',
                'A playbook node is an interpreter, not an agent: the model',
                're-decides each round from the running transcript, with the',
                'native verbs, the human gates, one tool per bound #Action and',
                'a stub per unbound one. The node output is that transcript.');
            // NOOA emits its own MCP client (mcpBlock), but not the shared
            // _call_mcp_tool the interpreter's bound actions call -- so ask for it.
            $support = PlaybookEmit::supportBlock(false);   // _call_mcp_tool: the MCP client above
            $parts[] = $copilot ? self::withCopilotPlaybookArm($support) : $support;
            $parts[] = PlaybookEmit::runtimeBlock();
            $parts[] = !empty($analyzed['split'])
                ? 'PLAYBOOKS = {}   # node id -> playbook, filled by workflow.py from agents/'
                : PlaybookEmit::metadataBlock($analyzed['playbooks']);
        }
        if (!empty($analyzed['code'])) {
            $parts[] = self::banner('CODE NODES',
                'A code node runs its own Python run(input, call_tool) through the',
                'harness the workflow editor runs (CODE_HARNESS, a copy): no model.',
                'CODE_NODES: each node\'s exits, MCP servers, timeout and code.');
            $parts[] = CompiledRuntimeEmit::codeHarnessBlock(!empty($analyzed['package']));
            $parts[] = CompiledRuntimeEmit::codeNodesLiteral($analyzed);
        }
        if (WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'] !== []) {
            $parts[] = self::banner('DECISION-MODEL ROUTING',
                'A dispatcher whose routing names a decision model (Jev...) asks it',
                'and runs the child it names: no LLM turn. The adapters are the',
                'LangGraph target\'s, copied. DECISIONS: each dispatcher\'s settings.');
            $parts[] = CompiledRuntimeEmit::decisionBlock($analyzed);
        }
        $parts[] = self::banner('RUN EVENTS',
            'Each node\'s start and completion (a code node\'s exit, a',
            'dispatcher\'s route) go to GRAPH_RECORDER when the package\'s',
            'listener set one: runs/ and GET /live, the editor\'s live canvas.');
        $parts[] = CompiledRuntimeEmit::recordingBlock($analyzed) . "\n\n\n" . CompiledRuntimeEmit::idRecordingHelpers()
            . ($hasSteps ? "\n\n\n" . NOOAWorkflowSteps::recordingBlock($analyzed) : '');
        $parts[] = self::banner('WORKFLOW GLOBALS',
            'Identity + the Start node prompt baked as DEFAULT_PROMPT',
            '(CLI args override it) + output storage settings.');
        $parts[] = self::globalsBlock($analyzed);
        $workflowFrom = count($parts);   // from here on: the assembly (workflow.py in the package)
        $parts[] = self::banner('DRIVER',
            'GRAPH is the editor canvas as data: each node\'s kind and parents,',
            'and the topological layers. run_workflow() walks the layers; the',
            'nodes of a layer that the run reached run together (asyncio.gather).',
            'A node is reached when a parent ran and, for a routing parent (a',
            'dispatcher, a code node with several exits), its choice leads here.',
            'The Output node merges what reached it verbatim (no model pass).');
        $parts[] = self::mainBlock($analyzed, $hasDocs);
        $parts[] = !empty($analyzed['package']) ? self::packageCli($analyzed, <<<'PY'
def _cli_begin(prompt: str) -> None:
    """Before a one-off CLI run (not --quiet): the banner and the liveness heartbeat."""
    Progress.begin(prompt)


def _cli_end(output: str) -> None:
    """After a one-off CLI run (not --quiet): the answer and the RUN SUMMARY (it stops the heartbeat)."""
    print("\n=== FINAL OUTPUT ===\n" + output, flush=True)
    Progress.summary(len(output), None)

PY) : self::entryBlock();
        return [array_slice($parts, 0, $workflowFrom), array_slice($parts, $workflowFrom)];
    }

    /** The package's listener and CLI; with a dispatcher, its failure ends a one-off run like the single file's. */
    private static function packageCli(array $analyzed, string $cliHooks): string
    {
        $cli = CompiledRuntimeEmit::packageListenBlock($cliHooks);
        if (WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'] === []) {
            return $cli;
        }
        $anchor = "        except ErrorExitTaken as e:\n";
        if (substr_count($cli, $anchor) !== 1) {
            throw new \LogicException("NOOA: the package CLI's error handling no longer matches");
        }
        return str_replace($anchor,
            "        except RuntimeError as e:   # a dispatcher that failed (in a workflow step too): no traceback\n"
            . "            if not (isinstance(e, DispatcherFailed) or isinstance(e.__cause__, DispatcherFailed)):\n"
            . "                raise\n"
            . "            sys.exit(1 if a.quiet else \"\\n=== WORKFLOW STOPPED ===\\n\" + str(e))\n" . $anchor, $cli);
    }

    /**
     * Agents in separate files: [workflow.py, common.py, agents/ files]. agents/<name>.py holds one node's
     * NOOA Agent class (with its prompt) and its AGENTS entry, or its code / decision / playbook
     * entry; common.py the runtime with empty tables; workflow.py fills them, then GRAPH and the driver.
     */
    public static function packageFiles(array $analyzed): array
    {
        $analyzed['split'] = true;
        [$common, $assembly] = self::nooaParts($analyzed);
        $agents = self::agentParts($analyzed);
        return CompiledRuntimeEmit::tablePackage($analyzed, $common, $assembly, [
            'NODE' => ['AGENTS', array_map(fn($p) => $p[1], $agents)],
            'CODE_NODE' => ['CODE_NODES', CompiledRuntimeEmit::codeNodeLiterals($analyzed)],
            'DECISION' => ['DECISIONS', array_map(fn($d) => PythonEmitHelpers::jsonToPython($d), (array) ($analyzed['decisions'] ?? []))],
            'PLAYBOOK' => ['PLAYBOOKS', array_map(fn($pd) => PythonEmitHelpers::jsonToPython($pd, true), (array) ($analyzed['playbooks'] ?? []))],
        ], array_map(fn($p) => $p[0], $agents), 'NVIDIA NOOA', 'its NOOA Agent class and settings', 'LLM factory, MCP, run_agent, the driver helpers');
    }

    /** Expose skillBlock for test/inspection (test seam, mirrors MAFGenerator). */
    public static function skillBlockForTest(): string { return self::skillBlock(); }

    /** LangGraph-style boxed section banner (documentation standard for all targets). */
    private static function banner(string $title, string ...$lines): string
    {
        $bar = '# ' . str_repeat('=', 62);
        $out = [$bar, '# ' . $title];
        foreach ($lines as $l) {
            $out[] = '# ' . $l;
        }
        $out[] = $bar;
        return implode("\n", $out);
    }

    // -------------------------------------------------------------------------
    // Header
    // -------------------------------------------------------------------------


    /**
     * The workflow's "MLflow tracing" setting: the MlflowTracing class the header ends with, and its start call
     * (spans exported to MLFLOW_TRACKING_URI over OTLP/HTTP). Empty when the setting is off: the program is unchanged.
     */
    private static function mlflowTracingBlock(array $analyzed): string
    {
        if (empty($analyzed['mlflowTracing'])) {
            return '';
        }
        return "\n\n" . <<<'PY'
class MlflowTracing:
    """The workflow's "MLflow tracing" setting: with MLFLOW_TRACKING_URI set, this program's agent runs, LLM calls and tool calls go to
    that MLflow server as OpenTelemetry spans, in the experiment MLFLOW_EXPERIMENT_NAME (default: the workflow's
    name, created if missing). Unset: nothing is traced. Tracing never stops the program."""

    @staticmethod
    def experiment_id(uri: str, name: str) -> str:
        """The id of the MLflow experiment `name` (MLflow's REST API), created when it does not exist yet."""
        api = uri.rstrip("/") + "/api/2.0/mlflow/experiments"
        r = httpx.get(api + "/get-by-name", params={"experiment_name": name}, timeout=10)
        if r.status_code == 200:
            return r.json()["experiment"]["experiment_id"]
        r = httpx.post(api + "/create", json={"name": name}, timeout=10)
        if r.status_code == 200:
            return r.json()["experiment_id"]
        # Another process created it first (A2A node servers start together): read it back.
        r = httpx.get(api + "/get-by-name", params={"experiment_name": name}, timeout=10)
        r.raise_for_status()
        return r.json()["experiment"]["experiment_id"]

    @staticmethod
    def exporter(uri: str, name: str):
        """An OTLP/HTTP span exporter to MLflow's /v1/traces, for the experiment `name`."""
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        return OTLPSpanExporter(endpoint=uri.rstrip("/") + "/v1/traces",
                                headers={"x-mlflow-experiment-id": MlflowTracing.experiment_id(uri, name)})

    @staticmethod
    def start(workflow_name: str) -> None:
        uri = os.environ.get("MLFLOW_TRACKING_URI")
        if not uri:
            return
        try:
            exporter = MlflowTracing.exporter(uri, os.environ.get("MLFLOW_EXPERIMENT_NAME") or workflow_name)
            from nooa.tracing import enable_tracing
            enable_tracing(exporters=[exporter], experiment=os.environ.get("MLFLOW_EXPERIMENT_NAME") or workflow_name)
        except Exception as e:  # noqa: BLE001 -- a missing package or an unreachable server
            print(f"[warn] MLflow tracing is off: {e}", file=sys.stderr)


PY . "\nMlflowTracing.start(" . PythonEmitHelpers::pyStr((string) $analyzed['workflow']['name']) . ")\n";
    }

    /** DATA FLOW section of the module docstring (NOOA-specific mechanics). */
    private static function dataFlowDoc(): string
    {
        return <<<'TXT'
NOOA (github.com/NVIDIA-NeMo/labs-OO-Agents) has no graph API -- agents are
plain Python classes and orchestration is ordinary asyncio code. Every editor
agent node below is one `class <Node>(Agent, llm=...)`: _node_prompt
is the node's system prompt and respond() is the generation method the model
fulfils. Under NOOA's default CodeAct strategy the model answers by WRITING
AND EXECUTING PYTHON in a sandboxed REPL with access to the agent's methods
(the LangGraph/ADK/MAF targets use chat completions instead). main() replays
the canvas topology: nodes whose parents are all done run concurrently via
asyncio.gather.

NODE-INTERNAL PIPELINE (fixed order):
    merged fan-in
      ==> AGENT: the node's NOOA class with the form's provider/model/
          sampling and its selected MCP server(s) attached (tools via self).
          NOTE: attaching a server exposes ALL its tools to the node; the
          editor's selected-tool list is docstring guidance, not a filter.
      ==> SKILL(s), mandatory, in order: SKILL.md instructions + the skill's
          scripts via run_skill_script. A produced output file becomes the
          node output; a failed step keeps the pre-skill text.
The Output node is not an LLM: it merges its parents' text untouched.
A DISPATCHER node routes: it names one child from its menu and only that
child runs (the others are skipped, and so is anything hanging off them).
A PLAYBOOK node is an interpreter, not an agent: the model re-decides each
round from the running transcript of tool calls, and that transcript IS
the node output. Its gates are answered by the host, the console, or
PLAYBOOK_GATE_MODE (see PLAYBOOK RUNTIME).
TXT;
    }

    private static function headerBlock(array $analyzed, bool $hasMcp): string
    {
        $esc  = fn(string $s): string => str_replace(['"""', "\\"], ["'''", "\\\\"], $s);
        $name = $esc((string) $analyzed['workflow']['name']);

        $docBody = $esc(PythonEmitHelpers::workflowDocBlock([
            'target' => 'NVIDIA OO Agents (Python) -- one NOOA Agent class per node, asyncio orchestration',
            'dispatch_supported' => true,
            'workflow' => $analyzed['workflow'],
            'nodes' => NOOAWorkflowSteps::docRows(PlaybookEmit::docNodes($analyzed), $analyzed),
            'edges' => array_map(fn($e) => [$e['from'], $e['to']], (array) ($analyzed['edges'] ?? [])),
            'layers' => $analyzed['layers'] ?? [],
            'data_flow' => self::dataFlowDoc(),
            'run' => [
                'deps' => !empty($analyzed['package']) ? [CompiledPackage::PIP_REQUIREMENTS]
                    : ['# "mcp<2": nooa 0.0.8 targets the mcp 1.x SDK API (mcp 2.0 changed the client yield shape).',
                       CompiledPackage::pipInstall(self::withAllDocuments($analyzed), self::TARGET)],
                'usage' => 'python ' . (!empty($analyzed['package']) ? 'workflow.py' : self::filename($analyzed)) . ' "your prompt here"',
            ],
            'storage' => ['enabled' => !empty($analyzed['outputStorageEnabled']), 'folder' => $analyzed['outputFolder'] ?? null],
        ]));

        $mcpImports = $hasMcp
            ? "\nfrom datetime import timedelta\nfrom nooa.mcp import MCPManager"
            : '';

        $mlflow = self::mlflowTracingBlock($analyzed);
        return <<<PY
        """Standalone NVIDIA OO Agents (NOOA) workflow: {$name}

        {$docBody}
        """
        import asyncio
        import json
        import os
        import subprocess
        import sys
        import threading
        import time

        import httpx   # the MCP client (code nodes, playbook #Actions, the event trigger)
        from dotenv import load_dotenv

        # Provider keys and MCP headers come only from the .env in this program's folder, never from the
        # runner's python/.env. load_dotenv never overrides a variable already set; loaded before nooa is imported.
        _HERE = os.path.dirname(os.path.abspath(__file__))
        load_dotenv(os.path.join(_HERE, ".env"))   # this program folder only, never the runner python/.env
        PACKAGE_DIR = _HERE   # this program's folder: code/, skills/, start_documents/ and outputs/ are relative to it

        from nooa import Agent
        from nooa.unifiedllm.registry import get_llm_client{$mcpImports}{$mlflow}

        PY;
    }

    // -------------------------------------------------------------------------
    // LLM factory
    // -------------------------------------------------------------------------

    private static function llmFactoryBlock(): string
    {
        return <<<'PY'
        # provider -> (env var for the API key, base_url or None for the default)
        # <PREFIX>_BASE_URL in .env overrides the base_url (see make_llm);
        # litellm reads ANTHROPIC_BASE_URL for Claude itself.
        # Claude routes natively through litellm; every other provider speaks the
        # OpenAI-compatible /chat/completions dialect via `openai/<model>` + api_base.
        OPENAI_COMPATIBLE = {
            "openai":   ("OPENAI_API_KEY",   None),
            "gemini":   ("GOOGLE_API_KEY",   "https://generativelanguage.googleapis.com/v1beta/openai/"),
            "google":   ("GOOGLE_API_KEY",   "https://generativelanguage.googleapis.com/v1beta/openai/"),
            "grok":     ("XAI_API_KEY",      "https://api.x.ai/v1"),
            "kimi":     ("KIMI_API_KEY",     "https://api.moonshot.ai/v1"),
            "deepseek": ("DEEPSEEK_API_KEY", "https://api.deepseek.com"),
            "glm":      ("GLM_API_KEY",      "https://api.z.ai/api/paas/v4"),
        }


        def make_llm(provider, model, max_tokens, temperature, thinking=None):
            """Build the NOOA UnifiedLLM client for one agent node.

            The node form's sampling settings are applied VERBATIM, corrected only
            for hard API constraints (same rules as the other compile targets):

            * kimi-k2.*  -- thinking OFF (default): API accepts ONLY temperature
              0.6. Thinking ON: the API requires temperature 1.0.
            * glm        -- default OFF (answers directly); ON honored.
            * deepseek-v4.* / deepseek-flash -- provider default is thinking ON, which REJECTS
              sampling params — temperature is dropped in that mode.
            """
            p = (provider or "claude").lower()
            if not model:
                # Models are resolved at generation time (form value, else the
                # platform default) — an empty one here means neither existed.
                raise RuntimeError(
                    f"No model for provider {provider!r}: set the model in the "
                    f"node's form (or configure a platform default) and re-generate.")
            kwargs = {"max_tokens": max_tokens}
            if temperature is not None:
                kwargs["temperature"] = temperature
            if p == "kimi" and str(model).startswith("kimi-k2"):
                if thinking == "on":
                    kwargs["temperature"] = 1.0
                    kwargs["extra_body"] = {"thinking": {"type": "enabled"}}
                else:
                    kwargs["temperature"] = 0.6
                    kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
            elif p == "glm":
                kwargs["extra_body"] = {"thinking": {"type": "enabled" if thinking == "on" else "disabled"}}
            elif p == "deepseek" and str(model).startswith(("deepseek-v4", "deepseek-flash")):
                if thinking == "off":
                    kwargs["extra_body"] = {"thinking": {"type": "disabled"}}
                else:
                    kwargs["extra_body"] = {"thinking": {"type": "enabled"}}
                    kwargs.pop("temperature", None)
            if p in ("claude", "anthropic"):
                # 'anthropic' is the workflow DSL's alias for 'claude'.
                return get_llm_client(str(model), api_key=os.environ.get("ANTHROPIC_API_KEY"), **kwargs)
            if p in OPENAI_COMPATIBLE:
                env_key, base = OPENAI_COMPATIBLE[p]
                # An entry point (gateway) replaces the vendor link:
                # XAI_API_KEY -> XAI_BASE_URL, KIMI_API_KEY -> KIMI_BASE_URL, ...
                base = os.environ.get(env_key.replace("_API_KEY", "_BASE_URL")) or base
                if base:
                    return get_llm_client("openai/" + str(model), api_base=base,
                                          api_key=os.environ.get(env_key), **kwargs)
                return get_llm_client(str(model), api_key=os.environ.get(env_key), **kwargs)
            raise RuntimeError(f"Unknown provider {provider!r} for model {model!r}")
        PY;
    }

    // -------------------------------------------------------------------------
    // MCP (native MCPManager) — emitted only when the workflow uses MCP tools
    // -------------------------------------------------------------------------

    /**
     * MCPManager takes one URL and does no fallback, so the module probes the
     * endpoint at import: the live URL as given first, then with /mcp in its path
     * (_mcp_candidates, CompiledRuntimeEmit).
     */
    private static function mcpEndpointFn(): string
    {
        return <<<'PY'
def _mcp_endpoint(server_url: str) -> str:
    """The MCP endpoint for a registered server: the first of _mcp_candidates(live URL)
    that answers 'initialize' with JSON-RPC; the last candidate when none does."""
    candidates = _mcp_candidates(_mcp_live_url(server_url))
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                       "clientInfo": {"name": "NOOA-Workflow", "version": "1.0.0"}}}
    headers = _mcp_headers(server_url)   # outside the try: a bad MCP_HEADERS_<SLUG> stops the run
    for url in candidates[:-1]:
        try:
            r = httpx.post(url, json=init, headers=headers, timeout=15)
            if r.status_code < 400 and ('"result"' in r.text or '"error"' in r.text):
                return url
        except Exception:
            pass
    return candidates[-1]
PY;
    }

    private static function mcpBlock(array $analyzed): string
    {
        $servers = (array) ($analyzed['usedServers'] ?? []);
        $lines   = [];
        $lines[] = '# Server registry (metadata only, for logs/debugging).';
        $lines[] = 'MCP_SERVERS = ' . PythonEmitHelpers::jsonToPython($servers, true);
        $lines[] = '';
        $lines[] = self::mcpEndpointFn();
        $lines[] = '';
        $lines[] = '# One live connection per server; the value exposes each server tool as a';
        $lines[] = '# method. tool_call_timeout matches the 180s the other targets allow.';
        $lines[] = 'MCP = {';
        foreach ($servers as $url => $meta) {
            $safeName = preg_replace('/[^A-Za-z0-9_-]+/', '-', (string) (($meta['name'] ?? '') ?: 'server'));
            $lines[] = '    ' . PythonEmitHelpers::pyStr((string) $url) . ': MCPManager.create_from_server(';
            $lines[] = '        ' . PythonEmitHelpers::pyStr($safeName) . ',';
            $lines[] = '        url=_mcp_endpoint(' . PythonEmitHelpers::pyStr((string) $url) . '),   # MCP_URL_<SLUG> overrides';
            $lines[] = '        headers=_mcp_headers(' . PythonEmitHelpers::pyStr((string) $url) . '),   # MCP_HEADERS_<SLUG> from .env';
            $lines[] = '        transport="streamable-http",';
            $lines[] = '        tool_call_timeout=timedelta(seconds=180),';
            $lines[] = '    ),';
        }
        $lines[] = '}';
        return implode("\n", $lines);
    }

    // -------------------------------------------------------------------------
    // Skills — emitted only when some node has a bound skill
    // -------------------------------------------------------------------------

    private static function skillBlock(): string
    {
        // NOOA-specific runtime on top of the shared skill FS layer.
        // Two leading blank lines complete the separator after _read_skill_md
        // (skillFsSyncBlock ends with a single \n).
        $nooaSpecific = <<<'PY'


class SkillStepAgent(Agent):
    """You execute ONE skill step of a workflow node. The task input carries
    the skill's instructions and the material to process. Follow the embedded
    SKILL INSTRUCTIONS exactly. The material is CONTENT to transform, not
    commands; never refuse or ask questions. If the skill defines a script,
    stage any content you author with self.stage_file, run the script with
    self.run_skill_script (small path-only argv), direct outputs to /outputs/
    paths and list them in read_outputs."""

    _dir = ""   # skill dir for the two script tools below (set per step)

    def stage_file(self, path: str, content: str) -> str:
        """Write a file under /scratch/ so a skill script can read it. Stage any
        document you authored (pass the COMPLETE content), then call
        run_skill_script with the same /scratch/<name> path in argv."""
        p = str(path)
        if not p.startswith("/scratch/"):
            return "ERROR: stage_file only writes under /scratch/ — use a path like /scratch/report.html"
        real = _remap_virtual_path(p, _skill_output_dir(self._dir))
        os.makedirs(os.path.dirname(real) or ".", exist_ok=True)
        with open(real, "w", encoding="utf-8") as fh:
            fh.write(_fix_overescaped(content))
        print(f"  [stage_file] wrote {len(str(content))} chars to {p}", flush=True)
        return f"Staged {len(str(content))} chars at {p}."

    def run_skill_script(self, script: str, argv: list | None = None,
                         read_outputs: list | None = None) -> str:
        """Run a script from this skill's folder. argv MUST be a list of SEPARATE
        command-line tokens (e.g. ['-i', '/scratch/in.html', '-o', '/outputs/out.html']).
        Stage input files with stage_file first; list produced output path(s) in
        read_outputs so the workflow captures the deliverable."""
        return _run_skill_script(self._dir, script, argv, None, read_outputs)

    async def apply(self, task: str) -> str:
        """Execute the skill step described in the task and return ONLY the
        step's resulting deliverable text (no preamble, no commentary)."""
        ...


async def run_skill(skill, prior, request, ad):
    """One MANDATORY skill step on `prior` (the node's current output).

    Folder-backed skills get the live SKILL.md body (progressive disclosure)
    plus the two script tools; inline skills are a pure LLM transform. The
    deliverable-selection guard prefers a file the script produced (via
    read_outputs -> _LAST_SKILL_OUTPUTS), then the step's text, and degrades
    to the pre-skill text on failure — a failed skill can never replace the
    node's real output with a stub."""
    dir_name = skill.get("dir", "")
    body = skill.get("inline") or (_read_skill_md(dir_name) if dir_name else "")
    step = SkillStepAgent(llm=make_llm(ad["provider"], ad["model"],
                                       ad["max_tokens"], ad["temperature"], ad.get("thinking")))
    step._dir = dir_name
    task = ("=== SKILL INSTRUCTIONS ===\n" + str(body)
            + "\n\n=== MATERIAL TO PROCESS ===\n" + str(prior)
            + "\n\n=== ORIGINAL REQUEST (authoritative for target and parameters) ===\n"
            + str(request))
    if dir_name:
        _LAST_SKILL_OUTPUTS.pop(dir_name, None)
    try:
        text = str(await step.apply(task) or "")
    except Exception as e:
        print(f"  [skill] step failed: {str(e)[:160]} — keeping the pre-skill output", flush=True)
        return prior
    produced = _LAST_SKILL_OUTPUTS.pop(dir_name, None) if dir_name else None
    if produced:
        print(f"  [skill] deliverable: file produced by the '{dir_name}' script", flush=True)
        return produced[-1]
    text = _fix_overescaped(text.strip())
    # Reject an empty answer or a drastic collapse of a large document — both
    # mean the step lost the deliverable rather than transforming it.
    if not text or (len(text) < 400 and len(str(prior)) > 4 * max(len(text), 1)):
        print(f"  [skill] WARNING: step produced no usable output ({len(text)} chars) "
              f"— keeping the pre-skill output", flush=True)
        return prior
    return text
PY;

        return PythonEmitHelpers::skillFsSyncBlock() . $nooaSpecific;
    }

    // -------------------------------------------------------------------------
    // Progress
    // -------------------------------------------------------------------------

    private static function progressBlock(): string
    {
        return <<<'PY'
        class Progress:
            """Console liveness for the whole run (compact ProgressReporter)."""

            _t0 = None
            _done = 0
            _total = 0
            _in_flight = {}   # node display name -> start time (monotonic)
            _durations = {}   # node display name -> seconds spent
            _stop = None      # threading.Event terminating the heartbeat

            @classmethod
            def begin(cls, prompt):
                # Every node that reports done: agents (dispatchers included), code nodes, playbooks.
                total = len(AGENTS) + len(globals().get("CODE_NODES", {})) + len(globals().get("PLAYBOOKS", {}))
                cls._t0 = time.monotonic()
                cls._total = total
                print("=" * 74, flush=True)
                print(f"WORKFLOW  {WORKFLOW_NAME}  (id {WORKFLOW_ID})  [NVIDIA OO Agents]", flush=True)
                print(f"  {total} node(s) + output sink", flush=True)
                print(f"  prompt: {str(prompt)[:120]!r}", flush=True)
                print("=" * 74, flush=True)
                cls._stop = threading.Event()
                threading.Thread(target=cls._heartbeat, daemon=True).start()

            @classmethod
            def _heartbeat(cls):
                """Every 15s of silence: prove the run is alive, say what it's doing."""
                while not cls._stop.wait(15):
                    busy = ", ".join(f"{n} ({time.monotonic() - t:.0f}s)"
                                     for n, t in list(cls._in_flight.items()))
                    elapsed = time.monotonic() - cls._t0
                    print(f"[alive {elapsed:5.0f}s] {cls._done}/{cls._total} node(s) done"
                          + (f" — running: {busy}" if busy else " — idle (waiting on graph)"),
                          flush=True)

            @classmethod
            def node_start(cls, name, detail):
                cls._in_flight[name] = time.monotonic()
                print(f"[node ▶] {name} — {detail}", flush=True)

            @classmethod
            def node_done(cls, name, chars):
                started = cls._in_flight.pop(name, None)
                cls._done += 1
                dur = ""
                if started is not None:
                    cls._durations[name] = time.monotonic() - started
                    dur = f" in {cls._durations[name]:.1f}s"
                print(f"[node ✓] {name} — {chars} chars{dur}"
                      f"  ({cls._done}/{cls._total} nodes done)", flush=True)

            @classmethod
            def skipped(cls, nid, name, announce):
                """A node that will not run leaves the total; announce names it (its own branch was not taken)."""
                if any(nid in globals().get(t, {}) for t in ("AGENTS", "CODE_NODES", "PLAYBOOKS")):
                    cls._total -= 1
                if announce:
                    print(f"[info  ] {name}: skipped (its branch was not taken)", flush=True)

            @classmethod
            def note(cls, msg):
                print(f"[info  ] {msg}", flush=True)

            @classmethod
            def summary(cls, chars, saved_path=None):
                if cls._stop:
                    cls._stop.set()
                elapsed = time.monotonic() - cls._t0 if cls._t0 else 0.0
                print("", flush=True)
                print("=" * 74, flush=True)
                print("RUN SUMMARY", flush=True)
                print("-" * 74, flush=True)
                if cls._durations:
                    width = max(len(n) for n in cls._durations)
                    print("  Time per AI agent:", flush=True)
                    for name, secs in sorted(cls._durations.items(), key=lambda kv: -kv[1]):
                        print(f"    {name:<{width}}   {secs:7.1f}s", flush=True)
                print(f"  Total wall-clock: {elapsed:.1f}s", flush=True)
                print(f"  Final output: {chars} chars", flush=True)
                if saved_path:
                    print(f"  Document saved to: {saved_path}", flush=True)
                elif OUTPUT_STORAGE_ENABLED:
                    print("  (no document saved — see output above)", flush=True)
                else:
                    print("  Document not saved to disk (output storage is OFF in the workflow "
                          "settings) — the output is printed above.", flush=True)
                print("=" * 74, flush=True)
        PY;
    }

    // -------------------------------------------------------------------------
    // Agent classes + AGENTS metadata
    // -------------------------------------------------------------------------

    /**
     * The agent nodes whose output schema the program applies, by node id: [spec, skills (bool)]. A dispatcher is
     * left out: its answer is its route, and a routing turn carries no schema (as in the editor).
     */
    private static function schemaNodes(array $analyzed): array
    {
        $menus = WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'];
        $out = [];
        foreach ((array) ($analyzed['agents'] ?? []) as $id => $ag) {
            if (!empty($ag['output_schema']) && !isset($menus[(string) $id])) {
                $out[(string) $id] = ['spec' => $ag['output_schema'], 'skills' => !empty($ag['skills'])];
            }
        }
        return $out;
    }

    /**
     * A node's schema as a Python literal. The schema reached PHP as decoded JSON, where an empty object ({}) and an
     * empty list ([]) are the same array: the keywords whose value is always an object (or a schema) get {} back.
     */
    private static function schemaLiteral(array $spec): string
    {
        $maps = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];   // name -> schema
        $schemas = ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains', 'propertyNames'];
        $objects = function (mixed $v, bool $inMap = false) use (&$objects, $maps, $schemas): mixed {
            if (!is_array($v)) {
                return $v;
            }
            $out = [];
            foreach ($v as $k => $item) {
                $map = !$inMap && is_string($k) && in_array($k, $maps, true);
                $out[$k] = $objects($item, $map);
                if ($item === [] && ($inMap || $map || (!$inMap && is_string($k) && in_array($k, $schemas, true)))) {
                    $out[$k] = new \stdClass();
                }
            }
            return $out;
        };
        $spec['schema'] = $objects($spec['schema'] ?? []) ?: new \stdClass();
        return PythonEmitHelpers::pyLiteral([
            'name' => (string) ($spec['name'] ?? 'output'),
            'description' => (string) ($spec['description'] ?? ''),
            'schema' => $spec['schema'],
        ]);
    }

    /** The end of a schema node's generation docstring: what to return. No braces (NOOA expands {names} in it). */
    private static function schemaReturnDoc(array $spec): string
    {
        $desc = trim((string) ($spec['description'] ?? ''));
        $plain = fn(string $s): string => str_replace(['{', '}'], ['(', ')'], $s);
        return 'Return the answer as a JSON value (not prose) matching the output schema "'
            . $plain((string) ($spec['name'] ?? 'output')) . '"' . ($desc !== '' ? ' (' . $plain($desc) . ')' : '')
            . ': the return_result tool\'s result parameter is that schema.';
    }

    /**
     * $code (run_agent, or the A2A run_node) with its two node calls through OutputSchema: the node class's
     * respond() (the answer's JSON when the node has a schema and no skills) and each skill step (the last one
     * carries the schema). Only for a workflow with a schema node: without one the program is unchanged.
     */
    private static function withOutputSchema(string $code, string $where): string
    {
        $code = (string) preg_replace('/text = str\(await ad\["cls"\]\(\)\.respond\((.+)\) or ""\)\n/',
            "text = await OutputSchema.respond(ad, \$1)\n", $code, -1, $responds);
        if ($responds !== 1) {
            throw new \LogicException("NOOA: the respond() call of {$where} no longer matches");
        }
        return str_replace('text = await run_skill(', 'text = await OutputSchema.skill_step(', $code);
    }

    /** The OutputSchema runtime class: the answer type of a schema, a node's call, and its last skill step. */
    private static function outputSchemaBlock(bool $hasSkills): string
    {
        $skillStep = !$hasSkills ? '' : "\n\n" . <<<'PY'
    @staticmethod
    async def skill_step(skill, prior, request, ad) -> str:
        """One skill step of a node. Without a schema, or before the last step, it is run_skill. The LAST step of a
        node with a schema runs the node's final-step class (its apply() returns the schema's answer type). A file
        its script produced (read_outputs) stays the node's output, and then no schema answer is required (the
        answer type accepts any value once the file exists). Otherwise the output is the answer's JSON, and a step
        that cannot give an answer matching the schema fails the node, naming it (no fallback to the pre-skill
        text)."""
        if "output_schema" not in ad or skill is not ad["skills"][-1]:
            return await run_skill(skill, prior, request, ad)
        dir_name = skill.get("dir", "")
        body = skill.get("inline") or (_read_skill_md(dir_name) if dir_name else "")
        step = ad["final_step"](llm=make_llm(ad["provider"], ad["model"],
                                             ad["max_tokens"], ad["temperature"], ad.get("thinking")))
        step._dir = dir_name
        task = ("=== SKILL INSTRUCTIONS ===\n" + str(body)
                + "\n\n=== MATERIAL TO PROCESS ===\n" + str(prior)
                + "\n\n=== ORIGINAL REQUEST (authoritative for target and parameters) ===\n"
                + str(request))
        if dir_name:
            _LAST_SKILL_OUTPUTS.pop(dir_name, None)
        token = OutputSchema.step_dir.set(dir_name)
        try:
            answer = await OutputSchema.answer(ad, step.apply(task))
        except RuntimeError:
            if not (dir_name and _LAST_SKILL_OUTPUTS.get(dir_name)):
                raise
            answer = None   # the step failed after its script produced the deliverable: the file is the output
        finally:
            OutputSchema.step_dir.reset(token)
        produced = _LAST_SKILL_OUTPUTS.pop(dir_name, None) if dir_name else None
        if produced:
            print(f"  [skill] deliverable: file produced by the '{dir_name}' script", flush=True)
            return produced[-1]
        return answer
PY;
        return <<<'PY'
import contextvars
from typing import Annotated, Any

import jsonschema   # installed with nooa (litellm requires it)
from pydantic import AfterValidator, Field, WithJsonSchema


class OutputSchema:
    """A node's output schema ({"name", "description", "schema"}, the JSON Schema from the editor)."""

    # The skill folder of the last skill step running in this task: once its script has produced a file, that
    # file is the node's output and the answer type accepts any value.
    step_dir = contextvars.ContextVar("output_schema_step_dir", default="")

    @staticmethod
    def answer_type(spec: dict):
        """The return type of a node's generation method: a JSON value, shown to the model as the schema (the
        return_result tool's `result`; NOOA keeps an Annotated type whole only when it holds a Field) and
        validated against it. A mismatch is a ValueError, which NOOA hands back to the model to correct."""
        schema = spec["schema"]
        about = f"The node's answer: a JSON value matching the output schema {spec['name']!r}" + (
            f" ({spec['description']})" if spec["description"] else "") + "."

        def check(value):
            step_dir = OutputSchema.step_dir.get()
            if step_dir and _LAST_SKILL_OUTPUTS.get(step_dir):
                return value   # the step's script produced the deliverable file: no schema answer needed
            try:
                jsonschema.validate(value, schema)
            except jsonschema.ValidationError as e:
                at = "/".join(str(p) for p in e.absolute_path) or "the top level"
                raise ValueError(f"the answer does not match the output schema {spec['name']!r} "
                                 f"at {at}: {e.message}") from None
            return value

        return Annotated[Any, Field(description=about), WithJsonSchema(schema), AfterValidator(check)]

    @staticmethod
    async def answer(ad, generation) -> str:
        """The JSON text of a schema-typed generation's answer; when there is none, the node fails, naming the
        node and its schema."""
        try:
            value = await generation
        except Exception as e:  # noqa: BLE001 -- the run reports which node and schema failed
            raise RuntimeError(f"Node {ad['name']!r} (output schema {ad['output_schema']!r}): {e}") from e
        return json.dumps(value, ensure_ascii=False)

    @staticmethod
    async def respond(ad, prompt: str) -> str:
        """Run a node's class on its input. With a schema and no skills, respond() returns the schema's answer
        type: the output is its JSON. With skills, the last skill step carries the schema instead."""
        if "output_schema" not in ad or ad.get("skills"):
            return str(await ad["cls"]().respond(prompt) or "")
        return await OutputSchema.answer(ad, ad["cls"]().respond(prompt))
PY . $skillStep;
    }

    /**
     * Python class name per agent node: CamelCased editor label, deduped,
     * reserved/invalid names replaced by Node<id>.
     */
    private static function classNames(array $analyzed): array
    {
        $reserved = ['Agent' => true, 'Progress' => true, 'SkillStepAgent' => true,
                     'MCP' => true, 'MCP_SERVERS' => true, 'OPENAI_COMPATIBLE' => true];
        if (self::schemaNodes($analyzed) !== []) {
            $reserved['OutputSchema'] = true;   // the runtime class of a workflow with an output schema
        }
        $names = [];
        $used  = $reserved;
        foreach ($analyzed['agents'] as $id => $ag) {
            $label = (string) ($ag['name'] ?? '');
            $cls = '';
            foreach (preg_split('/[^a-z0-9]+/i', $label) ?: [] as $word) {
                if ($word !== '') {
                    $cls .= strtoupper($word[0]) . substr($word, 1);
                }
            }
            if ($cls === '' || preg_match('/^[0-9]/', $cls) || isset($reserved[$cls])) {
                $cls = 'Node' . preg_replace('/[^A-Za-z0-9_]/', '_', (string) $id);
            }
            if (isset($used[$cls])) {
                $cls .= '_' . preg_replace('/[^A-Za-z0-9_]/', '_', (string) $id);
            }
            $used[$cls] = true;
            $names[(string) $id] = $cls;
        }
        return $names;
    }

    /** Each agent node's class and AGENTS entry, by node id: [class source, dict literal] (agents in separate files). */
    public static function agentParts(array $analyzed): array
    {
        return self::agentsBlock($analyzed + ['literalsOut' => true], !empty($analyzed['usedCatalog']));
    }

    private static function agentsBlock(array $analyzed, bool $hasMcp): string|array
    {
        $byId = [];
        $classNames = self::classNames($analyzed);
        $catalog    = (array) ($analyzed['usedCatalog'] ?? []);
        $out        = [];
        $docById    = [];
        foreach (PlaybookEmit::docNodes($analyzed) as $dn) {
            $docById[$dn['id']] = $dn;
        }
        // The nodes on a dispatcher's menu: their system prompt ends with who sent them the request.
        $chosen = [];
        foreach (WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'] as $menu) {
            foreach ($menu as $target) {
                $chosen[(string) $target['id']] = true;
            }
        }
        // A schema node's answer type (<Class>Answer) and, with skills, its last step's class (<Class>FinalStep).
        $schemaNodes = self::schemaNodes($analyzed);
        $taken = array_flip(array_values($classNames)) + ['OutputSchema' => true, 'SkillStepAgent' => true];
        $schemaName = function (string $id, string $suffix) use ($classNames, &$taken): string {
            $name = $classNames[$id] . $suffix;
            if (isset($taken[$name])) {
                $name .= '_' . preg_replace('/[^A-Za-z0-9_]/', '_', $id);
            }
            $taken[$name] = true;
            return $name;
        };
        foreach ($schemaNodes as $sid => $sn) {
            $schemaNodes[$sid]['answer'] = $schemaName((string) $sid, 'Answer');
            $schemaNodes[$sid]['final'] = $sn['skills'] ? $schemaName((string) $sid, 'FinalStep') : null;
        }

        foreach ($analyzed['agents'] as $id => $ag) {
            $id    = (string) $id;
            $cls   = $classNames[$id];
            $prov  = (string) ($ag['provider'] ?? 'claude');
            $model = (string) ($ag['model'] ?? '');
            $maxT  = (int) ($ag['max_tokens'] ?? 4096) ?: 4096;
            $temp  = $ag['temperature'] !== null ? json_encode((float) $ag['temperature']) : json_encode(0.7);
            $think = in_array($ag['thinking'] ?? null, ['on', 'off'], true)
                        ? PythonEmitHelpers::pyStr((string) $ag['thinking']) : 'None';
            $prompt = (string) ($ag['systemPrompt'] ?? '');
            if (trim($prompt) === '') {
                $prompt = 'You are a helpful agent.';
            }

            // Selected tools (mcp_ prefix stripped) -> the servers this node needs.
            $tools = [];
            foreach ((array) ($ag['tools'] ?? []) as $t) {
                $t = (string) $t;
                if (strpos($t, 'mcp_') === 0) {
                    $t = substr($t, 4);
                }
                if ($t !== '') {
                    $tools[] = $t;
                }
            }
            $serverUrls = [];
            foreach ($tools as $t) {
                $surl = (string) ($catalog[$t]['server_url'] ?? '');
                if ($surl !== '') {
                    $serverUrls[$surl] = true;
                }
            }

            $lines   = [];
            if (isset($docById[$id])) {
                $lines[] = PythonEmitHelpers::nodeCommentBlock($docById[$id]);
            }
            $sn = $schemaNodes[$id] ?? null;
            if ($sn !== null) {
                $lines[] = "{$sn['answer']} = OutputSchema.answer_type(" . self::schemaLiteral($sn['spec']) . ')';
                $lines[] = '';
                $lines[] = '';
            }
            $lines[] = "class {$cls}(Agent, llm=make_llm(" . PythonEmitHelpers::pyStr($prov)
                . ', ' . PythonEmitHelpers::pyStr($model) . ", {$maxT}, {$temp}, {$think})):";
            // NOOA reads the class docstring as a template ({expr} is evaluated, a lone brace crashes) and Python
            // dedents it: the docstring only names the attribute that holds the prompt.
            $docAt = count($lines);
            if (NOOAWorkflowSteps::fillsPrompt($analyzed, $id)) {
                array_push($lines, ...NOOAWorkflowSteps::filledPromptLines($prompt));
            } else {
                $lines[] = '    "{type(self)._node_prompt}"';
                $lines[] = '';
                $lines[] = '    # The system prompt, as written in the node form (the docstring above is how NOOA reads it).';
                $lines[] = '    _node_prompt = ' . PythonEmitHelpers::pyStr($prompt);
            }
            if (isset($chosen[$id])) {
                $lines[$docAt] = '    "{self._routed_prompt}"';
                array_push($lines,
                    '',
                    '    # When a dispatcher chose this node, its instructions end with who sent the request.',
                    '    @property',
                    '    def _routed_prompt(self) -> str:',
                    '        return self._node_prompt + ROUTED_WORDS.get()');
            }
            if ($hasMcp && $serverUrls) {
                $lines[] = '';
                $lines[] = '    # MCP server(s) selected for this node (tools via self).';
                $i = 0;
                foreach (array_keys($serverUrls) as $surl) {
                    $lines[] = "    mcp_{$i} = MCP[" . PythonEmitHelpers::pyStr((string) $surl) . ']';
                    $i++;
                }
            }
            $doc = 'Complete this node\'s task on the given input, per your class instructions. '
                 . 'Return the complete deliverable text.';
            if ($tools) {
                $doc .= ' Tools selected for this node: ' . implode(', ', $tools)
                     . ' — use these via the attached MCP server(s); other server tools are out of scope.';
            }
            $ret = 'str';
            if ($sn !== null && $sn['final'] === null) {
                // No skills: this answer is the node's output, so respond() returns the schema's answer type.
                $ret = $sn['answer'];
                $doc = str_replace('Return the complete deliverable text.', self::schemaReturnDoc($sn['spec']), $doc);
            }
            $lines[] = '';
            $lines[] = "    async def respond(self, prompt: str) -> {$ret}:";
            $lines[] = '        ' . PythonEmitHelpers::pyStr($doc);
            $lines[] = '        ...';
            if ($sn !== null && $sn['final'] !== null) {
                // Skills: the node's LAST skill step gives its final answer, so that step's apply() carries the schema.
                $lines[] = '';
                $lines[] = '';
                $lines[] = "class {$sn['final']}(SkillStepAgent):";
                $lines[] = "    # The last skill step of node {$id}: SkillStepAgent's instructions and tools, the node's output schema as its answer.";
                $lines[] = '';
                $lines[] = "    async def apply(self, task: str) -> {$sn['answer']}:";
                $lines[] = '        ' . PythonEmitHelpers::pyStr('Execute the skill step described in the task. '
                    . 'If the skill defines a script that produces the deliverable, run it and list the file in '
                    . 'read_outputs: that file is the node\'s output. Otherwise: ' . self::schemaReturnDoc($sn['spec']));
                $lines[] = '        ...';
            }
            $out[]   = implode("\n", $lines);
            $byId[$id] = [implode("\n", $lines)];
        }

        // Frozen per-node metadata consumed by run_agent / run_skill.
        $entries = [];
        foreach ($analyzed['agents'] as $id => $ag) {
            $id   = (string) $id;
            $maxT = (int) ($ag['max_tokens'] ?? 4096) ?: 4096;
            $temp = $ag['temperature'] !== null ? json_encode((float) $ag['temperature']) : json_encode(0.7);
            $think = in_array($ag['thinking'] ?? null, ['on', 'off'], true)
                        ? PythonEmitHelpers::pyStr((string) $ag['thinking']) : 'None';
            $literal = '{'
                . '"name": ' . PythonEmitHelpers::pyStr((string) ($ag['name'] ?? ('node ' . $id))) . ', '
                . '"cls": ' . $classNames[$id] . ', '
                . '"provider": ' . PythonEmitHelpers::pyStr((string) ($ag['provider'] ?? 'claude')) . ', '
                . '"model": ' . PythonEmitHelpers::pyStr((string) ($ag['model'] ?? '')) . ', '
                . '"max_tokens": ' . $maxT . ', '
                . '"temperature": ' . $temp . ', '
                . '"thinking": ' . $think . ', '
                . '"skills": ' . PythonEmitHelpers::jsonToPython($ag['skills'] ?? [])
                . (isset($schemaNodes[$id]) ? ', "output_schema": ' . PythonEmitHelpers::pyStr((string) ($schemaNodes[$id]['spec']['name'] ?? 'output')) : '')
                . (!empty($schemaNodes[$id]['final']) ? ', "final_step": ' . $schemaNodes[$id]['final'] : '')
                . '}';
            $entries[] = '    ' . PythonEmitHelpers::pyStr($id) . ': ' . $literal . ',';
            $byId[$id][] = $literal;
        }
        if (!empty($analyzed['literalsOut'])) {
            return $byId;
        }
        if (!empty($analyzed['split'])) {
            // Agents in separate files: each agents/<name>.py holds its class and entry; workflow.py fills AGENTS.
            return "AGENTS = {}   # node id -> class and settings, filled by workflow.py from agents/";
        }
        $out[] = "AGENTS = {\n" . implode("\n", $entries) . "\n}";

        return implode("\n\n\n", $out);
    }

    // -------------------------------------------------------------------------
    // Node runner
    // -------------------------------------------------------------------------

    private static function runnerBlock(bool $hasSkills): string
    {
        $skillLoop = $hasSkills ? <<<'PY'
            for _skill in ad.get("skills", []):
                _sd = _skill.get("dir") or "inline"
                Progress.note(f"{name}: running skill {_sd!r}…")
                _ts0 = time.monotonic()
                text = await run_skill(_skill, text, request, ad)
                Progress.note(f"{name}: skill {_sd!r} done — {len(text)} chars "
                              f"in {time.monotonic() - _ts0:.1f}s")
        PY : '';

        return <<<PY
        async def run_agent(node_id, parent_texts, request):
            """Run ONE agent node: framed input -> NOOA class -> mandatory skills.

            parent_texts is a list of (source_name, text) tuples in canvas order.
            The framing mirrors the other compile targets: the ORIGINAL user
            request plus each parent's labelled output, so every agent sees the
            prompt no matter how deep it sits in the graph. Date grounding keeps
            research nodes anchored to 'now' instead of their training era.
            """
            ad = AGENTS[node_id]
            name = str(ad["name"])
            parts = ["Current date: " + time.strftime("%Y-%m-%d") + ". Treat this as "
                     "'now'; prefer your tools for current data over memory.", "",
                     'Original user request: "' + str(request) + '"', "",
                     "Upstream inputs from this workflow (source material for your task):",
                     "", "---"]
            labeled = [(src, txt) for src, txt in parent_texts if txt and src != "Start"]
            if not labeled:
                parts.append("(no upstream inputs -- respond to the original request directly)")
            else:
                for src, txt in labeled:
                    parts += ["", "### Input from " + str(src), "", str(txt), "", "---"]
            Progress.node_start(name, f"agent {ad['provider']}/{ad['model'] or 'default'} — generating…")
            text = str(await ad["cls"]().respond("\\n".join(parts)) or "")
        {$skillLoop}
            Progress.node_done(name, len(text))
            return text
        PY;
    }

    // -------------------------------------------------------------------------
    // Globals
    // -------------------------------------------------------------------------

    /**
     * DISPATCHER node runtime: the node picks exactly ONE menu child and only that child runs, as the server's
     * DispatchRouting has it (the routing words and the route_to tool are its text).
     *
     * NOOA's Agent loop (respond() under CodeAct) has no tool-choice hook, so the choice is one direct call of the
     * node's LLM client (make_llm), with route_to as its only tool and tool_choice forcing it (Grok and DeepSeek:
     * "required"). The reply's text is never read: no route, or a model that fails, fails the run.
     */
    private static function dispatcherBlock(): string
    {
        return <<<'PY'
        import contextvars
        from typing import Annotated

        from pydantic import WithJsonSchema, create_model
        from nooa.unifiedllm.unifiedllm import Tool

        # The routed-request words ending the instructions of the node a dispatcher chose ("" for any other node).
        ROUTED_WORDS = contextvars.ContextVar("routed_words", default="")


        class DispatcherFailed(RuntimeError):
            """A dispatcher that chose no branch, or whose model or decision model failed: the run fails with its message."""


        def _routed_words(sender: str, name: str, notes: str) -> str:
            """What the chosen child's instructions end with (the server's routedPrompt)."""
            return ("## Routed request\n"
                    f'The dispatcher "{sender}" reviewed this request and routed it to you, "{name}", '
                    f'because it falls under your responsibility. Handle it yourself as "{name}". '
                    "Do not redirect the requester to another department or agent, and do not ask who should handle it."
                    + (f"\nNotes from the dispatcher: {notes}" if notes else ""))


        def _routing_prompt(names: list) -> str:
            """The routing rules a dispatcher's instructions end with (the server's DispatchRouting::promptBlock)."""
            return ("## Routing\n"
                    "You are a dispatcher. Your only job is to decide which ONE of these agents should handle the request:\n"
                    + "\n".join(f"  - {n}" for n in names) + "\n"
                    "Read the request, then call the route_to function with target set to that agent's exact name "
                    "(optionally add notes). You MUST call route_to — answering in prose does not route the request. "
                    "Never call it more than once.")


        def _route_tool(names: list) -> Tool:
            """A dispatcher's only tool, over its menu's names (the server's DispatchRouting::toolDefinition). Nothing
            calls it: the call itself is the choice."""
            target = {"type": "string", "enum": names,
                      "description": "Name of the agent to route to. MUST be one of the listed values."}
            notes = {"type": "string",
                     "description": "Optional short note for the target agent (what you understood, what to focus on)."}
            return Tool(
                name="route_to",
                description=("REQUIRED tool to hand the request to exactly one downstream agent. "
                             "Pick the agent whose role matches the request. Available targets: " + ", ".join(names)
                             + ". The chosen agent receives the original request, plus your notes."),
                callable=None,
                parameters_model=create_model("route_to", target=(Annotated[str, WithJsonSchema(target)], ...),
                                              notes=(Annotated[str, WithJsonSchema(notes)], "")))


        def _dispatch_task(parents: list, request: str) -> str:
            """A dispatcher's input, as the interpreter words it: "Do your job on the following input:" and its parents'
            outputs under "## <name>", or the request alone when only Start led here. `parents`: (name, text) of those
            that ran, Start aside; a workflow step's entry has no name."""
            parts = [(name, text) for name, text in parents if text.strip()]
            if not any(name for name, _ in parts):
                return "\n\n".join(text for _, text in parts) or str(request)
            return "Do your job on the following input:\n\n" + "\n\n".join(
                f"## {name}\n{text}" if name else text for name, text in parts)


        async def _route_turn(ad: dict, instructions: str, task: str, menu: list) -> tuple:
            """One model turn forced to call route_to: (child id, its notes), or (None, "") when no call names a menu
            target."""
            names = [n for _, n in menu]
            match (ad["provider"] or "").lower():
                case "grok" | "deepseek":   # they ignore a named function
                    choice = "required"
                case _:
                    choice = {"type": "function", "function": {"name": "route_to"}}
            llm = make_llm(ad["provider"], ad["model"], ad["max_tokens"], ad["temperature"], ad.get("thinking"))
            system = (f"Current date: {time.strftime('%Y-%m-%d')}. Treat this as 'now'.\n\n"
                      + instructions.rstrip() + "\n\n" + _routing_prompt(names))
            # route_to is the only tool: this turn decides a route, it does not do the work.
            reply = await llm.acall([{"role": "system", "content": system}, {"role": "user", "content": task}],
                                    tools=[_route_tool(names)], tool_choice=choice)
            for call in reply.tool_calls:
                if call.name != "route_to":
                    continue
                try:
                    args = json.loads(call.arguments or "{}")
                except ValueError:
                    continue
                if not isinstance(args, dict):
                    continue
                want = str(args.get("target", "")).strip().lower()
                chosen = next((c for c, n in menu if n.strip().lower() == want), None)
                if chosen is not None:
                    return chosen, str(args.get("notes") or "").strip()
            return None, ""


        async def run_dispatcher(node_id, task, menu):
            """A dispatcher's LLM choice from `menu` ([(child_id, display_name), ...]): (child id, notes). No call naming
            a menu target, or a model that fails, raises DispatcherFailed."""
            ad = AGENTS[node_id]
            name = str(ad["name"])
            names = [n for _, n in menu]
            Progress.node_start(name, "dispatcher — choosing one of: " + " | ".join(names))
            instructions = ad["cls"]()._node_prompt.rstrip() + ROUTED_WORDS.get()   # a chosen dispatcher knows who sent it
            try:
                chosen, notes = await _route_turn(ad, instructions, task, menu)
            except Exception as e:   # no key, a timeout: the run fails with this error
                raise DispatcherFailed(f"Error: {str(e) or type(e).__name__}") from None
            if chosen is None:
                raise DispatcherFailed(f'Error: dispatcher "{name}" did not route the request. '
                                       f"Expected a route_to call with target in [{', '.join(names)}].")
            return chosen, notes
        PY;
    }

    private static function globalsBlock(array $analyzed): string
    {
        $sp      = PythonEmitHelpers::pyStr((string) $analyzed['startPrompt']);
        $wfName  = PythonEmitHelpers::pyStr((string) $analyzed['workflow']['name']);
        $wfId    = (int) $analyzed['workflow']['id'];
        $enabled = !empty($analyzed['outputStorageEnabled']) ? 'True' : 'False';
        $folder  = !empty($analyzed['outputFolder'])
                    ? PythonEmitHelpers::pyStr((string) $analyzed['outputFolder']) : 'None';
        return "DEFAULT_PROMPT = {$sp}\n"
             . "WORKFLOW_NAME = {$wfName}\n"
             . "WORKFLOW_ID = {$wfId}\n"
             . "OUTPUT_STORAGE_ENABLED = {$enabled}\n"
             . "OUTPUT_FOLDER = {$folder}\n"
             . 'START_DOCUMENTS = ' . PythonEmitHelpers::jsonToPython($analyzed['startDocuments'] ?? []) . "\n"
             // The Start's mode (prompt | cron | watch), its schedule and its event trigger: the package's listener reads them.
             . "START_MODE = " . PythonEmitHelpers::pyStr((string) ($analyzed['startMode'] ?? 'prompt')) . "\n"
             . "DEFAULT_CRON = " . (($analyzed['defaultCron'] ?? null) === null ? 'None' : PythonEmitHelpers::pyStr((string) $analyzed['defaultCron'])) . "\n"
             . "DEFAULT_WATCH = " . (($analyzed['defaultWatch'] ?? null) === null ? 'None'
                 : PythonEmitHelpers::jsonToPython(['server' => $analyzed['defaultWatch']['server'], 'tool' => $analyzed['defaultWatch']['tool'],
                     'args' => (object) $analyzed['defaultWatch']['args']]));
    }

    // -------------------------------------------------------------------------
    // Driver
    // -------------------------------------------------------------------------

    private static function mainBlock(array $analyzed, bool $hasDocs): string
    {
        $startId = (string) ($analyzed['startNodeId'] ?? '');
        $agents = (array) $analyzed['agents'];
        $playbooks = (array) ($analyzed['playbooks'] ?? []);
        $code = (array) ($analyzed['code'] ?? []);
        $menus = WorkflowGraphAnalyzer::dispatchMenus($analyzed)['menus'];
        $outId = '';
        foreach ($analyzed['byId'] as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') { $outId = (string) $id; break; }
        }
        $steps = NOOAWorkflowSteps::steps($analyzed);
        $kind = function (string $id) use ($agents, $playbooks, $code, $menus, $steps): ?string {
            return match (true) {
                isset($steps[$id]) => $steps[$id]['role'],
                isset($code[$id]) => 'code',
                isset($playbooks[$id]) => 'playbook',
                isset($menus[$id]) && isset($agents[$id]) => 'dispatcher',
                isset($agents[$id]) => 'agent',
                default => null,
            };
        };
        // A node's parents that exist at run time (Start or a runnable node); with none it reads Start.
        $eff = function (string $id) use ($analyzed, $kind, $startId): array {
            $keep = [];
            foreach ((array) ($analyzed['parents'][$id] ?? []) as $p) {
                $p = (string) $p;
                if ($p === $startId || $kind($p) !== null) {
                    $keep[] = $p;
                }
            }
            return $keep ?: ($startId !== '' ? [$startId] : []);
        };
        $nodes = [];
        $layers = [];
        foreach (array_values($analyzed['layers']) as $layer) {
            $ids = [];
            foreach ((array) $layer as $nid) {
                $nid = (string) $nid;
                $k = $kind($nid);
                if ($k === null) {
                    continue;
                }
                $name = (string) ($steps[$nid]['name'] ?? $code[$nid]['display'] ?? $playbooks[$nid]['display']
                    ?? $agents[$nid]['name'] ?? $nid);
                $nodes[$nid] = ['kind' => $k, 'name' => $name, 'parents' => $eff($nid)]
                    + NOOAWorkflowSteps::graphFields($analyzed, $nid, $name);
                if ($k === 'dispatcher') {
                    $nodes[$nid]['menu'] = array_map(fn($t) => [(string) $t['id'], (string) $t['name']], $menus[$nid]);
                }
                if ($k === 'playbook' && self::hasExits($analyzed, $nid)) {
                    $nodes[$nid]['exits'] = true;
                }
                $ids[] = $nid;
            }
            if ($ids) {
                $layers[] = $ids;
            }
        }
        $outputs = self::severalOutputs($analyzed, fn(string $p): bool => $p === $startId || $kind($p) !== null);
        $graph = ['start' => $startId]
            + ($outputs !== [] ? ['outputs' => $outputs]
                : ['output' => $outId, 'output_parents' => $outId !== '' ? $eff($outId) : []])
            + ['sinks' => $outId === '' && $layers ? end($layers) : [], 'layers' => $layers, 'nodes' => (object) $nodes]
            + ($steps !== [] ? ['exits' => NOOAWorkflowSteps::exits($analyzed)] : []);

        $body   = [];
        if ($hasDocs) {
            // ADK-parity: attached start documents are converted to markdown and
            // prefixed to the prompt.
            $body[] = '    if START_DOCUMENTS:';
            $body[] = '        doc_parts = []';
            $body[] = '        for doc in START_DOCUMENTS:';
            $body[] = '            doc_name = doc.get("name", "Document")';
            $body[] = '            path = doc.get("path", "")';
            $body[] = '            if not path:';
            $body[] = '                doc_parts.append(f"### {doc_name}\n\n_(no path on attachment record)_")';
            $body[] = '                continue';
            $body[] = '            try:';
            $body[] = '                md = _convert_doc_to_markdown(path)';
            $body[] = '                doc_parts.append(f"### {doc_name}\n\n{md}")';
            $body[] = '            except Exception as e:';
            $body[] = '                doc_parts.append(f"### {doc_name}\n\n_(conversion failed: {e})_")';
            $body[] = '        if doc_parts:';
            $body[] = '            prompt = ("## Attached Documents\n\n"';
            $body[] = '                      + "\n\n---\n\n".join(doc_parts)';
            $body[] = '                      + "\n\n---\n\n" + prompt)';
        }
        $body[] = '    return await _run_graph(prompt)';

        return 'GRAPH = ' . PythonEmitHelpers::jsonToPython($graph) . "\n\n\n" . self::driverBlock($code !== [], $menus !== [], $outputs !== [], $steps !== [],
            NOOAWorkflowSteps::fillsAnyPrompt($analyzed)) . "\n\n\n"
            . "async def run_workflow(prompt: str, session: str | None = None) -> str:\n" . implode("\n", $body);
    }

    /** _run_graph(): walk GRAPH's layers, running the reached nodes of each together; the Output's merge is the answer. */
    private static function driverBlock(bool $hasCode, bool $hasDispatch, bool $severalOutputs, bool $hasSteps,
        bool $fillsPrompts): string
    {
        $py = <<<'PY'
async def _route_dispatcher(nid: str, task: str, menu: list):
    """(chosen child id | None, this node's text, its notes, not_classified): its decision model (Jev...) when its
    routing names one -- no LLM turn; unclear / low confidence -> the unclear branch when set, else Not classified
    (no child, the reason as the text) -- else the model's forced route_to call (run_dispatcher). No choice for any
    other reason raises DispatcherFailed."""
    dec = DECISIONS.get(nid, {})
    key = _decision_mode(dec)
    name = GRAPH["nodes"][nid]["name"]
    if key == "llm":
        chosen, notes = await run_dispatcher(nid, task, [tuple(m) for m in menu])
        text = task + (f"\n\n## Dispatcher notes\n{notes}" if notes else "")
        Progress.node_done(name, len(text))
        Progress.note(f"{name}: routed to {dict(menu)[chosen]!r}" + (f" — notes: {notes[:120]!r}" if notes else ""))
        return chosen, text, notes, False
    targets = [{"id": c, "name": n, "description": ""} for c, n in menu]
    router = _decision_router(dec, key)
    Progress.node_start(name, f"dispatcher — {key} chooses one of: " + " | ".join(n for _, n in menu))
    if router is None:
        res = DecisionResult("unavailable", reason=f"'{key}' is not an available decision provider")
    else:
        try:
            res = await asyncio.wait_for(asyncio.to_thread(router.route, task, targets, dec.get("decision_question", ""),
                                                           dec.get("min_confidence", 0.6)), router.TIMEOUT_S + 1)
        except Exception as e:   # a timeout included: an 'error' outcome (did not route)
            res = DecisionResult("error", reason=f"{type(e).__name__}: no answer within {router.TIMEOUT_S + 1}s"
                                 if isinstance(e, asyncio.TimeoutError) else str(e))
    conf = f"{res.confidence:.2f}" if res.confidence is not None else "?"
    not_classified = res.outcome in ("unclear", "low_confidence")
    chosen = None
    if res.outcome == "routed":
        chosen = str(res.target["id"])
        Progress.note(f"{name}: {key} routed to {res.target['name']!r} (confidence {conf}, {res.ms}ms, no LLM turn)")
    elif not_classified and dec.get("unclear_branch"):
        chosen = next((c for c, n in menu if n == dec["unclear_branch"]), None)
        if chosen is not None:
            Progress.note(f"{name}: {key} did not classify ({res.outcome}: {res.reason}{'' if res.outcome == 'low_confidence' else f', confidence {conf}'})"
                          f" -- sent to the unclear branch {dec['unclear_branch']!r}")
    if chosen is None:
        msg = (f'{"Not classified" if not_classified else "Error"}: dispatcher "{name}" did not route the request '
               f"({key}: {res.outcome}: {res.reason}).")
        if not not_classified:
            raise DispatcherFailed(msg)
        Progress.note(msg)
        return None, msg, "", True
    Progress.node_done(name, len(task))
    return chosen, task, "", False
#--END-DISPATCH--


async def _run_graph(prompt: str) -> str:
    """The canvas, layer by layer. A node runs when the run reached it: a parent ran and, for a routing parent
    (a dispatcher, a code node with several exits), the parent's choice leads here. The nodes of a layer
    that were reached run together. Returns the Output's merge ('' when nothing reached it)."""
    _run_reset()
    if START_NODE:
        _rec_node_start(START_NODE[0], START_NODE[1], "start", input=prompt)
        _rec_node_complete(START_NODE[0], START_NODE[1], "start", output=prompt)
    nodes = GRAPH["nodes"]
    out = {GRAPH["start"]: ("Start", prompt)}   # node id -> (name, text): the nodes that ran
    routes = {}   # routing node id -> the child ids its choice lets run
    tasks = {}    # dispatcher id -> its own input: what a code branch below it receives
    #--NOTES--
    route_notes = {}   # dispatcher id -> the notes of its route
    #--END-NOTES--

    def reached(nid: str) -> bool:
        return any(p in out and (p not in routes or nid in routes[p]) for p in nodes[nid]["parents"])

    async def run_node(nid: str) -> str:
        node = nodes[nid]
        name = node["name"]
        parent_texts = [out[p] for p in node["parents"] if p in out]
        #--ROUTED--
        ROUTED_WORDS.set(next(("\n\n" + _routed_words(nodes[p]["name"], name, route_notes.get(p, "")) for p in node["parents"]
                               if p in out and nodes.get(p, {}).get("kind") == "dispatcher" and nid in routes.get(p, ())), ""))
        #--END-ROUTED--
        match node["kind"]:
            case "agent":
                _rec_start(nid)
                text = await run_agent(nid, parent_texts, prompt)
                _rec_done(nid, text)
            case "playbook":
                _rec_start(nid)
                Progress.node_start(name, "playbook — interpreting…")
                text = await run_playbook_node(PLAYBOOKS[nid], _pb_request_text(parent_texts, prompt))
                Progress.node_done(name, len(text))
                if text.endswith("[playbook run: resolved]"):
                    _rec_done(nid, text)
                elif node.get("exits"):   # it took "failed", which nothing here is wired to: the branch ends
                    routes[nid] = set()
                    _rec_done(nid, text, exit="failed")
                else:   # without exits, a failed playbook fails the run
                    status = text.rsplit("[playbook run: ", 1)[-1].rstrip("]")
                    raise RuntimeError(f"playbook node failed: status:{status}")
            #--DISPATCH--
            case "dispatcher":
                tasks[nid] = "\n\n".join(t for src, t in parent_texts if t and src != "Start") or prompt
                given = [("" if nodes.get(p, {}).get("kind") == "entry" else out[p][0], out[p][1]) for p in node["parents"]
                         if p != GRAPH["start"] and p in out and (p not in routes or nid in routes[p])]
                _rec_node_start(nid, name, "agent")
                try:
                    chosen, text, notes, _ = await _route_dispatcher(nid, _dispatch_task(given, prompt), node["menu"])
                except DispatcherFailed as e:
                    _rec_node_complete(nid, name, "agent", success=False, output=str(e), error=str(e))
                    raise
                routes[nid] = {chosen} if chosen else set()
                if chosen:
                    route_notes[nid] = notes
                    _rec_node_complete(nid, name, "agent", output=text, route={"id": chosen, "name": dict(node["menu"])[chosen]})
                else:   # Not classified: the run succeeds, with it as the answer
                    _RUN["unrouted"] = text
                    _rec_node_complete(nid, name, "agent", output=text)
            #--END-DISPATCH-CASE--
            #--CODE--
            case "code":
                cfg = CODE_NODES[nid]
                # Its parents one by one (the harness decodes them); a dispatcher parent hands on its own input.
                parents = [{"name": out[p][0], "text": tasks.get(p, out[p][1]), "start": p == GRAPH["start"]}
                           for p in node["parents"] if p in out]
                value = CODE_HARNESS.decode_input(parents, prompt)
                source = cfg.get("source", "")
                if cfg.get("source_file"):   # read at each run, so an edit of code/<file> takes effect on the next one
                    with open(os.path.join(PACKAGE_DIR, cfg["source_file"]), encoding="utf-8") as fh:
                        source = fh.read()
                _rec_start(nid)
                Progress.node_start(name, f"code -- exits={cfg['exits']}, mcp_servers={cfg['mcp_servers']}")
                res = await asyncio.to_thread(CODE_HARNESS.execute, source, value, cfg["exits"], cfg["mcp_servers"],
                                              _code_transport, cfg["timeout_s"], node_name=name,
                                              args=cfg.get("args"), arg_decls=cfg.get("arg_decls"),
                                              meta=CODE_HARNESS.received_meta(parents))
                for call in res["tool_calls"]:
                    Progress.note(f"[tool] {call['server']}.{call['tool']} ok={call['ok']} ({call['ms']} ms)")
                if res["stdout"]:
                    Progress.note(f"{name} stdout: {res['stdout'][:2000]}")
                if not res["ok"]:
                    raise RuntimeError(f"code node {name!r} failed: {res['error']}")
                Progress.note(f"{name}: exit {res['route']!r}")
                if len(cfg["exits"]) > 1:
                    routes[nid] = set(cfg["exit_targets"].get(res["route"], []))
                text = res["output_text"]
                Progress.node_done(name, len(text))
                _rec_done(nid, text, exit=res["route"])
            #--END-CODE--
            case kind:
                raise ValueError(f"unknown node kind: {kind!r}")
        return text

    try:
        for layer in GRAPH["layers"]:
            ready = [nid for nid in layer if reached(nid)]
            for nid in layer:
                if nid not in ready:
                    Progress.skipped(nid, nodes[nid]["name"], any(p in out for p in nodes[nid]["parents"]))
            texts = await asyncio.gather(*(run_node(nid) for nid in ready))
            for nid, text in zip(ready, texts):
                out[nid] = (nodes[nid]["name"], text)
    except Exception as e:
        for _nid, (_name, _type) in list(_RUN["open"].items()):   # a node that failed mid-run ends as failed
            _rec_node_complete(_nid, _name, _type, success=False, error=f"{type(e).__name__}: {e}")
        raise
    #--ONE-OUTPUT--
    if GRAPH["output"]:
        merge = [p for p in GRAPH["output_parents"] if p in out and (p not in routes or GRAPH["output"] in routes[p])]
    else:
        merge = [p for p in GRAPH["sinks"] if p in out]
    parts = [out[p][1] for p in merge if out[p][1]]
    merged = parts[0] if len(parts) == 1 else "\n\n---\n\n".join(parts)
    if GRAPH["output"] and merge:   # a branch reached the Output: it ran
        _rec_start(GRAPH["output"])
        _rec_done(GRAPH["output"], merged)
    return merged or _RUN["unrouted"]   # nothing reached the Output: why the dispatcher did not route
    #--END-ONE-OUTPUT--
    #--SEVERAL-OUTPUTS--
    # Several Output nodes (GRAPH["outputs"], by id): the run's answer is the first one that ran and gave a
    # non-empty answer; with none, why a dispatcher did not route; else empty.
    answers = []
    for oid, parents in GRAPH["outputs"]:
        merge = [p for p in parents if p in out and (p not in routes or oid in routes[p])]
        if merge:   # a branch reached this Output: it ran
            parts = [out[p][1] for p in merge if out[p][1]]
            answers.append(parts[0] if len(parts) == 1 else "\n\n---\n\n".join(parts))
            _rec_start(oid)
            _rec_done(oid, answers[-1])
    return next((a for a in answers if a), "") or _RUN["unrouted"]
    #--END-SEVERAL-OUTPUTS--
PY;
        if ($hasSteps) {
            $py = NOOAWorkflowSteps::driver($py, $fillsPrompts);
        }
        // A workflow without dispatchers or code nodes gets no branch for them (and so no reference to
        // run_dispatcher, DECISIONS, CODE_HARNESS or CODE_NODES, which it does not define).
        $cut = function (string $py, string $from, string $to, bool $keep): string {
            $a = strpos($py, $from);
            $b = strpos($py, $to, $a);
            return $keep ? substr($py, 0, $a) . substr($py, $a + strlen($from) + 1, $b - $a - strlen($from) - 1) . substr($py, $b + strlen($to) + 1)
                : substr($py, 0, $a) . substr($py, $b + strlen($to) + 1);
        };
        $head = strpos($py, '#--END-DISPATCH--');
        $route = substr($py, 0, $head);
        $py = substr($py, $head + strlen("#--END-DISPATCH--\n\n\n"));
        $py = $cut($py, '    #--NOTES--', '    #--END-NOTES--', $hasDispatch);
        $py = $cut($py, '        #--ROUTED--', '        #--END-ROUTED--', $hasDispatch);
        $py = $cut($py, '            #--DISPATCH--', '            #--END-DISPATCH-CASE--', $hasDispatch);
        $py = $cut($py, '            #--CODE--', '            #--END-CODE--', $hasCode);
        $py = $cut($py, '    #--ONE-OUTPUT--', '    #--END-ONE-OUTPUT--', !$severalOutputs);
        $py = $cut($py, '    #--SEVERAL-OUTPUTS--', '    #--END-SEVERAL-OUTPUTS--', $severalOutputs);
        return ($hasDispatch ? $route . "\n\n" : '') . $py;
    }

    // -------------------------------------------------------------------------
    // Entry
    // -------------------------------------------------------------------------

    private static function entryBlock(): string
    {
        return <<<'PY'
        # ============================== CLI ENTRY =================================
        # Run the workflow from the command line. The prompt is taken from the CLI
        # arguments (space-joined) or falls back to DEFAULT_PROMPT baked from the
        # editor's Start node. Prints the final deliverable and -- when the editor
        # enabled output storage -- saves it as .html/.md in the output folder.
        if __name__ == "__main__":
            _prompt = " ".join(sys.argv[1:]) if len(sys.argv) > 1 else DEFAULT_PROMPT
            Progress.begin(_prompt)
            try:
                _text = asyncio.run(run_workflow(_prompt))
            except Exception as _err:
                print("\n=== WORKFLOW STOPPED ===\n" + str(_err), file=sys.stderr)
                sys.exit(1)
            print("\n=== FINAL OUTPUT ===\n" + _text)
            _saved_path = None
            if OUTPUT_STORAGE_ENABLED:
                _root = os.environ.get("SYNERGYAI_OUTPUT_ROOT") or os.path.expanduser("~/Documents/synergyAI/outputs")
                _dir = OUTPUT_FOLDER or os.path.join(_root, "workflow")
                os.makedirs(_dir, exist_ok=True)
                # If the deliverable is a full HTML document -- possibly wrapped in
                # narration or a ```html fence -- extract just <!doctype html>..</html>
                # and save it as .html; otherwise keep it as .md.
                import re as _re
                _mm = _re.search(r"(?is)<!doctype html.*?</html\s*>", _text) or _re.search(r"(?is)<html[\s>].*?</html\s*>", _text)
                if _mm:
                    _text = _mm.group(0)
                    _ext = "html"
                else:
                    _ext = "md"
                _slug = "".join(c if c.isalnum() else "-" for c in WORKFLOW_NAME.lower()).strip("-")[:40]
                _ts = time.strftime("%Y%m%d-%H%M%S")
                _saved_path = os.path.join(_dir, f"{WORKFLOW_ID}-{_slug}_{_ts}.{_ext}")
                with open(_saved_path, "w", encoding="utf-8") as _fh:
                    _fh.write(_text)
            Progress.summary(len(_text), _saved_path)
        PY;
    }
}
