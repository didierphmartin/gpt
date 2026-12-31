<?php

declare(strict_types=1);

namespace AgentTeam\Services;

use RuntimeException;
use PDO;

/**
 * ADKGenerator
 *
 * Generates a standalone Python Google ADK script from a saved workflow.
 * The generated file is fully independent of the PHP backend — it runs
 * directly against the Google ADK runtime using LiteLLM for multi-provider
 * model support.
 *
 * emitAdk() is a pure static method (no DB/I/O) so it can be unit-tested
 * without a database. generate() does the DB lookup via WorkflowGraphAnalyzer
 * and then delegates to emitAdk().
 */
class ADKGenerator
{
    use CompiledServerSettings;   // the README's "MCP server settings"
    use CompiledLlmAccess;        // keys or GitHub Copilot (CopilotCompile)

    public function __construct(
        private PDO $db,
        private WorkflowRepository $workflowRepo,
        private WorkflowGraphRepository $graphRepo,
        private AgentRepository $agentRepo,
        private string|\Closure|null $skillsRoot = null,        // the package copies the used skills from here
        private ?StartDocumentStore $startDocuments = null      // the package copies the Start's documents from here
    ) {}

    /**
     * Generate a Google ADK Python script for the given workflow.
     *
     * @return array{filename: string, code: string}
     */
    public function generate(int $workflowId, ?string $userId = null): array
    {
        $analyzed = $this->analyzeWorkflow($workflowId, $userId);
        $filename = self::filename($analyzed);
        return CompiledArchitectureDoc::attach([
            'filename' => $filename,
            'code'     => self::emitAdk($analyzed),
            'package_files' => ADKWorkflowNodes::withReadmeNote(CompiledPackage::singleFiles($analyzed, ADKPackage::TARGET, $filename), $analyzed),
        ], $analyzed, 'adk', 'single');
    }

    /** The single file's name: <workflow>_adk.py. */
    private static function filename(array $analyzed): string
    {
        return strtolower((string) preg_replace('/[^a-z0-9_]+/i', '_', (string) $analyzed['workflow']['name'])) . '_adk.py';
    }

    /** Everything emitAdk() needs, read from the database at compile time (the program itself never reads it). */
    private function analyzeWorkflow(int $workflowId, ?string $userId, string $loopTarget = 'Google ADK'): array
    {
        // A swarm is a different architecture, not a packaging choice: one active
        // agent at a time with control moving by hand-off, against this target's
        // topological walk. Compiling it here would silently emit Start's fan-out
        // as concurrent execution -- the DAG reading of a canvas that means
        // something else. ADK can express a swarm and is planned (spec §9); it is not built yet.
        $wfForArch = $this->workflowRepo->findById($workflowId);
        if ($wfForArch && $wfForArch->getOrchestration() === 'swarm') {
            throw new RuntimeException(
                'This workflow is set to swarm orchestration, which ADK cannot compile. '
                . 'Compile it with LangGraph, or switch the workflow to "workflow" orchestration.'
            );
        }
        WorkflowGraphAnalyzer::refuseWorkflowNodes($this->graphRepo->getGraph($workflowId), $loopTarget, true);   // compiled: ADKWorkflowNodes
        $analyzer = new WorkflowGraphAnalyzer($this->db, $this->workflowRepo, $this->graphRepo, $this->agentRepo);
        $analyzed = $analyzer->analyze($workflowId, $userId);
        WorkflowGraphAnalyzer::refuseLoops($analyzed, $loopTarget);
        // The workflow's "MLflow tracing" setting (MlflowTracing in the emitted header).
        $analyzed['mlflowTracing'] = $wfForArch !== null && $wfForArch->isMlflowTracing();
        // The README's first section and its MCP server settings (PackageDocs::head's $about).
        $analyzed['workflow']['description'] = $wfForArch !== null ? $wfForArch->getDescription() : '';
        $analyzed['serverSettings'] = $this->serverSettings;

        // Platform default model per provider (system_llm_settings) — an empty
        // node/agent model means "use the platform default" and must be resolved
        // at generation time (mirrors MAFGenerator; _make_model raises otherwise).
        $defaults = [];
        try {
            $rows = $this->db->query("SELECT provider_key, model FROM system_llm_settings WHERE enabled = 1");
            foreach ($rows as $row) {
                if (!empty($row['model'])) {
                    $defaults[strtolower((string) $row['provider_key'])] = (string) $row['model'];
                }
            }
        } catch (\Throwable $e) {
            error_log('[ADKGenerator] could not load provider default models: ' . $e->getMessage());
        }
        $analyzed['providerDefaultModels'] = $defaults;

        $name = preg_replace('/[^a-z0-9_]+/i', '_', $analyzed['workflow']['name']);
        // Playbook nodes: resolved once here (their #Action bindings need the MCP
        // catalog) and carried on $analyzed for the static emitters below.
        // PlaybookEmit is shared, so a playbook binds identically on every target.
        $analyzed['playbooks'] = [];
        foreach ((array) ($analyzed['byId'] ?? []) as $pid => $pnode) {
            if (WorkflowGraphAnalyzer::typeOf($pnode) !== 'playbook') {
                continue;
            }
            PlaybookEmit::refuseLangGraphOnly($pnode, $this->graphRepo->getGraph($workflowId)['edges'] ?? []);
            $analyzed['playbooks'][(string) $pid] =
                PlaybookEmit::nodeData($pnode, $analyzer->availableToolsById($userId), $defaults, $userId);
            $exits = $pnode['config']['exits'] ?? null;
            if (is_array($exits) && $exits !== []) {   // done / failed: its children are gated on the exit taken
                $analyzed['playbookExits'][(string) $pid] = CodeNodeEmit::exitTargets((string) $pid,
                    array_values(array_map('strval', $exits)), $this->graphRepo->getGraph($workflowId)['edges'] ?? []);
            }
        }

        $analyzed = CompiledRuntimeEmit::analyzeRuntime($analyzed, $analyzer, $this->db, $this->agentRepo,
            $this->graphRepo->getGraph($workflowId), $workflowId, $userId);
        // A dispatcher whose only branches are Workflow nodes routes by its decision model too.
        foreach (array_keys(ADKWorkflowNodes::dispatchMenus($analyzed)) as $did) {
            $analyzed['decisions'][(string) $did] ??= DispatcherDecisionFacts::of($this->db, $this->agentRepo,
                (array) $analyzed['byId'][$did], (string) $analyzed['workflow']['name']);
        }
        return $this->withLlmAccessApplied($analyzed);
    }

    /**
     * The Start's documents, and those of the workflows used as steps, copied together (one name space) into the
     * package's start_documents/; $analyzed then points at the copies. Returns the files.
     */
    private function packDocuments(array &$analyzed): array
    {
        $all = array_values((array) ($analyzed['startDocuments'] ?? []));
        $counts = [];
        foreach (ADKWorkflowNodes::passthroughs($analyzed) as $id => $p) {
            if ($p['documents'] !== []) {
                $counts[$id] = count($p['documents']);
                array_push($all, ...$p['documents']);
            }
        }
        $docs = LangGraphPackage::startDocuments($all, $this->startDocuments);
        $at = count($all) - array_sum($counts);
        $analyzed['startDocuments'] = array_slice($docs['docs'], 0, $at);
        foreach ($counts as $id => $n) {
            $analyzed['byId'][$id]['config']['documents'] = array_slice($docs['docs'], $at, $n);
            $at += $n;
        }
        return $docs['files'];
    }

    /**
     * Pure emit entry-point.  Takes an AnalyzedGraph (from WorkflowGraphAnalyzer)
     * and returns the full Python source as a string.  No DB/I/O.
     *
     * Later tasks append blocks (MCP client, skill runner, tools, model factory,
     * agents, layering/root, __main__) into this method.
     */
    public static function emitAdk(array $analyzed): string
    {
        return implode("\n", array_column(self::parts($analyzed), 1)) . "\n";
    }

    /**
     * The script as [section, text] parts, in the single file's order: 'common' (the runtime), 'node:<id>'
     * (one node's agent), 'workflow' (assembly, run, CLI), 'single' (only in the single file: a banner over
     * nodes the package puts in agents/). emitAdk() joins them all; emitAdkPackage() groups them by file.
     */
    private static function parts(array $analyzed): array
    {
        // Force shortest round-tripping floats: the web SAPI's serialize_precision=100 makes
        // json_encode emit temperatures like 0.5999999999999999… which strict models reject
        // ("only 0.6 is allowed"). See MAFGenerator::emitMaf for the full note.
        ini_set('serialize_precision', '-1');
        $lines = [];
        $at = [];   // section of each $lines entry
        $add = function (string $section, string $text) use (&$lines, &$at): void {
            $lines[] = $text;
            $at[] = $section;
        };
        $steps = ADKWorkflowNodes::used($analyzed);   // workflows used as steps (ADKWorkflowNodes)
        $header = self::headerBlock($analyzed);
        $add('common', $steps ? ADKWorkflowNodes::headerBlock($header) : $header);

        $add('common', self::banner('MODEL FACTORY',
            'Maps a node provider+model to an ADK model. Gemini is native;',
            'every other provider routes through LiteLLM (OpenAI-compatible',
            'endpoints for Grok/Kimi/DeepSeek/GLM). The node form Thinking',
            'attribute governs reasoning mode; hard API constraints only',
            '(kimi sampling, deepseek-v4 thinking rules) are applied here.',
            'To support a new provider: add a branch in _make_model.'));
        $add('common', self::modelFactoryBlock(CopilotCompile::isCopilot($analyzed)));

        $add('common', self::banner('MCP SERVER REGISTRY',
            'Baked at generation time from the workflow editor config.',
            'Maps server URL -> metadata. If a server moves, update the URL here.'));
        $add('common', 'MCP_SERVERS = ' . PythonEmitHelpers::jsonToPython($analyzed['usedServers'], true));
        $add('common', self::banner('TOOL CATALOG',
            'Each entry maps a tool name to its MCP server URL and JSON Schema.',
            'Only tools actually used by agents in this workflow are included.',
            'To add a tool: add an entry here AND reference it in the agent',
            'definitions below (catalog["<tool>"]).'));
        $add('common', 'TOOL_CATALOG = ' . PythonEmitHelpers::jsonToPython($analyzed['usedCatalog'], true));
        $add('common', self::banner('MCP CLIENT',
            'HTTP JSON-RPC client used by every generated _tool_* function.'));
        $add('common', CompiledRuntimeEmit::mcpClientBlock($analyzed));
        $add('common', self::banner('DOCUMENT CONVERTER',
            'Turns a start-node attachment into markdown for the prompt.'));
        $add('common', PythonEmitHelpers::documentConverterBlock());
        $add('common', self::banner('TOOL WRAPPERS',
            'One typed FunctionTool per catalog entry; ADK introspects each',
            'function signature to build the tool schema the model sees.'));
        $add('common', self::adkToolBuilderBlock($analyzed));

        // Emit skill runner only when the workflow actually uses skills.
        // Gated on the analyzer's 'skills' list (set by WorkflowGraphAnalyzer::skillsFromConfig)
        // rather than the legacy skill_content/systemPrompt text check, so the helpers are
        // emitted iff at least one agent has a non-empty skills list.
        $needsSkills = false;
        foreach ($analyzed['agents'] as $agent) {
            if (!empty($agent['skills'])) { $needsSkills = true; break; }
        }
        if ($needsSkills) {
            $add('common', self::banner('SKILL RUNTIME',
                'Runs folder-backed skills (SKILL.md + scripts) as mandatory',
                'post-agent SequentialAgent steps: an LLM turn instructed by',
                'SKILL.md, then a capture agent that makes the node output the',
                'file the script PRODUCED (else the LLM text). Staged',
                'input_files are repaired if a model delivers them',
                'JSON-over-escaped. Scripts run as async subprocesses here.'));
            $add('common', PythonEmitHelpers::skillDepsBlock());
            if (!empty($analyzed['package'])) {
                $add('common', 'SKILLS_DIR = os.environ.get("SYNERGYAI_SKILLS_DIR") or os.path.join(PACKAGE_DIR, "skills")   # the package\'s own skills/');
            }
            $add('common', self::skillRunnerBlock());
        }

        // Emitted only when a node has an output schema (a dispatcher's never counts: its answer is its route),
        // so a workflow without one compiles exactly as before.
        $needsSchema = false;
        foreach ($analyzed['agents'] as $sid => $agent) {
            if (self::outputSchemaOf($analyzed, (string) $sid) !== null) { $needsSchema = true; break; }
        }
        if ($needsSchema) {
            $add('common', self::banner('OUTPUT SCHEMA',
                'A node with an output schema answers with JSON that follows it:',
                'ADK\'s LlmAgent(output_schema=...) asks the provider for that JSON',
                '(Gemini response schema, LiteLLM response_format for the others).',
                'A node with tools or skill steps ends with a tool-less structuring',
                'turn that carries the schema. The node output is the JSON text.'));
            $add('common', self::outputSchemaBlock($needsSkills));
        }

        // catalog must be defined after build_tools_from_catalog() (from adkToolBuilderBlock).
        $add('common', '# The tool objects agents reference by name as catalog["<tool>"].');
        $add('common', 'catalog = build_tools_from_catalog()');
        // START_DOCUMENTS baked from the analyzed workflow; always present (empty list when none).
        $add('common', 'START_DOCUMENTS = ' . PythonEmitHelpers::jsonToPython($analyzed['startDocuments']));
        $add('single', self::banner('AGENTS — ONE LlmAgent PER WORKFLOW NODE',
            'Each agent writes its result to session.state["node_<id>"]; a',
            'child reads a parent through the literal {node_<id>} placeholder',
            'in its instruction (ADK state templating). Provider/model/tools/',
            'sampling come verbatim from the editor forms (constraint clamps',
            'are documented as comments on the affected node). To change a',
            'node: edit the workflow in the editor and re-generate.'));
        if (self::menus($analyzed) !== []) {   // used by the dispatchers' agents below
            $add('common', self::routeToolBlock());
        }
        $entries = self::agentEntries($analyzed);
        $last = array_key_last($entries);
        foreach ($entries as $id => $text) {   // a blank line between nodes, as one joined block had
            $add("node:{$id}", $id === $last ? $text : $text . "\n");
        }

        $consolidators = self::outputConsolidatorsBlock($analyzed);
        if ($consolidators !== '') {
            $add('common', self::banner('OUTPUT (FAN-IN) NODES',
                'Non-LLM pass-throughs: forward parent result(s) VERBATIM so',
                'formatting such as HTML is never reworded by another model.'));
            $add('common', self::passThroughAgentBlock());
            $add('workflow', $consolidators);
        }
        if (!empty($analyzed['playbooks'])) {
            $add('common', self::banner('PLAYBOOK NODES',
                'A playbook node is an interpreter, not an agent: the model',
                're-decides each round from the running transcript, with the',
                'native verbs, the human gates, one tool per bound #Action and',
                'a stub per unbound one. The node output is that transcript.'));
            // ADK already emits its own mcpClientBlock() above, so the
            // interpreter's _call_mcp_tool is already defined -- do not re-emit it.
            $support = PlaybookEmit::supportBlock(false);
            $add('common', CopilotCompile::isCopilot($analyzed) ? self::withCopilotPlaybookArm($support) : $support);
            $add('common', PlaybookEmit::runtimeBlock());
            $add('common', PlaybookEmit::metadataBlock($analyzed['playbooks']));
            $add('common', $steps ? ADKWorkflowNodes::playbookAgentBlock(self::playbookAgentBlock()) : self::playbookAgentBlock());
            $entries = self::playbookInstancesEntries($analyzed);
            $last = array_key_last($entries);
            foreach ($entries as $id => $text) {   // a blank line between nodes, as one joined block had
                $add("node:{$id}", $id === $last ? $text : $text . "\n");
            }
        }
        if (!empty($analyzed['code'])) {
            $add('common', self::banner('CODE NODES',
                'A code node runs its own Python run(input, call_tool) through the',
                'harness the workflow editor runs (CODE_HARNESS): no model. Its',
                'output is state["node_<id>"], the exit it took state["route_<id>"].'));
            $add('common', CompiledRuntimeEmit::codeHarnessBlock(!empty($analyzed['package'])));
            $add('common', $steps ? ADKWorkflowNodes::codeAgentBlock(self::codeAgentBlock()) : self::codeAgentBlock());
            $entries = self::codeInstancesEntries($analyzed);
            $last = array_key_last($entries);
            foreach ($entries as $id => $text) {   // a blank line between nodes, as one joined block had
                $add("node:{$id}", $id === $last ? $text : $text . "\n");
            }
        }
        if ($steps) {
            $add('common', self::banner('WORKFLOWS USED AS STEPS',
                'A Workflow node is that workflow\'s own nodes between an entry and an',
                'exit step. Its nodes see the entry\'s input as their request, and a',
                'failure among them names the workflow.'));
            $add('common', ADKWorkflowNodes::runtimeBlock());
            $parents = [];
            $took = [];
            foreach (ADKWorkflowNodes::passthroughs($analyzed) as $id => $p) {
                $parents[$id] = self::codeParents($analyzed, (string) $id);
                $took[$id] = self::tookExits($analyzed, (string) $id);
            }
            $add('workflow', ADKWorkflowNodes::stepsBlock($analyzed, $parents, $took));
            $add('workflow', ADKWorkflowNodes::stepsTable($analyzed));
            $menus = self::menus($analyzed);
            $wrappers = [];
            foreach ((array) ($analyzed['order'] ?? []) as $id) {
                $id = (string) $id;
                if (ADKWorkflowNodes::isInside($analyzed, $id) && !isset($menus[$id])) {
                    $wrappers[] = ADKWorkflowNodes::wrapper($analyzed, $id, "node_{$id}", false);
                }
            }
            if ($wrappers !== []) {
                $add('workflow', implode("\n", $wrappers));
            }
        }
        $dispatchers = self::dispatcherInstancesBlock($analyzed);
        if ($dispatchers !== '') {
            $add('common', self::banner('DISPATCHER NODES',
                'A dispatcher\'s outgoing edges are a MENU, not a fan-out: the',
                'node names ONE child and only that child runs. Its menu is',
                'nested here, which is why those children are absent from the',
                'topological layers below.'));
            $protocols = [];
            foreach ((array) ($analyzed['decisions'] ?? []) as $d) {
                foreach ($d['decision'] as $c) {
                    $protocols[$c['protocol']] = true;
                }
            }
            $add('common', "from dataclasses import dataclass, field\nfrom functools import cached_property\n\n"
                . LangGraphRuntime::decisionAdaptersBlock(array_values(array_intersect(array_keys($protocols),
                    array_keys(LangGraphRuntime::ADAPTER_CLASSES)))));
            $add('common', $steps ? ADKWorkflowNodes::dispatcherAgentBlock(self::dispatcherAgentBlock()) : self::dispatcherAgentBlock());
            $add('workflow', $dispatchers);
        }
        if (self::needsGates($analyzed)) {
            $add('common', self::banner('ROUTING',
                'A node after a choice (a code node with several exits, a',
                'dispatcher) runs inside a _Gate: only when a parent ran and',
                'the exit it took leads here. Untaken branches are skipped.'));
            $add('common', self::gateAgentBlock());
        }
        $add('common', self::banner('RUN EVENTS',
            'Each node\'s start and completion (a code node\'s exit, a',
            'dispatcher\'s route) go to GRAPH_RECORDER when the package\'s',
            'listener set one: runs/ and GET /live, the editor\'s live canvas.'));
        $add('common', CompiledRuntimeEmit::recordingBlock(
            $steps ? ADKWorkflowNodes::forRecording($analyzed, self::menus($analyzed)) : $analyzed, true));
        $add('workflow', self::banner('ORCHESTRATION',
            'The workflow graph as TOPOLOGICAL LAYERS: independent nodes at',
            'the same depth run together in a ParallelAgent; the layers run',
            'in order inside a SequentialAgent. This mirrors the canvas.'));
        $add('workflow', self::rootBlock($analyzed));
        $add('workflow', self::banner('CLI ENTRY',
            'Seeds the prompt (+ attached documents), runs the graph via',
            'Runner, streams a [node]/[tool] trace, saves the result per the',
            'Output node storage setting, and closes with a RUN SUMMARY',
            '(time per node, total wall-clock, document location).'));
        $add('workflow', self::mainBlock($analyzed));

        return array_map(null, $at, $lines);
    }

    /**
     * A2A: one A2A agent server per node plus an orchestrator -- LangGraph's A2A design, copied (CompiledA2AEmit).
     * The package also carries the agents-in-separate-files runtime (common.py, agents/), which each server
     * imports to run its node. Same scope as LangGraph's A2A: code nodes and Start options are refused.
     */
    public function generateA2A(int $workflowId, ?string $userId = null): array
    {
        $analyzed = $this->analyzeWorkflow($workflowId, $userId, 'A2A');
        CompiledA2AEmit::refuse($analyzed);
        $files = $this->packDocuments($analyzed);
        return self::a2aPackage($analyzed, $files, $this->skillsRoot ?? LangGraphPackage::defaultSkillsRoot());
    }

    /** The A2A package of an analysis (no database): servers/, orchestrator.py, api.py, the runtime, the package files. */
    public static function a2aPackage(array $analyzed, array $documentFiles = [], string|\Closure|null $skillsRoot = null): array
    {
        CompiledA2AEmit::refuse($analyzed);
        foreach ((array) ($analyzed['playbookExits'] ?? []) as $pid => $targets) {
            if (array_filter($targets)) {
                throw new \RuntimeException('Playbook node "' . CompiledRuntimeEmit::displayName($analyzed, (string) $pid)
                    . '": nodes after its exits are not supported by the ADK A2A packaging yet. Compile this workflow'
                    . ' as a single file or with agents in separate files.');
            }
        }
        $analyzed['dispatchMenus'] = self::menus($analyzed);   // the orchestrator's menus are ADK's
        $analyzed['package'] = true;
        $runNodes = array_map(fn() => self::A2A_RUN_NODE, CompiledA2AEmit::layout($analyzed));
        $files = ADKPackage::files($analyzed, $skillsRoot ?? LangGraphPackage::defaultSkillsRoot(), $documentFiles, 'a2a');
        $pkg = CompiledA2AEmit::package($analyzed, self::packageFiles($analyzed), $runNodes, $files,
            preg_replace('/[^a-z0-9_]+/i', '_', strtolower((string) $analyzed['workflow']['name'])) . '_adk_a2a', 'Google ADK');
        if (CopilotCompile::isCopilot($analyzed)) {
            $pkg['files'] = array_map(fn($f) => $f['path'] === 'orchestrator.py'
                ? ['code' => self::withCopilotLauncher($f['code'])] + $f : $f, $pkg['files']);
        }
        $pkg['files'] = array_map(fn($f) => $f['path'] === 'orchestrator.py'
            ? ['code' => self::withFirstOutputAnswer(ADKWorkflowNodes::orchestrator($f['code'], $analyzed, CompiledA2AEmit::layout($analyzed)), $analyzed)] + $f : $f, $pkg['files']);
        $pkg['files'] = ADKWorkflowNodes::withReadmeNote($pkg['files'], $analyzed);
        return CompiledArchitectureDoc::attach($pkg, $analyzed, 'adk', 'a2a');
    }

    /**
     * The orchestrator's answer under the run's rule (mainBlock's): the first Output node, by id, that was reached
     * and answered; else why a dispatcher did not route. The shared orchestrator merges one Output only.
     */
    private static function withFirstOutputAnswer(string $code, array $analyzed): string
    {
        $start = (string) ($analyzed['startNodeId'] ?? '');
        $layout = CompiledA2AEmit::layout($analyzed) + ADKWorkflowNodes::passthroughs($analyzed);   // the nodes the walk runs
        $outputs = [];
        foreach ((array) $analyzed['byId'] as $id => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') {
                $parents = array_values(array_filter(array_map('strval', (array) ($analyzed['parents'][$id] ?? [])),
                    fn($p) => $p === $start || isset($layout[$p])));
                $outputs[] = '[' . PythonEmitHelpers::pyStr((string) $id) . ', ['
                    . implode(', ', array_map([PythonEmitHelpers::class, 'pyStr'], $parents)) . ']]';
            }
        }
        if ($outputs === []) {
            return $code;
        }
        $from = strpos($code, "    if GRAPH[\"output\"]:\n");
        $tail = "    return merged or unrouted\n";
        $to = strpos($code, $tail);
        if ($from === false || $to === false || $to < $from) {
            throw new \LogicException('ADK A2A: the orchestrator\'s merge no longer matches');
        }
        $answer = '    outputs = [' . implode(', ', $outputs) . "]   # [Output node id, its parents]\n"
            . <<<'PY'
    for oid, parents in sorted(outputs, key=lambda o: (len(o[0]), o[0])):   # the first by node id that answers
        parts = [out[p]["text"] for p in parents
                 if p in out and out[p]["text"] and (p not in routes or oid in routes[p])]
        if parts:
            return "\n\n---\n\n".join(parts)
    return unrouted

PY;
        return substr($code, 0, $from) . $answer . substr($code, $to + strlen($tail));
    }

    /**
     * Copilot mode, A2A: the launcher (orchestrator.py; api.py imports it) starts the bridge once, right after its
     * .env is read. AgentSupervisor spawns the agent servers with this process's environment, COPILOT_BASE_URL
     * included, so their common.py skips its own start.
     */
    private static function withCopilotLauncher(string $code): string
    {
        $anchor = "load_dotenv(os.path.join(_HERE, \".env\"))   # this program folder only, never the runner python/.env\n";
        if (substr_count($code, $anchor) !== 1) {
            throw new \LogicException('ADK A2A: the orchestrator\'s load_dotenv line no longer matches');
        }
        return str_replace($anchor, $anchor . self::copilotBridgeStart() . "\n", $code);
    }

    /**
     * Copilot mode: the lines that give COPILOT_BASE_URL a value -- copilot_bridge.py (in the program folder, read
     * by path) started on a free local port, unless the environment already names one (an A2A agent server spawned
     * by its launcher inherits the launcher's). Emitted after the .env is read, before any model is built.
     */
    private static function copilotBridgeStart(): string
    {
        return <<<'PY'
if not os.environ.get("COPILOT_BASE_URL"):
    # GitHub Copilot: every model call goes through copilot_bridge.py, in this program folder, started once per run.
    import importlib.util
    _copilot_spec = importlib.util.spec_from_file_location("copilot_bridge", os.path.join(_HERE, "copilot_bridge.py"))
    copilot_bridge = sys.modules["copilot_bridge"] = importlib.util.module_from_spec(_copilot_spec)
    _copilot_spec.loader.exec_module(copilot_bridge)
    os.environ["COPILOT_BASE_URL"] = copilot_bridge.start_background()
PY;
    }

    /** The playbook interpreter's model factory (_make_llm) with its `copilot` arm: a ChatOpenAI on the bridge. */
    private static function withCopilotPlaybookArm(string $support): string
    {
        $anchor = "    match p:\n        case \"claude\":\n";
        if (substr_count($support, $anchor) !== 1) {
            throw new \LogicException('ADK: the playbook model factory\'s anchor no longer matches');
        }
        return str_replace($anchor, <<<'PY'
    match p:
        case "copilot":
            # GitHub Copilot: OpenAI-compatible, through the bridge this program started (COPILOT_BASE_URL).
            if not os.environ.get("COPILOT_BASE_URL"):
                raise RuntimeError(
                    "GitHub Copilot: COPILOT_BASE_URL is empty, so no model can be reached. The program sets it "
                    "when it starts copilot_bridge.py (in its folder); no provider is ever called directly.")
            from langchain_openai import ChatOpenAI
            return ChatOpenAI(model=model, base_url=os.environ["COPILOT_BASE_URL"], api_key="copilot",
                              temperature=temperature, max_tokens=max_tokens)
        case "claude":

PY, $support);
    }

    /** An A2A server's run_node: runs this server's node (NODE["id"]) with the runtime in common.py and workflow.py. */
    private const A2A_RUN_NODE = <<<'PY'
async def _adk_run(agent, text: str, state: dict | None = None) -> tuple:
    """Run one ADK agent on `text` in a session of its own; returns (its events, the session state after the run:
    the node's answer is state["node_<id>"])."""
    svc = InMemorySessionService()
    runner = Runner(agent=agent, app_name="node", session_service=svc)
    sess = await svc.create_session(app_name="node", user_id="a2a", state={"user_prompt": text, **(state or {})})
    events = [ev async for ev in runner.run_async(user_id="a2a", session_id=sess.id,
                                                  new_message=types.Content(role="user", parts=[types.Part(text=text)]))]
    return events, dict((await svc.get_session(app_name="node", user_id="a2a", session_id=sess.id)).state)


async def run_node(request_text: str, trace) -> dict:
    """Run this server's node on ADK: its agent (with its skill steps) on the request, a dispatcher's choice
    (its decision model, else its chooser agent's route_to call), a playbook's interpreter."""
    nid = NODE["id"]
    if NODE["kind"] == "playbook":
        return {"text": await run_playbook_node(PLAYBOOKS[nid], request_text), "route": "", "notes": "", "status": "ok"}
    if NODE["kind"] == "dispatcher":   # status: "ok", "unrouted" (not classified) or "error" (the run fails)
        disp = getattr(W, f"node_{nid}__dispatch")   # the _DispatcherAgent: its routing settings and adapters
        key = disp._mode()
        if key != "llm":
            chosen, text, not_classified = await _a2a_decide(key, disp._router(key), request_text, NODE["menu"],
                                                             disp.decision_question, disp.min_confidence,
                                                             disp.unclear_branch, NODE["display"])
            status = "ok" if chosen else "unrouted" if not_classified else "error"
            return {"text": text, "route": chosen or "", "notes": "", "status": status}
        entry, notes, failure = None, "", ""
        try:
            events, _state = await _adk_run(disp.sub_agents[0], request_text)
            entry, notes = disp._chosen([c for ev in events for c in ev.get_function_calls()])
            if entry is None:
                failure = disp._unrouted()
        except Exception as e:   # no key, a timeout: the run fails with this error
            failure = f"Error: {str(e) or type(e).__name__}"
        if failure:
            print(f"[node] \u26a0 {failure}", flush=True)
            return {"text": failure, "route": "", "notes": "", "status": "error"}
        text = request_text + (f"\n\n## Dispatcher notes\n{notes}" if notes else "")
        return {"text": text, "route": str(entry[0]), "notes": notes, "status": "ok"}
    routed = ROUTED_BY.get()   # (dispatcher name, its notes) when a dispatcher chose this node
    words = {"routed_node_" + nid: "\n\n" + _routed_words(routed[0], NODE["display"], routed[1])} if routed else None
    _events, state = await _adk_run(getattr(W, f"node_{nid}"), request_text, words)
    return {"text": str(state.get(f"node_{nid}", "")), "route": "", "notes": "", "status": "ok"}
PY;

    /**
     * The compiled package: a folder that runs on its own, like LangGraph's modular package --
     * workflow.py (the script, reading its code nodes from code/ and its skills from skills/),
     * the run server (api.py, common.py), and ADKPackage's files.
     */
    public function generatePackage(int $workflowId, ?string $userId = null): array
    {
        $wf = $this->workflowRepo->findById($workflowId);
        $name = $wf ? $wf->getName() : 'workflow';
        $analyzed = $this->analyzeWorkflow($workflowId, $userId);
        $analyzed['package'] = true;
        $documentFiles = $this->packDocuments($analyzed);

        [$workflowPy, $commonPy, $agentFiles] = self::packageFiles($analyzed);
        $pkg = RunServerEmitter::package(
            ['code' => $workflowPy],
            $name,
            'adk',
            'ADK run server (Python) -- serves the run protocol the SynergyAI frontend speaks',
            $commonPy,
            true   // api.py also runs the Start's cron / watch loop: POST /listen, GET /live
        );
        $pkg['files'] = array_merge($pkg['files'], $agentFiles,
            ADKPackage::files($analyzed, $this->skillsRoot ?? LangGraphPackage::defaultSkillsRoot(), $documentFiles));
        $pkg['files'] = ADKWorkflowNodes::withReadmeNote($pkg['files'], $analyzed);
        return CompiledArchitectureDoc::attach($pkg, $analyzed, 'adk', 'modular');
    }

    /**
     * Agents in separate files: [workflow.py, common.py, agents/ files]. common.py is the runtime (model
     * factory, MCP client, tools, skills, the agent classes, run events) plus the run server's shared pieces;
     * agents/<name>.py defines one node's agent (node_<id>) from it; workflow.py imports the nodes and
     * assembles them (dispatchers, gates, root_agent), with run_workflow, the listener and the CLI.
     */
    public static function packageFiles(array $analyzed): array
    {
        $layout = CompiledRuntimeEmit::moduleLayout($analyzed);
        $common = [];
        $nodes = [];
        $assembly = [];
        foreach (self::parts($analyzed) as [$section, $text]) {
            if ($section === 'common') {
                $common[] = $text;
            } elseif (str_starts_with($section, 'node:')) {
                $nodes[substr($section, 5)] = rtrim($text, "\n");
            } elseif ($section === 'workflow') {
                $assembly[] = $text;
            }
        }
        $wfName = json_encode((string) $analyzed['workflow']['name'], JSON_UNESCAPED_UNICODE);
        $q = '"""';
        $files = [['path' => 'agents/__init__.py', 'code' => "{$q}The workflow's nodes, one module each (imported by workflow.py).{$q}\n"]];
        $imports = [];
        foreach ($nodes as $nid => $text) {
            $m = $layout[$nid] ?? ['file' => "agents/node_{$nid}.py", 'module' => "agents.node_{$nid}", 'display' => (string) $nid];
            $display = str_replace([$q, "\n"], ["'''", ' '], $m['display']);
            $files[] = ['path' => $m['file'], 'code' => "{$q}Node {$nid} ({$display}) of the workflow {$wfName}: its ADK agent, node_{$nid}.\n\n"
                . "Imported by workflow.py. To change the node, edit the workflow in the editor and re-generate.{$q}\n"
                . "from common import *  # noqa: F401,F403 -- the runtime: model factory, tools, agent classes\n\n\n"
                . $text . "\n"];
            $imports[] = "from {$m['module']} import node_{$nid}  # {$display}";
        }
        $workflow = "{$q}Workflow {$wfName} -- Google ADK, agents in separate files.\n\n"
            . "common.py holds the runtime, agents/ one module per node; this file assembles the nodes (dispatchers,\n"
            . "gates, root_agent) and runs them: run_workflow(), the Start's listener and the CLI.\n{$q}\n"
            . "from common import *  # noqa: F401,F403 -- the runtime\n"
            . implode("\n", $imports) . "\n\n\n"
            . implode("\n", $assembly) . "\n";
        return [$workflow, CompiledRuntimeEmit::packageCommonWithRuntime($common), $files];
    }

    // -------------------------------------------------------------------------
    // Private emit helpers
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
    """The workflow's "MLflow tracing" setting: with MLFLOW_TRACKING_URI set, this program's ADK agent runs, their LLM calls and tool calls go to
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
            from opentelemetry import trace
            from opentelemetry.sdk.trace import TracerProvider
            from opentelemetry.sdk.trace.export import BatchSpanProcessor
            provider = TracerProvider()   # ADK reports its agent, LLM and tool spans to the global tracer provider
            provider.add_span_processor(BatchSpanProcessor(exporter))
            trace.set_tracer_provider(provider)
        except Exception as e:  # noqa: BLE001 -- a missing package or an unreachable server
            print(f"[warn] MLflow tracing is off: {e}", file=sys.stderr)


PY . "\nMlflowTracing.start(" . PythonEmitHelpers::pyStr((string) $analyzed['workflow']['name']) . ")\n";
    }

    /**
     * Emit the file header: module docstring + all top-level imports.
     *
     * Uses a heredoc (<<<PY) with column-0 content — same convention as
     * PythonEmitHelpers::mcpClientBlock() — so the emitted Python lines carry
     * no stray PHP indentation.
     */
    private static function headerBlock(array $analyzed): string
    {
        $esc  = fn(string $s): string => str_replace(['"""', "\\"], ["'''", "\\\\"], $s);
        $name = $esc((string) $analyzed['workflow']['name']);
        $docBody = $esc(PythonEmitHelpers::workflowDocBlock([
            'target' => 'Google ADK (Python) -- LlmAgent per node, Sequential/Parallel layers',
            'dispatch_supported' => true,
            'generated_at' => $analyzed['generated_at'] ?? null,   // tests pin it; otherwise now
            'workflow' => $analyzed['workflow'],
            'nodes' => self::docNodes($analyzed),
            'edges' => array_map(fn($e) => [$e['from'], $e['to']], (array) ($analyzed['edges'] ?? [])),
            'layers' => $analyzed['layers'] ?? [],
            'data_flow' => self::dataFlowDoc(),
            'run' => [
                'deps' => !empty($analyzed['package']) ? [CompiledPackage::PIP_REQUIREMENTS]
                    : ['# google-adk 2.3.x: SequentialAgent/ParallelAgent still supported',
                       CompiledPackage::pipInstall($analyzed, ADKPackage::TARGET)],
                'usage' => 'python ' . (!empty($analyzed['package']) ? 'workflow.py' : self::filename($analyzed)) . ' "your prompt here"',
            ],
            'storage' => ['enabled' => !empty($analyzed['outputStorageEnabled']), 'folder' => $analyzed['outputFolder'] ?? null],
        ]));
        if (ADKWorkflowNodes::used($analyzed)) {
            $docBody .= "\n\n" . $esc(ADKWorkflowNodes::compiledInNote($analyzed));
        }
        $mlflow = self::mlflowTracingBlock($analyzed);
        // A dispatcher's chosen child is told who routed the request to it (the editor's routedPrompt).
        $routed = self::menus($analyzed) === [] ? ''
            : "\n        text += str(ctx.state.get(\"routed_\" + ctx.agent_name.removesuffix(\"_agent\"), \"\"))   # routed here by a dispatcher";
        // Copilot mode: the bridge starts here, once per process, after the .env (COPILOT_GITHUB_TOKEN) is read.
        $copilot = CopilotCompile::isCopilot($analyzed) ? "\n" . self::copilotBridgeStart() : '';
        return <<<PY
"""Standalone Google ADK workflow: {$name}

{$docBody}
"""
import asyncio, json, os, subprocess, sys, threading, time, traceback, urllib.request
import httpx
from typing import Any

from dotenv import load_dotenv

# Provider keys and MCP headers come only from the .env in this program's folder, never from the
# runner's python/.env. load_dotenv never overrides a variable already set in the environment.
_HERE = os.path.dirname(os.path.abspath(__file__))
load_dotenv(os.path.join(_HERE, ".env"))   # this program folder only, never the runner python/.env{$copilot}
PACKAGE_DIR = _HERE   # this program's folder: code/, skills/, start_documents/ and outputs/ are relative to it

from google.adk.agents import LlmAgent, SequentialAgent, ParallelAgent, BaseAgent
from google.adk.models.lite_llm import LiteLlm
from google.adk.tools import FunctionTool
from google.adk.runners import Runner
from google.adk.sessions import InMemorySessionService
from google.adk.events import Event, EventActions
from google.genai import types{$mlflow}

# Runtime "today" for date-grounding every agent instruction (evaluated at import).
_TODAY = time.strftime("%Y-%m-%d")


def _agent_instruction(prompt: str, parent_keys: list):
    """Return an ADK InstructionProvider (callable) for an agent node.

    A callable instruction makes ADK use the text VERBATIM
    (bypass_state_injection=True): a string instruction would be run through
    session-state templating, where every {name} is a placeholder and an
    unknown key raises KeyError -- so a prompt that says "Today is {date}"
    would crash the run. The parents' outputs are appended here from
    session.state (keys "node_<id>", written by each parent's output_key),
    which is what the {node_<id>} string placeholders used to do.
    """
    def _instr(ctx):
        text = ("Current date: " + _TODAY + ". Treat this as 'now'; "
                "prefer your tools for current data over memory.\\n\\n" + prompt)
        for key in parent_keys:
            text += "\\n\\n## Input from " + key + "\\n" + str(ctx.state.get(key, "")){$routed}
        return text
    return _instr
PY;
    }




    /** The package's listener and CLI; with a dispatcher, its failure ends the CLI with exit 1 and no traceback. */
    private static function packageCli(array $analyzed): string
    {
        $cli = CompiledRuntimeEmit::packageListenBlock();
        if (self::menus($analyzed) === []) {
            return $cli;
        }
        $anchor = "        except ErrorExitTaken as e:\n";
        if (substr_count($cli, $anchor) !== 1) {
            throw new \LogicException('ADK: the package CLI\'s error handling no longer matches');
        }
        return str_replace($anchor, "        except DispatcherFailed:   # said by run_workflow\n            sys.exit(1)\n" . $anchor, $cli);
    }

    /** A code node's inputs as [state_key, name, is_start]; a dispatcher parent stands for its own parents (it receives the email, not the dispatcher's notes). */
    public static function codeParents(array $analyzed, string $id, array $seen = []): array
    {
        $menus = ADKWorkflowNodes::dispatchMenus($analyzed);
        $out = [];
        foreach ((array) ($analyzed['parents'][$id] ?? []) as $p) {
            $p = (string) $p;
            $node = $analyzed['byId'][$p] ?? [];
            $type = WorkflowGraphAnalyzer::typeOf($node);
            if ($type === 'start') {
                $out[] = ['user_prompt', 'Start', true];
            } elseif (isset($menus[$p])) {
                if (!isset($seen[$p])) {
                    $out = array_merge($out, self::codeParents($analyzed, $p, $seen + [$p => true]));
                }
            } else {
                $out[] = ['node_' . $p, CompiledRuntimeEmit::displayName($analyzed, $p), false];
            }
        }
        return $out;
    }


    private static function codeAgentBlock(): string
    {
        return <<<'PY'
    class _CodeAgent(BaseAgent):
        """A code node: the node's own Python run(input, call_tool) -- deterministic, no model.

        The contract (input, exits, declared servers, error exit, timeout) is CODE_HARNESS's, the
        file the workflow editor runs, so the compiled node behaves like the debugged one. Its
        output lands in state["node_<id>"], the exit it took in state["route_<id>"].
        """
        node_id: str = ""
        display: str = ""
        source: str = ""        # the code, in the single file
        source_file: str = ""   # or its file in the package (relative to PACKAGE_DIR), read at each run
        exits: list = []
        mcp_servers: list = []
        timeout_s: int = 30
        args: dict = {}         # the code's ARGS: the node's settings (or the Start option's Start args)
        arg_decls: list = []    # the arguments' declarations: defaults and required
        parents: list = []      # [[state_key, name, is_start], ...]; a key not in state = a branch not taken

        async def _run_async_impl(self, ctx):
            st = ctx.session.state
            parents = [{"name": name, "text": str(st.get(key, "")), "start": bool(is_start)}
                       for key, name, is_start in self.parents if key in st]
            value = CODE_HARNESS.decode_input(parents, str(st.get("user_prompt", "")))
            print(f"[node {self.node_id}] {self.display!r} code -- exits={self.exits}, mcp_servers={self.mcp_servers}", flush=True)
            source = self.source
            if self.source_file:   # read at each run, so an edit of code/<file> takes effect on the next one
                with open(os.path.join(PACKAGE_DIR, self.source_file), encoding="utf-8") as fh:
                    source = fh.read()
            res = await asyncio.to_thread(CODE_HARNESS.execute, source, value, self.exits, self.mcp_servers,
                                          _code_transport, self.timeout_s, node_name=self.display, args=self.args,
                                          arg_decls=self.arg_decls, meta=CODE_HARNESS.received_meta(parents))
            for call in res["tool_calls"]:
                print(f"[tool] {call['server']}.{call['tool']} ok={call['ok']} ({call['ms']} ms)", flush=True)
            if res["stdout"]:
                print(f"[node {self.node_id}] stdout: {res['stdout'][:2000]}", flush=True)
            if not res["ok"]:
                raise RuntimeError(f"code node {self.display!r} failed: {res['error']}")
            print(f"[node {self.node_id}] exit {res['route']!r}", flush=True)
            text = res["output_text"]
            yield Event(
                author=self.name,
                content=types.Content(role="model", parts=[types.Part(text=text)]),
                actions=EventActions(state_delta={"node_" + self.node_id: text, "route_" + self.node_id: res["route"]}),
                turn_complete=True,
            )
    PY;
    }

    /** One entry per node id (the package puts each in its own file); codeInstancesBlock() joins them. */
    public static function codeInstancesEntries(array $analyzed): array
    {
        $out = [];
        foreach ((array) ($analyzed['code'] ?? []) as $id => $cd) {
            $id = (string) $id;
            $parents = array_map(fn($p) => '[' . PythonEmitHelpers::pyStr($p[0]) . ', ' . PythonEmitHelpers::pyStr($p[1]) . ', '
                . ($p[2] ? 'True' : 'False') . ']', self::codeParents($analyzed, $id));
            $out[(string) $id] = "# Code node {$id} -- " . str_replace(["\n", '"'], [' ', "'"], $cd['display']) . "\n"
                . "node_{$id} = _CodeAgent(\n"
                . "    name=\"node_{$id}\",\n"
                . "    node_id=\"{$id}\",\n"
                . self::promptKeyArg($analyzed, $id)
                . '    display=' . PythonEmitHelpers::pyStr($cd['display']) . ",\n"
                . (!empty($analyzed['package'])
                    ? '    source_file=' . PythonEmitHelpers::pyStr(ADKPackage::codePath($analyzed, $id)) . ",\n"
                    : '    source=' . PythonEmitHelpers::pyStr($cd['source']) . ",\n")
                . '    exits=' . PythonEmitHelpers::jsonToPython($cd['exits']) . ",\n"
                . '    mcp_servers=' . PythonEmitHelpers::jsonToPython($cd['mcp_servers']) . ",\n"
                . "    timeout_s={$cd['timeout_s']},\n"
                . '    args=' . PythonEmitHelpers::jsonToPython((object) ($cd['args'] ?? [])) . ",\n"
                . '    arg_decls=' . PythonEmitHelpers::jsonToPython(array_values($cd['arg_decls'] ?? [])) . ",\n"
                . '    parents=[' . implode(', ', $parents) . "],\n"
                . ")";
        }
        return $out;
    }

    private static function codeInstancesBlock(array $analyzed): string
    {
        return implode("\n\n", self::codeInstancesEntries($analyzed));
    }


    /**
     * The dispatch menus as this target routes them: agent and code children only (the editor's
     * _wfDispatchTargets and DispatchRouting::targets: a playbook on a dispatcher's link is not a
     * branch). A dispatcher with no such child is a plain agent.
     */
    public static function menus(array $analyzed): array
    {
        $out = [];
        foreach (ADKWorkflowNodes::dispatchMenus($analyzed) as $did => $targets) {
            $targets = array_values(array_filter($targets, fn($t) => CompiledRuntimeEmit::menuNestable($analyzed, (string) $t['id'])
                || ADKWorkflowNodes::isRole($analyzed, (string) $t['id'], 'entry')));
            if ($targets !== []) {
                $out[$did] = $targets;
            }
        }
        return $out;
    }

    /**
     * The menu children that run inside their dispatcher, [child id => dispatcher id]: those with no
     * other parent. ADK gives an agent one parent, so a child that other nodes also lead to (two
     * dispatchers sharing a branch) stays in its layer behind a _Gate on the dispatcher's route.
     */
    public static function nestedTargets(array $analyzed): array
    {
        $out = [];
        foreach (self::menus($analyzed) as $did => $targets) {
            foreach ($targets as $t) {
                $cid = (string) $t['id'];
                if (array_values(array_unique(array_map('strval', (array) ($analyzed['parents'][$cid] ?? [])))) === [(string) $did]) {
                    $out[$cid] = (string) $did;
                }
            }
        }
        return $out;
    }

    /** [exit => child ids] of a node that takes one exit (a code node with several, a playbook with exits), else null. */
    private static function takenExits(array $analyzed, string $id): ?array
    {
        if (count($analyzed['code'][$id]['exits'] ?? []) > 1) {
            return $analyzed['code'][$id]['exit_targets'];
        }
        return $analyzed['playbookExits'][$id] ?? null;
    }

    /** A dispatcher's child no route leads to: a playbook or an Output on its link is not a branch. */
    private static function isNeverRouted(array $analyzed, string $id): bool
    {
        return isset($analyzed['playbooks'][$id]) || WorkflowGraphAnalyzer::typeOf($analyzed['byId'][$id] ?? []) === 'output'
            || ADKWorkflowNodes::isRole($analyzed, $id, 'exit');   // a used workflow's Output
    }

    /** parent key => [route key, exits leading to $id]: a parent with exits counts only through the one it took. */
    private static function tookExits(array $analyzed, string $id): array
    {
        $took = [];
        foreach ((array) ($analyzed['parents'][$id] ?? []) as $p) {
            $targets = self::takenExits($analyzed, (string) $p);
            if ($targets !== null) {
                $exits = array_keys(array_filter($targets,
                    fn($children) => in_array($id, array_map('strval', $children), true)));
                $took["node_{$p}"] = ["route_{$p}", array_map('strval', $exits)];
            }
        }
        return $took;
    }

    /** The prompt_key= line of a node of a used workflow (other nodes keep the class default). */
    private static function promptKeyArg(array $analyzed, string $id): string
    {
        $key = ADKWorkflowNodes::promptKey($analyzed, $id);
        return $key === 'user_prompt' ? '' : "    prompt_key=\"{$key}\",\n";
    }

    /**
     * The nodes downstream of a choice: a child of a node with exits, a dispatcher's child, or a node
     * already downstream of one. Only these get a _Gate (a child nested in its dispatcher needs none).
     */
    private static function conditionalNodes(array $analyzed): array
    {
        $menus = self::menus($analyzed);
        $nested = self::nestedTargets($analyzed);
        $targets = [];
        foreach ($menus as $menu) {
            foreach ($menu as $t) {
                $targets[(string) $t['id']] = true;
            }
        }
        $cond = [];
        foreach ((array) ($analyzed['order'] ?? []) as $n) {
            $n = (string) $n;
            if (isset($targets[$n]) && !isset($nested[$n])) {
                $cond[$n] = true;
                continue;
            }
            foreach ((array) ($analyzed['parents'][$n] ?? []) as $p) {
                $p = (string) $p;
                if (self::takenExits($analyzed, $p) !== null || isset($nested[$p]) || isset($cond[$p])
                    || (isset($menus[$p]) && self::isNeverRouted($analyzed, $n))) {
                    $cond[$n] = true;
                    break;
                }
            }
        }
        return $cond;
    }

    /**
     * A conditional node's _Gate rules [parent_key, route_key, exit] (any one holding runs it), or null:
     * Start -> ["user_prompt", "", ""]; a node with exits -> one rule per exit leading here; a
     * dispatcher -> it chose this node (never, for a playbook or an Output: they are not branches, so
     * they are skipped once a route is taken); any other parent -> it ran.
     */
    public static function gateRules(array $analyzed, string $id): ?array
    {
        if (!isset(self::conditionalNodes($analyzed)[$id])) {
            return null;
        }
        $menus = self::menus($analyzed);
        $rules = [];
        foreach ((array) ($analyzed['parents'][$id] ?? []) as $p) {
            $p = (string) $p;
            $exits = self::takenExits($analyzed, $p);
            $isTarget = in_array($id, array_map(fn($t) => (string) $t['id'], $menus[$p] ?? []), true);
            if (WorkflowGraphAnalyzer::typeOf($analyzed['byId'][$p] ?? []) === 'start') {
                $rules[] = ['user_prompt', '', ''];
            } elseif ($exits !== null) {
                foreach ($exits as $exit => $children) {
                    if (in_array($id, array_map('strval', $children), true)) {
                        $rules[] = ["node_{$p}", "route_{$p}", (string) $exit];
                    }
                }
            } elseif ($isTarget || (isset($menus[$p]) && self::isNeverRouted($analyzed, $id))) {
                $rules[] = ["node_{$p}", "route_{$p}", $id];
            } else {
                $rules[] = ["node_{$p}", '', ''];
            }
        }
        return $rules;
    }

    /** True when some top-level node of the workflow needs a _Gate. */
    private static function needsGates(array $analyzed): bool
    {
        return self::conditionalNodes($analyzed) !== [];
    }

    private static function gateAgentBlock(): string
    {
        return <<<'PY'
class _Gate(BaseAgent):
    """Runs its node only when the workflow reached it: a parent ran (its state key exists) and,
    for a code node with several exits, the exit it took leads here. A node after a choice that
    was not taken is skipped, and so is everything that only follows it."""
    when: list = []          # [[parent_state_key, route_state_key or "", exit or ""], ...]

    async def _run_async_impl(self, ctx):
        st = ctx.session.state
        if not any(k in st and (not rk or st.get(rk) == ex) for k, rk, ex in self.when):
            print(f"[node] {self.sub_agents[0].name} skipped (its branch was not taken)", flush=True)
            return
        async for ev in self.sub_agents[0].run_async(ctx):
            yield ev
PY;
    }




    /**
     * Emit the provider→model factory function.
     *
     * Gemini/google/empty providers return a bare model string (ADK native).
     * All other providers are mapped via LiteLlm with a known prefix table;
     * unknown providers default to "<provider>/" as a passthrough prefix.
     * If the model string already contains "/" it is used as-is (no prefix).
     *
     * Uses a nowdoc (<<<'PY') — no PHP interpolation needed.
     */
    private static function modelFactoryBlock(bool $copilot = false): string
    {
        if (!$copilot) {
            return self::keysModelFactoryBlock();
        }
        // Copilot mode (CopilotCompile): every node's provider is `copilot`, its model kept.
        $anchor = "        case _:\n";
        $block = self::keysModelFactoryBlock();
        if (substr_count($block, $anchor) !== 1) {
            throw new \LogicException('ADK: the model factory\'s fallback arm no longer matches');
        }
        return str_replace($anchor, <<<'PY'
        case "copilot":
            # GitHub Copilot: OpenAI-compatible, through the bridge this program started (COPILOT_BASE_URL).
            if not os.environ.get("COPILOT_BASE_URL"):
                raise RuntimeError(
                    "GitHub Copilot: COPILOT_BASE_URL is empty, so no model can be reached. The program sets it "
                    "when it starts copilot_bridge.py (in its folder); no provider is ever called directly.")
            return LiteLlm(
                model="openai/" + model,
                api_base=os.environ["COPILOT_BASE_URL"],
                api_key="copilot",   # the bridge needs no key; litellm requires one
                # The bridge ignores sampling settings; without this litellm refuses, before any call, a form value
                # its own table says the model's vendor API would reject (gpt-5: temperature only 1).
                drop_params=True,
            )
        case _:

PY, $block);
    }

    private static function keysModelFactoryBlock(): string
    {
        return <<<'PY'
def _make_model(provider: str, model: str, thinking: str | None = None):
    """Resolve a (provider, model) pair to an ADK model.

    Gemini -> native model string; everything else -> LiteLlm. Grok/DeepSeek/Kimi
    are OpenAI-compatible endpoints (mirrors the PHP providers / LangGraph runner),
    so they route through litellm's openai/ handler with a custom api_base. API keys
    come from the environment (.env). The (provider, model) pair is resolved by the
    generator — a blank model already fell back to the provider default upstream.
    """
    p = (provider or "claude").lower()
    if not model:
        raise RuntimeError(
            f"No model for provider {p!r}. Set a model on the agent in the editor, "
            "or a default in system_llm_settings."
        )
    match p:
        case "gemini" | "google" | "google-genai":
            return model
        case "claude" | "anthropic":
            return LiteLlm(model=model if "/" in model else "anthropic/" + model)
        case "openai":
            return LiteLlm(model=model if "/" in model else "openai/" + model)
        case "grok" | "xai":
            return LiteLlm(
                model="openai/" + model,
                api_base=os.environ.get("XAI_BASE_URL") or "https://api.x.ai/v1",
                api_key=os.environ.get("XAI_API_KEY") or os.environ.get("GROK_API_KEY"),
            )
        case "deepseek":
            kwargs = dict(
                model="openai/" + model,
                api_base=os.environ.get("DEEPSEEK_BASE_URL") or "https://api.deepseek.com",
                api_key=os.environ.get("DEEPSEEK_API_KEY"),
            )
            if model.startswith(("deepseek-v4", "deepseek-flash")):
                # The node form's Thinking attribute governs (platform parity):
                # 'off' -> disabled (form temperature accepted); 'on'/default ->
                # V4's server default stays ON (sampling params are dropped at the
                # config level by the generator in that case).
                _mode = "disabled" if thinking == "off" else "enabled"
                kwargs["extra_body"] = {"thinking": {"type": _mode}}
            return LiteLlm(**kwargs)
        case "kimi":
            kwargs = dict(
                model="openai/" + model,
                api_base=os.environ.get("KIMI_BASE_URL") or "https://api.moonshot.ai/v1",
                api_key=os.environ.get("KIMI_API_KEY"),
            )
            if model.startswith("kimi-k2"):
                # Thinking attribute governs; K2's sampling constraints per mode
                # are enforced at the config level by the generator.
                _mode = "enabled" if thinking == "on" else "disabled"
                kwargs["extra_body"] = {"thinking": {"type": _mode}}
            return LiteLlm(**kwargs)
        case "glm":
            # GLM 5.2 (z.ai / Zhipu) is OpenAI-compatible. Default: thinking off so it
            # answers directly; the node form's Thinking attribute can enable it.
            return LiteLlm(
                model="openai/" + model,
                api_base=os.environ.get("GLM_BASE_URL") or "https://api.z.ai/api/paas/v4",
                api_key=os.environ.get("GLM_API_KEY"),
                extra_body={"thinking": {"type": "enabled" if thinking == "on" else "disabled"}},
            )
        case _:
            # Fallback: best-effort litellm prefixed spec.
            return LiteLlm(model=model if "/" in model else p + "/" + model)
PY;
    }

    /** Test seam: exposes skillRunnerBlock() output for unit testing. */
    public static function skillRunnerBlockForTest(): string { return self::skillRunnerBlock(); }

    /**
     * Emit a LangGraph-style section banner: a boxed comment block naming the
     * section and explaining what it is for / how to modify it. Requested
     * documentation standard for all compile targets.
     */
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

    /**
     * Emit the ADK-specific async skill runner.
     *
     * Called only when any agent uses skills (see emitAdk()).
     * Depends on PythonEmitHelpers::skillDepsBlock() being emitted first
     * (provides SKILLS_DIR + _ensure_skill_deps).
     *
     * Uses asyncio.create_subprocess_exec so skill calls inside a
     * ParallelAgent layer don't block the event loop (contrast: the
     * LangGraphGenerator path uses blocking subprocess.run).
     *
     * Uses a nowdoc (<<<'PY') — no PHP interpolation; Python at column 0.
     */
    private static function skillRunnerBlock(): string
    {
        $py = <<<'PY'
# Skills use the same virtual dirs the browser interpreter provides: "/outputs"
# (persisted, mounted to the host outputs folder, bucketed per skill group) and
# "/scratch" (staging for input files). Standalone Python has neither, so we (a) create
# REAL outputs/scratch dirs, (b) remap "/outputs/..." and "/scratch/..." paths in argv
# onto them, (c) stage input_files at those real paths before the run, and (d) export
# SYNERGYAI_OUTPUT_DIR/SCRATCH_DIR/SKILL_DIR_NAME/SKILL_GROUP for scripts that read the
# env. Without this a skill that hardcodes e.g. "-i /scratch/x -o /outputs/y" (like the
# html skill's create.py) fails against the read-only filesystem root.
SKILL_OUTPUTS_ROOT = os.environ.get("SYNERGYAI_OUTPUT_ROOT") or os.path.join(os.path.dirname(SKILLS_DIR), "outputs")
SKILL_SCRATCH_DIR = os.environ.get("SYNERGYAI_SCRATCH_DIR") or os.path.join(os.path.dirname(SKILLS_DIR), "scratch")

# Deliverable files a skill produced this step (via run_skill_script read_outputs),
# keyed by skill dir_name. The skill's capture step reads this so the NODE OUTPUT is
# the produced document (e.g. the html skill's rendered HTML), not the model's chatter.
_LAST_SKILL_OUTPUTS = {}


def _skill_output_dir(dir_name: str) -> str:
    group = dir_name.split("/")[0] if "/" in dir_name else ""
    if group and all(c.isalnum() or c in "._-" for c in group):
        return os.path.join(SKILL_OUTPUTS_ROOT, group)
    return SKILL_OUTPUTS_ROOT


def _remap_virtual_path(p, out_dir: str) -> str:
    """Map the interpreter's virtual "/outputs" and "/scratch" onto real host dirs so a
    skill's hardcoded absolute paths resolve in standalone Python."""
    p = str(p)
    for virt, real in (("/outputs", out_dir), ("/scratch", SKILL_SCRATCH_DIR)):
        if p == virt:
            return real
        if p.startswith(virt + "/"):
            return os.path.join(real, p[len(virt) + 1:])
    return p


def _fix_overescaped(text):
    """Repair JSON-style over-escaping in model-carried document content
    (literal \\n / \\" sequences, zero real newlines — a known model behavior
    that ships broken HTML/CSS; mirrors the platform chat's recovery).
    Conservative: only fires on many escapes AND no real newlines."""
    s = str(text)
    if s.count("\\n") > 5 and s.count("\n") == 0:
        print("  [skill] repairing over-escaped staged content", flush=True)
        s = (s.replace("\\\\", "\x00").replace("\\n", "\n").replace("\\t", "\t")
              .replace("\\r", "").replace('\\"', '"').replace("\\'", "'").replace("\x00", "\\"))
    return s


async def _run_skill_script(dir_name: str, script: str, argv: list[str] | None = None,
                            input_files: dict | None = None,
                            read_outputs: list[str] | None = None) -> str:
    """Run a skill's Python script as a subprocess, mirroring the interpreter's skill
    filesystem: real bucketed /outputs + /scratch, input_files staged first, requested
    outputs read back after."""
    argv = list(argv) if argv else []
    skill_path = os.path.join(SKILLS_DIR, dir_name)
    _ensure_skill_deps(skill_path)  # parse SKILL.md frontmatter, pip install once
    script_path = os.path.join(skill_path, script)
    out_dir = _skill_output_dir(dir_name)
    os.makedirs(out_dir, exist_ok=True)
    os.makedirs(SKILL_SCRATCH_DIR, exist_ok=True)
    argv = [_remap_virtual_path(a, out_dir) for a in argv]
    if isinstance(input_files, dict):
        for raw_path, content in input_files.items():
            try:
                target = _remap_virtual_path(raw_path, out_dir)
                os.makedirs(os.path.dirname(target) or ".", exist_ok=True)
                with open(target, "w", encoding="utf-8") as fh:
                    fh.write(_fix_overescaped(content))
            except Exception as e:
                print(f"[skill] could not stage {raw_path}: {e}", flush=True)
    group = dir_name.split("/")[0] if "/" in dir_name else ""
    env = dict(
        os.environ,
        SYNERGYAI_OUTPUT_DIR=out_dir,
        SYNERGYAI_SKILLS_DIR=os.path.abspath(SKILLS_DIR),   # absolute (it may be ./skills): a skill that loads another skill's scripts finds it here
        SYNERGYAI_SCRATCH_DIR=SKILL_SCRATCH_DIR,
        SYNERGYAI_SKILL_DIR_NAME=dir_name,
        SYNERGYAI_SKILL_GROUP=group,
    )
    proc = await asyncio.create_subprocess_exec(
        sys.executable, script_path, *[str(a) for a in argv],
        cwd=skill_path, env=env,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    out, err = await proc.communicate()
    result = out.decode("utf-8", "replace")
    if proc.returncode != 0:
        return (f"[skill error rc={proc.returncode}] "
                + err.decode("utf-8", "replace") + "\n" + result).strip()
    # Surface requested output files back to the model (interpreter parity) AND stash
    # them so the skill's capture step can use the produced document as the node output.
    _produced = []
    if isinstance(read_outputs, list):
        for rel in read_outputs:
            try:
                with open(_remap_virtual_path(rel, out_dir), "r", encoding="utf-8") as fh:
                    _content = fh.read()
                result += f"\n\n[output file {rel}]\n" + _content
                _produced.append(_content)
            except Exception:
                pass
    if _produced:
        _LAST_SKILL_OUTPUTS[dir_name] = _produced
    return result

RUN_SKILL_SCRIPT_TOOL = FunctionTool(_run_skill_script)
PY;
        $py .= <<<'PY'


def _read_skill_md(dir_name: str) -> str:
    """Read the live SKILL.md body for a skill dir (progressive disclosure:
    the skill's own instructions). Strips YAML frontmatter if present."""
    path = os.path.join(SKILLS_DIR, *str(dir_name).split("/"), "SKILL.md")
    try:
        with open(path, "r", encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return f"(SKILL.md not found for skill '{dir_name}' at {path})"
    if text.startswith("---"):
        end = text.find("\n---\n", 3)
        if end != -1:
            nl = text.find("\n", end + 1)
            text = text[nl + 1:] if nl != -1 else ""
    return text.strip()


def _skill_instruction(dir_name: str, input_key: str, inline_md: str = ""):
    """Return an ADK InstructionProvider (callable) for a skill step. Using a
    callable makes ADK use the text verbatim (bypass_state_injection=True), so
    SKILL.md braces are safe, and it can read the prior step's output from state."""
    def _instr(ctx):
        body = inline_md if inline_md else _read_skill_md(dir_name)
        prior = ctx.state.get(input_key, "")
        return (
            "Current date: " + _TODAY + ".\n"
            "You are running the '" + dir_name + "' skill as a MANDATORY step in a compiled "
            "workflow. Follow the skill instructions below and APPLY THE SKILL to the INPUT. "
            "If the skill produces a document/file (e.g. an HTML report via a create/render "
            "script), you MUST call run_skill_script to generate it -- stage your authored "
            "content via input_files and pass the output path in read_outputs; the workflow "
            "captures that produced file as this node's output. If the skill has no script, "
            "return the transformed result as your response.\n\n"
            "=== SKILL INSTRUCTIONS ===\n" + body +
            "\n\n=== INPUT (apply the skill to this) ===\n" + str(prior)
        )
    return _instr


def _make_skill_tool(dir_name: str) -> FunctionTool:
    """run_skill_script scoped to one skill dir: the model chooses the script within the
    skill, its argv, and optionally input_files (staged before the run, e.g. the HTML a
    skill will render) and read_outputs (surfaced after); the dir is fixed to this skill."""
    async def run_skill_script(script: str, argv: list[str] | None = None,
                               input_files: dict | None = None,
                               read_outputs: list[str] | None = None) -> str:
        return await _run_skill_script(dir_name, script, argv, input_files, read_outputs)
    return FunctionTool(run_skill_script)


class _SkillCaptureAgent(BaseAgent):
    """Resolves a skill step's output: the NODE OUTPUT becomes the document the skill just
    produced (captured via run_skill_script read_outputs -- e.g. the html skill's rendered
    HTML) when it wrote one; otherwise the skill LLM's text. This is what makes a
    file-producing skill (html/docx/pptx/xlsx) yield the actual deliverable as the node
    result instead of the model's chatter. Follows the skill LLM in the SequentialAgent."""
    skill_dir: str = ""
    llm_key: str = ""
    out_key: str = ""

    async def _run_async_impl(self, ctx):
        produced = _LAST_SKILL_OUTPUTS.pop(self.skill_dir, None)
        final = produced[-1] if produced else str(ctx.session.state.get(self.llm_key, ""))
        yield Event(
            author=self.name,
            content=types.Content(role="model", parts=[types.Part(text=final)]),
            actions=EventActions(state_delta={self.out_key: final}),
            turn_complete=True,
        )
PY;
        return $py;
    }

    /**
     * Emit one `LlmAgent` per agent node in $analyzed['agents'].
     *
     * Instruction assembly:
     *  1. systemPrompt (skill_content is NO LONGER appended here — skills are
     *     now separate SequentialAgent steps, not prompt text)
     *  2. For each parent that is itself an agent: append "\n\n## Input from node {p}\n{node_{p}}"
     *     The `{node_<p>}` is an ADK state placeholder and must survive into the emitted Python
     *     as a literal brace expression — PythonEmitHelpers::pyStr() produces a non-f-string, so
     *     braces are safe.
     *
     * Tools: map each tool name to catalog["<name>"]. The main agent NEVER receives
     * RUN_SKILL_SCRIPT_TOOL — skills are mandatory post-agent SequentialAgent steps.
     *
     * For nodes with a non-empty `skills` list:
     *  - The main agent variable is renamed to `node_<id>_agent` with output_key="node_<id>_agent".
     *  - One `node_<id>_skill_<k>` LlmAgent is emitted per skill (using the node's provider/model).
     *    The last skill step writes output_key="node_<id>"; intermediate steps write their own key.
     *  - A `node_<id> = SequentialAgent(name="node_<id>", sub_agents=[...])` wrapper is emitted so
     *    rootBlock() can reference `node_<id>` as before.
     *
     * generate_content_config is emitted only when temperature or max_tokens is non-null.
     * Skill steps deliberately omit generate_content_config (default sampling).
     *
     * All nodes emitted at column 0.
     */
    /** Uniform node descriptors (shared documentation; see WorkflowGraphAnalyzer::docNodes). */
    private static function docNodes(array $analyzed): array
    {
        $nodes = PlaybookEmit::docNodes($analyzed);
        $pass = ADKWorkflowNodes::passthroughs($analyzed);
        if ($pass === []) {
            return $nodes;
        }
        $menus = self::menus($analyzed);
        return array_map(function (array $n) use ($pass, $menus): array {
            $id = (string) $n['id'];
            if (isset($pass[$id])) {
                $n['supported'] = true;
                $n['type'] = $pass[$id]['role'] === 'entry' ? 'workflow start' : 'workflow end';
            }
            if (isset($menus[$id])) {
                $n['dispatch'] = array_column($menus[$id], 'name');
            }
            return $n;
        }, $nodes);
    }

    /** DATA FLOW section of the module docstring (ADK-specific mechanics). */
    private static function dataFlowDoc(): string
    {
        return <<<'TXT'
HOW THIS FILE IS ORGANISED (top to bottom):
  1. _make_model(provider, model)  -- maps a node's provider+model to an ADK model
                                      (Gemini = native string; every other provider goes
                                      through LiteLLM, Grok/Kimi/DeepSeek routed to their
                                      OpenAI-compatible API).
  2. MCP_SERVERS / TOOL_CATALOG    -- the MCP tools this workflow uses, baked in.
  3. _call_mcp_tool + build_tools_from_catalog()
                                   -- an HTTP JSON-RPC MCP client; each tool is wrapped
                                      as an ADK FunctionTool the model can call.
  4. Skill runner (only when the workflow uses skills)
                                   -- runs a skill folder Python script as a subprocess.
  5. node_<id> = LlmAgent(...)     -- ONE agent per workflow node. Each agent writes its
                                      answer to session.state["node_<id>"]; a downstream
                                      agent reads a parent's output through the literal
                                      {node_<id>} placeholder in its instruction (ADK
                                      "state templating" -- the runtime substitutes it).
  6. root_agent = SequentialAgent  -- the graph as TOPOLOGICAL LAYERS: independent nodes
                                      at the same depth run together in a ParallelAgent;
                                      the layers themselves run in order.
  7. run_workflow()                -- seeds the prompt (plus attached documents), runs the
                                      graph via Runner, streams a [node]/[tool] trace,
                                      saves the result, and prints a RUN SUMMARY.

NODE-INTERNAL PIPELINE (fixed order):
    merged fan-in (parents' outputs via {node_<id>} state placeholders)
      ==> AGENT: the node's LlmAgent -- system prompt, MCP tools and sampling
          verbatim from the editor form (provider CONSTRAINT clamps only, each
          documented as an emitted comment). Instructions are grounded in
          today's date at import time.
      ==> SKILL step(s), each a SequentialAgent pair: an LLM turn whose system
          prompt is the skill's SKILL.md, then a capture agent that makes the
          node output the file the skill's script PRODUCED (else the LLM text).
    The Output node is a non-LLM pass-through: parents' text verbatim.
A DISPATCHER node routes: its decision model, or its model's forced route_to
call, picks one child from its menu and only that child runs (its menu is
nested under the dispatcher, not in a layer).
A PLAYBOOK node is an interpreter, not an agent: the model re-decides each
round from the running transcript of tool calls, and that transcript IS the
node output, published to session.state like any other node's result.
TXT;
    }

    /** One entry per node id (the package puts each in its own file); agentsBlock() joins them. */
    public static function agentEntries(array $analyzed): array
    {
        $out = [];
        $docById = [];
        foreach (self::docNodes($analyzed) as $dn) {
            $docById[$dn['id']] = $dn;
        }
        $menus = self::menus($analyzed);
        $pass = ADKWorkflowNodes::passthroughs($analyzed);
        foreach ($analyzed['agents'] as $id => $ag) {
            $instr = (string) $ag['systemPrompt'];
            // NOTE: ## Skill / skill_content is NOT appended — skills are now
            // separate SequentialAgent steps, not prompt text.

            // DISPATCHER node: the prompt has to produce a ROUTE, not an answer.
            // Appended here rather than baked into the form so the node keeps
            // reading as itself in the editor, and so a node that stops being a
            // dispatcher stops asking for a name on the next generate.
            // Its only tool is route_to (forced below); its own tools and skills are not used, as in the
            // interpreters (the routing turn is the whole node).
            $menu = $menus[(string) $id] ?? null;
            if ($menu !== null) {
                $instr = rtrim($instr) . "\n\n" . DispatchRouting::promptBlock($menu);
            }

            // Parent outputs are read from session state by the instruction
            // PROVIDER emitted below (_agent_instruction), not through ADK's
            // {node_<id>} string templating: ADK templates EVERY {name} in a
            // string instruction and raises KeyError on an unknown key — a
            // prompt saying "Today is {date}" killed the My Newspaper journal
            // workflow, and this ADK version has no literal-brace escape. A
            // callable instruction bypasses injection (bypass_state_injection),
            // the same route the skill steps already use.
            $agentParents = array_values(array_filter(
                $analyzed['parents'][$id] ?? [],
                fn($p) => isset($analyzed['agents'][$p]) || isset($analyzed['code'][$p]) || isset($analyzed['playbooks'][$p])
                    || isset($pass[(string) $p])
            ));
            $parentKeysPy = '[' . implode(', ', array_map(fn($p) => '"node_' . $p . '"', $agentParents)) . ']';

            $skills = $menu === null ? ($ag['skills'] ?? []) : [];
            $hasSkills = count($skills) > 0;

            // Empty model = "platform default": resolve at generation time
            // (aliases share their canonical provider's default). Mirrors MAF.
            $defaults = (array) ($analyzed['providerDefaultModels'] ?? []);
            $provKey  = strtolower((string) ($ag['provider'] ?? 'claude'));
            $canon    = ['anthropic' => 'claude', 'google' => 'gemini'][$provKey] ?? $provKey;
            $modelStr = (string) ($ag['model'] ?? '');
            if ($modelStr === '') {
                $modelStr = (string) ($defaults[$canon] ?? $defaults[$provKey] ?? '');
            }
            $ag['model'] = $modelStr;

            // Provider CONSTRAINT clamps (not preference overrides — these values
            // are hard API rules; the emitted comment documents each adjustment).
            // The node form's Thinking attribute ('on'|'off'|default) governs
            // reasoning mode; sampling constraints follow the chosen mode:
            //  * kimi-k2: thinking off -> temperature MUST be 0.6; on -> 1.0.
            //  * deepseek-v4: thinking on/default -> sampling params rejected
            //    by the API, temperature dropped; off -> temperature kept.
            //  * anthropic non-streaming SDK: 16384 budget ceiling.
            $thinking = $ag['thinking'] ?? null;
            $clampNotes = [];
            if ($provKey === 'kimi' && str_starts_with($modelStr, 'kimi-k2')) {
                $want = ($thinking === 'on') ? 1.0 : 0.6;
                if ($ag['temperature'] !== null && (float) $ag['temperature'] !== $want) {
                    $clampNotes[] = "temperature {$ag['temperature']} -> {$want} (kimi-k2 "
                        . ($thinking === 'on' ? 'thinking' : 'non-thinking') . " constraint)";
                    $ag['temperature'] = $want;
                }
            }
            if ($provKey === 'deepseek' && (str_starts_with($modelStr, 'deepseek-v4') || str_starts_with($modelStr, 'deepseek-flash'))
                && $thinking !== 'off' && $ag['temperature'] !== null) {
                $clampNotes[] = "temperature {$ag['temperature']} dropped (deepseek-v4 thinking mode "
                    . "rejects sampling params; set the node's Thinking attribute to Off to keep it)";
                $ag['temperature'] = null;
            }
            if (in_array($provKey, ['claude', 'anthropic'], true)
                && $ag['max_tokens'] !== null && (int) $ag['max_tokens'] > 16384) {
                $clampNotes[] = "max_tokens {$ag['max_tokens']} -> 16384 (anthropic non-streaming SDK limit)";
                $ag['max_tokens'] = 16384;
            }

            // The main agent NEVER carries the skill tool. (Drop the old
            // run_skill_script auto-add entirely — skills are separate steps now.)
            $toolExprs = [];
            foreach ($menu === null ? $ag['tools'] : [] as $t) {
                // Node forms store the runtime 'mcp_' prefix; the catalog is keyed
                // on the UNPREFIXED DB tool_name (the analyzer's normalization).
                // Without stripping, catalog["mcp_…"] raises KeyError at import.
                $t = (string) $t;
                if (strpos($t, 'mcp_') === 0) $t = substr($t, 4);
                $toolExprs[] = 'catalog["' . $t . '"]';
            }
            $toolsPy = '[' . implode(', ', $toolExprs) . ']';
            if ($menu !== null) {
                $toolsPy = '[_route_tool([' . implode(', ', array_map(fn($t) => PythonEmitHelpers::pyStr((string) $t['name']), $menu)) . '])]';
            }

            $thinkPy = in_array($thinking, ['on', 'off'], true) ? '"' . $thinking . '"' : 'None';
            $model = '_make_model("' . $ag['provider'] . '", "' . $ag['model'] . '", thinking=' . $thinkPy . ')';
            // OUTPUT SCHEMA, the editor's rule: the node's LAST turn carries it -- the agent's, or with skill steps
            // the last skill step's (a file that step produced stays the node output). A turn without tools carries
            // it on its own LlmAgent (one call); a turn with tools is followed by a tool-less structuring turn,
            // because ADK pairs a schema with tools only through its set_model_response tool, which for a dict
            // schema declares a bare `response: object` (the schema's fields never reach the model).
            $schema      = self::outputSchemaOf($analyzed, (string) $id);
            $schemaPy    = $schema === null ? '' : self::outputSchemaPy($schema, (string) $ag['provider']);
            $schemaDescPy = PythonEmitHelpers::pyStr((string) ($schema['description'] ?? ''));
            $schemaOnAgent = $schema !== null && !$hasSkills && $toolExprs === [];
            $schemaStep    = $schema !== null && !$hasSkills && !$schemaOnAgent;
            $wrapped     = $hasSkills || $schemaStep;   // node_<id> is a SequentialAgent of steps
            $agentVar    = $wrapped ? "node_{$id}_agent" : "node_{$id}";
            $agentOutKey = $wrapped ? "node_{$id}_agent" : "node_{$id}";

            $entry  = (isset($docById[(string) $id]) ? PythonEmitHelpers::nodeCommentBlock($docById[(string) $id]) . "\n" : '');
            foreach ($clampNotes as $cn) {
                $entry .= "# constraint clamp: {$cn}\n";
            }
            $entry .= "{$agentVar} = " . ($schemaOnAgent ? '_SchemaLlmAgent' : 'LlmAgent') . "(\n";
            $entry .= "    name=\"{$agentVar}\",\n";
            $entry .= "    model={$model},\n";
            // Ground the model in TODAY (runtime date, evaluated at import) — without
            // it research agents anchor on their training era (see MAF fix).
            // Callable provider: the prompt is used VERBATIM (braces and all) and the
            // parents' outputs are appended from state at call time.
            $promptKey = ADKWorkflowNodes::promptKey($analyzed, (string) $id, 'raw_prompt');
            $entry .= "    instruction=_agent_instruction(" . PythonEmitHelpers::pyStr($instr) . ", {$parentKeysPy}"
                . ($promptKey === 'raw_prompt' ? '' : ", \"{$promptKey}\"") . "),\n";
            $entry .= "    tools={$toolsPy},\n";
            if ($schemaOnAgent) {
                $entry .= "    output_schema={$schemaPy},   # the node's output schema\n";
            }
            // Emit the agent-form values verbatim — never override a form-stated
            // parameter. If a value is invalid for a model (e.g. Kimi K2 requires
            // temperature 0.6), that's surfaced to the user to fix in the form.
            if ($menu !== null) {
                $entry .= "    after_tool_callback=_end_after_route,\n";
            }
            if ($ag['temperature'] !== null || $ag['max_tokens'] !== null || $menu !== null) {
                $kwargs = [];
                if ($ag['temperature'] !== null) {
                    $kwargs[] = "temperature=" . json_encode($ag['temperature']);
                }
                if ($ag['max_tokens'] !== null) {
                    $kwargs[] = "max_output_tokens=" . json_encode($ag['max_tokens']);
                }
                if ($menu !== null) {   // the model must call route_to (LiteLlm: tool_choice "required")
                    $kwargs[] = 'tool_config=types.ToolConfig(function_calling_config=types.FunctionCallingConfig('
                        . 'mode="ANY", allowed_function_names=["route_to"]))';
                }
                $entry .= "    generate_content_config=types.GenerateContentConfig(" . implode(", ", $kwargs) . "),\n";
            }
            // CONTEXT ISOLATION: without this, agents in the shared
            // SequentialAgent session inherit every PRIOR agent's full
            // conversation — including raw MCP tool payloads. A 1MB news-feed
            // fetch upstream blew a downstream compiler past Anthropic's 200k
            // window ("prompt is too long: 284915 tokens"). Data flows between
            // nodes ONLY through the {node_<id>} state placeholders.
            $entry .= "    include_contents='none',\n";
            $entry .= "    output_key=\"{$agentOutKey}\",\n";
            $entry .= ")";

            $prev      = "node_{$id}_agent";
            $subAgents = ["node_{$id}_agent"];
            if ($hasSkills) {
                foreach ($skills as $k => $skill) {
                    $stepNo  = $k + 1;
                    $isLast  = ($stepNo === count($skills));
                    $llmVar  = "node_{$id}_skill_{$stepNo}_llm";       // the skill's LLM turn
                    $capVar  = "node_{$id}_skill_{$stepNo}";           // capture = the step's output
                    $stepOut = $isLast ? "node_{$id}" : $capVar;       // last capture writes the node key
                    $stepSchema = $isLast && $schema !== null;           // the last skill step carries the schema
                    if (isset($skill['dir'])) {
                        $dir        = addslashes($skill['dir']);
                        $dirLiteral = "\"{$dir}\"";
                        $instrExpr  = "_skill_instruction(\"{$dir}\", \"{$prev}\")";
                        $toolPy     = "[_make_skill_tool(\"{$dir}\")]";
                    } else {
                        $dirLiteral = "\"\""; // inline skill: no dir to look up in the deliverable stash
                        $inlineMd   = PythonEmitHelpers::pyStr((string) $skill['inline']);
                        $instrExpr  = "_skill_instruction(\"\", \"{$prev}\", inline_md={$inlineMd})";
                        $toolPy     = "[]"; // legacy inline skill: no script folder
                    }
                    // (a) the skill's LLM turn: applies the skill to the prior result, runs its script if any.
                    $entry .= "\n\n# Skill step {$stepNo} for node {$id}: LLM applies the skill; capture makes the node output the produced deliverable (else the LLM text).\n";
                    $schemaOnLlm = $stepSchema && $toolPy === '[]';   // a tool-less skill turn: the schema on it
                    $entry .= "{$llmVar} = " . ($schemaOnLlm ? '_SchemaLlmAgent' : 'LlmAgent') . "(\n";
                    $entry .= "    name=\"{$llmVar}\",\n";
                    $entry .= "    model={$model},\n";
                    $entry .= "    instruction={$instrExpr},\n";
                    $entry .= "    tools={$toolPy},\n";
                    if ($schemaOnLlm) {
                        $entry .= "    output_schema={$schemaPy},   # the node's output schema\n";
                    }
                    // Documents flow through this step's OUTPUT (authored text and
                    // tool-call arguments both count) — inherit the node's budget so
                    // provider-default caps don't truncate document-carrying calls.
                    if ($ag['temperature'] !== null || $ag['max_tokens'] !== null) {
                        $skwargs = [];
                        if ($ag['temperature'] !== null) $skwargs[] = "temperature=" . json_encode($ag['temperature']);
                        if ($ag['max_tokens'] !== null)  $skwargs[] = "max_output_tokens=" . json_encode($ag['max_tokens']);
                        $entry .= "    generate_content_config=types.GenerateContentConfig(" . implode(", ", $skwargs) . "),\n";
                    }
                    $entry .= "    include_contents='none',\n";
                    $entry .= "    output_key=\"{$llmVar}\",\n";
                    $entry .= ")";
                    // (b) capture: node output = the produced file (via run_skill_script read_outputs), else the LLM text.
                    if ($stepSchema && !$schemaOnLlm) {
                        // The skill turn has its script tool: no file produced -> a tool-less turn gives its answer
                        // as the schema's JSON; a produced file stays the node output.
                        $structVar = "{$capVar}_schema";
                        $entry .= "\n\n# Output schema for node {$id}: the produced file stays the output; else a tool-less turn gives the skill's answer as the schema's JSON.\n";
                        $entry .= self::schemaTurnPy($structVar, $model, $llmVar, $schemaDescPy, $schemaPy, $ag, $stepOut);
                        $entry .= "\n{$capVar} = _SchemaSkillCaptureAgent(name=\"{$capVar}\", skill_dir={$dirLiteral}, llm_key=\"{$llmVar}\", out_key=\"{$stepOut}\", sub_agents=[{$structVar}])";
                    } else {
                        $entry .= "\n{$capVar} = _SkillCaptureAgent(name=\"{$capVar}\", skill_dir={$dirLiteral}, llm_key=\"{$llmVar}\", out_key=\"{$stepOut}\")";
                    }
                    $subAgents[] = $llmVar;
                    $subAgents[] = $capVar;
                    $prev        = $capVar;   // next skill reads the capture's output
                }
            }
            if ($schemaStep) {
                // The node's final answer as the schema's JSON: a tool-less turn on the node's model and budget,
                // reading the last step's output (the agent's, or the last skill capture's).
                $schemaVar = "node_{$id}_schema";
                $entry .= "\n\n# Output schema for node {$id}: a tool-less turn gives the final answer as the schema's JSON.\n";
                $entry .= self::schemaTurnPy($schemaVar, $model, $prev, $schemaDescPy, $schemaPy, $ag, "node_{$id}");
                $subAgents[] = $schemaVar;
            }
            if ($wrapped) {
                $subList = implode(', ', $subAgents);
                $what = $hasSkills ? 'mandatory skill pipeline (LLM turn + capture per skill)' : 'the output schema turn';
                $entry .= "\n\n# Node {$id}: agent then {$what}; this is what the layering references.\n";
                $entry .= "node_{$id} = SequentialAgent(\n    name=\"node_{$id}\",\n    sub_agents=[{$subList}],\n)";
            }

            $out[(string) $id] = $entry;
        }
        return $out;
    }

    private static function agentsBlock(array $analyzed): string
    {
        return implode("\n\n", self::agentEntries($analyzed));
    }

    /**
     * The node's output schema ({ name, description, strict, schema }, WorkflowGraphAnalyzer), or null. A
     * dispatcher has none: its answer is its route (the editor's routing turn carries no schema either).
     */
    private static function outputSchemaOf(array $analyzed, string $id): ?array
    {
        $schema = $analyzed['agents'][$id]['output_schema'] ?? null;
        if (!is_array($schema) || !is_array($schema['schema'] ?? null)) {
            return null;
        }
        return isset(self::menus($analyzed)[$id]) ? null : $schema;
    }

    /** A tool-less _SchemaLlmAgent turn on the node's model and budget: $inputKey's answer as the schema's JSON, to $outKey. */
    private static function schemaTurnPy(string $var, string $model, string $inputKey, string $descPy, string $schemaPy, array $ag, string $outKey): string
    {
        $py  = "{$var} = _SchemaLlmAgent(\n";
        $py .= "    name=\"{$var}\",\n";
        $py .= "    model={$model},\n";
        $py .= "    instruction=_StructuredAnswer.instruction(\"{$inputKey}\", {$descPy}),\n";
        $py .= "    tools=[],\n";
        $py .= "    output_schema={$schemaPy},   # the node's output schema\n";
        if ($ag['temperature'] !== null || $ag['max_tokens'] !== null) {
            $kw = [];
            if ($ag['temperature'] !== null) $kw[] = "temperature=" . json_encode($ag['temperature']);
            if ($ag['max_tokens'] !== null)  $kw[] = "max_output_tokens=" . json_encode($ag['max_tokens']);
            $py .= "    generate_content_config=types.GenerateContentConfig(" . implode(", ", $kw) . "),\n";
        }
        $py .= "    include_contents='none',\n";
        $py .= "    output_key=\"{$outKey}\",\n";
        return $py . ")";
    }

    /** The Python expression ADK's output_schema gets: the JSON Schema as a dict, shaped for the node's provider. */
    private static function outputSchemaPy(array $schema, string $provider): string
    {
        return '_StructuredAnswer.schema_for(' . PythonEmitHelpers::pyStr($provider) . ', '
            . PythonEmitHelpers::pyLiteral(self::jsonSchemaMaps($schema['schema'])) . ')';
    }

    /** A decoded JSON Schema's empty maps (properties: {} decodes to []) stay maps in the emitted dict. */
    private static function jsonSchemaMaps(mixed $node): mixed
    {
        if (!is_array($node)) {
            return $node;
        }
        $out = [];
        foreach ($node as $k => $v) {
            $out[$k] = in_array($k, ['properties', '$defs', 'definitions', 'patternProperties'], true) && $v === []
                ? new \stdClass() : self::jsonSchemaMaps($v);
        }
        return $out;
    }

    /** _StructuredAnswer (the schema per provider, the structuring turn's prompt) and _SchemaLlmAgent. */
    private static function outputSchemaBlock(bool $withSkills): string
    {
        // After the skill runtime (it subclasses _SkillCaptureAgent): only when the workflow has skill steps.
        $skillCapture = !$withSkills ? '' : <<<'PY'


class _SchemaSkillCaptureAgent(_SkillCaptureAgent):
    """The last skill step of a node with an output schema, when the skill turn has its script tool: the file the
    skill produced stays the node output (as the editor keeps a step's declared document); otherwise its
    sub-agent, a tool-less turn with the schema, gives the skill's answer as the schema's JSON."""

    async def _run_async_impl(self, ctx):
        if _LAST_SKILL_OUTPUTS.get(self.skill_dir):
            async for event in super()._run_async_impl(ctx):
                yield event
            return
        _LAST_SKILL_OUTPUTS.pop(self.skill_dir, None)
        async for event in self.sub_agents[0].run_async(ctx):
            yield event
PY;
        return <<<'PY'
class _StructuredAnswer:
    """A node's output schema, applied through ADK's LlmAgent(output_schema=...): ADK sends the JSON Schema to the
    provider (Gemini: response schema; Claude / OpenAI through LiteLLM: response_format json_schema) and parses the
    answer. A node with tools or skill steps gets a last, tool-less turn (instruction() below) that carries the
    schema."""

    # The fields google-genai's Schema takes (it inlines $defs / $ref itself); any other JSON Schema keyword
    # ($schema, $id, oneOf...) makes it refuse the whole schema.
    GENAI_KEYS = frozenset({f.alias or n for n, f in types.Schema.model_fields.items()} | {"$ref", "$defs"})
    MAPS = ("properties", "$defs", "defs")   # name -> schema: the names are data, not keywords

    @classmethod
    def schema_for(cls, provider: str, schema: dict) -> dict:
        """The schema as the node's model takes it: Gemini (native) gets google-genai's subset, the rest as is."""
        schema = cls._one_type(schema)
        match (provider or "").lower():
            case "gemini" | "google" | "google-genai":
                return cls._genai(schema)
            case _:
                return schema

    @classmethod
    def _one_type(cls, node):
        """"type": ["string", "null"] as the equivalent anyOf of one type each. LlmAgent checks output_schema
        against google-genai's Schema too, which crashes on a list of types (AttributeError, not a validation
        error), whatever the provider."""
        if isinstance(node, list):
            return [cls._one_type(v) for v in node]
        if not isinstance(node, dict):
            return node
        node = {key: cls._one_type(value) for key, value in node.items()}
        kinds = node.get("type")
        if not isinstance(kinds, list):
            return node
        rest = {key: value for key, value in node.items() if key != "type"}
        branches = [{"type": "null"} if kind == "null" else {**rest, "type": kind} for kind in kinds]
        return branches[0] if len(branches) == 1 else {"anyOf": branches}

    @classmethod
    def _genai(cls, node):
        if isinstance(node, list):
            return [cls._genai(v) for v in node]
        if not isinstance(node, dict):
            return node
        out = {}
        for key, value in node.items():
            if key not in cls.GENAI_KEYS:
                continue
            if key in cls.MAPS and isinstance(value, dict):
                out[key] = {name: cls._genai(sub) for name, sub in value.items()}
            else:
                out[key] = cls._genai(value)
        return out

    @staticmethod
    def instruction(input_key: str, description: str = ""):
        """The structuring turn's prompt (a callable, used verbatim): the previous step's answer, as the schema's JSON."""
        def _instr(ctx):
            return ("Give the ANSWER below as JSON that follows the required output schema"
                    + (" (" + description + ")" if description else "") + ". Keep its content and its language; "
                    "do not add facts or commentary.\n\n=== ANSWER ===\n" + str(ctx.state.get(input_key, "")))
        return _instr

    @staticmethod
    def as_text(value) -> str:
        """The node output: the parsed answer as JSON text (what the next node, the Output node and the run read)."""
        return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)


class _SchemaLlmAgent(LlmAgent):
    """An LlmAgent with an output_schema whose output_key holds JSON TEXT: ADK stores the parsed answer (a dict);
    the nodes of this workflow exchange text. The final event carries the same text."""

    async def _run_async_impl(self, ctx):
        try:
            async for event in super()._run_async_impl(ctx):
                delta = event.actions.state_delta if event.actions else None
                if event.author == self.name and delta and self.output_key in delta:
                    text = _StructuredAnswer.as_text(delta[self.output_key])
                    delta[self.output_key] = text
                    if event.content and event.content.parts:
                        event.content = types.Content(role="model", parts=[types.Part(text=text)])
                yield event
        except ValueError as e:
            if not str(e).startswith("Invalid JSON"):
                raise
            raise RuntimeError(f"{self.name}: the answer is not the JSON its output schema asks for ({e})") from e
PY . $skillCapture;
    }

    /**
     * The _PassThroughAgent class definition — a non-LLM fan-in used by output
     * nodes. Emitted once, before the output nodes that instantiate it. Verified
     * against google-adk 2.3.0: a custom BaseAgent yielding a content Event with
     * turn_complete=True is captured by run_workflow()'s is_final_response() loop.
     */
    private static function passThroughAgentBlock(): string
    {
        return <<<'PY'
class _PassThroughAgent(BaseAgent):
    """Output (fan-in) node: emit the parent(s) result VERBATIM -- no LLM -- so
    formatting such as HTML is preserved. A single parent is passed through
    unchanged; multiple parents are joined with a separator. (An LlmAgent here
    would re-summarise the parent and lose its original formatting, e.g. turning
    a finished HTML report back into plain markdown.)
    """
    source_keys: list = []
    took: dict = {}   # parent key -> [route key, exits leading here]: a code parent counts only through the exit it took

    async def _run_async_impl(self, ctx):
        st = ctx.session.state
        keys = [k for k in self.source_keys if k not in self.took or st.get(self.took[k][0]) in self.took[k][1]]
        vals = [str(st.get(k, "")) for k in keys]
        vals = [v for v in vals if v]
        text = vals[0] if len(vals) == 1 else "\n\n---\n\n".join(vals)
        yield Event(
            author=self.name,
            content=types.Content(role="model", parts=[types.Part(text=text)]),
            actions=EventActions(state_delta={self.name: text}),
            turn_complete=True,
        )
PY;
    }

    /**
     * The _PlaybookAgent class definition — a playbook node inside ADK's graph.
     *
     * The interpreter is not an ADK agent and must not be one: it runs its own
     * tool loop (native verbs, gates, bound #Actions). ADK's job is only to
     * schedule it in the right place and to publish its transcript into
     * session.state under the node's key, so downstream agents read it through
     * the same {node_<id>} placeholder as any other parent.
     */
    private static function playbookAgentBlock(): string
    {
        return <<<'PY'
class _PlaybookAgent(BaseAgent):
    """Runs one playbook node and publishes its transcript as the node output."""
    node_id: str = ""
    source_keys: list = []     # parent state keys, in canvas order

    async def _run_async_impl(self, ctx):
        pb = PLAYBOOKS[self.node_id]
        parents = [("parent", str(ctx.session.state.get(k, ""))) for k in self.source_keys]
        request = _pb_request_text(parents, ctx.session.state.get("user_prompt", ""))
        text = await run_playbook_node(pb, request)
        # The editor's exits: a run that resolved takes "done", any other "failed" (a _Gate reads route_<id>).
        route = "done" if text.rstrip().endswith("[playbook run: resolved]") else "failed"
        yield Event(
            author=self.name,
            content=types.Content(role="model", parts=[types.Part(text=text)]),
            actions=EventActions(state_delta={"node_" + self.node_id: text, "route_" + self.node_id: route}),
            turn_complete=True,
        )
PY;
    }

    /** One `node_<id> = _PlaybookAgent(...)` per playbook node. */
    /** One entry per node id (the package puts each in its own file); playbookInstancesBlock() joins them. */
    public static function playbookInstancesEntries(array $analyzed): array
    {
        $out = [];
        foreach ((array) ($analyzed['playbooks'] ?? []) as $pid => $pd) {
            $pid  = (string) $pid;
            $keys = [];
            foreach ((array) ($analyzed['parents'][$pid] ?? []) as $p) {
                $p = (string) $p;
                // Only parents that actually write a state key can be read back.
                if (isset($analyzed['agents'][$p]) || isset($analyzed['playbooks'][$p]) || isset($analyzed['code'][$p])
                    || isset(ADKWorkflowNodes::passthroughs($analyzed)[$p])) {
                    $keys[] = '"node_' . $p . '"';
                }
            }
            $entry  = "# Playbook node {$pid} -- " . str_replace(["\n", '"'], [' ', "'"], (string) $pd['display']) . "\n";
            $entry .= "node_{$pid} = _PlaybookAgent(\n";
            $entry .= "    name=\"node_{$pid}\",\n";
            $entry .= "    node_id=\"{$pid}\",\n";
            $entry .= self::promptKeyArg($analyzed, $pid);
            $entry .= '    source_keys=[' . implode(', ', $keys) . "],\n";
            $entry .= ")";
            $out[(string) $pid] = $entry;
        }
        return $out;
    }

    private static function playbookInstancesBlock(array $analyzed): string
    {
        return implode("\n\n", self::playbookInstancesEntries($analyzed));
    }

    /** A dispatcher's chooser: its route_to tool and the callback that ends its turn once it was called. */
    private static function routeToolBlock(): string
    {
        return <<<'PY'
def _route_tool(names: list) -> FunctionTool:
    """A dispatcher's only tool, over its menu's names (the server's DispatchRouting::toolDefinition)."""
    def route_to(target: str, notes: str = "") -> dict:
        return {"status": "routed"}

    route_to.__doc__ = ("REQUIRED tool to hand the request to exactly one downstream agent. "
                        "Pick the agent whose role matches the request. Available targets: " + ", ".join(names)
                        + ". The chosen agent receives the original request, plus your notes.")
    return FunctionTool(func=route_to)


def _end_after_route(tool, args, tool_context, tool_response):
    """The chooser's turn ends with its call: the call is forced, so ADK would otherwise ask the model again."""
    tool_context.actions.skip_summarization = True
    return None

PY;
    }

    /**
     * The _DispatcherAgent class definition — a DISPATCHER node's menu.
     *
     * A dispatcher's outgoing edges are a CHOICE, not a fan-out: the node names
     * one child and only that child runs (twin of LangGraph's dispatcher, whose Flow
     * skips the other children, and of DispatchRouting in the PHP runner). The menu children are nested as
     * this agent's sub_agents rather than left in their topological layer, so
     * ADK never schedules the ones that were not picked — an agent has exactly
     * one parent in ADK, which is also why rootBlock() must drop them from the
     * layer it would otherwise wrap in a ParallelAgent.
     *
     * sub_agents[0] is the dispatcher's own LlmAgent (the chooser); the rest are
     * the menu, addressed by agent name.
     */
    private static function dispatcherAgentBlock(): string
    {
        return <<<'PY'
class DispatcherFailed(RuntimeError):
    """A dispatcher that chose no branch, or whose model or decision model failed: the run fails with its message."""


def _dispatcher_failure(error: BaseException) -> "DispatcherFailed | None":
    """The DispatcherFailed in `error` (ADK's ParallelAgent hands it on inside an ExceptionGroup), else None."""
    match error:
        case DispatcherFailed():
            return error
        case _:
            return next((f for f in map(_dispatcher_failure, getattr(error, "exceptions", ())) if f), None)


def _routed_words(sender: str, name: str, notes: str) -> str:
    """What the chosen child's instruction ends with (the server's routedPrompt)."""
    return ("## Routed request\n"
            f'The dispatcher "{sender}" reviewed this request and routed it to you, "{name}", '
            f'because it falls under your responsibility. Handle it yourself as "{name}". '
            "Do not redirect the requester to another department or agent, and do not ask who should handle it."
            + (f"\nNotes from the dispatcher: {notes}" if notes else ""))


class _DispatcherAgent(BaseAgent):
    """DISPATCHER node: run the chooser, then run ONLY the child it routed to.

    The chooser is forced to call route_to; the choice is read from that call, never from its text. state[route_key]
    becomes what the chosen child reads: this node's task plus the chooser's notes. No call naming a menu target, a
    model error or a decision model error fails the run (DispatcherFailed).
    """
    route_key: str = ""
    node_id: str = ""        # the dispatcher's node id and canvas name, for its run events
    display: str = ""
    routing_mode: str = ""   # "llm", a decision provider key, or "" (the first provider with a key set, else llm)
    decision: list = []      # the decision providers compiled in: [{provider, protocol, url, model, key_env, url_env}]
    decision_question: str = ""
    min_confidence: float = 0.6
    unclear_branch: str = ""   # the branch (by name) a not-classified request goes to; "" = stop there
    task_keys: list = []     # [[parent state key, parent name]] in canvas order, Start left out; "" = a workflow's entry
    menu: list = []          # [[child_id, display_name, agent_name], ...] in edge order

    def _router(self, provider: str):
        """The decision adapter for one compiled provider, None when it was not compiled in or has no adapter."""
        c = next((c for c in self.decision if c["provider"] == provider), None)
        cls = DECISION_ADAPTERS.get(c["protocol"]) if c else None
        return cls(key_env=c["key_env"], url_env=c["url_env"], url=c["url"], model=c["model"]) if cls else None

    def _mode(self) -> str:
        """"llm", or the decision provider this run routes with (GraphWorkflowRunner's rule): a key routes with
        that provider only (no model fallback); unset takes the first compiled provider whose key is set."""
        if self.routing_mode:
            return self.routing_mode
        for c in self.decision:
            r = self._router(c["provider"])
            if r is not None and r.available():
                return c["provider"]
        return "llm"

    def _task(self, st) -> str:
        """What the dispatcher was given, as the interpreter words it: "Do your job on the following input:" and its
        parents' outputs on this run under "## <name>", or the request alone when only Start led here."""
        parts = [(name, str(st.get(key, ""))) for key, name in self.task_keys]
        parts = [(name, text) for name, text in parts if text.strip()]
        request = str(st.get("user_prompt", ""))
        if not any(name for name, _ in parts):
            return "\n\n".join(text for _, text in parts) or request
        return "Do your job on the following input:\n\n" + "\n\n".join(
            f"## {name}\n{text}" if name else text for name, text in parts)

    def _chosen(self, calls: list) -> tuple:
        """(menu entry, notes) of the first route_to call naming a menu target; (None, "") when there is none."""
        for call in calls:
            if call.name != "route_to":
                continue
            args = call.args or {}
            want = str(args.get("target", "")).strip().lower()
            entry = next((e for e in self.menu if str(e[1]).strip().lower() == want), None)
            if entry is not None:
                return entry, str(args.get("notes", "") or "").strip()
        return None, ""

    def _unrouted(self) -> str:
        return (f'Error: dispatcher "{self.display}" did not route the request. '
                f"Expected a route_to call with target in [{', '.join(str(e[1]) for e in self.menu)}].")

    def _fail(self, msg: str):
        """Close the node as failed and fail the run with `msg`."""
        print(f"[node] [{self.name}] \u26a0 {msg}", flush=True)
        _rec_node_complete(self.node_id, self.display, "agent", success=False, output=msg, error=msg)
        raise DispatcherFailed(msg)

    def _routed(self, chosen, text: str, notes: str = "") -> dict:
        """The state a route leaves: what the chosen child reads, which child it is (the _Gate of a child with
        other parents too) and the routed-request words its instruction ends with."""
        words = "\n\n" + _routed_words(self.display, str(chosen[1]), notes)
        return {self.route_key: text, "route_" + self.node_id: str(chosen[0]), "routed_node_" + str(chosen[0]): words}

    def _child(self, chosen):
        """The chosen child nested here; None for one that runs in its own layer."""
        return next((a for a in self.sub_agents[1:] if a.name == str(chosen[2])), None)

    async def _run_async_impl(self, ctx):
        _rec_node_start(self.node_id, self.display, "agent")
        mode = self._mode()
        if mode != "llm":
            async for ev in self._run_decision(ctx, mode):
                yield ev
            return
        calls = []
        try:
            async for ev in self.sub_agents[0].run_async(ctx):
                calls += ev.get_function_calls()
                yield ev
        except Exception as e:   # no key, a timeout: the run fails with this error
            self._fail(f"Error: {str(e) or type(e).__name__}")
        chosen, notes = self._chosen(calls)
        if chosen is None:
            self._fail(self._unrouted())
        text = self._task(ctx.session.state) + (f"\n\n## Dispatcher notes\n{notes}" if notes else "")
        print(f"[node] [{self.name}] routed to {str(chosen[1])!r}"
              + (f" -- notes: {notes[:120]!r}" if notes else ""), flush=True)
        yield Event(
            author=self.name,
            content=types.Content(role="model", parts=[types.Part(text=text)]),
            actions=EventActions(state_delta=self._routed(chosen, text, notes)),
        )
        _rec_node_complete(self.node_id, self.display, "agent", output=text,
                           route={"id": str(chosen[0]), "name": str(chosen[1])})
        picked = self._child(chosen)
        if picked is not None:
            async for ev in picked.run_async(ctx):
                yield ev

    async def _run_decision(self, ctx, key: str):
        """Decision model `key` only (no LLM turn): routed -> that child; unclear / low confidence -> the
        unclear branch when set, else the run stops here ("Not classified"); anything else fails it (Error)."""
        st = ctx.session.state
        task = self._task(st)
        targets = [{"id": str(e[0]), "name": str(e[1]), "description": ""} for e in self.menu]
        router = self._router(key)
        if router is None:
            res = DecisionResult("unavailable", reason=f"'{key}' is not an available decision provider")
        else:
            try:
                res = await asyncio.wait_for(asyncio.to_thread(router.route, task, targets, self.decision_question,
                                                               self.min_confidence), router.TIMEOUT_S + 1)
            except Exception as e:   # a timeout included: an 'error' outcome (did not route)
                res = DecisionResult("error", reason=f"{type(e).__name__}: no answer within {router.TIMEOUT_S + 1}s"
                                     if isinstance(e, asyncio.TimeoutError) else str(e))
        conf = f"{res.confidence:.2f}" if res.confidence is not None else "?"
        not_classified = res.outcome in ("unclear", "low_confidence")
        chosen = None
        if res.outcome == "routed":
            chosen = next((e for e in self.menu if str(e[0]) == str(res.target["id"])), None)
            print(f"[node] [{self.name}] {key} routed to {res.target['name']!r} (confidence {conf}, {res.ms}ms, no LLM turn)",
                  flush=True)
        elif not_classified and self.unclear_branch:
            chosen = next((e for e in self.menu if str(e[1]) == self.unclear_branch), None)
            if chosen is not None:
                print(f"[node] [{self.name}] {key} did not classify ({res.outcome}: {res.reason}{'' if res.outcome == 'low_confidence' else f', confidence {conf}'})"
                      f" -- sent to the unclear branch {self.unclear_branch!r}", flush=True)
        if chosen is None:
            msg = (f'{"Not classified" if not_classified else "Error"}: dispatcher "{self.display}" did not route the '
                   f"request ({key}: {res.outcome}: {res.reason}).")
            if not not_classified:
                self._fail(msg)
            print(f"[node] [{self.name}] \u26a0 {msg}", flush=True)
            _RUN["unrouted"] = msg
            _rec_node_complete(self.node_id, self.display, "agent", success=True, output=msg)
            yield Event(
                author=self.name,
                content=types.Content(role="model", parts=[types.Part(text=msg)]),
                actions=EventActions(state_delta={self.route_key: msg}),
                turn_complete=True,
            )
            return
        _rec_node_complete(self.node_id, self.display, "agent", output=task,
                           route={"id": str(chosen[0]), "name": str(chosen[1])})
        yield Event(
            author=self.name,
            content=types.Content(role="model", parts=[types.Part(text=task)]),
            actions=EventActions(state_delta=self._routed(chosen, task)),
        )
        picked = self._child(chosen)
        if picked is not None:
            async for ev in picked.run_async(ctx):
                yield ev
PY;
    }

    /**
     * Emit each `output` node as a non-LLM _PassThroughAgent that forwards its
     * parent(s) output from session.state verbatim (single parent = pass-through,
     * multiple = joined), preserving formatting like HTML. Returns '' when the
     * workflow has no output nodes.
     */
    /** One entry per node id (the package puts each in its own file); outputConsolidatorsBlock() joins them. */
    public static function outputConsolidatorsEntries(array $analyzed): array
    {
        $out = [];
        foreach ($analyzed['byId'] as $id => $node) {
            $id = (string) $id;
            if (WorkflowGraphAnalyzer::typeOf($node) !== 'output') {
                continue;
            }
            $parents = $analyzed['parents'][$id] ?? [];
            $keys = [];
            foreach ($parents as $p) {
                $keys[] = '"node_' . $p . '"';
            }
            $took = self::tookExits($analyzed, $id);
            $keysPy = '[' . implode(', ', $keys) . ']';
            $tookPy = $took === [] ? '' : ', took=' . PythonEmitHelpers::jsonToPython((object) $took);

            $entry  = "# Output (fan-in) node {$id} -- forwards its parent(s) result verbatim (no LLM),\n";
            $entry .= "# so formatting such as HTML is preserved. Single parent = pass-through.\n";
            $entry .= "node_{$id} = _PassThroughAgent(name=\"node_{$id}\", source_keys={$keysPy}{$tookPy})";
            $out[(string) $id] = $entry;
        }
        return $out;
    }

    private static function outputConsolidatorsBlock(array $analyzed): string
    {
        return implode("\n\n", self::outputConsolidatorsEntries($analyzed));
    }

    /**
     * One `node_<id>__dispatch = _DispatcherAgent(...)` per dispatcher node: the
     * chooser followed by its menu, all nested as sub_agents. Returns '' when
     * the workflow has no dispatcher.
     */
    private static function dispatcherInstancesBlock(array $analyzed): string
    {
        $menus = self::menus($analyzed);
        $nested = self::nestedTargets($analyzed);
        $out = [];
        foreach (array_keys($menus) as $did) {
            self::dispatcherEntry($analyzed, $menus, $nested, (string) $did, $out);
        }
        return implode("\n\n", $out);
    }

    /** Appends $did's wrapper to $out, after those of the dispatchers nested in its menu (Python defines them first). */
    private static function dispatcherEntry(array $analyzed, array $menus, array $nested, string $did, array &$out): void
    {
        if (isset($out[$did])) {
            return;
        }
        $entries = [];
        $subs    = ["node_{$did}"];
        $gated   = false;
        foreach ($menus[$did] as $t) {
            $cid = (string) $t['id'];
            $agent = '';   // runs in its own layer, behind a _Gate
            if (($nested[$cid] ?? null) === $did) {
                if (isset($menus[$cid])) {
                    self::dispatcherEntry($analyzed, $menus, $nested, $cid, $out);
                }
                $agent = isset($menus[$cid]) ? "node_{$cid}__dispatch" : "node_{$cid}";
                if (ADKWorkflowNodes::isInside($analyzed, $cid)) {
                    $agent = "wf_{$cid}";
                }
                $subs[] = $agent;
            } else {
                $gated = true;
            }
            $entries[] = '[' . PythonEmitHelpers::pyStr($cid) . ', '
                . PythonEmitHelpers::pyStr((string) $t['name']) . ', '
                . PythonEmitHelpers::pyStr($agent) . ']';
        }
        $taskKeys = [];
        $pass = ADKWorkflowNodes::passthroughs($analyzed);
        foreach ((array) ($analyzed['parents'][$did] ?? []) as $p) {
            // Start is left out: alone it gives the request, beside others it adds nothing.
            $name = match (true) {
                isset($analyzed['agents'][$p]), isset($analyzed['code'][$p]), isset($analyzed['playbooks'][$p])
                    => CompiledRuntimeEmit::displayName($analyzed, (string) $p),
                isset($pass[(string) $p]) => $pass[(string) $p]['role'] === 'entry' ? '' : ADKWorkflowNodes::sourceName($analyzed, (string) $p),
                default => null,
            };
            if ($name !== null) {
                $taskKeys[] = '["node_' . $p . '", ' . PythonEmitHelpers::pyStr($name) . ']';
            }
        }
        $taskKeysPy = '[' . implode(', ', $taskKeys) . ']';
        $entry  = "# DISPATCHER {$did}: the chooser plus its menu. Only the child it names runs;\n";
        $entry .= "# the others are never scheduled (they are NOT in a layer of their own).\n";
        if ($gated) {
            $entry .= "# A child with other parents too (agent \"\") runs in its layer, gated on this dispatcher's route.\n";
        }
        $entry .= "node_{$did}__dispatch = _DispatcherAgent(\n";
        $entry .= "    name=\"node_{$did}__dispatch\",\n";
        $entry .= "    route_key=\"node_{$did}\",\n";
        $entry .= "    node_id=\"{$did}\",\n";
        $entry .= self::promptKeyArg($analyzed, $did);
        $entry .= '    display=' . PythonEmitHelpers::pyStr(CompiledRuntimeEmit::displayName($analyzed, $did)) . ",\n";
        $dec = $analyzed['decisions'][$did] ?? null;
        if ($dec !== null) {
            $entry .= '    routing_mode=' . PythonEmitHelpers::pyStr($dec['routing_mode']) . ",\n";
            $entry .= '    decision=' . ($dec['decision'] === [] ? '[]' : PythonEmitHelpers::jsonToPython($dec['decision'])) . ",\n";
            $entry .= '    decision_question=' . PythonEmitHelpers::pyStr($dec['decision_question']) . ",\n";
            $entry .= '    min_confidence=' . var_export((float) $dec['min_confidence'], true) . ",\n";
            $entry .= '    unclear_branch=' . PythonEmitHelpers::pyStr($dec['unclear_branch']) . ",\n";
        }
        $entry .= "    task_keys={$taskKeysPy},\n";
        $entry .= "    menu=[" . implode(', ', $entries) . "],\n";
        $entry .= "    sub_agents=[" . implode(', ', $subs) . "],\n";
        $entry .= ")";
        if (ADKWorkflowNodes::isInside($analyzed, $did)) {
            $entry .= "\n" . ADKWorkflowNodes::wrapper($analyzed, $did, "node_{$did}__dispatch", true);
        }
        $out[$did] = $entry;
    }

    /**
     * Build `root_agent = SequentialAgent(...)` from the topological layers.
     *
     * Layer 0 (start node) is skipped because the start node only seeds state
     * and is not itself an LlmAgent.  For each subsequent layer:
     *  - Collect `node_<id>` var names of runnable nodes (agent / agent-template / output).
     *  - A layer with exactly one runnable → use that var directly.
     *  - A layer with >1 runnables → wrap in ParallelAgent.
     * Empty layers (all structural nodes) are skipped.
     */
    private static function rootBlock(array $analyzed): string
    {
        $isRunnable = function (string $id) use ($analyzed): bool {
            $t = WorkflowGraphAnalyzer::typeOf($analyzed['byId'][$id]);
            // 'playbook' is here because the target runs playbook nodes now: a
            // node missing from this list is silently dropped from root_agent.
            return in_array($t, ['agent', 'agent-template', 'output', 'playbook', 'code', 'passthrough'], true);
        };
        // A dispatcher owns its menu (see dispatcherInstancesBlock): the wrapper
        // stands in for the dispatcher node, and the children it may pick are
        // NOT layer members -- ADK gives an agent exactly one parent, and
        // leaving them in a ParallelAgent is precisely the fan-out a dispatcher
        // is not.
        $menus = self::menus($analyzed);
        $nested = self::nestedTargets($analyzed);
        $layerExprs = [];
        foreach ($analyzed['layers'] as $k => $layer) {
            $vars = [];
            foreach ($layer as $id) {
                $id = (string) $id;
                if (isset($nested[$id])) {
                    continue;
                }
                if ($isRunnable($id)) {
                    $var = isset($menus[$id]) ? "node_{$id}__dispatch" : "node_{$id}";
                    if (ADKWorkflowNodes::isInside($analyzed, $id)) {
                        $var = "wf_{$id}";
                    }
                    $rules = self::gateRules($analyzed, $id);
                    if ($rules !== null) {
                        $when = '[' . implode(', ', array_map(fn($r) => '[' . implode(', ', array_map([PythonEmitHelpers::class, 'pyStr'], $r)) . ']', $rules)) . ']';
                        $var = "_Gate(name=\"gate_{$id}\", when={$when}, sub_agents=[{$var}])";
                    }
                    $vars[] = $var;
                }
            }
            if (!$vars) {
                continue;
            }
            if (count($vars) === 1) {
                $layerExprs[] = $vars[0];
            } else {
                $layerExprs[] = "ParallelAgent(name=\"layer_{$k}\", sub_agents=[" . implode(', ', $vars) . "])";
            }
        }
        $body = implode(",\n    ", $layerExprs);
        return "root_agent = SequentialAgent(\n    name=\"workflow\",\n    sub_agents=[\n    {$body}\n    ],\n)\n"
            . "_attach_recording(root_agent)   # run events for every recorded node (see RUN EVENTS)";
    }

    /**
     * Emit `async def run_workflow(...)` + `if __name__ == "__main__"` block.
     *
     * Key correctness points:
     *  - `await session_service.create_session(...)` — InMemorySessionService.create_session
     *    is a coroutine; missing await causes "coroutine was never awaited".
     *  - State is seeded via InMemorySessionService; user prompt is passed as
     *    a types.Content message to runner.run_async().
     *  - `from google.genai import types` is already in the header; the local
     *    import here is harmless (re-importing a cached module is a no-op).
     *  - run_workflow() RUNS and returns the answer un-stripped; document
     *    extraction and saving belong to __main__ (a conversational turn
     *    through api.py must not write a file per prompt, and the editor
     *    performs the same extraction on the answer it receives). Same split
     *    MAFGenerator::runWorkflowBlock()/entryBlock() makes.
     *
     * Uses explicit string concatenation (column 0, no heredoc ambiguity).
     */
    private static function mainBlock(array $analyzed): string
    {
        $sp = PythonEmitHelpers::pyStr($analyzed['startPrompt']);
        $name = PythonEmitHelpers::pyStr($analyzed['workflow']['name']);
        // The package saves into its own folder (outputs/), as LangGraph's package does.
        $outRoot = !empty($analyzed['package']) ? 'os.path.join(PACKAGE_DIR, "outputs")'
            : 'os.path.expanduser("~/Documents/synergyAI/outputs")';
        $wfId = (int) ($analyzed['workflow']['id'] ?? 0);
        $storageEnabled = !empty($analyzed['outputStorageEnabled']) ? 'True' : 'False';
        $folder = $analyzed['outputFolder'] ?? null;
        $folderPy = ($folder !== null && $folder !== '') ? PythonEmitHelpers::pyStr((string) $folder) : 'None';
        $nodeNames = [];
        foreach (($analyzed['agents'] ?? []) as $nid => $ag) {
            $nodeNames[(string) $nid] = (string) ($ag['name'] ?? ('node ' . $nid));
        }
        foreach (($analyzed['code'] ?? []) as $nid => $cd) {
            $nodeNames[(string) $nid] = (string) $cd['display'];
        }
        foreach (($analyzed['playbooks'] ?? []) as $nid => $pd) {
            $nodeNames[(string) $nid] = (string) $pd['display'];
        }
        $steps = ADKWorkflowNodes::used($analyzed);
        foreach ($nodeNames as $nid => $n) {
            $nodeNames[$nid] = ADKWorkflowNodes::logName($analyzed, (string) $nid, $n);
        }
        foreach (ADKWorkflowNodes::passthroughs($analyzed) as $nid => $p) {
            $nodeNames[(string) $nid] = $p['name'];
        }
        $outputIds = [];
        foreach (($analyzed['byId'] ?? []) as $nid => $node) {
            if (WorkflowGraphAnalyzer::typeOf($node) === 'output') {
                $outputIds[] = (string) $nid;
            }
        }
        $outputIdsPy = PythonEmitHelpers::jsonToPython($outputIds);
        // A dict even when empty (a workflow with no agent node): jsonToPython([]) would be a list.
        $nodeNamesPy = $nodeNames === [] ? '{}' : PythonEmitHelpers::jsonToPython($nodeNames);
        return
            "WORKFLOW_NAME = {$name}\n" .
            "WORKFLOW_ID = {$wfId}\n" .
            // The Start's mode (prompt | cron | watch), its schedule and its event trigger (StartTriggerFacts):
            // the package's listener and CLI read them.
            "START_MODE = " . PythonEmitHelpers::pyStr((string) ($analyzed['startMode'] ?? 'prompt')) . "\n" .
            "DEFAULT_CRON = " . (($analyzed['defaultCron'] ?? null) === null ? 'None' : PythonEmitHelpers::pyStr((string) $analyzed['defaultCron'])) . "\n" .
            "DEFAULT_WATCH = " . (($analyzed['defaultWatch'] ?? null) === null ? 'None'
                : PythonEmitHelpers::jsonToPython(['server' => $analyzed['defaultWatch']['server'], 'tool' => $analyzed['defaultWatch']['tool'],
                    'args' => (object) $analyzed['defaultWatch']['args']])) . "\n" .
            // Named (not just inlined below) so the run server's api.py -- which has
            // no argv of its own -- can import it as the fallback for an empty prompt.
            "DEFAULT_PROMPT = {$sp}\n" .
            "OUTPUT_STORAGE_ENABLED = {$storageEnabled}\n" .
            "OUTPUT_FOLDER = {$folderPy}\n" .
            "NODE_NAMES = {$nodeNamesPy}  # node id -> human name (for readable logs)\n" .
            "OUTPUT_IDS = {$outputIdsPy}  # the Output nodes: named \"Output\" in the logs, not timed in the summary\n" .
            "\n" .
            "async def run_workflow(prompt: str, session: str | None = None) -> str:\n" .
            ($steps ? "    raw_prompt = prompt   # [user_prompt]: the request without the Start's documents\n" : '') .
            "    if START_DOCUMENTS:\n" .
            "        doc_parts = []\n" .
            "        for doc in START_DOCUMENTS:\n" .
            "            name = doc.get(\"name\", \"Document\")\n" .
            "            path = doc.get(\"path\", \"\")\n" .
            "            if path and not os.path.isabs(path):\n" .
            "                path = os.path.join(PACKAGE_DIR, path)   # start_documents/ in the package\n" .
            "            if not path:\n" .
            "                doc_parts.append(f\"### {name}\\n\\n_(no path on attachment record)_\")\n" .
            "                continue\n" .
            "            try:\n" .
            "                md = _convert_doc_to_markdown(path)\n" .
            "                doc_parts.append(f\"### {name}\\n\\n{md}\")\n" .
            "            except Exception as e:\n" .
            "                doc_parts.append(f\"### {name}\\n\\n_(conversion failed: {e})_\")\n" .
            "        if doc_parts:\n" .
            "            prompt = (\n" .
            "                \"## Attached Documents\\n\\n\"\n" .
            "                + \"\\n\\n---\\n\\n\".join(doc_parts)\n" .
            "                + \"\\n\\n---\\n\\n\"\n" .
            "                + prompt\n" .
            "            )\n" .
            "    print(f\"[workflow] {WORKFLOW_NAME} starting\", flush=True)\n" .
            "    print(f\"[workflow] prompt: {prompt[:200]!r}\", flush=True)\n" .
            "    session_service = InMemorySessionService()\n" .
            "    runner = Runner(agent=root_agent, app_name=\"workflow\", session_service=session_service)\n" .
            // Named adk_session, not session: the contract's `session` parameter is
            // in scope here, and a swarm port would need it (resume a conversation)
            // at exactly the point the old local clobbered it.
            // Seed the request into state: a node whose only parent is Start has
            // no {node_<id>} to read, and the playbook interpreter falls back to
            // this key for the REQUEST it is asked to execute.
            "    adk_session = await session_service.create_session(app_name=\"workflow\", user_id=\"local\", state={\"user_prompt\": prompt" . ($steps ? ", \"raw_prompt\": raw_prompt" : '') . "})\n" .
            "    _run_reset()\n" .
            "    if START_NODE:\n" .
            "        _rec_node_start(START_NODE[0], START_NODE[1], \"start\", input=prompt)\n" .
            "        _rec_node_complete(START_NODE[0], START_NODE[1], \"start\", output=prompt)\n" .
            "    outputs = {}   # the Output nodes' answers (the workflow's answer, when it has Output nodes)\n" .
            "    final = \"\"\n" .
            "    t0 = time.monotonic()\n" .
            "    seen = set()\n" .
            "    _t_first, _t_last = {}, {}  # per-node timing for the RUN SUMMARY\n" .
            "    content = types.Content(role=\"user\", parts=[types.Part(text=prompt)])\n" .
            "    try:\n" .
            "        async for event in runner.run_async(user_id=\"local\", session_id=adk_session.id, new_message=content):\n" .
            "            author = getattr(event, \"author\", \"?\")\n" .
            "            if isinstance(author, str) and author.startswith(\"node_\"):\n" .
            "                _nk = author.split(\"_\")[1] if \"_\" in author else author\n" .
            "                _t_first.setdefault(_nk, time.monotonic())\n" .
            "                _t_last[_nk] = time.monotonic()\n" .
            "            if author and author not in seen:\n" .
            "                seen.add(author)\n" .
            "                if isinstance(author, str) and author.startswith(\"node_\"):\n" .
            "                    _ap = author.split(\"_\")\n" .
            "                    _nid = _ap[1] if len(_ap) > 1 else author\n" .
            "                    _kind = \"skill step\" if \"skill\" in author else \"node\"\n" .
            "                    print(f\"[node {_nid}] {NODE_NAMES.get(_nid, 'Output' if _nid in OUTPUT_IDS else _nid)!r} \\u2192 {_kind} active\", flush=True)\n" .
            "                else:\n" .
            "                    print(f\"[node] > {author}\", flush=True)\n" .
            "            parts = (event.content.parts if event.content else None) or []\n" .
            "            for p in parts:\n" .
            "                fc = getattr(p, \"function_call\", None)\n" .
            "                fr = getattr(p, \"function_response\", None)\n" .
            "                if fc is not None:\n" .
            "                    _a = str(getattr(fc, \"args\", \"\"))[:200]\n" .
            "                    print(f\"[tool] -> {fc.name}({_a})\", flush=True)\n" .
            "                elif fr is not None:\n" .
            "                    _r = str(getattr(fr, \"response\", \"\"))[:200]\n" .
            "                    print(f\"[tool] <- {fr.name}: {_r}\", flush=True)\n" .
            "                else:\n" .
            "                    txt = (getattr(p, \"text\", None) or \"\").strip()\n" .
            "                    if txt:\n" .
            "                        print(f\"[{author}] {txt[:240]}\", flush=True)\n" .
            "            if event.is_final_response() and event.content and event.content.parts:\n" .
            "                final = event.content.parts[0].text or final\n" .
            "                if author in OUTPUT_NODE_KEYS:\n" .
            "                    outputs[author] = event.content.parts[0].text or \"\"\n" .
            ($steps ? "        _check_workflow_ends((await session_service.get_session(\n"
                . "            app_name=\"workflow\", user_id=\"local\", session_id=adk_session.id)).state, WORKFLOW_STEPS)\n" : '') .
            "        if OUTPUT_NODE_KEYS:   # the answer: the first Output by node id that answered (the editor's and server's rule)\n" .
            "            final = next((outputs[k] for k in sorted(outputs, key=lambda k: (len(k), k)) if outputs[k]), \"\")\n" .
            "        final = final or _RUN[\"unrouted\"]   # nothing reached the Output: why the dispatcher did not route\n" .
            "        print(f\"[workflow] done in {time.monotonic() - t0:.1f}s, {len(final)} chars\", flush=True)\n" .
            "    except Exception as e:\n" .
            "        for _nid, (_name, _type) in list(_RUN[\"open\"].items()):   # a node that failed mid-run ends as failed\n" .
            "            _rec_node_complete(_nid, _name, _type, success=False, error=f\"{type(e).__name__}: {e}\")\n" .
            (self::menus($analyzed) === []
                ? "        print(\"[workflow] ERROR:\", flush=True)\n"
                    . "        traceback.print_exc()\n"
                    . "        raise\n"
                : "        failed = _dispatcher_failure(e)\n"
                    . "        if failed is None:\n"
                    . "            print(\"[workflow] ERROR:\", flush=True)\n"
                    . "            traceback.print_exc()\n"
                    . "            raise\n"
                    . "        print(f\"[workflow] ERROR: {failed}\", flush=True)   # the dispatcher's message: no traceback\n"
                    . "        raise failed from None\n") .
            "    print(final)\n" .
            "    # Closing RUN SUMMARY (printed LAST): time per node, total wall-clock.\n" .
            "    # Where the document was saved is NOT part of this block: saving belongs\n" .
            "    # to __main__ (see below), so the CLI entry prints that line itself right\n" .
            "    # after this one.\n" .
            "    print(\"\\n\" + \"=\" * 74, flush=True)\n" .
            "    print(\"RUN SUMMARY\", flush=True)\n" .
            "    print(\"-\" * 74, flush=True)\n" .
            "    # Only named agent nodes (skip output pass-throughs: ~0s, no display name).\n" .
            "    _durs = {NODE_NAMES[k]: _t_last[k] - _t_first[k] for k in _t_first if k in _t_last and k in NODE_NAMES}\n" .
            "    if _durs:\n" .
            "        _w = max(len(n) for n in _durs)\n" .
            "        print(\"  Time per node:\", flush=True)\n" .
            "        for _n, _s in sorted(_durs.items(), key=lambda kv: -kv[1]):\n" .
            "            print(f\"    {_n:<{_w}}   {_s:7.1f}s\", flush=True)\n" .
            "    print(f\"  Total wall-clock: {time.monotonic() - t0:.1f}s\", flush=True)\n" .
            "    print(f\"  Final output: {len(final)} chars\", flush=True)\n" .
            "    print(\"=\" * 74, flush=True)\n" .
            "    return final\n" .
            "\n" .
            "# ============================== CLI ENTRY =================================\n" .
            "# Extracting the deliverable and saving it both live HERE, not in\n" .
            "# run_workflow(): the run server calls run_workflow() once per\n" .
            "# conversational turn, and a turn must not write a file per prompt.\n" .
            "# run_workflow() returns the answer UN-STRIPPED for the same reason --\n" .
            "# the editor runs this same extraction on what it receives, so narration\n" .
            "# wrapped around a document (or a second document, which the non-greedy\n" .
            "# regex would discard) must still be there when the answer arrives.\n" .
            (!empty($analyzed['package']) ? self::packageCli($analyzed) :
            "if __name__ == \"__main__\":\n" .
            "    # argparse would fight the prompt's own spaces; the runner\n" .
            "    # passes it space-split; sys.argv[1] alone would keep only the first word.\n" .
            (self::menus($analyzed) === []
                ? "    _text = asyncio.run(run_workflow(\" \".join(sys.argv[1:]) if len(sys.argv) > 1 else {$sp}))\n"
                : "    try:\n"
                    . "        _text = asyncio.run(run_workflow(\" \".join(sys.argv[1:]) if len(sys.argv) > 1 else {$sp}))\n"
                    . "    except DispatcherFailed:   # said by run_workflow\n"
                    . "        sys.exit(1)\n") .
            "    # Honour the Output node's storage setting: when ON, persist the final result\n" .
            "    # where the app stores it (~/Documents/synergyAI/outputs/workflow/ by default,\n" .
            "    # overridable via SYNERGYAI_OUTPUT_ROOT) or the workflow's custom folder; when OFF, skip.\n" .
            "    _saved_path = None\n" .
            "    if OUTPUT_STORAGE_ENABLED:\n" .
            "        import re as _re\n" .
            "        _mm = _re.search(r\"(?is)<!doctype html.*?</html\\s*>\", _text) or _re.search(r\"(?is)<html[\\s>].*?</html\\s*>\", _text)\n" .
            "        if _mm:\n" .
            "            _text = _mm.group(0)  # strip narration/fences around a full HTML doc\n" .
            "            _ext = \"html\"\n" .
            "        else:\n" .
            "            _ext = \"md\"\n" .
            "        _slug = \"\".join(c if c.isalnum() else \"_\" for c in WORKFLOW_NAME).strip(\"_\")[:60] or \"workflow\"\n" .
            "        _ts = time.strftime(\"%Y%m%d-%H%M%S\")\n" .
            "        _root = os.environ.get(\"SYNERGYAI_OUTPUT_ROOT\") or " . $outRoot . "\n" .
            "        if OUTPUT_FOLDER:\n" .
            "            _cf = os.path.expanduser(OUTPUT_FOLDER)\n" .
            "            _save_dir = _cf if os.path.isabs(_cf) else os.path.join(_root, OUTPUT_FOLDER)\n" .
            "        else:\n" .
            "            _save_dir = os.path.join(_root, \"workflow\")\n" .
            "        os.makedirs(_save_dir, exist_ok=True)\n" .
            "        _out = os.path.join(_save_dir, f\"{WORKFLOW_ID}-{_slug}_{_ts}.{_ext}\")\n" .
            "        with open(_out, \"w\", encoding=\"utf-8\") as _f:\n" .
            "            _f.write(_text)\n" .
            "        _saved_path = os.path.abspath(_out)\n" .
            "    if _saved_path:\n" .
            "        print(f\"  Document saved to: {_saved_path}\", flush=True)\n" .
            "    else:\n" .
            "        print(\"  Document not saved (output storage is OFF in the workflow settings) -- \"\n" .
            "              \"the output is printed above.\", flush=True)");
    }

    /**
     * Emit concrete typed FunctionTool functions from TOOL_CATALOG input_schema.
     *
     * For each tool in $analyzed['usedCatalog'] we emit a concrete Python
     * function `_tool_<sanitized>` whose signature is derived from the tool's
     * `input_schema.properties`.  ADK introspects the function signature to
     * build the tool's parameter schema, so a concrete signature is required
     * for the model to pass structured arguments.
     *
     * JSON type → Python hint: string→str, integer→int, number→float,
     * boolean→bool, array→list, object→dict, unknown→str.
     * Required properties have no default; optional properties default to None.
     * Required params are emitted before optional params (Python signature rule).
     * Property names that are not valid Python identifiers are collected into
     * a trailing **extra parameter (rare).
     *
     * A Google-style docstring (description + Args section) is emitted so ADK
     * surfaces per-parameter descriptions to the model.
     *
     * The server URL is baked as a literal per-function (via pyStr()) so no
     * closure binding is needed.
     *
     * `build_tools_from_catalog()` returns a plain dict keyed by the REAL tool
     * name mapping to FunctionTool(<fn>).  When usedCatalog is empty, it
     * returns {}.
     */
    private static function adkToolBuilderBlock(array $analyzed): string
    {
        $typeMap = [
            'string'  => 'str',
            'integer' => 'int',
            'number'  => 'float',
            'boolean' => 'bool',
            'array'   => 'list',
            'object'  => 'dict',
        ];

        $functions      = [];
        $catalogEntries = [];

        foreach ($analyzed['usedCatalog'] as $toolName => $spec) {
            $description = (string) ($spec['description'] ?? $toolName);
            $inputSchema = is_array($spec['input_schema'] ?? null) ? $spec['input_schema'] : [];
            $properties  = is_array($inputSchema['properties'] ?? null)
                            ? (array) $inputSchema['properties'] : [];
            $required    = is_array($inputSchema['required'] ?? null)
                            ? $inputSchema['required'] : [];
            $serverUrl   = (string) ($spec['server_url'] ?? '');

            // Sanitize tool name to a valid Python identifier for the function name.
            $safeName = preg_replace('/[^A-Za-z0-9_]/', '_', $toolName);
            if (preg_match('/^[0-9]/', $safeName)) {
                $safeName = '_' . $safeName;
            }
            $fnName = '_tool_' . $safeName;

            $requiredSet = array_flip($required);

            // Python reserved words: a property named after a keyword cannot be a named
            // parameter (e.g. `def f(in: str)` is a SyntaxError).  Route them to **extra.
            static $pyKeywords = [
                'False' => true, 'None' => true, 'True' => true,
                'and' => true, 'as' => true, 'assert' => true,
                'async' => true, 'await' => true, 'break' => true,
                'class' => true, 'continue' => true, 'def' => true,
                'del' => true, 'elif' => true, 'else' => true,
                'except' => true, 'finally' => true, 'for' => true,
                'from' => true, 'global' => true, 'if' => true,
                'import' => true, 'in' => true, 'is' => true,
                'lambda' => true, 'nonlocal' => true, 'not' => true,
                'or' => true, 'pass' => true, 'raise' => true,
                'return' => true, 'try' => true, 'while' => true,
                'with' => true, 'yield' => true,
            ];

            // Split properties into valid-identifier required vs optional.
            // Properties whose names are not valid Python identifiers OR are Python
            // keywords fall into **extra.
            $validRequired = [];
            $validOptional = [];
            $hasExtra      = false;

            foreach ($required as $pname) {
                $pname = (string) $pname;
                if (!array_key_exists($pname, $properties)) {
                    continue;
                }
                if (preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $pname) && !isset($pyKeywords[$pname])) {
                    $validRequired[$pname] = is_array($properties[$pname]) ? $properties[$pname] : [];
                } else {
                    $hasExtra = true;
                }
            }

            foreach ($properties as $pname => $pspec) {
                $pname = (string) $pname;
                if (isset($requiredSet[$pname])) {
                    continue; // already handled
                }
                if (preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $pname) && !isset($pyKeywords[$pname])) {
                    $validOptional[$pname] = is_array($pspec) ? $pspec : [];
                } else {
                    $hasExtra = true;
                }
            }

            // Build parameter list: required first (no default), optional second (default=None).
            $params = [];
            foreach ($validRequired as $pname => $pspec) {
                $type     = $typeMap[$pspec['type'] ?? ''] ?? 'str';
                $params[] = "{$pname}: {$type}";
            }
            foreach ($validOptional as $pname => $pspec) {
                $type     = $typeMap[$pspec['type'] ?? ''] ?? 'str';
                $params[] = "{$pname}: {$type} = None";
            }
            if ($hasExtra) {
                $params[] = '**extra';
            }

            $paramStr      = implode(', ', $params);
            $allValidProps = array_merge($validRequired, $validOptional);

            // Build Google-style docstring.
            $safeDesc = str_replace('"""', '\\"\\"\\"', $description);
            $doc = "    \"\"\"{$safeDesc}";
            if ($allValidProps) {
                $doc .= "\n\n    Args:";
                foreach ($allValidProps as $pname => $pspec) {
                    $pDesc = (string) ($pspec['description'] ?? '');
                    $doc  .= "\n        {$pname}: {$pDesc}";
                }
            }
            $doc .= "\n    \"\"\"";

            // Build body: assemble _args (omit None optional values), then call MCP.
            $pyUrl  = PythonEmitHelpers::pyStr($serverUrl);
            $pyName = PythonEmitHelpers::pyStr($toolName);

            if ($allValidProps || $hasExtra) {
                $argPairs = [];
                foreach ($allValidProps as $pname => $pspec) {
                    $argPairs[] = "\"{$pname}\": {$pname}";
                }
                if ($hasExtra) {
                    $innerDict = '{' . implode(', ', $argPairs) . '}';
                    $argDict   = "{**{$innerDict}, **extra}";
                } else {
                    $argDict = '{' . implode(', ', $argPairs) . '}';
                }
                $body  = "    _args = {k: v for k, v in {$argDict}.items() if v is not None}\n";
                $body .= "    return _call_mcp_tool({$pyUrl}, {$pyName}, _args)";
            } else {
                // No properties — empty-schema tool; pass empty dict.
                $body = "    return _call_mcp_tool({$pyUrl}, {$pyName}, {})";
            }

            $functions[]      = "def {$fnName}({$paramStr}) -> str:\n{$doc}\n{$body}";
            $pyToolName       = PythonEmitHelpers::pyStr($toolName);
            $catalogEntries[] = "        {$pyToolName}: FunctionTool({$fnName})";
        }

        // Emit concrete _tool_* functions at module scope before build_tools_from_catalog.
        $out = '';
        if ($functions) {
            $out .= implode("\n\n", $functions) . "\n\n";
        }

        // build_tools_from_catalog always present; returns {} when no tools.
        if ($catalogEntries) {
            $out .= "def build_tools_from_catalog() -> dict:\n";
            $out .= "    return {\n";
            $out .= implode(",\n", $catalogEntries) . ",\n";
            $out .= "    }";
        } else {
            $out .= "def build_tools_from_catalog() -> dict:\n";
            $out .= "    return {}";
        }

        return $out;
    }
}
