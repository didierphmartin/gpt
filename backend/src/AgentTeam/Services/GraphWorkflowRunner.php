<?php

declare(strict_types=1);

namespace AgentTeam\Services;

use AgentTeam\Models\Workflow;
use PDO;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Services\DecisionKeyResolver;
use Quantis\AIPortfolioAssistant\Services\DecisionRouters;
use Quantis\AIPortfolioAssistant\Services\DecisionUsage;
use Quantis\AIPortfolioAssistant\Services\UsageLogger;
use Quantis\AIPortfolioAssistant\Providers\ProviderRequestFactory;

/**
 * Graph Workflow Runner
 *
 * Executes workflows defined as a graph (nodes + edges) from the visual editor.
 * Traverses from Start node through agent nodes to Output node.
 */
class GraphWorkflowRunner
{
    private PDO $db;
    private AgentRepository $agentRepository;
    private AgentRunner $agentRunner;
    private WorkflowGraphRepository $graphRepository;
    private array $config;
    private ?WorkflowOutputStorage $outputStorage = null;
    private ?WorkflowSchemaRepository $schemaRepository = null;
    private ?ParallelAgentExecutor $parallelExecutor = null;

    private array $nodeOutputs = [];
    /** node id => the node ids on the exit it took (code / playbook nodes): its other links carry nothing. */
    private array $routedTo = [];
    /** Nodes indexed by id for the current run (DispatchRouting needs target names). */
    private array $graphNodes = [];
    private string $workflowName = '';
    private ?int $executionId = null;
    private ?StreamContext $streamContext = null;
    private ?int $currentUserId = null;

    // Inline `client_skills` map shipped by the browser at run start so
    // folder-backed (local-FS) skills can be resolved server-side. Keyed
    // by skill dir_name → ['skill_content' => '...', 'scripts' => [...]].
    // Empty when no folder-backed skills are bound to any node.
    private array $clientSkills = [];

    // Inline `inline_documents` map shipped by the browser at run start
    // so locally-stored attachments become visible to the agent. Keyed
    // by document id → string content. Without this, local-storage docs
    // surface as a "stored locally, can't be accessed" placeholder.
    private array $inlineDocuments = [];

    // Scratch-file metadata for bound-skill workflows. Browser pre-stashes
    // the file content for Pyodide /scratch/<name> at tool-call time;
    // the agent's prompt sees a one-line "file at /scratch/<name>"
    // reference instead of the full body — saves ~14K input tokens per
    // LLM call. Indexed by doc_id for O(1) lookup in readDocumentContent.
    private array $scratchFilesByDocId = [];

    // Token tracking across all nodes
    private int $totalInputTokens = 0;
    private int $totalOutputTokens = 0;
    /** @var array<string,array{0:?float,1:?float}> provider => [priceIn, priceOut] per 1M tokens */
    private array $pricingCache = [];
    // Phase 0 self-healing trace capture (docs/specs/2026-06-13-phase0-trace-store.md)
    private ExecutionTraceStore $traceStore;
    private string $runId = '';
    private ?int $currentWorkflowId = null;
    /** @var array<int,array> skill round-trip result (output/script/argv) keyed by node id */
    private array $skillResultByNode = [];
    /** @var array<int,bool> parallel nodes already finalized/emitted this run */
    private array $parallelEmitted = [];

    // Per-run JSONL event log (docs/superpowers/specs/2026-06-24-...). Every
    // emitted event is persisted here before SSE, so a run is debuggable
    // after it ends/dies even with no browser attached.
    private WorkflowRunLog $runLog;

    // Template processor for dynamic prompt variables
    private ?PromptTemplateProcessor $templateProcessor = null;

    // Workflow context for template processing
    private array $workflowContext = [];

    public function __construct(
        PDO $db,
        AgentRepository $agentRepository,
        AgentRunner $agentRunner,
        WorkflowGraphRepository $graphRepository,
        array $config = [],
        /** @var (\Closure():PlaybookNodeRunner)|null fn(): PlaybookNodeRunner — tests build one with fakes */
        private readonly ?\Closure $playbookRunnerFactory = null
    ) {
        $this->db = $db;
        $this->traceStore = new ExecutionTraceStore($db);
        $this->agentRepository = $agentRepository;
        $this->agentRunner = $agentRunner;
        $this->graphRepository = $graphRepository;
        $this->config = $config;
        $this->outputStorage = new WorkflowOutputStorage($db, $config);
        $this->schemaRepository = new WorkflowSchemaRepository($db);
        $this->runLog = new WorkflowRunLog(WorkflowRunLog::defaultDir($config));
    }

    /** @var (\Closure(int): ?array)|null the run user's /providers list (ProviderController::providersFor); null: no check */
    private ?\Closure $providerList = null;

    /**
     * Check the models before a run (spec 2026-12-15-model-preflight-design): $list(int $userId) gives the providers the
     * run user has, null when they cannot be read. Without one, nothing is checked.
     */
    public function setProviderList(?\Closure $list): self
    {
        $this->providerList = $list;
        return $this;
    }

    /**
     * The production list for setProviderList: what GET /providers gives the run user (ProviderController::providers),
     * null when it cannot be read (the run is then not checked, as in the browser).
     */
    public static function providerListFor(PDO $db, array $config): \Closure
    {
        return static function (int $userId) use ($db, $config): ?array {
            try {
                return (new \Quantis\AIPortfolioAssistant\Controllers\ProviderController($db, $config))->providers($userId);
            } catch (\Throwable $e) {
                error_log('[GraphWorkflowRunner] model check skipped, providers unreadable: ' . $e->getMessage());
                return null;
            }
        };
    }

    /**
     * The run's agents as ModelCheck reads them, resolved as executeAgentNode resolves them: a linked agent (agent_id)
     * by its own record, an inline one by its node. A node that cannot run (blank, agent gone) is left to the run's own
     * error. A node of a used workflow is named by its path: "W › b1".
     *
     * @return list<array>
     */
    private function modelCheckAgents(array $nodes): array
    {
        $out = [];
        foreach ($nodes as $node) {
            if (($node['node_type'] ?? '') !== 'agent') continue;
            $config = is_array($node['config'] ?? null) ? $node['config'] : [];
            $agentId = $node['agent_id'] ?? null;
            if ($agentId) {
                $agent = $this->agentRepository->findById($agentId);
                if (!$agent) continue;
                $name = (string) ($config['agent_name'] ?? $agent->getName());
                $a = ['provider' => (string) $agent->getProvider(), 'model' => $agent->getModel(), 'agent_type' => $agent->getAgentType(),
                    'routing_mode' => ($agent->getSettings() ?? [])['routing_mode'] ?? null];
            } elseif (!empty($config['agent_name']) || !empty($config['instructions']) || !empty($config['skill']) || !empty($config['skill_content'])) {
                $name = (string) ($config['agent_name'] ?? $config['name'] ?? 'Inline Agent');
                $a = ['provider' => (string) ($config['agent_provider'] ?? $config['provider'] ?? 'openai'), 'model' => $config['model'] ?? null,
                    'agent_type' => $config['agent_type'] ?? 'worker', 'routing_mode' => ($config['settings'] ?? [])['routing_mode'] ?? null];
            } else {
                continue;
            }
            $path = is_array($config['path'] ?? null) ? $config['path'] : [];
            $out[] = ['name' => implode(' › ', array_merge($path, [$name]))] + $a;
        }
        return $out;
    }

    /**
     * Someone watches this run at the editor (its run-stream): a twin's documentation step then asks them through the
     * client-tool bridge. Off by default: a scheduled, API or robot run stops at such a step.
     */
    public function setAttended(bool $attended): self
    {
        $this->config['attended'] = $attended;
        return $this;
    }

    /**
     * Set stream context for SSE events
     */
    public function setStreamContext(?StreamContext $context): self
    {
        $this->streamContext = $context;
        return $this;
    }

    /**
     * Initialize template processor with workflow context
     */
    private function initTemplateProcessor(Workflow $workflow, int $userId, string $userPrompt): void
    {
        $this->templateProcessor = new PromptTemplateProcessor();

        // Get user info if available
        $userInfo = $this->getUserInfo($userId);

        // Build workflow context
        $this->workflowContext = [
            // User context
            'user_id' => $userId,
            'username' => $userInfo['name'] ?? $userInfo['username'] ?? 'User',
            'user_email' => $userInfo['email'] ?? '',
            'user_locale' => $userInfo['locale'] ?? 'en-US',

            // Workflow context
            'workflow_id' => $workflow->getId(),
            'workflow_name' => $workflow->getName(),
            'user_prompt' => $userPrompt,

            // System context
            'app_name' => $this->config['app_name'] ?? 'AI Assistant',
            'app_version' => $this->config['app_version'] ?? '1.0',

            // Custom workflow variables (from workflow config if available)
            'custom_vars' => [],
        ];

        $this->templateProcessor->setContext($this->workflowContext);

        // Set timezone if configured
        if (!empty($this->config['timezone'])) {
            $this->templateProcessor->setTimezone($this->config['timezone']);
        }
    }

    /**
     * Process template placeholders in a prompt string
     */
    private function processPromptTemplate(string $prompt, array $additionalContext = []): string
    {
        if (!$this->templateProcessor) {
            return $prompt;
        }

        // Add any additional context (e.g., agent-specific or node-specific)
        if (!empty($additionalContext)) {
            $this->templateProcessor->setContext($additionalContext);
        }

        return $this->templateProcessor->process($prompt);
    }

    /**
     * Get user info for template context
     */
    private function getUserInfo(int $userId): array
    {
        try {
            $stmt = $this->db->prepare("SELECT id, username, email, name FROM users WHERE id = ?");
            $stmt->execute([$userId]);
            return $stmt->fetch(\PDO::FETCH_ASSOC) ?: [];
        } catch (\Exception $e) {
            return [];
        }
    }

    /**
     * Emit a node event via SSE
     */
    private function emitNodeEvent(string $type, array $node, ?array $extra = null): void
    {
        $data = [
            'type' => $type,
            'node_id' => $node['id'],
            'node_type' => $node['node_type'],
            'drawflow_id' => $node['drawflow_node_id'] ?? null,
            'agent_id' => $node['agent_id'] ?? null,
            'agent_name' => $extra['agent_name'] ?? null,
            'timestamp' => microtime(true),
        ];
        // A node copied from a workflow used as a step: the Workflow node it shows on, and the way there.
        if (isset($node['config']['host_id'])) {
            $data['host_id'] = (int) $node['config']['host_id'];
            $data['path'] = $node['config']['path'] ?? [];
            // Its entry and exit: when the Workflow node starts and ends on A's canvas (WorkflowNode.liveEvents).
            if (isset($node['config']['role'])) $data['role'] = (string) $node['config']['role'];
        }

        if ($extra) {
            $data = array_merge($data, $extra);
        }

        // Persist first so the event survives even with no SSE / a dead run.
        if ($this->runId !== '') {
            $this->runLog->append($this->runId, $data);
        }

        if ($this->streamContext) {
            $this->streamContext->emit($data);
        }
    }

    /**
     * Narrate one per-node processing milestone: write it to the server log
     * (unchanged low-level record) AND emit a structured node_log event that
     * v1's pipeline persists to the run JSONL and streams over SSE. Never
     * throws into the run path.
     */
    private function nodeLog(array $node, string $level, string $phase, string $message, array $data = []): void
    {
        error_log("[GraphWorkflowRunner] node " . ($node['id'] ?? '?') . " {$phase}: {$message}");
        $this->emitNodeEvent('node_log', $node, [
            'level'   => $level,
            'phase'   => $phase,
            'message' => $message,
            'data'    => $data,
        ]);
    }

    /**
     * Emit a workflow event via SSE
     */
    private function emitWorkflowEvent(string $type, Workflow $workflow, ?array $extra = null): void
    {
        $data = [
            'type' => $type,
            'workflow_id' => $workflow->getId(),
            'workflow_name' => $workflow->getName(),
            'timestamp' => microtime(true),
        ];

        if ($extra) {
            $data = array_merge($data, $extra);
        }

        if ($this->runId !== '') {
            $this->runLog->append($this->runId, $data);
        }

        if ($this->streamContext) {
            $this->streamContext->emit($data);
        }
    }

    /**
     * Run a graph-based workflow
     */
    public function run(Workflow $workflow, int $userId, array $inputVariables = [], array $clientSkills = [], array $inlineDocuments = [], array $scratchFiles = []): array
    {
        $this->nodeOutputs = [];
        $this->routedTo = [];
        // Phase 0: one run_id correlates all node traces of this workflow run.
        $this->runId = bin2hex(random_bytes(16));
        $this->currentWorkflowId = method_exists($workflow, 'getId') ? $workflow->getId() : null;
        $this->skillResultByNode = [];
        $this->parallelEmitted = [];
        $this->currentUserId = $userId;
        $this->clientSkills = $clientSkills;
        $this->inlineDocuments = $inlineDocuments;
        // Index scratch files by doc_id so readDocumentContent can swap
        // them in for the inline body in O(1).
        $this->scratchFilesByDocId = [];
        foreach ($scratchFiles as $sf) {
            if (!is_array($sf)) continue;
            $id = $sf['doc_id'] ?? null;
            if (is_string($id) && $id !== '') {
                $this->scratchFilesByDocId[$id] = $sf;
            }
        }
        $this->totalInputTokens = 0;
        $this->totalOutputTokens = 0;
        $startTime = microtime(true);

        // Get user prompt from input
        $userPrompt = $inputVariables['prompt'] ?? $inputVariables['input'] ?? '';

        // Initialize template processor for dynamic prompt variables
        $this->initTemplateProcessor($workflow, $userId, $userPrompt);

        // Create execution record
        $this->executionId = $this->createExecution($workflow, $userId, $inputVariables);

        try {
            // Find start node
            $startNode = $this->graphRepository->findStartNode($workflow->getId());
            if (!$startNode) {
                throw new \RuntimeException('Workflow has no Start node');
            }

            // Refuse realtime workflows — they require the browser-side JS runner
            if (($startNode['config']['runtime_mode'] ?? 'batch') === 'realtime') {
                throw new \RuntimeException('This workflow is configured for realtime audio. Use the browser-based realtime runner instead.');
            }

            // Build start node output: user prompt + attached documents
            $startOutput = $userPrompt;
            $startDocumentsContext = $this->buildDocumentsContext($startNode);
            if (!empty($startDocumentsContext)) {
                $startOutput = $startDocumentsContext . "\n\n---\n\n" . $userPrompt;
                error_log("[GraphWorkflowRunner] Start node has attached documents, prepending to output");
            }

            // Store user input (with documents) as start node output
            $this->nodeOutputs[$startNode['id']] = [
                'type' => 'start',
                'output' => $startOutput,
                'documents' => $startNode['config']['documents'] ?? []
            ];

            // Get all nodes and edges for traversal -- only what Start reaches: an
            // unconnected canvas node is not part of the workflow, and as a parent of
            // a reached node it would hold that node's merge wait forever.
            $graph = self::configuredTemplatesAsAgents(
                WorkflowGraphAnalyzer::reachableGraph($this->graphRepository->getGraph($workflow->getId())));
            $nodes = $this->indexNodesById($graph['nodes']);
            $this->graphNodes = $nodes;
            $this->workflowName = (string)$workflow->getName();
            $edges = $graph['edges'];

            // Models checked before a run: a model or provider the run user can't reach refuses the run, naming each.
            if ($this->providerList !== null) {
                $refusal = ModelCheck::refusal(ModelCheck::problems($this->modelCheckAgents($nodes), ($this->providerList)($userId)));
                if ($refusal !== '') {
                    throw new \RuntimeException($refusal);
                }
            }

            // Emit workflow_start event
            $this->emitWorkflowEvent('workflow_start', $workflow, [
                'run_id' => $this->runId,
                'execution_id' => $this->executionId,
                'total_nodes' => count($nodes),
            ]);
            // The live overlay follows this workflow's latest run (LiveFeed).
            $this->runLog->markCurrent((int) $workflow->getId(), $this->runId);

            // Emit start node events (node_start for active glow, then node_complete)
            $this->emitNodeEvent('node_start', $startNode, ['input' => $userPrompt]);
            usleep(300000); // 300ms delay so the active glow is visible before completion
            $this->emitNodeEvent('node_complete', $startNode, ['success' => true]);

            // Traverse graph from start node
            $executedNodes = [$startNode['id']];
            $queue = $this->getNextNodeIds($startNode['id'], $edges);
            $finalOutput = null;
            $outputsReached = [];   // Output node id => its answer
            $runFailure = null;
            $thrownMessage = null; // the raw message of the first node that threw (callers read 'error')

            error_log("[GraphWorkflowRunner] Starting traversal with queue: " . json_encode($queue));

            // Check for parallel execution right after Start node
            $startParallelAgents = $this->findAgentNodesInList($queue, $nodes, $edges, $executedNodes);
            if (count($startParallelAgents) > 1) {
                error_log("[GraphWorkflowRunner] Detected " . count($startParallelAgents) . " parallel agents from Start node (implicit parallelism)");

                // Execute all agents in parallel
                $parallelResults = $this->executeAgentsInParallel(
                    $startParallelAgents,
                    $userId,
                    $userPrompt,
                    $edges,
                    $executedNodes
                );

                // Store results and mark as executed; Start's other children (code, playbook, a Workflow node's entry,
                // a dispatcher) still run, as after any other node -- dropped, a node merging them waited forever.
                $startChildren = $queue;
                $queue = []; // Clear queue, we'll re-populate with next nodes
                error_log("[GraphWorkflowRunner] Storing " . count($parallelResults) . " parallel results");
                foreach ($parallelResults as $nodeId => $result) {
                    $agentName = $result['agent_name'] ?? 'Unknown';
                    $outputLen = strlen($result['output'] ?? '');
                    error_log("[GraphWorkflowRunner] Storing output for node {$nodeId} ({$agentName}), output length: {$outputLen}");

                    $this->nodeOutputs[$nodeId] = $result = $this->answeredBy($result);
                    $executedNodes[] = $nodeId;
                    if (($f = $this->failureOf($nodes[$nodeId] ?? ['node_type' => 'agent'], $result)) !== null) {
                        $runFailure ??= $f;
                        $this->skipAfterFailure((int) $nodeId, $edges, $executedNodes);
                        continue;
                    }

                    // Queue next nodes for each parallel agent
                    $agentNextIds = $this->getNextNodeIds($nodeId, $edges);
                    error_log("[GraphWorkflowRunner] Node {$nodeId} next nodes: " . json_encode($agentNextIds));
                    foreach ($agentNextIds as $nextId) {
                        if (!in_array($nextId, $queue) && !in_array($nextId, $executedNodes)) {
                            $queue[] = $nextId;
                        }
                    }
                }

                foreach ($startChildren as $id) {
                    if (!in_array($id, $executedNodes) && !in_array($id, $queue)) $queue[] = $id;
                }

                // Ensure DB connection after parallel execution
                $this->ensureDbConnection();

                error_log("[GraphWorkflowRunner] Start parallel execution complete, queue now: " . json_encode($queue));
            }

            while (!empty($queue)) {
                $currentNodeId = array_shift($queue);
                error_log("[GraphWorkflowRunner] Processing node ID: {$currentNodeId}");

                // Skip if already executed
                if (in_array($currentNodeId, $executedNodes)) {
                    error_log("[GraphWorkflowRunner] Node {$currentNodeId} already executed, skipping");
                    continue;
                }

                $node = $nodes[$currentNodeId] ?? null;
                if (!$node) {
                    error_log("[GraphWorkflowRunner] Node {$currentNodeId} not found in nodes array");
                    continue;
                }

                error_log("[GraphWorkflowRunner] Node {$currentNodeId} type: {$node['node_type']}");

                // Check if all incoming nodes are executed (for merge nodes)
                if (!$this->canExecuteNode($currentNodeId, $edges, $executedNodes)) {
                    // Re-queue for later
                    $queue[] = $currentNodeId;
                    error_log("[GraphWorkflowRunner] Node {$currentNodeId} not ready, re-queued");
                    continue;
                }

                // Build input context for agent nodes before emitting node_start
                $nodeInput = null;
                if ($node['node_type'] === 'agent') {
                    $config = $node['config'] ?? [];
                    $mergeStrategy = $config['merge_strategy'] ?? 'labeled';
                    $context = $this->buildContextForNode($node['id'], $edges, $executedNodes, $mergeStrategy);
                    $nodeInput = !empty($context) ? "Do your job on the following input:\n\n{$context}" : $this->promptFor($node, $userPrompt);
                } elseif (in_array($node['node_type'], ['code', 'playbook', 'output', 'passthrough', 'twin-pause'], true)) {
                    // what the node receives: its parents' output, as its run reads it (the form's Input tab)
                    $parents = CodeNodeStep::parents((int) $node['id'], $edges, $this->graphNodes, $this->nodeOutputs);
                    $nodeInput = $parents ? implode("\n\n", array_column($parents, 'text')) : $this->promptFor($node, $userPrompt);
                }

                // Emit node_start event with input content
                $this->emitNodeEvent('node_start', $node, [
                    'input' => $nodeInput,
                ]);

                // Execute the node (may take long time for LLM calls)
                error_log("[GraphWorkflowRunner] Executing node {$currentNodeId}...");
                try {
                    $output = $this->executeNode($node, $userId, $userPrompt, $edges, $executedNodes);
                } catch (\Throwable $e) {
                    // A node that throws is a failed node: the run names it and skips what follows.
                    error_log("[GraphWorkflowRunner] Node {$currentNodeId} threw: " . $e->getMessage());
                    $thrownMessage ??= $e->getMessage();
                    $output = ['type' => $node['node_type'], 'output' => 'Error: ' . $e->getMessage(), 'success' => false,
                        'agent_name' => $node['config']['agent_name'] ?? $node['config']['name'] ?? null];
                }
                error_log("[GraphWorkflowRunner] Node {$currentNodeId} executed, output type: " . ($output['type'] ?? 'unknown'));

                // Ensure DB connection is alive after potentially long LLM call
                $this->ensureDbConnection();

                $this->nodeOutputs[$currentNodeId] = $output = $this->answeredBy($output);
                $executedNodes[] = $currentNodeId;

                // Accumulate tokens for agent nodes
                $usage = $output['usage'] ?? null;
                $inputTokens = $usage['input_tokens'] ?? $usage['prompt_tokens'] ?? 0;
                $outputTokens = $usage['output_tokens'] ?? $usage['completion_tokens'] ?? 0;
                if ($node['node_type'] === 'agent') {
                    $this->totalInputTokens += $inputTokens;
                    $this->totalOutputTokens += $outputTokens;
                }

                // Derive node success from the executed output. Agent/MCP
                // nodes set an explicit 'success'; nodes that don't (start,
                // output) are successful unless they reported type 'error'.
                // Previously this referenced an undefined $nodeSuccess, which
                // emitted success=null and made failed nodes render as green.
                $nodeSuccess = array_key_exists('success', $output)
                    ? (bool)$output['success']
                    : (($output['type'] ?? '') !== 'error');

                // Emit node_complete event for all nodes with output content
                $this->emitNodeEvent('node_complete', $node, [
                    'agent_name' => $output['agent_name'] ?? null,
                    'server_name' => $output['server_name'] ?? null,
                    'success' => $nodeSuccess,
                    'output' => $output['output'] ?? null,
                    'input_tokens' => $inputTokens,
                    'output_tokens' => $outputTokens,
                    'cost_usd' => $this->computeNodeCost($output['provider'] ?? null, $inputTokens, $outputTokens),
                    // A dispatcher's choice, so a viewer of the run log (the live overlay) can fade the other links.
                    'route' => $output['route'] ?? null,
                ] + $this->billing());

                // Phase 0: record an execution trace for agent nodes.
                if (($output['type'] ?? '') === 'agent') {
                    $this->recordExecutionTrace($node, $output['provider'] ?? null, $output['model'] ?? null,
                        $nodeSuccess, $output['output'] ?? null, $inputTokens, $outputTokens);
                }

                // A failed node (threw, success false, or a STOP: reply) stops what follows it: the run fails
                // and names this node, never a later node's confusing error.
                if ($node['node_type'] !== 'output' && ($failure = $this->failureOf($node, $output)) !== null) {
                    $runFailure ??= $failure;
                    $this->skipAfterFailure((int) $currentNodeId, $edges, $executedNodes);
                    continue;
                }

                // If output node, capture final output
                if ($node['node_type'] === 'output') {
                    // The answer is the first Output, by id, that ran (the editor's and every compile target's rule).
                    $outputsReached[(int) $currentNodeId] = $this->collectFinalOutput($currentNodeId, $edges);
                    $finalOutput = self::firstOutputThatRan($outputsReached);
                    error_log("[GraphWorkflowRunner] Output node reached, final output collected");
                    continue; // Don't queue nodes after output
                }

                // Code node: continue on the exit it took; the other exits' branches are skipped.
                if (isset($output['code_route'])) {
                    foreach (DispatchRouting::skipSet($output['code_route']['skip'], $edges, (int) $currentNodeId) as $skipId) {
                        if (!in_array($skipId, $executedNodes, true)) $executedNodes[] = $skipId;
                    }
                    $this->routedTo[(int) $currentNodeId] = array_map('intval', $output['code_route']['chosen']);
                    foreach ($output['code_route']['chosen'] as $nextId) {
                        if (!in_array($nextId, $queue, true) && !in_array($nextId, $executedNodes, true)) $queue[] = $nextId;
                    }
                    unset($this->nodeOutputs[$currentNodeId]['code_route']);
                    continue;
                }

                // Dispatcher routing: one chosen branch, siblings skipped.
                if ($this->applyRoute($currentNodeId, $output, $edges, $queue, $executedNodes)) {
                    continue;
                }

                // A decision model that could not classify the request: no branch runs, and the
                // "Not classified" message is the answer. (A failed dispatcher was handled above.)
                if ($this->haltUnrouted($currentNodeId, $output, $edges, $executedNodes)) {
                    $finalOutput = $output['output'] ?? null;
                    continue;
                }

                // Check for parallel execution opportunity
                // NEW: Detect parallelism from multiple outgoing edges to agent nodes (not just from 'parallel' node)
                $nextNodeIds = $this->getNextNodeIds($currentNodeId, $edges);
                $parallelAgents = $this->findAgentNodesInList($nextNodeIds, $nodes, $edges, $executedNodes);

                if (count($parallelAgents) > 1) {
                    error_log("[GraphWorkflowRunner] Detected " . count($parallelAgents) . " parallel agents from node {$currentNodeId} (implicit parallelism)");

                    // Execute all agents in parallel
                    $parallelResults = $this->executeAgentsInParallel(
                        $parallelAgents,
                        $userId,
                        $userPrompt,
                        $edges,
                        $executedNodes
                    );

                    // Store results and mark as executed
                    foreach ($parallelResults as $nodeId => $result) {
                        $this->nodeOutputs[$nodeId] = $result = $this->answeredBy($result);
                        $executedNodes[] = $nodeId;
                        if (($f = $this->failureOf($nodes[$nodeId] ?? ['node_type' => 'agent'], $result)) !== null) {
                            $runFailure ??= $f;
                            $this->skipAfterFailure((int) $nodeId, $edges, $executedNodes);
                            continue;
                        }

                        // Queue next nodes for each parallel agent
                        $agentNextIds = $this->getNextNodeIds($nodeId, $edges);
                        foreach ($agentNextIds as $nextId) {
                            if (!in_array($nextId, $queue) && !in_array($nextId, $executedNodes)) {
                                $queue[] = $nextId;
                            }
                        }
                    }

                    // Queue the next nodes that were not part of the round (non-agents, dispatchers)
                    foreach ($nextNodeIds as $nextId) {
                        if (isset($nodes[$nextId]) && !in_array($nextId, $executedNodes) && !in_array($nextId, $queue)) {
                            $queue[] = $nextId;
                        }
                    }

                    // Ensure DB connection after parallel execution
                    $this->ensureDbConnection();

                    error_log("[GraphWorkflowRunner] Parallel execution complete, queue now: " . json_encode($queue));
                    continue; // Skip normal queuing since we handled it
                }

                // Queue next nodes (normal sequential flow)
                $nextNodeIds = $this->getNextNodeIds($currentNodeId, $edges);
                error_log("[GraphWorkflowRunner] Next nodes for {$currentNodeId}: " . json_encode($nextNodeIds));
                foreach ($nextNodeIds as $nextId) {
                    if (!in_array($nextId, $queue) && !in_array($nextId, $executedNodes)) {
                        $queue[] = $nextId;
                    }
                }
                error_log("[GraphWorkflowRunner] Queue now: " . json_encode($queue));
            }
            error_log("[GraphWorkflowRunner] Traversal complete, executed " . count($executedNodes) . " nodes");

            $responseTime = (microtime(true) - $startTime) * 1000;
            $runFailure ??= $this->unreachedExit($nodes, $executedNodes);

            // A failed node ends the run as an error: the result names the node and its error line.
            if ($runFailure !== null) {
                $message = $thrownMessage ?? $runFailure;
                $this->emitWorkflowEvent('workflow_error', $workflow, [
                    'execution_id' => $this->executionId,
                    'error' => $message,
                ]);
                $this->failExecution($this->executionId, $message);
                return [
                    'success' => false,
                    'error' => $message,
                    'output' => $runFailure,
                    'execution_id' => $this->executionId,
                    'workflow' => ['id' => $workflow->getId(), 'name' => $workflow->getName()],
                    'partial_outputs' => $this->nodeOutputs,
                    'nodes_executed' => count($executedNodes),
                ];
            }

            // A poll that found nothing (a code node ran, no work node did) leaves no trace:
            // no execution row, no run log. An error exit or a failed code node is never quiet.
            $summary = CodeNodeStep::summarize($this->nodeOutputs, $edges, $nodes);
            if ($summary['quiet']) {
                $this->ensureDbConnection();
                $this->db->prepare('DELETE FROM agent_workflow_executions WHERE id = ?')->execute([$this->executionId]);
                @unlink($this->runLog->pathFor($this->runId));
                // An attached browser still needs the end of the run; it is not persisted.
                $this->streamContext?->emit(['type' => 'workflow_complete', 'workflow_id' => $workflow->getId(),
                    'workflow_name' => $workflow->getName(), 'timestamp' => microtime(true), 'success' => true,
                    'quiet' => true, 'execution_id' => null, 'output' => null]);
                return ['success' => true, 'quiet' => true, 'drain' => false, 'execution_id' => null,
                    'output' => null, 'node_outputs' => $this->nodeOutputs, 'nodes_executed' => count($executedNodes)];
            }

            // Complete execution. A run in which a code node took its error exit keeps its row with the
            // error recorded, but is neither saved to output storage nor archived as a chat (it would be
            // one more chat per tick while a mailbox is down).
            $errorExits = CodeNodeStep::errorExits($this->nodeOutputs, $nodes);
            $this->completeExecution($this->executionId, $this->nodeOutputs, $responseTime,
                $errorExits ? implode('; ', $errorExits) : null);

            // Emit workflow_complete event
            $this->emitWorkflowEvent('workflow_complete', $workflow, [
                'execution_id' => $this->executionId,
                'success' => true,
                'nodes_executed' => count($executedNodes),
                'response_time_ms' => round($responseTime, 2),
                'output' => $finalOutput,
                'node_outputs' => $this->nodeOutputs,
                'total_input_tokens' => $this->totalInputTokens,
                'total_output_tokens' => $this->totalOutputTokens,
                'total_tokens' => $this->totalInputTokens + $this->totalOutputTokens,
            ]);

            // Save output to storage if enabled
            $storageSaveResult = null;
            if ($errorExits === []) {
                try {
                    $storageSaveResult = $this->outputStorage->saveOutput(
                        $workflow->getId(),
                        $userId,
                        [
                            'execution_id' => $this->executionId,
                            'workflow_id' => $workflow->getId(),
                            'workflow_name' => $workflow->getName(),
                            'timestamp' => date('c'),
                            'response_time_ms' => round($responseTime, 2),
                            'nodes_executed' => count($executedNodes),
                            'output' => $finalOutput,
                            'node_outputs' => $this->nodeOutputs,
                            'input_variables' => $inputVariables,
                        ]
                    );

                    if ($storageSaveResult['success']) {
                        error_log("[GraphWorkflowRunner] Output saved to storage: " . ($storageSaveResult['path'] ?? 'unknown'));
                    }
                } catch (\Exception $e) {
                    error_log("[GraphWorkflowRunner] Failed to save output to storage: " . $e->getMessage());
                }

                // Archive the run into conversation_contexts so it shows up in
                // the chat sidebar and is searchable via session_search. This is
                // best-effort — a failure here never fails the workflow.
                try {
                    $this->archiveRunToConversationContexts(
                        $userId,
                        (int) $workflow->getId(),
                        (string) $workflow->getName(),
                        (string) $userPrompt,
                        (string) ($finalOutput ?? '')
                    );
                } catch (\Throwable $e) {
                    error_log('[GraphWorkflowRunner] Archive to conversation_contexts failed: ' . $e->getMessage());
                }
            }

            return [
                'success' => true,
                'quiet' => false,
                'drain' => $summary['drain'],
                'execution_id' => $this->executionId,
                'workflow' => [
                    'id' => $workflow->getId(),
                    'name' => $workflow->getName(),
                ],
                'output' => $finalOutput,
                'node_outputs' => $this->nodeOutputs,
                'nodes_executed' => count($executedNodes),
                'response_time_ms' => round($responseTime, 2),
                'storage' => $storageSaveResult,
            ];

        } catch (\Exception $e) {
            // Emit workflow_error event
            $this->emitWorkflowEvent('workflow_error', $workflow, [
                'execution_id' => $this->executionId,
                'error' => $e->getMessage(),
            ]);

            $this->failExecution($this->executionId, $e->getMessage());

            return [
                'success' => false,
                'error' => $e->getMessage(),
                'execution_id' => $this->executionId,
                'workflow' => [
                    'id' => $workflow->getId(),
                    'name' => $workflow->getName(),
                ],
                'partial_outputs' => $this->nodeOutputs,
            ];
        }
    }

    /**
     * The STOP line of a reply: its last non-empty line, trimmed, when it starts with "STOP:". Same answer as
     * the browser's NodeEnvelope.isStop.
     */
    public static function stopLine(?string $text): ?string
    {
        if ($text === null) return null;
        $lines = preg_split('/\R/', $text) ?: [];
        for ($i = count($lines) - 1; $i >= 0; $i--) {
            $line = trim($lines[$i]);
            if ($line === '') continue;
            return str_starts_with($line, 'STOP:') ? $line : null;
        }
        return null;
    }

    /**
     * "<name> failed: <error line>" when the node failed (success false, or an agent reply ending in a STOP: line); else null.
     */
    private function failureOf(array $node, array $output): ?string
    {
        // A request a decision model could not classify ends normally (haltUnrouted); any other halt is a failure.
        if (!empty($output['halt_branches']) && !empty($output['success'])) return null;
        $failed = array_key_exists('success', $output) ? !$output['success'] : (($output['type'] ?? '') === 'error');
        $text = is_string($output['output'] ?? null) ? $output['output'] : null;
        $stop = ($node['node_type'] ?? '') === 'agent' ? self::stopLine($text) : null;
        if (!$failed && $stop === null) return null;
        $line = $stop;
        if ($line === null) {
            $source = trim((string) $text) !== '' ? (string) $text : (string) ($output['error'] ?? '');
            foreach (preg_split('/\R/', $source) ?: [] as $l) {
                if (trim($l) !== '') { $line = trim($l); break; }
            }
            $line = preg_replace('/^Error:\s*/', '', (string) $line);
        }
        $name = trim((string) ($node['config']['name'] ?? '')) ?: trim((string) ($node['config']['agent_name'] ?? '')) ?: trim((string) ($output['agent_name'] ?? '')) ?: (string) ($node['node_type'] ?? 'Node');
        $wf = (string) ($node['config']['workflow_name'] ?? '');
        if ($wf !== '') {   // a node of a workflow used as a step
            return "Workflow \"{$wf}\" failed at \"{$name}\"" . ($line !== '' ? ": {$line}" : '');
        }
        return $line !== '' ? "{$name} failed: {$line}" : "{$name} failed";
    }

    /**
     * 'Workflow "<B>" ended at "<node>" without reaching its Output' for the first workflow used as a step whose
     * entry ran but whose exit did not (a dispatcher inside it chose a branch that ends elsewhere); else null.
     */
    private function unreachedExit(array $nodes, array $executedNodes): ?string
    {
        foreach ($nodes as $id => $n) {
            $cfg = $n['config'] ?? [];
            if (($n['node_type'] ?? '') !== 'passthrough' || ($cfg['role'] ?? '') !== 'exit' || isset($this->nodeOutputs[(int) $id])) continue;
            $entry = (int) ($cfg['entry_id'] ?? 0);
            if (!isset($this->nodeOutputs[$entry])) continue;
            $last = (string) ($cfg['name'] ?? 'Workflow');
            foreach (array_reverse($executedNodes) as $ran) {
                $rc = $nodes[$ran]['config'] ?? [];
                if (isset($this->nodeOutputs[(int) $ran]) && (int) ($rc['prompt_from'] ?? 0) === $entry) {
                    $last = (string) (($rc['name'] ?? '') ?: ($rc['agent_name'] ?? '') ?: $ran);
                    break;
                }
            }
            return 'Workflow "' . ($cfg['workflow_name'] ?? '') . "\" ended at \"{$last}\" without reaching its Output";
        }
        return null;
    }

    /** Every node reachable from a failed node that has not run yet is skipped (marked executed, never queued). */
    private function skipAfterFailure(int $failedId, array $edges, array &$executedNodes): void
    {
        $todo = $this->getNextNodeIds($failedId, $edges);
        while ($todo) {
            $id = (int) array_shift($todo);
            if (in_array($id, $executedNodes, true)) continue;
            $executedNodes[] = $id;
            foreach ($this->getNextNodeIds($id, $edges) as $n) $todo[] = $n;
        }
    }

    /**
     * Index nodes by ID for quick lookup
     */
    private function indexNodesById(array $nodes): array
    {
        $indexed = [];
        foreach ($nodes as $node) {
            $indexed[$node['id']] = $node;
        }
        return $indexed;
    }

    /**
     * Dispatcher routing (see DispatchRouting): when a node's output carries
     * a 'route', queue ONLY the chosen target and mark the unchosen branches
     * — and everything reachable solely through them — as done, so a merge
     * node downstream is not blocked waiting for a branch that never runs.
     * Returns false (and touches nothing) for ordinary outputs.
     */
    private function applyRoute(int $nodeId, array $output, array $edges, array &$queue, array &$executedNodes): bool
    {
        $route = $output['route'] ?? null;
        if (!is_array($route) || !isset($route['id'])) return false;
        $chosen = (int)$route['id'];
        $unchosen = array_values(array_filter(
            $this->getNextNodeIds($nodeId, $edges),
            fn($id) => $id !== $chosen
        ));
        foreach (DispatchRouting::skipSet($unchosen, $edges, (int) $nodeId) as $skipId) {
            if (!in_array($skipId, $executedNodes, true)) $executedNodes[] = $skipId;
        }
        if (!in_array($chosen, $queue, true) && !in_array($chosen, $executedNodes, true)) $queue[] = $chosen;
        error_log("[GraphWorkflowRunner] Dispatcher {$nodeId} routed to {$chosen} ({$route['name']}); skipped " . json_encode($unchosen));
        return true;
    }

    /**
     * Decision-model dispatcher that could not classify ('halt_branches'): mark
     * every branch -- and everything reachable solely through them -- as done
     * without running it, so no child agent or model is called. A dispatcher that
     * failed (no route_to call, a decision error) never gets here: it is a failed
     * node (failureOf). Returns false (and touches nothing) otherwise.
     */
    private function haltUnrouted(int $nodeId, array $output, array $edges, array &$executedNodes): bool
    {
        if (empty($output['halt_branches'])) return false;
        $branches = $this->getNextNodeIds($nodeId, $edges);
        foreach (DispatchRouting::skipSet($branches, $edges, (int) $nodeId) as $skipId) {
            if (!in_array($skipId, $executedNodes, true)) $executedNodes[] = $skipId;
        }
        error_log("[GraphWorkflowRunner] Dispatcher {$nodeId} did not route (decision model only); skipped " . json_encode($branches));
        return true;
    }

    /**
     * Get IDs of nodes connected from the given node
     */
    private function getNextNodeIds(int $nodeId, array $edges): array
    {
        $nextIds = [];
        foreach ($edges as $edge) {
            if ((int)$edge['from_node_id'] === $nodeId) {
                $nextIds[] = (int)$edge['to_node_id'];
            }
        }
        return $nextIds;
    }

    /**
     * Check if a node can be executed (all incoming dependencies satisfied)
     */
    private function canExecuteNode(int $nodeId, array $edges, array $executedNodes): bool
    {
        foreach ($edges as $edge) {
            if ((int)$edge['to_node_id'] === $nodeId) {
                if (!in_array((int)$edge['from_node_id'], $executedNodes)) {
                    return false;
                }
            }
        }
        return true;
    }

    /**
     * An agent-template node set up on the canvas -- linked to a saved agent, or defined in the node (agent_name,
     * instructions or a skill; a dispatcher keeps its type, provider and routing in config) -- runs as an agent, as it
     * does in the editor's browser run. One never set up (isTemplate, or nothing filled in) keeps its type and stops
     * the run in executeNode.
     */
    public static function configuredTemplatesAsAgents(array $graph): array
    {
        foreach ($graph['nodes'] ?? [] as $i => $n) {
            $c = is_array($n['config'] ?? null) ? $n['config'] : [];
            if (WorkflowGraphAnalyzer::typeOf($n) !== 'agent-template' || ($c['isTemplate'] ?? false) === true) {
                continue;
            }
            $agentId = ($n['agent_id'] ?? null) ?: ($c['agent_id'] ?? null);
            $inline = trim((string) ($c['agent_name'] ?? '')) !== '' || trim((string) ($c['instructions'] ?? '')) !== ''
                || trim((string) ($c['skill_content'] ?? '')) !== '' || WorkflowGraphAnalyzer::skillEntries($c) !== [];
            if (!$agentId && !$inline) {
                continue;
            }
            $graph['nodes'][$i]['node_type'] = 'agent';
            $graph['nodes'][$i]['agent_id'] = $agentId ?: null;
        }
        return $graph;
    }

    /** Why this runner cannot execute a node of $nodeType, or null when it can. */
    public static function unsupportedNodeMessage(string $nodeType, array $config = []): ?string
    {
        return match ($nodeType) {
            'code' => CodeNodeExecutor::enabled($config) ? null
                : 'Code nodes are switched off on this server (CODE_NODES_SERVER_SIDE=0); run from the editor or a compiled workflow.',
            default => null,
        };
    }

    /**
     * Execute a single node
     */
    private function executeNode(array $node, int $userId, string $userPrompt, array $edges, array $executedNodes): array
    {
        $nodeType = $node['node_type'];
        $userPrompt = $this->promptFor($node, $userPrompt);

        return match ($nodeType) {
            'agent' => $this->executeAgentNode($node, $userId, $userPrompt, $edges, $executedNodes),
            'agent-template' => throw new \RuntimeException("Unconfigured agent template node found. Please configure all agent nodes before running the workflow."),
            'playbook' => $this->executePlaybookNode($node, $userId, $userPrompt, $edges),
            'code' => $this->executeCodeNode($node, $userId, $userPrompt, $edges),
            'output' => $this->executeOutputNode($node, $edges, $executedNodes),
            'passthrough' => $this->executePassthroughNode($node, $edges, $executedNodes, $userPrompt),
            'twin-pause' => $this->executeTwinPause($node, $edges),
            'workflow' => throw new \RuntimeException('Workflow node "' . ($node['config']['name'] ?? $node['id']) . '" was not expanded.'),
            default => ['type' => $nodeType, 'output' => null],
        };
    }

    /**
     * The user prompt as $node sees it: a node copied from a workflow used as a step sees what its Workflow node
     * received (config.prompt_from = that copy's entry), never the outer workflow's prompt.
     */
    private function promptFor(array $node, string $userPrompt): string
    {
        $from = $node['config']['prompt_from'] ?? null;
        if ($from === null || !isset($this->nodeOutputs[(int) $from])) {
            return $userPrompt;
        }
        // What the entry received (its 'prompt'), not its output, which starts with the used workflow's Start documents.
        $text = $this->nodeOutputs[(int) $from]['prompt'] ?? $this->nodeOutputs[(int) $from]['output'] ?? '';
        return is_string($text) ? $text : (string) json_encode($text);
    }

    /**
     * The two ends of a workflow used as a step (WorkflowNodeGraph). The entry passes on what the Workflow node
     * received, after the used workflow's Start documents, as its Start would. The exit passes on what the used
     * workflow's Output produced (the Output rule).
     */
    private function executePassthroughNode(array $node, array $edges, array $executedNodes, string $userPrompt): array
    {
        $cfg = $node['config'] ?? [];
        if (($cfg['role'] ?? '') === 'exit') {
            $out = $this->executeOutputNode($node, $edges, $executedNodes);
        } else {
            $parents = CodeNodeStep::parents((int) $node['id'], $edges, $this->graphNodes, $this->nodeOutputs);
            $text = $parents ? implode("\n\n", array_column($parents, 'text')) : $userPrompt;
            $docs = $this->buildDocumentsContext($node);
            $out = ['output' => $docs !== '' ? $docs . "\n\n---\n\n" . $text : $text, 'prompt' => $text];
        }
        // Entry and exit pass on their lone parent's envelope (its files and data too) with their own text: the entry
        // what the Workflow node received, the exit what the used workflow's Output produced.
        $envelope = [];
        $from = array_values(array_unique(array_map(fn($e) => (int) $e['from_node_id'],
            array_filter($edges, fn($e) => (int) $e['to_node_id'] === (int) $node['id']))));
        $env = count($from) === 1 ? ($this->nodeOutputs[$from[0]]['envelope'] ?? null) : null;
        if (is_array($env)) {
            $envelope = ['envelope' => ['text' => (string) ($out['output'] ?? ''), 'data' => $env['data'] ?? null,
                'files' => is_array($env['files'] ?? null) ? array_values($env['files']) : []]];
        }
        return ['type' => 'passthrough', 'output' => $out['output'] ?? '', 'agent_name' => (string) ($cfg['name'] ?? 'Workflow'),
            'success' => true] + (isset($out['prompt']) ? ['prompt' => $out['prompt']] : []) + $envelope;
    }

    /**
     * Execute an agent node
     */
    private function executeAgentNode(array $node, int $userId, string $userPrompt, array $edges, array $executedNodes): array
    {
        // Ensure DB connection before looking up agent
        $this->ensureDbConnection();

        $agentId = $node['agent_id'] ?? null;
        $config = $node['config'] ?? [];

        $agent = null;
        // Dispatcher routing targets (filled once the agent's type is known).
        $dispatchTargets = [];

        // Build agent context for template processing
        $agentContext = [
            'agent_name' => $config['agent_name'] ?? $config['name'] ?? '',
            'node_id' => $node['id'],
            'node_name' => $config['name'] ?? "Node {$node['id']}",
            'user_prompt' => $userPrompt,
        ];

        // Node-level skill content: appended as a distinct "## Skill" section
        // to the system prompt at execution time (not stored on the agent
        // template). Resolution order:
        //   1. skills (or the old bound_skill) — pointers to a filesystem-backed skill. The
        //      browser reads SKILL.md off the user's disk at workflow start
        //      and ships the body inline as $clientSkills, keyed by dir_name.
        //   2. skill_content — inline string kept for back-compat with
        //      workflows saved before the picker UX.
        // (DB skills no longer exist; the SkillRepository indirection was
        //  retired when skills consolidated to the filesystem.)
        self::assertBoundSkillRunnable($config, $this->clientSkills);
        $skillContent = '';
        $primarySkill = self::primarySkill($config);
        if ($primarySkill !== null) {
            $dirName = (string) $primarySkill['dir_name'];
            if ($dirName !== '' && isset($this->clientSkills[$dirName]) && is_array($this->clientSkills[$dirName])) {
                $skillContent = (string) ($this->clientSkills[$dirName]['skill_content'] ?? '');
            }
        }
        if ($skillContent === '') {
            $skillContent = trim((string) ($config['skill_content'] ?? ''));
        }

        // Memory is a CONVERSATION-ONLY feature. Workflows run memory-free:
        // injecting the user's personal memory/profile into task-specific
        // workflow nodes pollutes their context, wastes tokens, and skews
        // self-heal evaluations. The LangGraph export was already user-agnostic
        // for this reason — the runtime now matches it. (Conversation mode keeps
        // memory; see ChatController.)
        $userMemoryBlock = '';
        $userProfileBlock = '';

        if ($agentId) {
            // Fetch agent from database
            error_log("[GraphWorkflowRunner] Looking up agent ID: {$agentId}");
            $agent = $this->agentRepository->findById($agentId);
            if (!$agent) {
                throw new \RuntimeException("Agent not found: {$agentId}");
            }

            // Process template placeholders in agent's instructions
            $agentContext['agent_name'] = $agent->getName();
            $processedInstructions = $this->processPromptTemplate(
                $agent->getInstructions(),
                $agentContext
            );
            $processedDescription = $this->processPromptTemplate(
                $agent->getDescription(),
                $agentContext
            );

            if ($skillContent !== '') {
                $processedSkill = $this->processPromptTemplate($skillContent, $agentContext);
                $processedInstructions = rtrim($processedInstructions) . "\n\n## Skill\n" . $processedSkill;
            }

            if ($userMemoryBlock !== '') {
                $processedInstructions = rtrim($processedInstructions) . "\n\n## Memory\n" . $userMemoryBlock;
            }
            if ($userProfileBlock !== '') {
                $processedInstructions = rtrim($processedInstructions) . "\n\n## User\n" . $userProfileBlock;
            }

            // Create a copy of the agent with processed instructions
            $agent = new \AgentTeam\Models\Agent([
                'id' => $agent->getId(),
                'user_id' => $agent->getUserId(),
                'name' => $agent->getName(),
                'description' => $processedDescription,
                'agent_type' => $agent->getAgentType(),
                'provider' => $agent->getProvider(),
                'model' => $agent->getModel(),
                'instructions' => $processedInstructions,
                'tools' => $agent->getTools(),
                'settings' => $agent->getSettings(),
            ]);
        } elseif (!empty($config['agent_name']) || !empty($config['instructions']) || $skillContent !== '') {
            // Create inline agent from node config with processed templates
            error_log("[GraphWorkflowRunner] Creating inline agent from node config");

            $agentName = $config['agent_name'] ?? $config['name'] ?? 'Inline Agent';
            $agentContext['agent_name'] = $agentName;

            // Process templates in instructions and description
            $processedInstructions = $this->processPromptTemplate(
                $config['instructions'] ?? '',
                $agentContext
            );
            $processedDescription = $this->processPromptTemplate(
                $config['description'] ?? '',
                $agentContext
            );

            if ($skillContent !== '') {
                $processedSkill = $this->processPromptTemplate($skillContent, $agentContext);
                $processedInstructions = rtrim($processedInstructions) . "\n\n## Skill\n" . $processedSkill;
            }

            if ($userMemoryBlock !== '') {
                $processedInstructions = rtrim($processedInstructions) . "\n\n## Memory\n" . $userMemoryBlock;
            }
            if ($userProfileBlock !== '') {
                $processedInstructions = rtrim($processedInstructions) . "\n\n## User\n" . $userProfileBlock;
            }

            $agent = new \AgentTeam\Models\Agent([
                'id' => null,
                'user_id' => $userId,
                'name' => $agentName,
                'description' => $processedDescription,
                'agent_type' => $config['agent_type'] ?? 'worker',
                'provider' => $config['agent_provider'] ?? $config['provider'] ?? 'openai',
                'model' => $config['model'] ?? null,
                'instructions' => $processedInstructions,
                'tools' => $config['tools'] ?? [],
                'settings' => $config['settings'] ?? [],
            ]);
        } else {
            throw new \RuntimeException("Agent node has no agent_id and no inline configuration");
        }

        // A blank node must not inherit the user's conversation persona
        // (the chat fallback): give it a minimal role prompt instead.
        if (trim((string)$agent->getInstructions()) === '') {
            $agent = new \AgentTeam\Models\Agent(array_merge($agent->toArray(), [
                'instructions' => DispatchRouting::defaultInstructions($agent->getName(), (string)$agent->getDescription(), $this->workflowName),
            ]));
        }
        // The node a dispatcher routed to is told so (and not to re-route).
        $routedBy = DispatchRouting::routedBy((int)$node['id'], $edges, $this->nodeOutputs);
        if ($routedBy !== null) {
            $agent = new \AgentTeam\Models\Agent(array_merge($agent->toArray(), [
                'instructions' => rtrim((string)$agent->getInstructions()) . "\n\n" . DispatchRouting::routedPrompt($agent->getName(), $routedBy['from'], $routedBy['notes']),
            ]));
        }

        // Dispatcher agents: outgoing edges are a MENU of branches the model
        // picks from by name, never a parallel fan-out (batch twin of the
        // voice runner's handoff_to). Append the routing rules to the
        // instructions; the route_to tool is declared with the extra tools.
        if ($agent->getAgentType() === 'dispatcher') {
            $dispatchTargets = DispatchRouting::targets((int)$node['id'], $edges, $this->graphNodes);
            if ($dispatchTargets !== []) {
                $agent = new \AgentTeam\Models\Agent(array_merge($agent->toArray(), [
                    'instructions' => rtrim((string)$agent->getInstructions()) . "\n\n" . DispatchRouting::promptBlock($dispatchTargets),
                ]));
            } else {
                error_log("[GraphWorkflowRunner] Dispatcher node {$node['id']} has no downstream agent — running as a plain agent.");
            }
        }

        // Build context from previous nodes (with merge strategy from config)
        $mergeStrategy = $config['merge_strategy'] ?? 'labeled';
        $context = $this->buildContextForNode($node['id'], $edges, $executedNodes, $mergeStrategy);

        // Add attached documents to context
        $documentsContext = $this->buildDocumentsContext($node);
        if (!empty($documentsContext)) {
            $context = $documentsContext . "\n\n" . $context;
        }

        // Determine task input:
        // - If no context (directly connected to Start): use user prompt
        // - If has context (downstream agent): tell it to do its job on the input
        if (!empty($context)) {
            // Downstream agent - simple instruction + context
            $task = "Do your job on the following input:\n\n{$context}";
        } else {
            // First agent after Start - receives user prompt directly
            $task = $userPrompt;
        }

        // Extract tools filter from node config (if specified)
        $toolsFilter = null;
        // The node's tool selection is an exact allow-list; [] = no tools.
        if (is_array($config['tools'] ?? null)) {
            $toolsFilter = $config['tools'];
            error_log("[GraphWorkflowRunner] Using node-level tools filter: " . json_encode($toolsFilter));
        }

        // Resolve output schema for constrained decoding (if configured)
        // A dispatcher's answer is its route: its schema is never applied (editor and compiled programs alike).
        $outputSchema = $agent->getAgentType() === 'dispatcher' ? null : $this->resolveOutputSchema($config, $userId);

        // If the node is bound to a folder-backed skill that has
        // executable scripts (and the browser shipped them inline at
        // run start), declare run_skill_script so the LLM can invoke
        // them. The actual execution lives in the user's browser via
        // Pyodide; the runner bridges results back over SSE +
        // /workflows/tool-result.
        $extraTools = [];
        $skillMetadata = null;
        $skillScripts = $this->getBoundSkillScripts($config);
        $skillDirName = self::primarySkill($config)['dir_name'] ?? null;
        if (!empty($skillScripts) && is_string($skillDirName) && $skillDirName !== '') {
            $skillMetadata = ['dir_name' => $skillDirName, 'scripts' => $skillScripts];
            $extraTools[] = $this->buildRunSkillScriptTool($skillMetadata);
        }

        $runContext = [
            'workflow_execution_id' => $this->executionId,
            'node_id' => $node['id'],
            'tools_filter' => $toolsFilter,
            'output_schema' => $outputSchema,
            'extra_tools' => $extraTools,
            'skill_metadata' => $skillMetadata,
        ];

        // Force run_skill_script on the FIRST agent turn when the node has
        // a bound folder-backed skill with executable scripts. Without
        // this the LLM occasionally produces prose ("here's how to
        // convert HTML manually...") instead of calling the script,
        // especially after a few successful runs in a row. The bridge
        // loop in runAgentWithClientToolBridge clears this on subsequent
        // rounds so the model can summarize freely after the tool result.
        //
        // Shape note: we use the OpenAI form below because that's the
        // common-denominator across providers we support. ClaudeProvider
        // translates this to its native {type:'tool',name:'...'} shape
        // automatically. OpenAI/Grok/Kimi consume it natively. Gemini
        // ignores tool_choice entirely (it uses its own
        // function_calling_config) — the prompt instructions still
        // apply, so the soft constraint is the fallback there.
        if (!empty($skillScripts) && is_string($skillDirName) && $skillDirName !== '') {
            $runContext['tool_choice'] = [
                'type' => 'function',
                'function' => ['name' => 'run_skill_script'],
            ];
        }

        // Dispatcher routing mode (settings.routing_mode) -- always exactly one:
        //   'llm'  -> the model only; no decision provider is consulted.
        //   a key  -> that decision provider only (a saved 'jev' is the jev
        //             row's key); the model is never called. When it cannot
        //             decide (unclear, below the minimum confidence, unknown
        //             provider, not in the plan, no key, error, timeout) the
        //             run stops with "did not route" and none of the branches run.
        //   unset  -> (absent on dispatchers saved before the setting existed)
        //             resolved here: the first decision provider the user's plan
        //             allows, else the model. There is no hybrid state and no
        //             fallback to another provider or to the model.
        //
        // Why a decision model by default. A dispatcher answers a CLOSED
        // question, which is the one thing a System One model does natively --
        // and does with a guarantee the LLM cannot give: the answer is
        // constrained to the options supplied, so a branch that does not exist
        // is unrepresentable rather than merely unlikely. Measured on this
        // workflow: ~250ms against ~5s for the forced route_to turn.
        //
        // It decides ONLY when it is sure: 'unclear' (no branch named) and
        // 'low_confidence' (two branches defensible) are not routes, and with a
        // decision model they stop the run rather than route on a guess. A
        // dispatcher that needs the model's judgement -- or the notes only a
        // model can write for the chosen child -- is set to LLM.
        if ($dispatchTargets !== []) {
            $routingSettings = $agent->getSettings();
            $saved = trim((string) ($routingSettings['routing_mode'] ?? ''));
            // 'llm' = the model; any other value names a decision provider
            // (a saved 'jev' is the jev row's key); unset = the first decision
            // provider the plan allows, else the model.
            // GitHub Copilot chosen: always the model (through Copilot); no
            // decision provider is consulted and the stored setting is kept,
            // so switching back to provider keys restores it.
            $routingMode = CopilotAccess::isActive($this->config) ? 'llm'
                : ($saved !== '' ? $saved : (DecisionKeyResolver::defaultProvider($this->db, $userId) ?? 'llm'));
            if ($routingMode !== 'llm') {
                // Same clamp as DispatchController (browser path): [0,1], else the default.
                $floorSetting = $routingSettings['min_confidence'] ?? $routingSettings['jev_min_confidence'] ?? null;
                $floor = is_numeric($floorSetting)
                    ? max(0.0, min(1.0, (float) $floorSetting))
                    : JevRouter::DEFAULT_CONFIDENCE_FLOOR;
                // The key the plan allows (user row, package key, global row);
                // none = "did not route", with the reason saying why.
                $resolved = DecisionKeyResolver::resolve($this->db, $this->config, $userId, $routingMode);
                $router = $resolved['key'] !== '' ? $this->makeDecisionRouter($resolved, $floor) : null;
                $out = $router !== null
                    ? $router->route($task, $dispatchTargets,
                        DispatchRouting::defaultInstructions($agent->getName(), (string) $agent->getDescription(), $this->workflowName))
                    : DecisionRouters::unavailable($resolved, $routingMode);
                // The only place a decision call is written as usage (answered calls only).
                $this->recordDecisionUsage($userId, $routingMode, (string) ($resolved['row']['model'] ?? ''), $out);
                $conf = $out['confidence'] !== null ? sprintf('%.2f', $out['confidence']) : '?';
                $usage = ['input_tokens' => (int) ($out['usage']['input_tokens'] ?? 0),
                          'output_tokens' => (int) ($out['usage']['output_tokens'] ?? 0)];
                if ($out['outcome'] === 'routed') {
                    $target = $out['target'];
                    // Same shape the LLM path returns below, minus notes: a
                    // decision model writes no prose, so the child gets the
                    // task alone -- which the notes block already treats as optional.
                    $this->nodeLog($node, 'info', 'routing',
                        "{$routingMode} routed to {$target['name']} (confidence {$conf}, {$out['ms']}ms, no LLM turn)");
                    return [
                        'type' => 'agent', 'agent_id' => $agentId, 'agent_name' => $agent->getName(), 'input' => $task,
                        'output' => $task,
                        'route' => ['id' => $target['id'], 'name' => $target['name'], 'notes' => ''],
                        'success' => true,
                        'usage' => $usage,
                        'provider' => $routingMode,
                    ];
                }
                $why = "{$out['outcome']}: {$out['reason']}";
                // The log lines add the confidence, which a low-confidence reason already states.
                $whyLog = $why . ($out['outcome'] === 'low_confidence' ? '' : ", confidence {$conf}");
                // Not classified (unclear / low confidence) goes to the branch the
                // form names for it, when there is one: a normal route, not a fallback model.
                $unclear = DispatchRouting::unclearBranch($routingSettings, $dispatchTargets, (string) $out['outcome']);
                if ($unclear !== null) {
                    $this->nodeLog($node, 'info', 'routing',
                        "{$routingMode} did not classify ({$whyLog}) — sent to the unclear branch {$unclear['name']}");
                    return [
                        'type' => 'agent', 'agent_id' => $agentId, 'agent_name' => $agent->getName(), 'input' => $task,
                        'output' => $task,
                        'route' => ['id' => $unclear['id'], 'name' => $unclear['name'], 'notes' => ''],
                        'success' => true,
                        'usage' => $usage,
                        'provider' => $routingMode,
                    ];
                }
                // No model fallback, no other provider: the run stops here and
                // says why (the reason names a missing key or the plan, too). A
                // request no branch fits is a normal ending; anything else is an error.
                $notClassified = in_array($out['outcome'], DispatchRouting::NOT_CLASSIFIED, true);
                $this->nodeLog($node, $notClassified ? 'info' : 'error', 'routing',
                    "{$routingMode} did not route ({$whyLog}) — decision-model dispatcher, no model fallback");
                return [
                    'type' => 'agent', 'agent_id' => $agentId, 'agent_name' => $agent->getName(), 'input' => $task,
                    'output' => ($notClassified ? 'Not classified' : 'Error') . ": dispatcher \"{$agent->getName()}\" did not route the request ({$routingMode}: {$why}).",
                    'success' => $notClassified,
                    'usage' => $usage,
                    'provider' => $routingMode,
                    // The run loop reads this: no branch may run (see haltUnrouted).
                    'halt_branches' => true,
                ];
            }
        }

        // Dispatcher: declare route_to and force the call so the model cannot
        // answer in prose and skip the routing. Grok/DeepSeek ignore the
        // specific-function form, so they get bare 'required'.
        if ($dispatchTargets !== []) {
            $runContext['extra_tools'][] = DispatchRouting::toolDefinition($dispatchTargets);
            $runContext['tool_choice'] = in_array(strtolower((string)$agent->getProvider()), ['grok', 'deepseek'], true)
                ? 'required'
                : ['type' => 'function', 'function' => ['name' => DispatchRouting::TOOL_NAME]];
        }

        // Run the agent. If the LLM emits run_skill_script, B3 short-
        // circuits and we round-trip through the browser before
        // re-calling the agent with the tool_result in history.
        $this->nodeLog($node, 'info', 'llm',
            \AgentTeam\Services\NodeLogFormat::callingProvider($agent->getProvider(), $agent->getModel()));
        $result = $this->runAgentWithClientToolBridge(
            $agent,
            $task,
            [],
            $userId,
            $runContext,
            $node
        );

        // Dispatcher: the provider short-circuited on route_to (a client-side
        // tool name); resolve the choice here. The chosen agent receives the
        // dispatcher's ORIGINAL input plus the notes — not the dispatcher's
        // prose — the batch analog of transferring the caller.
        if ($dispatchTargets !== []) {
            if (($result['success'] ?? true) === false) {
                // The LLM call itself failed — say so, not "did not route".
                $err = (string)($result['error'] ?? 'agent execution failed');
                $this->nodeLog($node, 'error', 'llm', $err);
                return [
                    'type' => 'agent', 'agent_id' => $agentId, 'agent_name' => $agent->getName(), 'input' => $task,
                    'output' => "Error: {$err}", 'success' => false, 'usage' => $result['usage'] ?? null, 'provider' => $agent->getProvider(),
                ];
            }
            $route = DispatchRouting::resolve($result['pending_tool_calls'] ?? [], $dispatchTargets);
            if ($route === null) {
                $names = implode(', ', array_column($dispatchTargets, 'name'));
                $this->nodeLog($node, 'error', 'routing', "dispatcher did not call route_to with one of: {$names}");
                return [
                    'type' => 'agent', 'agent_id' => $agentId, 'agent_name' => $agent->getName(), 'input' => $task,
                    'output' => "Error: dispatcher \"{$agent->getName()}\" did not route the request. Expected a route_to call with target in [{$names}].",
                    'success' => false, 'usage' => $result['usage'] ?? null, 'provider' => $agent->getProvider(),
                ];
            }
            $this->nodeLog($node, 'info', 'routing', "routed to {$route['name']}" . ($route['notes'] !== '' ? " — {$route['notes']}" : ''));
            return [
                'type' => 'agent', 'agent_id' => $agentId, 'agent_name' => $agent->getName(), 'input' => $task,
                'output' => $task . ($route['notes'] !== '' ? "\n\n## Dispatcher notes\n{$route['notes']}" : ''),
                'route' => $route, 'success' => true, 'usage' => $result['usage'] ?? null, 'provider' => $agent->getProvider(),
            ];
        }

        $rawOutput = $result['text'] ?? $result['output'] ?? '';
        $this->nodeLog($node, 'info', 'analysis', 'generating final output');
        $structured = null;
        if ($outputSchema !== null && is_string($rawOutput) && $rawOutput !== '') {
            $decoded = json_decode($rawOutput, true);
            if (json_last_error() === JSON_ERROR_NONE && (is_array($decoded) || is_object($decoded))) {
                $structured = $decoded;
            } else {
                error_log("[GraphWorkflowRunner] Schema-constrained output was not valid JSON for node {$node['id']}: " . json_last_error_msg());
            }
        }

        return [
            'type' => 'agent',
            'agent_id' => $agentId,
            'agent_name' => $agent->getName(),
            'input' => $task,
            'output' => $rawOutput,
            'structured' => $structured,
            'schema_name' => $outputSchema['name'] ?? null,
            'success' => $result['success'] ?? true,
            'error' => isset($result['error']) ? (string) $result['error'] : null,
            'usage' => $result['usage'] ?? null,
            'provider' => $agent->getProvider(),
        ];
    }

    /**
     * The decision router for one dispatcher decision. A seam so tests can
     * replace the HTTP transport; production always talks to the real service.
     */
    protected function makeDecisionRouter(array $resolved, float $floor): ?DecisionRouter
    {
        return DecisionRouters::make($resolved, $floor);
    }

    /** Test seam: where an answered decision call is written as usage. */
    protected function recordDecisionUsage(int $userId, string $providerKey, string $model, array $out): void
    {
        DecisionUsage::record(
            new UsageLogger($this->db, true, $this->config['contexts_database'] ?? $this->config['database'] ?? null),
            $userId, $providerKey, $model, $out
        );
    }

    /**
     * Per-1M-token pricing [input, output] in USD for a provider, sourced from
     * the centralized system_llm_settings table (the same place the app's
     * usage-cost reporting reads), falling back to sane defaults. Cached per
     * provider for the run. Handles the anthropic/claude alias.
     */
    private function getProviderPricing(string $provider): array
    {
        $provider = strtolower($provider);
        $aliases = ['anthropic' => 'claude', 'google' => 'gemini'];
        $key = $aliases[$provider] ?? $provider;

        if (isset($this->pricingCache[$key])) {
            return $this->pricingCache[$key];
        }

        try {
            $resolver = new \Quantis\AIPortfolioAssistant\Services\PricingResolver($this->db);
            [$in, $out] = $resolver->resolve($key);
        } catch (\Quantis\AIPortfolioAssistant\Exceptions\PricingUnavailableException $e) {
            // Forecast/trace surface: unknown pricing renders "—", not a guessed number.
            [$in, $out] = [null, null];
        }

        return $this->pricingCache[$key] = [$in, $out];
    }

    /**
     * Compute USD cost for a node from its token usage and provider pricing.
     * Returns null when pricing is unknown so the UI can show "—" rather
     * than a misleading $0.00.
     */
    /**
     * Phase 0: assemble + persist one execution trace for a workflow agent node.
     * Pulls the skill stdout/script/argv stashed during the client-tool
     * round-trip. Never throws (insert() swallows errors) — tracing must not
     * break a workflow run. Spec: docs/specs/2026-06-13-phase0-trace-store.md
     */
    private function recordExecutionTrace(array $node, ?string $provider, ?string $model, bool $success, ?string $outputText, int $inTok, int $outTok): void
    {
        $nodeId = (int)($node['id'] ?? 0);
        $config = $node['config'] ?? [];
        $sr = $this->skillResultByNode[$nodeId] ?? [];
        $out = is_array($sr['output'] ?? null) ? $sr['output'] : [];
        $this->traceStore->insert([
            'run_id'             => $this->runId,
            'ts'                 => date('Y-m-d H:i:s'),
            'env'                => 'workflow',
            'invocation_mode'    => 'workflow_node',
            'workflow_id'        => $this->currentWorkflowId,
            'node_id'            => $nodeId,
            // Through GitHub Copilot the call went to the bridge, whatever provider the node names.
            'provider'           => $this->copilotActive() ? \Quantis\AIPortfolioAssistant\Services\CopilotAccess::PROVIDER : $provider,
            'model'              => $model,
            'skill_dir'          => self::primarySkill($config)['dir_name'] ?? null,
            'script'             => $sr['script'] ?? null,
            'argv'               => $sr['argv'] ?? [],
            'skill_exit_code'    => $out['exit_code'] ?? null,
            'skill_stdout'       => $out['stdout'] ?? null,
            'skill_log_messages' => $out['log_messages'] ?? null,
            'output_files'       => array_keys(is_array($out['outputs'] ?? null) ? $out['outputs'] : []),
            'final_text'         => $outputText,
            'success'            => $success,
            'error_text'         => $success ? null : $outputText,
            'tokens_in'          => $inTok,
            'tokens_out'         => $outTok,
            'cost_usd'           => $this->computeNodeCost($provider, $inTok, $outTok),
        ] + $this->billing());
        // Mirror the skill stdout/logs into the per-run event log so the node
        // form can show them after the fact (the DB trace isn't read back by
        // the frontend). emitNodeEvent persists + streams.
        $this->emitNodeEvent('node_trace', $node, [
            'skill_dir'          => self::primarySkill($config)['dir_name'] ?? null,
            'skill_exit_code'    => $out['exit_code'] ?? null,
            'skill_stdout'       => $out['stdout'] ?? null,
            'skill_log_messages' => $out['log_messages'] ?? null,
            'final_text'         => $outputText,
            'success'            => $success,
            'error_text'         => $success ? null : $outputText,
        ]);
    }

    /** Whether this run's model calls go through GitHub Copilot (the config the runner was built on). */
    /** A node output with the provider that answered: GitHub Copilot when it is chosen, whatever the node stores. */
    private function answeredBy(array $output): array
    {
        if (isset($output['provider']) && $this->copilotActive()) {
            $output['provider'] = \Quantis\AIPortfolioAssistant\Services\CopilotAccess::PROVIDER;
        }
        return $output;
    }

    private function copilotActive(): bool
    {
        return \Quantis\AIPortfolioAssistant\Services\CopilotAccess::isActive($this->config);
    }

    /** ['billing' => 'copilot_plan'] when the Copilot plan pays this run's calls, else nothing (keys runs unchanged). */
    private function billing(): array
    {
        return $this->copilotActive() ? ['billing' => 'copilot_plan'] : [];
    }

    private function computeNodeCost(?string $provider, int $inputTokens, int $outputTokens): ?float
    {
        // The Copilot plan pays: no price is shown, never one of the named provider's (null, not 0.0 = "$0.00").
        if ($this->copilotActive()) return null;
        if (!$provider) return null;
        [$priceIn, $priceOut] = $this->getProviderPricing($provider);
        if ($priceIn === null && $priceOut === null) return null;
        return ($inputTokens * ($priceIn ?? 0) + $outputTokens * ($priceOut ?? 0)) / 1_000_000;
    }

    /**
     * A node bound to a skill needs the browser that runs it: with no
     * `client_skills` entry for its dir_name (scheduled, event-triggered,
     * robot and API runs) the run stops here instead of silently running
     * the node without its skill. Called before any LLM call.
     */
    public static function assertBoundSkillRunnable(array $config, array $clientSkills): void
    {
        // Numbered and checked skills alike: the first one the browser did not ship stops the run.
        foreach (WorkflowGraphAnalyzer::skillEntries($config) as $e) {
            $dir = $e['dir_name'];
            if (!(isset($clientSkills[$dir]) && is_array($clientSkills[$dir]))) {
                throw new \RuntimeException("Skill \"{$dir}\" can only run from the editor or in a compiled program: this run has no browser to run it.");
            }
        }
    }

    /**
     * The run's answer among the Outputs reached (id => answer): the first by id with an answer, else the first
     * reached by id, else null.
     */
    public static function firstOutputThatRan(array $outputsReached): ?string
    {
        ksort($outputsReached);
        foreach ($outputsReached as $answer) {
            if (is_string($answer) && $answer !== '') {
                return $answer;
            }
        }
        return $outputsReached === [] ? null : (string) reset($outputsReached);
    }

    /** The node's first skill entry (numbered steps first), or null when it has none. */
    private static function primarySkill(array $config): ?array
    {
        return WorkflowGraphAnalyzer::skillEntries($config)[0] ?? null;
    }

    /**
     * Pull the executable script list for a node's bound folder-backed
     * skill out of the inline `client_skills` bundle the browser sent.
     * Returns [] when the skill is DB-backed, missing from the bundle,
     * or has no scripts. Server-side resolution of folder-backed
     * scripts isn't possible — they live on the user's local FS.
     */
    private function getBoundSkillScripts(array $config): array
    {
        $bs = self::primarySkill($config);
        if ($bs === null || ($bs['source'] ?? '') !== 'local') return [];
        $dir = $bs['dir_name'] ?? '';
        if (!is_string($dir) || $dir === '') return [];
        $entry = $this->clientSkills[$dir] ?? null;
        if (!is_array($entry)) return [];
        $scripts = $entry['scripts'] ?? [];
        if (!is_array($scripts)) return [];
        $out = [];
        foreach ($scripts as $s) {
            if (!is_string($s)) continue;
            $s = trim($s);
            if ($s === '' || str_starts_with($s, '/') || str_contains($s, '..')) continue;
            $out[] = $s;
        }
        return array_values(array_unique($out));
    }

    /**
     * Build the run_skill_script tool definition for a node. Mirrors
     * ChatController::buildRunSkillScriptTool so providers consume it
     * via the same B3 short-circuit path. Workflow context note in the
     * description: the LLM should call the script rather than do the
     * transformation by hand, just like in chat.
     */
    private function buildRunSkillScriptTool(array $metadata): array
    {
        $dirName = $metadata['dir_name'];
        $scripts = $metadata['scripts'];

        $description = "Execute one of the Python scripts bundled with the active skill \"{$dirName}\". "
            . "This tool IS available to you and you should call it whenever the workflow input "
            . "maps to one of the skill's scripts — do not attempt the transformation manually if a "
            . "script can do it. Available scripts: " . implode(', ', $scripts) . ". "
            . "OUTPUT: files MUST be written to absolute paths under /outputs/ "
            . "(e.g. -o /outputs/foo.html in argv) AND listed in read_outputs.";

        return [
            'name' => 'run_skill_script',
            'description' => $description,
            'input_schema' => [
                'type' => 'object',
                'properties' => [
                    'script' => [
                        'type' => 'string',
                        'description' => 'Path to the script within the skill folder. Must be one of the listed scripts.',
                        'enum' => $scripts,
                    ],
                    'argv' => [
                        'type' => 'array',
                        'description' => 'Command-line arguments passed to the script (sys.argv[1:]). Output paths (e.g. -o, --output) MUST start with /outputs/.',
                        'items' => ['type' => 'string'],
                    ],
                    'input_files' => [
                        'type' => 'object',
                        'description' => 'OPTIONAL — small synthesized files to write before running the script. Keys are absolute paths, values are file contents.',
                        'additionalProperties' => ['type' => 'string'],
                    ],
                    'read_outputs' => [
                        'type' => 'array',
                        'description' => 'Paths whose contents should be returned to you after the script finishes. Use absolute /outputs/<filename> paths.',
                        'items' => ['type' => 'string'],
                    ],
                ],
                'required' => ['script'],
            ],
        ];
    }

    /**
     * Run an agent and, if the LLM emits a client-side tool call,
     * round-trip through the browser via the SkillToolBridge before
     * resuming. Mirrors chat's two-shot protocol but server-driven:
     * we synthesise the next-shot conversation_history (assistant
     * tool_use + user tool_result) instead of having the browser
     * re-issue the request.
     *
     * Bound to MAX_ROUNDS so a runaway tool loop can't pin the
     * worker. Stream events let the editor surface progress.
     */
    private function runAgentWithClientToolBridge(
        \AgentTeam\Models\Agent $agent,
        string $task,
        array $conversationHistory,
        int $userId,
        array $runContext,
        array $node
    ): array {
        $MAX_ROUNDS = 3;
        $bridge = new SkillToolBridge();
        $history = $conversationHistory;
        $currentTask = $task;

        for ($round = 0; $round < $MAX_ROUNDS + 1; $round++) {
            $result = $this->agentRunner->run($agent, $currentTask, $history, $userId, $runContext);

            // INSTRUMENTATION: trace token usage per round so we can pinpoint
            // where OpenAI/Gemini lose their usage in the client-tool bridge
            // (Claude/Grok/Kimi/DeepSeek report tokens; OpenAI/Gemini emit 0).
            $u = $result['usage'] ?? [];
            error_log(sprintf(
                "[BridgeUsage] node=%s provider=%s round=%d pending=%s in=%s out=%s keys=[%s]",
                $node['id'] ?? '?',
                $agent->getProvider(),
                $round,
                empty($result['pending_client_tool_call']) ? 'no' : 'yes',
                (string)($u['input_tokens'] ?? $u['prompt_tokens'] ?? 'NULL'),
                (string)($u['output_tokens'] ?? $u['completion_tokens'] ?? 'NULL'),
                is_array($u) ? implode(',', array_keys($u)) : gettype($u)
            ));

            if (empty($result['pending_client_tool_call'])) {
                return $result;
            }
            $pending = $result['pending_tool_calls'] ?? [];
            if (empty($pending) || !is_array($pending[0] ?? null)) {
                error_log("[GraphWorkflowRunner] pending_client_tool_call set but no tool_calls payload — aborting round-trip.");
                return $result;
            }
            // route_to is resolved by executeAgentNode (DispatchRouting), not the browser.
            if (($pending[0]['name'] ?? '') === DispatchRouting::TOOL_NAME) {
                return $result;
            }
            if ($round === $MAX_ROUNDS) {
                error_log("[GraphWorkflowRunner] client-tool round limit ({$MAX_ROUNDS}) hit on node {$node['id']} — returning last assistant text.");
                return $result;
            }

            // Stamp each pending call with a bridge-correlatable id
            // (provider may have generated its own; we replace with hex
            // so the result endpoint's regex accepts it). The frontend
            // dispatcher gets this id and posts the result back keyed
            // on it.
            $call = $pending[0];
            $toolCallId = SkillToolBridge::generateToolCallId();
            $callForFrontend = [
                'id' => $toolCallId,
                'name' => $call['name'] ?? 'run_skill_script',
                'input' => $call['input'] ?? [],
            ];
            $assistantText = $result['pending_assistant_text'] ?? '';
            $assistantReasoning = (string)($result['pending_assistant_reasoning'] ?? '');

            $this->nodeLog($node, 'info', 'skill',
                \AgentTeam\Services\NodeLogFormat::runningSkill(
                    $runContext['skill_metadata']['dir_name'] ?? 'skill'));
            $this->emitNodeEvent('client_tool_call', $node, [
                'tool_call_id' => $toolCallId,
                'tool_calls' => [$callForFrontend],
                'assistant_text' => $assistantText,
                'dir_name' => $runContext['skill_metadata']['dir_name'] ?? null,
            ]);

            // Same cap as the parallel path: don't let a stuck browser skill
            // hang this node for the full 5-minute default.
            $seqTimeoutMs = (int) ($this->config['parallel_skill_timeout_ms'] ?? 60000);
            $bridgeResult = $bridge->awaitResult($toolCallId, $seqTimeoutMs);
            if ($bridgeResult === null) {
                $seqTimeoutSec = (int) round($seqTimeoutMs / 1000);
                error_log("[GraphWorkflowRunner] bridge timed out ({$seqTimeoutSec}s) waiting for tool_call_id={$toolCallId}");
                $this->nodeLog($node, 'error', 'skill', \AgentTeam\Services\NodeLogFormat::skillTimedOut($seqTimeoutSec));
                throw new \RuntimeException("Skill did not return within {$seqTimeoutSec}s — it may be unable to run in the browser (e.g. heavy/blocked network fetches). Check the editor console.");
            }
            $seqStdoutBytes = strlen(is_string($bridgeResult['output']['stdout'] ?? null) ? $bridgeResult['output']['stdout'] : '');
            $this->nodeLog($node, 'info', 'skill',
                \AgentTeam\Services\NodeLogFormat::skillFinished($bridgeResult['output']['exit_code'] ?? null, $seqStdoutBytes));

            // Phase 0: stash the skill stdout/script/argv for the execution trace.
            $this->skillResultByNode[(int)($node['id'] ?? 0)] = [
                'output' => is_array($bridgeResult['output'] ?? null) ? $bridgeResult['output'] : [],
                'script' => $callForFrontend['input']['script'] ?? null,
                'argv'   => $callForFrontend['input']['argv'] ?? [],
            ];

            // Build the continuation: assistant turn that called the
            // tool, followed by the tool result. Provider buildMessages
            // converts these to native shape (Claude content blocks,
            // OpenAI tool_calls, Gemini functionCall+functionResponse).
            $assistantToolCall = [
                'id' => $toolCallId,
                'type' => 'function',
                'function' => [
                    'name' => $callForFrontend['name'],
                    'arguments' => json_encode($callForFrontend['input'] ?? new \stdClass()),
                ],
            ];
            // Gemini 2.5+/3 require the thoughtSignature from the original
            // functionCall to be echoed back on the continuation turn, or
            // the follow-up request 400s ("Function call is missing a
            // thought_signature"). GeminiProvider stamps it onto the pending
            // call; carry it through here so GeminiProvider::buildContents
            // can re-emit it on the reconstructed assistant turn. Other
            // providers don't set it, so this is a no-op for them.
            if (!empty($call['thought_signature'])) {
                $assistantToolCall['thought_signature'] = $call['thought_signature'];
            }
            $history[] = ['role' => 'user', 'content' => $currentTask];
            $history[] = [
                'role' => 'assistant',
                ...($assistantReasoning !== '' ? ['reasoning_content' => $assistantReasoning] : []),
                'content' => $assistantText,
                'tool_calls' => [$assistantToolCall],
            ];
            $history[] = [
                'role' => 'tool',
                'tool_call_id' => $toolCallId,
                'name' => $callForFrontend['name'],
                'content' => json_encode($bridgeResult, JSON_UNESCAPED_SLASHES),
            ];

            // After the first tool round, drop any forced tool_choice so
            // the model can summarize freely on the continuation turn.
            // Forcing run_skill_script again would loop the model back
            // into calling the script with no new input.
            unset($runContext['tool_choice']);
            // Empty next-turn input: the tool_result tail is what the
            // model needs to keep going. Providers' buildMessages
            // recognises this and skips a synthesized empty user turn.
            $currentTask = '';
        }

        return $result ?? ['success' => false, 'text' => ''];
    }

    /**
     * Resolve the output schema configured on a node.
     *
     * Supports two forms in node config:
     *   1. output_schema_id: <int>   — reference a saved WorkflowSchema
     *   2. output_schema: { name, description, strict, schema } — inline schema
     *
     * Returns null if no schema is configured.
     */
    private function resolveOutputSchema(array $config, int $userId): ?array
    {
        // Inline schema takes precedence ({ name, schema } or a bare JSON Schema).
        if ($inline = \Quantis\AIPortfolioAssistant\Services\OutputSchema::normalize($config['output_schema'] ?? null)) {
            return $inline;
        }

        // Reference by id
        if (!empty($config['output_schema_id']) && $this->schemaRepository) {
            $schemaId = (int) $config['output_schema_id'];
            $schema = $this->schemaRepository->findById($schemaId);
            if ($schema && $schema->getUserId() === $userId) {
                return \Quantis\AIPortfolioAssistant\Services\OutputSchema::normalize($schema->toOutputSchema());
            }
            error_log("[GraphWorkflowRunner] Output schema id {$schemaId} not found or not owned by user {$userId}");
        }

        return null;
    }

    /**
     * A code node, server-side: the shared harness via CodeNodeExecutor (spec 2026-10-07 §4).
     * Its nodeOutputs entry always carries 'exit' and 'success' (CodeNodeStep::summarize reads them);
     * a failed run is recorded there before the run fails, and an error exit is logged as an error.
     */
    private function executeCodeNode(array $node, int $userId, string $userPrompt, array $edges): array
    {
        if ($msg = self::unsupportedNodeMessage('code', $this->config)) {
            throw new \RuntimeException($msg);
        }
        $parents = CodeNodeStep::harnessParents((int) $node['id'], $edges, $this->graphNodes, $this->nodeOutputs);
        $run = (new CodeNodeExecutor($this->db, $this->config))
            ->run($node, $edges, array_keys($this->graphNodes), (string) $userId, $parents, $userPrompt,
                CodeNodeExecutor::runFolder($this->runId));
        $res = $run['result'];
        foreach ($res['tool_calls'] ?? [] as $c) {
            $this->nodeLog($node, 'info', 'tool', "{$c['server']}.{$c['tool']} ok=" . ($c['ok'] ? 'true' : 'false') . " ({$c['ms']} ms)");
        }
        $route = CodeNodeStep::routeAfter($run['data'], $res, $this->getNextNodeIds((int) $node['id'], $edges));
        if (!$route['success']) {
            $this->nodeOutputs[(int) $node['id']] = ['type' => 'code', 'output' => $route['output'], 'exit' => null, 'success' => false];
            throw new \RuntimeException("code node '{$run['data']['display']}' failed: " . ($res['error'] ?? 'unknown'));
        }
        if ($route['exit'] === 'error') {
            $this->nodeLog($node, 'error', 'done', "code node '{$run['data']['display']}' took its error exit: " . CodeNodeStep::reason($route['output']));
        }
        // What it passes on (spec call 1): the text is its output; data and files when run() passed them.
        $env = is_array($res['envelope'] ?? null) ? $res['envelope'] : [];
        return ['type' => 'code', 'output' => $route['output'], 'exit' => $route['exit'], 'success' => true,
            'envelope' => ['text' => $route['output'], 'data' => $env['data'] ?? null,
                'files' => is_array($env['files'] ?? null) ? array_values($env['files']) : []],
            'code_route' => $route];
    }

    /**
     * A twin's documentation step: a person does it. Unattended (schedule, API, robot), the run stops here. Attended,
     * the editor's pause modal asks through the client-tool bridge (as a browser skill runs) and the run waits for
     * Done, whose {text, data, files} the step hands on, or Cancel. A cancel or no answer in time ends the run.
     */
    private function executeTwinPause(array $node, array $edges): array
    {
        $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
        $name = trim((string) ($cfg['name'] ?? '')) ?: "node {$node['id']}";
        if (empty($this->config['attended'])) {
            throw new \RuntimeException("Step '{$name}' is not automated yet");
        }
        // One field per tag of its outgoing links (TwinStep.pauseFields); an untagged link counts as data.
        $tags = [];
        foreach ($edges as $e) {
            if ((int) $e['from_node_id'] === (int) $node['id']) {
                $tags[] = (string) ((is_array($e['meta'] ?? null) ? ($e['meta']['tag'] ?? '') : '') ?: 'data');
            }
        }
        $toolCallId = SkillToolBridge::generateToolCallId();
        $this->nodeLog($node, 'info', 'skill', 'waiting on a person');
        $this->emitNodeEvent('client_tool_call', $node, [
            'agent_name' => $name,
            'tool_call_id' => $toolCallId,
            'tool_calls' => [['id' => $toolCallId, 'function' => ['name' => 'twin_pause',
                'arguments' => ['node_id' => $node['id'], 'name' => $name, 'doc' => (string) ($cfg['doc'] ?? ''), 'tags' => $tags]]]],
        ]);
        $answer = (new SkillToolBridge())->awaitResult($toolCallId, (int) ($this->config['twin_pause_timeout_ms'] ?? 1800000));
        if ($answer === null || ($answer['cancelled'] ?? false) === true) {
            throw new \RuntimeException("Run cancelled at step '{$name}'");
        }
        $got = is_array($answer['envelope'] ?? null) ? $answer['envelope'] : [];
        $env = ['text' => (string) ($got['text'] ?? ''), 'data' => $got['data'] ?? null,
            'files' => is_array($got['files'] ?? null) ? array_values($got['files']) : []];
        // The node's output, as the browser's pause shows it: the text, else the data, else the file names.
        $output = $env['text'] !== '' ? $env['text']
            : ($env['data'] !== null ? (string) json_encode($env['data'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)
            : (implode(', ', array_map(fn($f) => (string) ($f['name'] ?? ''), $env['files'])) ?: "Step '{$name}' done"));
        $this->nodeLog($node, 'info', 'done', 'done by a person');
        return ['type' => 'twin-pause', 'output' => $output, 'success' => true, 'agent_name' => $name, 'envelope' => $env];
    }

    /**
     * A playbook node, server-side and unattended (nobody can approve): resolved -> exit 'done', anything else
     * -> exit 'failed' (PlaybookOutcome). With config.exits the node routes like a code node (port output_k ->
     * k-th exit, CodeNodeEmit::exitTargets); without exits it behaves as before: all children run, a failure
     * fails the run. A from-input node, or one with exits, ends its output with "Job: <first parent's JSON>" (when that is
     * a JSON object) for the complete and hand-back nodes.
     */
    private function executePlaybookNode(array $node, int $userId, string $userPrompt, array $edges): array
    {
        $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
        $parents = CodeNodeStep::parents((int) $node['id'], $edges, $this->graphNodes, $this->nodeOutputs);
        $request = $parents ? implode("\n\n", array_column($parents, 'text')) : $userPrompt;
        $fromInput = PlaybookSource::isFromInput($cfg);
        $parentText = (string) ($parents[0]['text'] ?? '');
        $transcript = '';
        $reason = null;
        if ($fromInput) {
            $src = PlaybookSource::fromInput($this->db, $userId, $cfg, $parentText);
            if ($src['ok']) {
                $cfg['playbook'] = $src['text'];
            } else {
                $reason = $src['reason'];
            }
        }
        if ($reason === null) {
            try {
                $runner = $this->playbookRunnerFactory !== null ? ($this->playbookRunnerFactory)() : new PlaybookNodeRunner($this->config);
                $res = $runner->run($userId, $cfg, $request, fn(array $ev) => null, true);
                $transcript = (string) $res['output'];
                $reason = PlaybookOutcome::reason((string) $res['status'], $res['gate'] ?? null);
            } catch (\Throwable $e) {
                $reason = PlaybookOutcome::errorReason($e);
            }
        }
        $hasExits = is_array($cfg['exits'] ?? null) && $cfg['exits'] !== [];
        $res = PlaybookOutcome::nodeResult($reason, $transcript,
            $fromInput || $hasExits ? PlaybookSource::jobLine($parentText) : null);
        $exit = $res['exit'];
        $text = $res['text'];
        if (!$hasExits) {
            if ($reason !== null) {
                throw new \RuntimeException("playbook node failed: {$reason}");
            }
            return ['type' => 'playbook', 'output' => $text, 'success' => true];
        }
        $this->nodeLog($node, $reason === null ? 'info' : 'error', 'done', 'playbook took exit ' . $exit . ($reason !== null ? ": {$reason}" : ''));
        $targets = CodeNodeEmit::exitTargets((string) $node['id'], array_values($cfg['exits']), $edges, array_keys($this->graphNodes));
        $chosen = array_map('intval', $targets[$exit] ?? []);
        $children = array_map('intval', $this->getNextNodeIds((int) $node['id'], $edges));
        return ['type' => 'playbook', 'output' => $text, 'exit' => $exit, 'success' => true,
            'code_route' => ['chosen' => $chosen, 'skip' => array_values(array_diff($children, $chosen))]];
    }

    /**
     * Execute an output node
     * Aggregates all incoming inputs (similar to merge node behavior)
     */
    private function executeOutputNode(array $node, array $edges, array $executedNodes): array
    {
        // Collect outputs from all incoming nodes
        $inputs = [];
        $inputSources = [];

        foreach ($edges as $edge) {
            if ((int)$edge['to_node_id'] === (int)$node['id']) {
                $fromNodeId = (int)$edge['from_node_id'];
                // A node counts once, however many of its exits link here, and only through the exit it took.
                if (in_array($fromNodeId, array_column($inputs, 'node_id'), true)) continue;
                if (isset($this->routedTo[$fromNodeId]) && !in_array((int)$node['id'], $this->routedTo[$fromNodeId], true)) continue;

                if (isset($this->nodeOutputs[$fromNodeId])) {
                    $output = $this->nodeOutputs[$fromNodeId]['output'] ?? '';
                    $sourceName = $this->nodeOutputs[$fromNodeId]['agent_name']
                        ?? $this->nodeOutputs[$fromNodeId]['type']
                        ?? "Node {$fromNodeId}";

                    $inputs[] = [
                        'source' => $sourceName,
                        'output' => $output,
                        'node_id' => $fromNodeId
                    ];
                    $inputSources[] = $sourceName;
                }
            }
        }

        // If only one input, return it directly without headers
        if (count($inputs) === 1) {
            return [
                'type' => 'output',
                'output' => $inputs[0]['output'],
            ];
        }

        // Multiple inputs: combine with headers and separators
        $combined = [];
        foreach ($inputs as $input) {
            $combined[] = "## 📄 {$input['source']}\n\n{$input['output']}";
        }

        error_log("[GraphWorkflowRunner] Output node aggregating " . count($inputs) . " inputs from: " . implode(', ', $inputSources));

        return [
            'type' => 'output',
            'inputs_count' => count($inputs),
            'input_sources' => $inputSources,
            'output' => implode("\n\n---\n\n", $combined),
        ];
    }

    /**
     * Get input for a node from its incoming edges
     * Uses the most recently executed incoming node for robustness
     */
    private function getInputForNode(int $nodeId, array $edges, array $executedNodes = []): string
    {
        $incomingOutputs = [];

        // Collect all incoming node outputs
        foreach ($edges as $edge) {
            if ((int)$edge['to_node_id'] === $nodeId) {
                $fromNodeId = (int)$edge['from_node_id'];
                if (isset($this->nodeOutputs[$fromNodeId])) {
                    $incomingOutputs[$fromNodeId] = $this->nodeOutputs[$fromNodeId];
                }
            }
        }

        if (empty($incomingOutputs)) {
            return '';
        }

        // Find the most recently executed incoming node
        if (!empty($executedNodes)) {
            $reversedExecuted = array_reverse($executedNodes);
            foreach ($reversedExecuted as $executedNodeId) {
                if (isset($incomingOutputs[$executedNodeId])) {
                    return $incomingOutputs[$executedNodeId]['output'] ?? '';
                }
            }
        }

        // Fallback: return the last incoming output
        $lastOutput = end($incomingOutputs);
        return $lastOutput['output'] ?? '';
    }

    /**
     * Build context string from previous node outputs
     *
     * @param int $nodeId The target node ID
     * @param array $edges All workflow edges
     * @param array $executedNodes List of executed node IDs
     * @param string $mergeStrategy How to merge multiple inputs: 'labeled' (default), 'concatenate', 'json', 'numbered', 'xml'
     * @return string The merged context string
     */
    private function buildContextForNode(int $nodeId, array $edges, array $executedNodes, string $mergeStrategy = 'labeled'): string
    {
        $inputs = [];
        $incomingEdgeCount = 0;

        // Log available outputs for debugging
        $availableOutputs = array_keys($this->nodeOutputs);
        error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): Available outputs from nodes: " . json_encode($availableOutputs));

        foreach ($edges as $edge) {
            if ((int)$edge['to_node_id'] === $nodeId) {
                $incomingEdgeCount++;
                $fromNodeId = (int)$edge['from_node_id'];
                $toPort = $edge['to_port'] ?? 'input_1';

                error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): Found incoming edge from node {$fromNodeId}");

                if (isset($this->nodeOutputs[$fromNodeId])) {
                    $output = $this->nodeOutputs[$fromNodeId];
                    $agentName = $output['agent_name'] ?? $output['type'] ?? 'Unknown';
                    error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): Output from {$fromNodeId} ({$agentName}) exists, length: " . strlen($output['output'] ?? ''));

                    if (!empty($output['output'])) {
                        // Structured outputs get a clearly marked JSON block so the
                        // downstream agent knows the upstream result is machine-readable.
                        $content = $output['output'];
                        $isStructured = !empty($output['structured']);
                        if ($isStructured) {
                            $schemaName = $output['schema_name'] ?? 'output';
                            $content = "```json schema=\"{$schemaName}\"\n{$output['output']}\n```";
                        }

                        $inputs[] = [
                            'source' => $agentName,
                            'port' => $toPort,
                            'content' => $content,
                            'from_node_id' => $fromNodeId,
                            'structured' => $isStructured,
                        ];
                    } else {
                        error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): WARNING - Output from {$fromNodeId} is empty!");
                    }
                } else {
                    error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): WARNING - No output found for node {$fromNodeId}!");
                }
            }
        }

        error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): Found {$incomingEdgeCount} incoming edges, {" . count($inputs) . "} valid inputs, strategy: {$mergeStrategy}");

        if (empty($inputs)) {
            return '';
        }

        // Single input - return as-is regardless of strategy
        if (count($inputs) === 1) {
            error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): Single input, returning as-is");
            return $inputs[0]['content'];
        }

        // Multiple inputs - apply merge strategy
        error_log("[GraphWorkflowRunner] buildContextForNode({$nodeId}): Merging " . count($inputs) . " inputs with strategy: {$mergeStrategy}");
        return $this->applyMergeStrategy($inputs, $mergeStrategy);
    }

    /**
     * Apply merge strategy to combine multiple inputs
     *
     * @param array $inputs Array of input data with 'source', 'port', 'content' keys
     * @param string $strategy The merge strategy to use
     * @return string The merged content
     */
    private function applyMergeStrategy(array $inputs, string $strategy): string
    {
        return match ($strategy) {
            'concatenate' => implode("\n\n", array_column($inputs, 'content')),
            'json' => json_encode(
                array_map(fn($i) => ['source' => $i['source'], 'content' => $i['content']], $inputs),
                JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE
            ),
            'numbered' => $this->formatNumberedInputs($inputs),
            'xml' => $this->formatXmlInputs($inputs),
            'labeled' => $this->formatLabeledInputs($inputs),
            default => $this->formatLabeledInputs($inputs),
        };
    }

    /**
     * Format inputs with numbered sections
     */
    private function formatNumberedInputs(array $inputs): string
    {
        $parts = [];
        foreach ($inputs as $i => $input) {
            $num = $i + 1;
            $parts[] = "[Input {$num} - {$input['source']}]\n{$input['content']}";
        }
        return implode("\n\n", $parts);
    }

    /**
     * Format inputs with XML-style tags (useful for structured parsing)
     */
    private function formatXmlInputs(array $inputs): string
    {
        $parts = [];
        foreach ($inputs as $i => $input) {
            $safeName = preg_replace('/[^a-zA-Z0-9_]/', '_', $input['source']);
            $parts[] = "<input source=\"{$input['source']}\" index=\"" . ($i + 1) . "\">\n{$input['content']}\n</input>";
        }
        return implode("\n\n", $parts);
    }

    /**
     * Format inputs with labeled sections (default)
     */
    private function formatLabeledInputs(array $inputs): string
    {
        $parts = [];
        foreach ($inputs as $input) {
            $parts[] = "[{$input['source']}]:\n{$input['content']}";
        }
        return implode("\n\n", $parts);
    }

    /**
     * Collect final output at the output node
     */
    private function collectFinalOutput(int $outputNodeId, array $edges): string
    {
        return $this->nodeOutputs[$outputNodeId]['output'] ?? '';
    }

    /**
     * Create workflow execution record
     */
    private function createExecution(Workflow $workflow, int $userId, array $inputVariables): int
    {
        $stmt = $this->db->prepare(
            "INSERT INTO agent_workflow_executions (workflow_id, user_id, input_variables, status, started_at)
             VALUES (?, ?, ?, 'running', NOW())"
        );
        $stmt->execute([
            $workflow->getId(),
            $userId,
            json_encode($inputVariables),
        ]);

        return (int)$this->db->lastInsertId();
    }

    /**
     * Complete workflow execution
     */
    private function completeExecution(int $executionId, array $outputs, float $responseTime, ?string $error = null): void
    {
        $this->ensureDbConnection();
        $stmt = $this->db->prepare(
            "UPDATE agent_workflow_executions
             SET status = 'completed', output = ?, error_message = ?, response_time_ms = ?, completed_at = NOW()
             WHERE id = ?"
        );
        $stmt->execute([
            json_encode($outputs),
            $error,
            (int)$responseTime,
            $executionId,
        ]);
    }

    /**
     * Fail workflow execution
     */
    private function failExecution(int $executionId, string $error): void
    {
        $this->ensureDbConnection();
        $stmt = $this->db->prepare(
            "UPDATE agent_workflow_executions
             SET status = 'failed', error_message = ?, completed_at = NOW()
             WHERE id = ?"
        );
        $stmt->execute([$error, $executionId]);
    }

    /**
     * Ensure DB connection is alive, reconnect if needed
     */
    private function ensureDbConnection(): void
    {
        try {
            $this->db->query('SELECT 1');
        } catch (\PDOException $e) {
            // Connection lost, reconnect
            error_log("[GraphWorkflowRunner] DB connection lost, reconnecting...");
            $dbConfig = $this->config['contexts_database'] ?? $this->config['database'];
            $dsn = "mysql:host={$dbConfig['host']};dbname={$dbConfig['database']};charset={$dbConfig['charset']}";
            $this->db = new PDO($dsn, $dbConfig['username'], $dbConfig['password'], [
                PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
                PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            ]);

            // Recreate repositories with new connection
            $this->graphRepository = new WorkflowGraphRepository($this->db);
            $this->agentRepository = new AgentRepository($this->db);
            // Trace store held the dead handle too — give it the fresh one.
            $this->traceStore = new ExecutionTraceStore($this->db);
            error_log("[GraphWorkflowRunner] DB reconnected successfully");
        }
    }

    /**
     * Find agent nodes from a list of node IDs
     * Used for implicit parallelism detection - when a node has multiple outgoing edges to agents
     */
    private function findAgentNodesInList(array $nodeIds, array $nodes, array $edges, array $executedNodes): array
    {
        $agentNodes = [];

        foreach ($nodeIds as $nodeId) {
            // Skip if already executed
            if (in_array($nodeId, $executedNodes)) {
                continue;
            }

            $node = $nodes[$nodeId] ?? null;
            // A dispatcher runs alone: only that path asks it to route and reads its choice.
            if ($node && $node['node_type'] === 'agent' && !$this->routes($node, $edges)) {
                $agentNodes[] = $node;
            }
        }

        return $agentNodes;
    }

    /** A dispatcher with a menu (without one it is a plain agent, and the agent is not looked up). */
    private function routes(array $node, array $edges): bool
    {
        if (DispatchRouting::targets((int) $node['id'], $edges, $this->graphNodes) === []) return false;
        $type = !empty($node['agent_id'])
            ? $this->agentRepository->findById($node['agent_id'])?->getAgentType()
            : ($node['config']['agent_type'] ?? null);
        return $type === 'dispatcher';
    }

    /**
     * Finalize one parallel node: accumulate its tokens once, record the
     * result, and emit node_complete + node_trace + a terminal node_log.
     * Idempotent — a node is emitted at most once whether it finishes inside
     * the round loop (immediate) or is swept by the final loop (defensive).
     */
    private function finalizeParallelNode(int $nodeId, array $state, array &$results): void
    {
        if (!empty($this->parallelEmitted[$nodeId])) {
            return;
        }
        $this->parallelEmitted[$nodeId] = true;

        $agent = $state['agent'];
        $usage = $state['usage'] ?? null;
        $inputTokens = $usage['input_tokens'] ?? $usage['prompt_tokens'] ?? 0;
        $outputTokens = $usage['output_tokens'] ?? $usage['completion_tokens'] ?? 0;
        $this->totalInputTokens += $inputTokens;
        $this->totalOutputTokens += $outputTokens;

        $success = (bool) ($state['success'] ?? false);
        $output = $state['output'] ?? null;
        $cost = $this->computeNodeCost($agent->getProvider(), $inputTokens, $outputTokens);

        $results[$nodeId] = [
            'type' => 'agent',
            'agent_id' => $agent->getId(),
            'agent_name' => $agent->getName(),
            'input' => $state['input'] ?? '',
            'output' => $output,
            'success' => $success,
            'usage' => $usage,
        ];

        if ($success) {
            $this->nodeLog($state['node'], 'info', 'done',
                \AgentTeam\Services\NodeLogFormat::completed($inputTokens + $outputTokens, $cost, $this->billing()['billing'] ?? null));
        }

        $this->emitNodeEvent('node_complete', $state['node'], [
            'agent_name' => $agent->getName(),
            'success' => $success,
            'output' => $output,
            'input_tokens' => $inputTokens,
            'output_tokens' => $outputTokens,
            'cost_usd' => $cost,
        ] + $this->billing());

        $this->recordExecutionTrace($state['node'], $agent->getProvider(),
            method_exists($agent, 'getModel') ? $agent->getModel() : null,
            $success, $output, $inputTokens, $outputTokens);
    }

    /**
     * Execute multiple agent nodes in TRUE parallel with tool support
     * Uses curl_multi for parallel HTTP calls, handles tool execution in rounds
     */
    private function executeAgentsInParallel(array $agentNodes, int $userId, string $userPrompt, array $edges, array $executedNodes): array
    {
        error_log("[GraphWorkflowRunner] Executing " . count($agentNodes) . " agents in TRUE parallel with tool support");

        // Debug: Log input agent node IDs
        $inputNodeIds = array_map(fn($n) => $n['id'], $agentNodes);
        error_log("[GraphWorkflowRunner] Input agent node IDs: " . implode(',', $inputNodeIds));

        $results = [];
        $agentStates = []; // Track state for each agent: messages, tools, etc.
        $maxRounds = 10; // Prevent infinite loops

        // Initialize all agents (skip duplicates)
        $initializedNodes = [];
        foreach ($agentNodes as $node) {
            if (in_array($node['id'], $initializedNodes)) {
                error_log("[GraphWorkflowRunner] Skipping duplicate agent node: {$node['id']}");
                continue;
            }
            $initializedNodes[] = $node['id'];
            $nodeId = (int)$node['id'];

            $agentId = $node['agent_id'] ?? null;
            $config = $node['config'] ?? [];

            self::assertBoundSkillRunnable($config, $this->clientSkills);

            // Build initial context and task BEFORE emitting node_start (with merge strategy from config)
            $mergeStrategy = $config['merge_strategy'] ?? 'labeled';
            $context = $this->buildContextForNode($nodeId, $edges, $executedNodes, $mergeStrategy);
            $nodePrompt = $this->promptFor($node, $userPrompt);
            $task = !empty($context) ? "Do your job on the following input:\n\n{$context}" : $nodePrompt;

            // Emit node_start with input content
            $this->emitNodeEvent('node_start', $node, [
                'input' => $task,
            ]);

            // Build agent context for template processing
            $agentContext = [
                'agent_name' => $config['agent_name'] ?? $config['name'] ?? '',
                'node_id' => $node['id'],
                'node_name' => $config['name'] ?? "Node {$node['id']}",
                'user_prompt' => $nodePrompt,
            ];

            $agent = null;
            if ($agentId) {
                $agent = $this->agentRepository->findById($agentId);
                if ($agent) {
                    // Process template placeholders in agent's instructions
                    $agentContext['agent_name'] = $agent->getName();
                    $processedInstructions = $this->processPromptTemplate(
                        $agent->getInstructions(),
                        $agentContext
                    );
                    $processedDescription = $this->processPromptTemplate(
                        $agent->getDescription(),
                        $agentContext
                    );

                    // Create a copy with processed instructions
                    $agent = new \AgentTeam\Models\Agent([
                        'id' => $agent->getId(),
                        'user_id' => $agent->getUserId(),
                        'name' => $agent->getName(),
                        'description' => $processedDescription,
                        'agent_type' => $agent->getAgentType(),
                        'provider' => $agent->getProvider(),
                        'model' => $agent->getModel(),
                        'instructions' => $processedInstructions,
                        'tools' => $agent->getTools(),
                        'settings' => $agent->getSettings(),
                    ]);
                }
            } elseif (!empty($config['agent_name']) || !empty($config['instructions'])) {
                $agentName = $config['agent_name'] ?? $config['name'] ?? 'Inline Agent';
                $agentContext['agent_name'] = $agentName;

                // Process templates in instructions and description
                $processedInstructions = $this->processPromptTemplate(
                    $config['instructions'] ?? '',
                    $agentContext
                );
                $processedDescription = $this->processPromptTemplate(
                    $config['description'] ?? '',
                    $agentContext
                );

                $agent = new \AgentTeam\Models\Agent([
                    'id' => null,
                    'user_id' => $userId,
                    'name' => $agentName,
                    'description' => $processedDescription,
                    'agent_type' => $config['agent_type'] ?? 'worker',
                    'provider' => $config['agent_provider'] ?? $config['provider'] ?? 'openai',
                    'model' => $config['model'] ?? null,
                    'instructions' => $processedInstructions,
                    'tools' => $config['tools'] ?? [],
                    'settings' => $config['settings'] ?? [],
                ]);
            }

            if (!$agent) {
                $results[$nodeId] = [
                    'type' => 'agent', 'agent_id' => null, 'agent_name' => 'Unknown',
                    'output' => 'Error: No agent configuration', 'success' => false,
                ];
                $this->emitNodeEvent('node_complete', $node, [
                    'success' => false,
                    'output' => 'Error: No agent configuration',
                    'input_tokens' => 0,
                    'output_tokens' => 0,
                ]);
                continue;
            }

            // Get tools for this agent
            $toolsFilter = !empty($config['tools']) ? $config['tools'] : ($agent->getTools() ?? []);
            $tools = $this->buildToolsForParallelAgent($agent, $toolsFilter);

            // If the node is bound to a folder-backed skill, declare
            // run_skill_script here too (the sequential path does this in
            // runAgentNode). Without it the agent has no way to run its
            // skill in a fan-out and loops empty tool-call rounds to the cap.
            $forceSkillFirstRound = false;
            $skillScripts = $this->getBoundSkillScripts($config);
            $skillDirName = self::primarySkill($config)['dir_name'] ?? null;
            if (!empty($skillScripts) && is_string($skillDirName) && $skillDirName !== '') {
                $tools[] = $this->buildRunSkillScriptTool([
                    'dir_name' => $skillDirName,
                    'scripts'  => $skillScripts,
                ]);
                $forceSkillFirstRound = true;
            }

            // Debug: Log agent setup
            $toolNames = array_map(fn($t) => $t['name'], $tools);
            error_log("[GraphWorkflowRunner] Agent {$agent->getName()} setup: provider={$agent->getProvider()}, model={$agent->getModel()}, tools=[" . implode(',', $toolNames) . "], toolsFilter=[" . implode(',', $toolsFilter ?: []) . "]");

            // Initialize agent state
            $agentStates[$nodeId] = [
                'node' => $node,
                'agent' => $agent,
                'input' => $task,
                'messages' => [
                    ['role' => 'system', 'content' => $agent->buildSystemPrompt()],
                    ['role' => 'user', 'content' => $task],
                ],
                'tools' => $tools,
                'tools_filter' => $toolsFilter,
                'force_skill' => $forceSkillFirstRound,
                'completed' => false,
                'output' => '',
                'start_time' => microtime(true),
            ];
        }

        // Execute in rounds until all agents complete
        for ($round = 0; $round < $maxRounds; $round++) {
            $pendingAgents = array_filter($agentStates, fn($s) => !$s['completed']);
            if (empty($pendingAgents)) break;

            error_log("[GraphWorkflowRunner] Parallel round {$round}: " . count($pendingAgents) . " agents pending");

            // Make parallel LLM calls via the shared, concurrency-capped
            // executor round (provider-format plumbing lives there now).
            $responses = $this->getParallelExecutor()->runConcurrentRound($pendingAgents);

            // Process responses. Skill calls are emitted during this pass and
            // awaited concurrently right after (see $pendingClientAwaits).
            $pendingClientAwaits = [];
            foreach ($responses as $nodeId => $response) {
                $state = &$agentStates[$nodeId];
                $agent = $state['agent'];

                if (!$response['success']) {
                    $state['completed'] = true;
                    $state['output'] = 'Error: ' . ($response['error'] ?? 'Unknown error');
                    $state['success'] = false;
                    $this->nodeLog($state['node'], 'error', 'error',
                        $response['error'] ?? 'Unknown error');
                    $this->finalizeParallelNode((int) $nodeId, $state, $results);
                    continue;
                }

                $parsed = $response['parsed'];

                // Check for tool calls
                if (!empty($parsed['tool_calls'])) {
                    error_log("[GraphWorkflowRunner] Agent {$agent->getName()} requested " . count($parsed['tool_calls']) . " tool calls");
                    $this->nodeLog($state['node'], 'info', 'llm',
                        \AgentTeam\Services\NodeLogFormat::modelRequestedTool(
                            $parsed['tool_calls'][0]['function']['name']
                                ?? $parsed['tool_calls'][0]['name'] ?? 'a tool'));

                    // Client-side tools (run_skill_script etc.) cannot run on
                    // the server — they execute in the browser's Pyodide. For
                    // those, assign a bridge-compatible id so the /workflows/
                    // tool-result endpoint accepts the round-trip post. Server
                    // tools keep their provider-supplied id. Other keys
                    // (incl. Gemini's thought_signature) are preserved.
                    $toolCalls = $parsed['tool_calls'];
                    foreach ($toolCalls as $i => $tc) {
                        $fn = $tc['function']['name'] ?? $tc['name'] ?? '';
                        if ($this->isClientSideToolName($fn)) {
                            $toolCalls[$i]['id'] = SkillToolBridge::generateToolCallId();
                        }
                    }

                    // Add assistant message with tool calls
                    $state['messages'][] = [
                        'role' => 'assistant',
                        'content' => $parsed['text'] ?? null,
                        'tool_calls' => $toolCalls,
                    ];

                    // Execute tools and add results. Client (skill) tools are
                    // EMITTED here but awaited AFTER this foreach, so every
                    // agent's skill is dispatched before we block — the browser
                    // worker pool then runs them concurrently. Server tools run
                    // inline via ToolsManager as before.
                    foreach ($toolCalls as $toolCall) {
                        $functionName = $toolCall['function']['name'] ?? $toolCall['name'] ?? 'function';
                        if ($this->isClientSideToolName($functionName)) {
                            if (!empty($state['skill_ran'])) {
                                // Run-once: the model already executed this
                                // node's skill. Nudge it to summarize instead of
                                // re-calling run_skill_script.
                                $state['messages'][] = [
                                    'role' => 'tool',
                                    'tool_call_id' => $toolCall['id'],
                                    'name' => $functionName,
                                    'content' => json_encode([
                                        'note' => 'You have already run this skill — its output is in the previous tool result. Do NOT call run_skill_script again. Write your final analysis now using that output.',
                                    ]),
                                ];
                            } else {
                                // Emit now; the result is filled in during the
                                // concurrent await pass after this foreach.
                                $this->emitClientToolCallInParallel($toolCall, $state['node'], $parsed['text'] ?? '');
                                $state['skill_ran'] = true;
                                $state['messages'][] = [
                                    'role' => 'tool',
                                    'tool_call_id' => $toolCall['id'],
                                    'name' => $functionName,
                                    'content' => '', // filled by the await pass below
                                ];
                                $pendingClientAwaits[] = [
                                    'nodeId'   => $nodeId,
                                    'toolCall' => $toolCall,
                                    'node'     => $state['node'],
                                    'msgIndex' => count($state['messages']) - 1,
                                ];
                            }
                        } else {
                            $toolResult = $this->executeToolForParallel($toolCall, $state['tools_filter']);
                            $state['messages'][] = [
                                'role' => 'tool',
                                'tool_call_id' => $toolCall['id'],
                                'name' => $functionName,  // Needed for Gemini
                                'content' => is_string($toolResult) ? $toolResult : json_encode($toolResult),
                            ];
                        }
                    }
                    // Agent needs another round
                } else {
                    // No tool calls - agent is done
                    $state['completed'] = true;
                    $state['output'] = $parsed['text'] ?? '';
                    $state['success'] = true;
                    $state['usage'] = $parsed['usage'] ?? null;
                    $this->nodeLog($state['node'], 'info', 'llm',
                        \AgentTeam\Services\NodeLogFormat::modelRespondedText());

                    $responseTime = (microtime(true) - $state['start_time']) * 1000;
                    error_log("[GraphWorkflowRunner] Agent {$agent->getName()} completed in {$responseTime}ms");
                    $this->finalizeParallelNode((int) $nodeId, $state, $results);
                }
            }
            unset($state); // drop the reference before indexing $agentStates directly

            // Concurrent await pass: every skill in this round was already
            // emitted above, so the browser pool ran them in parallel. Awaiting
            // them here fills each agent's placeholder tool message; total wait
            // is ~max(skill) not sum.
            if (!empty($pendingClientAwaits)) {
                error_log("[GraphWorkflowRunner] Awaiting " . count($pendingClientAwaits) . " parallel skill results concurrently");
                foreach ($pendingClientAwaits as $pend) {
                    $result = $this->awaitClientToolResultInParallel($pend['toolCall'], $pend['node']);
                    if (isset($agentStates[$pend['nodeId']]['messages'][$pend['msgIndex']])) {
                        $agentStates[$pend['nodeId']]['messages'][$pend['msgIndex']]['content'] =
                            is_string($result) ? $result : json_encode($result);
                    }
                }
            }
        }

        // IMPORTANT: Unset the reference to avoid PHP reference corruption in next loop
        unset($state);

        // Collect final results. Most nodes already finalized inside the round
        // loop (immediate emit); this sweep handles any never-completed node
        // (e.g. still pending at maxRounds) so it still reports an outcome.
        error_log("[GraphWorkflowRunner] Final agentStates keys: " . implode(',', array_keys($agentStates)));
        foreach ($agentStates as $nodeId => $finalState) {
            if (!empty($this->parallelEmitted[$nodeId])) {
                continue;
            }
            // Never completed: surface the last assistant text (or an explicit
            // message) instead of an empty result, and mark it failed.
            if (empty($finalState['completed'])) {
                $lastText = '';
                foreach (array_reverse($finalState['messages'] ?? []) as $m) {
                    if (($m['role'] ?? '') === 'assistant' && is_string($m['content'] ?? null) && $m['content'] !== '') {
                        $lastText = $m['content'];
                        break;
                    }
                }
                $finalState['output'] = $lastText !== ''
                    ? $lastText
                    : 'Agent did not finish within the tool-round limit (likely stuck calling its skill).';
                $finalState['success'] = false;
                $this->nodeLog($finalState['node'], 'error', 'error',
                    'did not finish within the tool-round limit');
            }
            $this->finalizeParallelNode((int) $nodeId, $finalState, $results);
        }

        error_log("[GraphWorkflowRunner] Parallel execution complete. Results for " . count($results) . " agents");
        return $results;
    }

    /** Shared concurrency-capped LLM-round engine. Protected so tests can inject a fake. */
    protected function getParallelExecutor(): ParallelAgentExecutor
    {
        if ($this->parallelExecutor === null) {
            $this->parallelExecutor = $this->agentRunner->createParallelExecutor(false);
        }
        return $this->parallelExecutor;
    }

    /**
     * Whether a tool name is a client-side tool that must execute in the
     * browser (Pyodide) rather than on the server. Mirrors the static list
     * in ClientSideToolsTrait::getClientSideToolNames().
     */
    private function isClientSideToolName(string $name): bool
    {
        return in_array($name, ['run_skill_script', 'discover_skill', 'Task'], true);
    }

    /**
     * Round-trip a client-side tool call to the browser during parallel
     * (fan-out) execution. Emits a client_tool_call event and blocks on the
     * skill bridge until the frontend posts the result back. This mirrors the
     * sequential bridge in runAgentWithClientToolBridge() so the parallel
     * path can run Pyodide skills too — without it, the parallel executor
     * would server-execute run_skill_script and fail ("not registered").
     *
     * The blocking awaitResult() serialises skill execution across agents in
     * the same round, but the LLM calls themselves remain parallel.
     */
    /**
     * Emit a parallel client-tool call WITHOUT waiting. The round loop emits
     * every agent's skill call first, then awaits them all
     * (awaitClientToolResultInParallel) — so the browser's worker pool runs
     * them concurrently instead of one-at-a-time. Splitting emit from await is
     * what turns the fan-out from serial into actually-parallel.
     */
    private function emitClientToolCallInParallel(array $toolCall, array $node, string $assistantText): void
    {
        $toolCallId = $toolCall['id']; // already a bridge-compatible hex
        $name = $toolCall['function']['name'] ?? $toolCall['name'] ?? 'run_skill_script';
        $args = $toolCall['function']['arguments'] ?? $toolCall['input'] ?? [];
        if (is_string($args)) {
            $args = json_decode($args, true) ?: [];
        }
        $config = $node['config'] ?? [];
        $dirName = self::primarySkill($config)['dir_name'] ?? null;

        $this->nodeLog($node, 'info', 'skill',
            \AgentTeam\Services\NodeLogFormat::runningSkill($dirName ?? 'skill'),
            ['dir_name' => $dirName]);
        $this->emitNodeEvent('client_tool_call', $node, [
            'tool_call_id' => $toolCallId,
            'tool_calls' => [[
                'id' => $toolCallId,
                'name' => $name,
                'input' => $args,
            ]],
            'assistant_text' => $assistantText,
            'dir_name' => $dirName,
        ]);
    }

    /**
     * Block until a previously-emitted parallel client-tool call returns (or
     * times out). Because all of a round's calls were emitted first and run
     * concurrently on the browser pool, awaiting them sequentially here still
     * completes in ~max(skill) rather than sum. 120s default leaves room for a
     * worker cold start (each worker loads its own Pyodide) plus the skill run;
     * safe because a concurrent batch means one slow skill no longer blocks the
     * others.
     */
    private function awaitClientToolResultInParallel(array $toolCall, array $node): string
    {
        $bridge = new SkillToolBridge();
        $toolCallId = $toolCall['id'];
        $args = $toolCall['function']['arguments'] ?? $toolCall['input'] ?? [];
        if (is_string($args)) {
            $args = json_decode($args, true) ?: [];
        }
        $timeoutMs = (int) ($this->config['parallel_skill_timeout_ms'] ?? 120000);
        $bridgeResult = $bridge->awaitResult($toolCallId, $timeoutMs);
        if ($bridgeResult === null) {
            $timeoutSec = (int) round($timeoutMs / 1000);
            error_log("[GraphWorkflowRunner] parallel client-tool bridge timed out ({$timeoutSec}s) for tool_call_id={$toolCallId}");
            $this->nodeLog($node, 'error', 'skill', \AgentTeam\Services\NodeLogFormat::skillTimedOut($timeoutSec));
            return json_encode(['error' => "Skill did not return within {$timeoutSec}s — check the editor console for a worker/Pyodide error."]);
        }
        $stdoutBytes = strlen(is_string($bridgeResult['output']['stdout'] ?? null) ? $bridgeResult['output']['stdout'] : '');
        $this->nodeLog($node, 'info', 'skill',
            \AgentTeam\Services\NodeLogFormat::skillFinished($bridgeResult['output']['exit_code'] ?? null, $stdoutBytes));
        // Phase 0: stash the skill stdout/script/argv for the execution trace.
        $this->skillResultByNode[(int)($node['id'] ?? 0)] = [
            'output' => is_array($bridgeResult['output'] ?? null) ? $bridgeResult['output'] : [],
            'script' => $args['script'] ?? null,
            'argv'   => $args['argv'] ?? [],
        ];
        return json_encode($bridgeResult, JSON_UNESCAPED_SLASHES);
    }

    /**
     * Execute a tool call for parallel execution
     */
    private function executeToolForParallel(array $toolCall, ?array $toolsFilter): string
    {
        $functionName = $toolCall['function']['name'] ?? '';
        $arguments = json_decode($toolCall['function']['arguments'] ?? '{}', true) ?? [];

        error_log("[GraphWorkflowRunner] Executing tool: {$functionName}");

        try {
            // Use the ToolsManager to execute the tool
            $result = $this->agentRunner->getToolsManager()->execute($functionName, $arguments);
            return is_string($result) ? $result : json_encode($result);
        } catch (\Exception $e) {
            error_log("[GraphWorkflowRunner] Tool execution error: " . $e->getMessage());
            return json_encode(['error' => $e->getMessage()]);
        }
    }

    /**
     * Build tools array for parallel agent execution
     */
    private function buildToolsForParallelAgent(\AgentTeam\Models\Agent $agent, ?array $toolsFilter): array
    {
        $allTools = $this->agentRunner->getToolsManager()->getToolDefinitions();

        if (empty($toolsFilter)) {
            return $allTools;
        }

        return array_values(array_filter($allTools, function($tool) use ($toolsFilter) {
            return in_array($tool['name'], $toolsFilter, true);
        }));
    }

    /**
     * [DEPRECATED] Original curl_multi parallel execution without tool support
     */
    private function executeAgentsInParallelNoTools(array $agentNodes, int $userId, string $userPrompt, array $edges, array $executedNodes): array
    {
        error_log("[GraphWorkflowRunner] Executing " . count($agentNodes) . " agents in parallel (no tools)");

        $multiHandle = curl_multi_init();
        $curlHandles = [];
        $agentContexts = [];

        // Prepare all agent requests
        foreach ($agentNodes as $index => $node) {
            $nodeId = (int)$node['id'];

            // Get agent configuration
            $agentId = $node['agent_id'] ?? null;
            $config = $node['config'] ?? [];

            // Build context from previous nodes BEFORE emitting node_start (with merge strategy from config)
            $mergeStrategy = $config['merge_strategy'] ?? 'labeled';
            $context = $this->buildContextForNode($nodeId, $edges, $executedNodes, $mergeStrategy);

            // Determine task input
            $task = !empty($context)
                ? "Do your job on the following input:\n\n{$context}"
                : $this->promptFor($node, $userPrompt);

            // Emit node_start event with input content
            $this->emitNodeEvent('node_start', $node, [
                'input' => $task,
            ]);

            $agent = null;
            if ($agentId) {
                $agent = $this->agentRepository->findById($agentId);
            } elseif (!empty($config['agent_name']) || !empty($config['instructions'])) {
                // Inline agent configuration
                $agent = new \AgentTeam\Models\Agent([
                    'id' => null,
                    'user_id' => $userId,
                    'name' => $config['agent_name'] ?? $config['name'] ?? 'Inline Agent',
                    'description' => $config['description'] ?? '',
                    'agent_type' => $config['agent_type'] ?? 'worker',
                    'provider' => $config['agent_provider'] ?? $config['provider'] ?? 'openai',
                    'model' => $config['model'] ?? null,
                    'instructions' => $config['instructions'] ?? '',
                    'tools' => $config['tools'] ?? [],
                    'settings' => $config['settings'] ?? [],
                ]);
            }

            if (!$agent) {
                error_log("[GraphWorkflowRunner] No agent configuration for node {$nodeId}");
                continue;
            }

            // Build LLM request
            error_log("[GraphWorkflowRunner] Building request for {$agent->getName()} - Provider: {$agent->getProvider()}, Model: {$agent->getModel()}");
            $request = $this->buildAgentLLMRequest($agent, $task, $config);

            if (!$request) {
                error_log("[GraphWorkflowRunner] Failed to build request for agent {$agent->getName()}");
                continue;
            }
            error_log("[GraphWorkflowRunner] Request URL: {$request['url']}");

            // Create curl handle
            $ch = curl_init($request['url']);
            curl_setopt_array($ch, [
                CURLOPT_POST => true,
                CURLOPT_POSTFIELDS => json_encode($request['payload']),
                CURLOPT_HTTPHEADER => $request['headers'],
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_TIMEOUT => 600, // 10 minutes for LLM calls
                CURLOPT_CONNECTTIMEOUT => 30,
            ]);

            curl_multi_add_handle($multiHandle, $ch);
            $curlHandles[$index] = [
                'handle' => $ch,
                'node' => $node,
                'agent' => $agent,
                'provider' => $request['provider'],
            ];

            $agentContexts[$nodeId] = [
                'agent' => $agent,
                'task' => $task,
                'start_time' => microtime(true),
            ];

            error_log("[GraphWorkflowRunner] Prepared parallel request for agent: {$agent->getName()}");
        }

        if (empty($curlHandles)) {
            return [];
        }

        // Execute all requests in parallel
        error_log("[GraphWorkflowRunner] Starting parallel execution of " . count($curlHandles) . " LLM requests");
        $running = null;
        do {
            curl_multi_exec($multiHandle, $running);
            curl_multi_select($multiHandle, 1.0);
        } while ($running > 0);

        // Collect results
        $results = [];
        foreach ($curlHandles as $index => $handleInfo) {
            $ch = $handleInfo['handle'];
            $node = $handleInfo['node'];
            $agent = $handleInfo['agent'];
            $provider = $handleInfo['provider'];
            $nodeId = (int)$node['id'];

            $response = curl_multi_getcontent($ch);
            $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
            $error = curl_error($ch);

            curl_multi_remove_handle($multiHandle, $ch);
            curl_close($ch);

            $responseTime = (microtime(true) - $agentContexts[$nodeId]['start_time']) * 1000;

            if ($error) {
                error_log("[GraphWorkflowRunner] Parallel agent error for {$agent->getName()}: {$error}");
                $results[$nodeId] = [
                    'type' => 'agent',
                    'agent_id' => $agent->getId(),
                    'agent_name' => $agent->getName(),
                    'output' => "Error: Connection failed - {$error}",
                    'success' => false,
                    'error' => $error,
                ];

                $this->emitNodeEvent('node_complete', $node, [
                    'agent_name' => $agent->getName(),
                    'success' => false,
                    'output' => "Error: Connection failed - {$error}",
                    'input_tokens' => 0,
                    'output_tokens' => 0,
                ]);
                continue;
            }

            if ($httpCode >= 400) {
                error_log("[GraphWorkflowRunner] Parallel agent HTTP error for {$agent->getName()}: {$httpCode}");
                error_log("[GraphWorkflowRunner] Error response body: " . substr($response, 0, 500));
                $results[$nodeId] = [
                    'type' => 'agent',
                    'agent_id' => $agent->getId(),
                    'agent_name' => $agent->getName(),
                    'output' => "Error: HTTP {$httpCode}",
                    'success' => false,
                    'error' => "HTTP error: {$httpCode}",
                ];

                $this->emitNodeEvent('node_complete', $node, [
                    'agent_name' => $agent->getName(),
                    'success' => false,
                    'output' => "Error: HTTP {$httpCode}",
                    'input_tokens' => 0,
                    'output_tokens' => 0,
                ]);
                continue;
            }

            // Parse response based on provider
            $parsed = $this->parseAgentLLMResponse($response, $provider);

            error_log("[GraphWorkflowRunner] Parallel agent {$agent->getName()} completed in {$responseTime}ms");

            $agentOutput = $parsed['text'] ?? '';
            $agentInput = $agentContexts[$nodeId]['task'] ?? '';
            $usage = $parsed['usage'] ?? null;
            $inputTokens = $usage['input_tokens'] ?? $usage['prompt_tokens'] ?? 0;
            $outputTokens = $usage['output_tokens'] ?? $usage['completion_tokens'] ?? 0;
            $this->totalInputTokens += $inputTokens;
            $this->totalOutputTokens += $outputTokens;

            $results[$nodeId] = [
                'type' => 'agent',
                'agent_id' => $agent->getId(),
                'agent_name' => $agent->getName(),
                'input' => $agentInput,
                'output' => $agentOutput,
                'success' => true,
                'usage' => $usage,
            ];

            $this->emitNodeEvent('node_complete', $node, [
                'agent_name' => $agent->getName(),
                'success' => true,
                'output' => $agentOutput,
                'input_tokens' => $inputTokens,
                'output_tokens' => $outputTokens,
            ]);
        }

        curl_multi_close($multiHandle);

        error_log("[GraphWorkflowRunner] Parallel execution complete. Results for " . count($results) . " agents");
        return $results;
    }

    /**
     * Build HTTP request for an agent's LLM API call
     */
    private function buildAgentLLMRequest(\AgentTeam\Models\Agent $agent, string $task, array $nodeConfig = []): ?array
    {
        $provider = $agent->getProvider();
        $model = $agent->getModel();
        $settings = $agent->getSettings();

        // Build system prompt
        $systemPrompt = $agent->buildSystemPrompt();

        // Build messages
        $messages = [
            ['role' => 'system', 'content' => $systemPrompt],
            ['role' => 'user', 'content' => $task],
        ];

        // GitHub Copilot chosen: the bridge with the node's model, never a provider key.
        if (CopilotAccess::isActive($this->config)) {
            $copilotModel = CopilotAccess::modelFor($this->config, strtolower((string) $provider), $model);
            if ($copilotModel === null) {
                error_log("[GraphWorkflowRunner] No model is set for provider '{$provider}' (GitHub Copilot)");
                return null;
            }
            return CopilotAccess::httpRequest($this->config, $copilotModel, $messages, [],
                (int) ($settings['max_tokens'] ?? 4096), (float) ($settings['temperature'] ?? 0.7));
        }

        // Helper to get provider config - merges database settings with config file API keys
        $getProviderConfig = function($name) {
            // Get config file settings first (has API keys)
            $configSettings = null;
            if (isset($this->config[$name])) {
                $configSettings = $this->config[$name];
            } elseif (isset($this->config['providers'][$name])) {
                $configSettings = $this->config['providers'][$name];
            }

            // Try to get database settings (has model/display preferences)
            try {
                $sql = "SELECT * FROM system_llm_settings WHERE provider_key = :key AND enabled = 1 LIMIT 1";
                $stmt = $this->db->prepare($sql);
                $stmt->execute([':key' => $name]);
                $dbConfig = $stmt->fetch(\PDO::FETCH_ASSOC);
                $dbConfig = $dbConfig ? \Quantis\AIPortfolioAssistant\Services\ApiKeyCrypto::openRow($dbConfig, \Quantis\AIPortfolioAssistant\Services\ApiKeyCrypto::keys($this->config)) : $dbConfig;

                if ($dbConfig) {
                    // Merge: use DB for model/settings, but prefer config file for API key if DB key is empty
                    $dbApiKey = $dbConfig['api_key'] ?? '';
                    $configApiKey = $configSettings['api_key'] ?? '';

                    return [
                        'api_key' => !empty($dbApiKey) ? $dbApiKey : $configApiKey,
                        'model' => $dbConfig['model'] ?: ($configSettings['model'] ?? ''),
                        'base_url' => $dbConfig['base_url'] ?: ($configSettings['base_url'] ?? ''),
                        'max_tokens' => (int)($dbConfig['max_tokens'] ?: ($configSettings['max_tokens'] ?? 4096)),
                        'temperature' => (float)($dbConfig['temperature'] ?? ($configSettings['temperature'] ?? 0.7)),
                        'chat_endpoint' => $dbConfig['chat_endpoint'] ?: ($configSettings['chat_endpoint'] ?? ''),
                        'api_format' => $dbConfig['api_format'] ?: ($configSettings['api_format'] ?? 'openai'),
                        'streaming' => (bool)($dbConfig['streaming'] ?? true),
                        'supports_tools' => (bool)($dbConfig['supports_tools'] ?? true),
                        'supported_models' => json_decode($dbConfig['supported_models'] ?? '[]', true),
                    ];
                }
            } catch (\Exception $e) {
                error_log("[GraphWorkflowRunner] Error loading provider from DB: " . $e->getMessage());
            }

            // Fallback to config file only
            return $configSettings;
        };

        // The provider's endpoint: vendor default unless system_llm_settings
        // points it at a gateway (one entry point serving several providers).
        $baseUrl = static fn(?array $cfg, string $default): string =>
            rtrim((($cfg['base_url'] ?? '') ?: $default), '/');
        // Full request URL: gpt_admin stores a gateway as origin (base_url) +
        // path (chat_endpoint), so the configured path wins over the default.
        $url = static fn(?array $cfg, string $defaultBase, string $defaultPath): string =>
            $baseUrl($cfg, $defaultBase) . (($cfg['chat_endpoint'] ?? '') ?: $defaultPath);

        // Get API configuration based on provider
        switch ($provider) {
            case 'openai':
                $providerConfig = $getProviderConfig('openai');
                $apiKey = $providerConfig['api_key'] ?? $_ENV['OPENAI_API_KEY'] ?? null;
                if (!$apiKey) {
                    error_log("[GraphWorkflowRunner] No OpenAI API key configured");
                    return null;
                }

                // For OpenAI reasoning models (o1, o3, gpt-5.x), use higher max_tokens
                // to allow room for both reasoning and output tokens
                $maxTokens = $settings['max_tokens'] ?? ($providerConfig['max_tokens'] ?? 16384);

                $payload = [
                    'model' => $model ?: ($providerConfig['model'] ?? 'gpt-4o'),
                    'messages' => $messages,
                    'temperature' => $settings['temperature'] ?? 0.7,
                    'max_completion_tokens' => $maxTokens,
                ];

                return [
                    'url' => $url($providerConfig, 'https://api.openai.com', '/v1/chat/completions'),
                    'headers' => [
                        'Content-Type: application/json',
                        'Authorization: Bearer ' . $apiKey,
                    ],
                    'payload' => $payload,
                    'provider' => 'openai',
                ];

            case 'claude':
            case 'anthropic':
                $providerConfig = $getProviderConfig('claude') ?? $getProviderConfig('anthropic');
                $apiKey = $providerConfig['api_key'] ?? $_ENV['ANTHROPIC_API_KEY'] ?? null;
                if (!$apiKey) {
                    error_log("[GraphWorkflowRunner] No Anthropic API key configured");
                    return null;
                }

                // Claude uses different message format
                $claudeMessages = [
                    ['role' => 'user', 'content' => $task],
                ];

                $payload = [
                    'model' => $model ?: ($providerConfig['model'] ?? 'claude-sonnet-4-20250514'),
                    'max_tokens' => $settings['max_tokens'] ?? 4096,
                    'system' => $systemPrompt,
                    'messages' => $claudeMessages,
                ];
                // The node's Effort setting (how much Claude thinks), when one is set.
                $payload = \Quantis\AIPortfolioAssistant\Providers\ClaudeProvider::withEffort(
                    $payload, \Quantis\AIPortfolioAssistant\Providers\ClaudeProvider::effortLevel($settings['effort'] ?? null));

                return [
                    'url' => $url($providerConfig, 'https://api.anthropic.com', '/v1/messages'),
                    'headers' => [
                        'Content-Type: application/json',
                        'x-api-key: ' . $apiKey,
                        'anthropic-version: 2023-06-01',
                    ],
                    'payload' => $payload,
                    'provider' => 'claude',
                ];

            case 'gemini':
            case 'google':
                $providerConfig = $getProviderConfig('gemini') ?? $getProviderConfig('google');
                $apiKey = $providerConfig['api_key'] ?? $_ENV['GEMINI_API_KEY'] ?? null;
                if (!$apiKey) {
                    error_log("[GraphWorkflowRunner] No Gemini API key configured");
                    return null;
                }

                $geminiModel = $model ?: ($providerConfig['model'] ?? 'gemini-3.6-flash');
                // Same rule as GeminiProvider: a base without a version gets /v1beta.
                $geminiBase = $baseUrl($providerConfig, 'https://generativelanguage.googleapis.com/v1beta');
                if (strpos($geminiBase, '/v1beta') === false && strpos($geminiBase, '/v1') === false) {
                    $geminiBase .= '/v1beta';
                }
                $payload = [
                    'contents' => [
                        ['role' => 'user', 'parts' => [['text' => $systemPrompt . "\n\n" . $task]]],
                    ],
                    'generationConfig' => [
                        'temperature' => $settings['temperature'] ?? 0.7,
                        'maxOutputTokens' => $settings['max_tokens'] ?? 4096,
                    ],
                ];

                return [
                    'url' => $geminiBase . "/models/{$geminiModel}:generateContent?key={$apiKey}",
                    'headers' => [
                        'Content-Type: application/json',
                    ],
                    'payload' => $payload,
                    'provider' => 'gemini',
                ];

            case 'deepseek':
                $providerConfig = $getProviderConfig('deepseek');
                $apiKey = $providerConfig['api_key'] ?? $_ENV['DEEPSEEK_API_KEY'] ?? null;
                if (!$apiKey) {
                    error_log("[GraphWorkflowRunner] No DeepSeek API key configured");
                    return null;
                }

                $payload = [
                    'model' => $model ?: ($providerConfig['model'] ?? 'deepseek-chat'),
                    'messages' => $messages,
                    'temperature' => $settings['temperature'] ?? 0.7,
                    'max_tokens' => $settings['max_tokens'] ?? 4096,
                ];

                return [
                    'url' => $url($providerConfig, 'https://api.deepseek.com', '/v1/chat/completions'),
                    'headers' => [
                        'Content-Type: application/json',
                        'Authorization: Bearer ' . $apiKey,
                    ],
                    'payload' => $payload,
                    'provider' => 'deepseek',
                ];

            case 'grok':
                $providerConfig = $getProviderConfig('grok');
                $apiKey = $providerConfig['api_key'] ?? $_ENV['XAI_API_KEY'] ?? null;
                if (!$apiKey) {
                    error_log("[GraphWorkflowRunner] No Grok API key configured");
                    return null;
                }

                $payload = [
                    'model' => $model ?: ($providerConfig['model'] ?? 'grok-2-latest'),
                    'messages' => $messages,
                    'temperature' => $settings['temperature'] ?? 0.7,
                    'max_tokens' => $settings['max_tokens'] ?? 4096,
                ];

                return [
                    'url' => $url($providerConfig, 'https://api.x.ai', '/v1/chat/completions'),
                    'headers' => [
                        'Content-Type: application/json',
                        'Authorization: Bearer ' . $apiKey,
                    ],
                    'payload' => $payload,
                    'provider' => 'grok',
                ];

            case 'kimi':
                $providerConfig = $getProviderConfig('kimi');
                $apiKey = $providerConfig['api_key'] ?? $_ENV['KIMI_API_KEY'] ?? null;
                if (!$apiKey) {
                    error_log("[GraphWorkflowRunner] No Kimi API key configured");
                    return null;
                }

                // Kimi requires temperature=1 for some models, so we don't send temperature
                $payload = [
                    'model' => $model ?: ($providerConfig['model'] ?? 'moonshot-v1-auto'),
                    'messages' => $messages,
                    'max_tokens' => $settings['max_tokens'] ?? 4096,
                ];

                return [
                    'url' => $url($providerConfig, 'https://api.moonshot.ai', '/v1/chat/completions'),
                    'headers' => [
                        'Content-Type: application/json',
                        'Authorization: Bearer ' . $apiKey,
                    ],
                    'payload' => $payload,
                    'provider' => 'kimi',
                ];

            default:
                // Try to find provider in config
                $providerConfig = $getProviderConfig($provider);

                if (!$providerConfig) {
                    error_log("[GraphWorkflowRunner] Unknown provider: {$provider}");
                    return null;
                }

                $apiKey = $providerConfig['api_key'] ?? null;
                $baseUrl = $providerConfig['base_url'] ?? null;

                if (!$apiKey || !$baseUrl) {
                    error_log("[GraphWorkflowRunner] Missing config for provider: {$provider}");
                    return null;
                }

                $payload = [
                    'model' => $model ?: ($providerConfig['model'] ?? 'default'),
                    'messages' => $messages,
                    'temperature' => $settings['temperature'] ?? 0.7,
                    'max_tokens' => $settings['max_tokens'] ?? 4096,
                ];

                return [
                    'url' => rtrim($baseUrl, '/') . ($providerConfig['chat_endpoint'] ?? '/v1/chat/completions'),
                    'headers' => [
                        'Content-Type: application/json',
                        'Authorization: Bearer ' . $apiKey,
                    ],
                    'payload' => $payload,
                    'provider' => $provider,
                ];
        }
    }

    /**
     * Parse LLM response based on provider
     */
    private function parseAgentLLMResponse(string $response, string $provider): array
    {
        $decoded = json_decode($response, true);

        if (!$decoded) {
            error_log("[GraphWorkflowRunner] parseAgentLLMResponse: Invalid JSON response");
            return ['text' => '', 'usage' => null, 'error' => 'Invalid JSON response'];
        }

        switch ($provider) {
            case 'openai':
            case 'deepseek':
            case 'grok':
            case 'kimi':
                // OpenAI-compatible format
                $text = $decoded['choices'][0]['message']['content'] ?? '';
                $usage = $decoded['usage'] ?? null;

                // Debug: log if content is empty but we got a response
                if (empty($text) && !empty($decoded['choices'])) {
                    error_log("[GraphWorkflowRunner] OpenAI response has empty content. Message: " . json_encode($decoded['choices'][0]['message'] ?? 'no message'));
                }

                return ['text' => $text, 'usage' => $usage];

            case 'claude':
                // Anthropic format
                $text = '';
                foreach ($decoded['content'] ?? [] as $block) {
                    if (($block['type'] ?? '') === 'text') {
                        $text .= $block['text'] ?? '';
                    }
                }
                $usage = $decoded['usage'] ?? null;
                return ['text' => $text, 'usage' => $usage];

            case 'gemini':
                // Google Gemini format
                $text = $decoded['candidates'][0]['content']['parts'][0]['text'] ?? '';
                $usage = $decoded['usageMetadata'] ?? null;
                return ['text' => $text, 'usage' => $usage];

            default:
                // Try OpenAI format as fallback
                $text = $decoded['choices'][0]['message']['content'] ?? $decoded['text'] ?? '';
                return ['text' => $text, 'usage' => $decoded['usage'] ?? null];
        }
    }

    // =========================================================================
    // DOCUMENT CONTEXT BUILDING METHODS
    // =========================================================================

    private const UNIVERSALFS_PATH = '/Applications/XAMPP/xamppfiles/htdocs/universalfs';
    private const ROOT_FOLDER = 'synergyaichatroot';
    private const UNIVERSALFS_USER_ID = 'Synergyaichat';

    /**
     * Build document context string from attached documents
     */
    private function buildDocumentsContext(array $node): string
    {
        $documents = $node['config']['documents'] ?? [];
        if (empty($documents)) {
            return '';
        }

        $textParts = ["## Attached Documents\n"];
        $imageCount = 0;

        foreach ($documents as $doc) {
            if ($this->isImageFile($doc['mimeType'] ?? '')) {
                $imageCount++;
                continue; // Images are handled separately for multimodal
            }

            try {
                $content = $this->readDocumentContent($doc);
                if (!empty($content)) {
                    $textParts[] = "### {$doc['name']}\n```\n{$content}\n```\n";
                }
            } catch (\Exception $e) {
                error_log("[GraphWorkflowRunner] Error reading document {$doc['name']}: " . $e->getMessage());
                $textParts[] = "### {$doc['name']}\n[Error: Could not read document]\n";
            }
        }

        if ($imageCount > 0) {
            $textParts[] = "\n_Note: {$imageCount} image(s) attached (processed separately if model supports vision)_\n";
        }

        return count($textParts) > 1 ? implode("\n", $textParts) : '';
    }

    /**
     * Get document images for multimodal models
     * Returns array of image content blocks for API
     */
    private function getDocumentImages(array $node): array
    {
        $documents = $node['config']['documents'] ?? [];
        $images = [];

        foreach ($documents as $doc) {
            if (!$this->isImageFile($doc['mimeType'] ?? '')) {
                continue;
            }

            // Skip locally stored images (cannot be accessed by backend)
            $storage = $doc['storage'] ?? 'remote';
            if ($storage === 'local') {
                error_log("[GraphWorkflowRunner] Skipping local image: {$doc['name']} (stored on user's machine)");
                continue;
            }

            try {
                $imageData = $this->readFileRaw($doc);
                if ($imageData) {
                    $images[] = [
                        'type' => 'image',
                        'source' => [
                            'type' => 'base64',
                            'media_type' => $doc['mimeType'],
                            'data' => base64_encode($imageData)
                        ]
                    ];
                }
            } catch (\Exception $e) {
                error_log("[GraphWorkflowRunner] Error reading image {$doc['name']}: " . $e->getMessage());
            }
        }

        return $images;
    }

    /**
     * Read document content as text
     */
    private function readDocumentContent(array $doc): string
    {
        // Check if this is a locally stored document (File System Access API)
        $storage = $doc['storage'] ?? 'remote';
        if ($storage === 'local') {
            $docId = (string) ($doc['id'] ?? '');

            // Bound-skill workflow: the browser pre-stashed the file
            // body for Pyodide /scratch/<name>. Tell the agent where to
            // find it via run_skill_script instead of inlining ~14K
            // tokens of body it would just hand back to the script
            // anyway. Mirrors the chat B3 pre-write pattern.
            if ($docId !== '' && isset($this->scratchFilesByDocId[$docId])) {
                $sf = $this->scratchFilesByDocId[$docId];
                $path = (string) ($sf['path'] ?? '');
                $mime = (string) ($sf['mime_type'] ?? 'application/octet-stream');
                $size = (int) ($sf['size'] ?? 0);
                error_log("[GraphWorkflowRunner] Using scratch reference for {$doc['name']} → {$path} ({$size} bytes)");
                return "[Pre-loaded into the script runtime at `{$path}` ({$mime}, {$size} bytes). "
                    . "When you call run_skill_script, reference this path in argv (e.g. `argv: [\"-i\", \"{$path}\", \"-o\", \"/outputs/<name>\"]`). "
                    . "Do not paste or restate the file content — the script will read it directly.]";
            }

            // Non-skill workflow: ship the body inline so generic
            // agents can see it. Without inline content, fall back to
            // the legacy "stored locally" message (scheduled cron runs
            // and browsers without the bridge can't reach the file).
            error_log("[GraphWorkflowRunner] readDocumentContent local doc id={$docId} name={$doc['name']} inlineKeys=" . json_encode(array_keys($this->inlineDocuments)));
            if ($docId !== '' && isset($this->inlineDocuments[$docId]) && is_string($this->inlineDocuments[$docId])) {
                error_log("[GraphWorkflowRunner] Using inline content for {$doc['name']} (" . strlen($this->inlineDocuments[$docId]) . " chars)");
                return $this->inlineDocuments[$docId];
            }
            error_log("[GraphWorkflowRunner] Skipping local document: {$doc['name']} (stored on user's machine, no inline content shipped)");
            return "[Document '{$doc['name']}' is stored locally on user's machine and cannot be accessed during server-side execution. Please use cloud storage for scheduled workflows.]";
        }

        $mimeType = $doc['mimeType'] ?? 'application/octet-stream';

        // PDF: extract text
        if ($mimeType === 'application/pdf') {
            return $this->extractPdfText($doc);
        }

        // Text files: read directly
        $content = $this->readFileRaw($doc);
        if ($content === null) {
            return '';
        }

        // Ensure content is valid UTF-8
        if (!mb_check_encoding($content, 'UTF-8')) {
            $content = mb_convert_encoding($content, 'UTF-8', 'auto');
        }

        return $content;
    }

    /**
     * Read raw file content from storage
     */
    private function readFileRaw(array $doc): ?string
    {
        $storagePath = $doc['path'] ?? '';
        $fullPath = $doc['fullPath'] ?? '';

        if (empty($storagePath) && empty($fullPath)) {
            return null;
        }

        // The path comes from the workflow definition: no '.' or '..' segment
        $relative = ltrim($fullPath ?: (self::ROOT_FOLDER . '/' . $storagePath), '/');
        if (str_contains($relative, "\0") || preg_match('#(^|[/\\\\])\.\.?([/\\\\]|$)#', $relative)) {
            return null;
        }

        // Try universalFS first
        $adapter = $this->getDocumentStorageAdapter();
        if ($adapter) {
            try {
                $path = '/' . $relative;
                $stream = $adapter->readStream($path);
                $content = stream_get_contents($stream);
                fclose($stream);
                return $content;
            } catch (\Exception $e) {
                error_log("[GraphWorkflowRunner] universalFS read error: " . $e->getMessage());
            }
        }

        // Fallback to local storage
        $localPath = $this->getDocumentLocalPath($relative);
        if ($localPath !== null) {
            return file_get_contents($localPath);
        }

        return null;
    }

    /**
     * Extract text from PDF file
     */
    private function extractPdfText(array $doc): string
    {
        // Read raw PDF content
        $pdfContent = $this->readFileRaw($doc);
        if (!$pdfContent) {
            return '[PDF content could not be read]';
        }

        // Create temp file for pdftotext
        $tmpFile = tempnam(sys_get_temp_dir(), 'pdf_');
        file_put_contents($tmpFile, $pdfContent);

        try {
            // Try pdftotext (from poppler-utils)
            $output = shell_exec("pdftotext -layout '{$tmpFile}' - 2>/dev/null");

            if ($output !== null && !empty(trim($output))) {
                return trim($output);
            }

            // Fallback: basic text extraction from PDF
            return $this->basicPdfTextExtract($pdfContent);

        } finally {
            if (file_exists($tmpFile)) {
                unlink($tmpFile);
            }
        }
    }

    /**
     * Basic PDF text extraction (fallback when pdftotext not available)
     */
    private function basicPdfTextExtract(string $pdfContent): string
    {
        // Simple regex-based text extraction
        $text = '';

        // Extract text between stream markers
        if (preg_match_all('/stream\s*(.*?)\s*endstream/s', $pdfContent, $matches)) {
            foreach ($matches[1] as $stream) {
                // Try to decode if compressed
                $decoded = @gzuncompress($stream);
                if ($decoded !== false) {
                    $stream = $decoded;
                }

                // Extract text objects
                if (preg_match_all('/\((.*?)\)/', $stream, $textMatches)) {
                    $text .= implode(' ', $textMatches[1]) . "\n";
                }
            }
        }

        return !empty(trim($text)) ? trim($text) : '[PDF text extraction limited - install pdftotext for better results]';
    }

    /**
     * Check if MIME type is an image
     */
    private function isImageFile(string $mimeType): bool
    {
        return str_starts_with($mimeType, 'image/');
    }

    /**
     * Get universalFS adapter for document storage
     */
    private function getDocumentStorageAdapter(?int $userId = null): ?object
    {
        static $adapters = [];

        // Use current user ID if not provided
        if ($userId === null) {
            $userId = $this->currentUserId;
        }

        if (!$userId) {
            error_log("[GraphWorkflowRunner] No user ID available for document storage");
            return null;
        }

        // Return cached adapter for this user
        if (isset($adapters[$userId])) {
            return $adapters[$userId];
        }

        $autoloadPath = self::UNIVERSALFS_PATH . '/vendor/autoload.php';

        if (!file_exists($autoloadPath)) {
            $adapters[$userId] = null;
            return null;
        }

        try {
            require_once $autoloadPath;

            $dotenv = \Dotenv\Dotenv::createImmutable(self::UNIVERSALFS_PATH);
            $dotenv->load();

            $pdo = new \PDO(
                sprintf('mysql:host=%s;dbname=%s;charset=utf8mb4', $_ENV['DB_HOST'], $_ENV['DB_NAME']),
                $_ENV['DB_USER'],
                $_ENV['DB_PASS'],
                [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]
            );

            $credentialStore = new \UniversalFS\Credential\PdoCredentialStore($pdo);
            $adapterFactory = new \UniversalFS\Factory\AdapterFactory($credentialStore);

            // Get user's storage provider from their settings
            $provider = $this->getUserStorageProvider($userId);
            $adapters[$userId] = $adapterFactory->connect(self::UNIVERSALFS_USER_ID, $provider);

            return $adapters[$userId];

        } catch (\Exception $e) {
            error_log("[GraphWorkflowRunner] universalFS adapter error: " . $e->getMessage());
            $adapters[$userId] = null;
            return null;
        }
    }

    /**
     * Get user's storage provider - user setting overrides global config
     */
    private function getUserStorageProvider(int $userId): string
    {
        // First check user's setting
        $stmt = $this->db->prepare("SELECT storage_provider FROM users WHERE id = ?");
        $stmt->execute([$userId]);
        $result = $stmt->fetch(\PDO::FETCH_ASSOC);

        $userProvider = $result['storage_provider'] ?? null;

        // User setting takes precedence, then global config, then 'local' as fallback
        if (!empty($userProvider)) {
            return $userProvider;
        }

        // Check config for default storage provider (supports both flat and nested config)
        return $this->config['storage']['default_provider']
            ?? $this->config['default_storage_provider']
            ?? $this->config['storage_provider']
            ?? 'local';
    }

    /**
     * Get local storage path for document
     */
    private function getDocumentLocalPath(string $relativePath): ?string
    {
        // A file under the storage root folder, symlinks resolved, or null (as StartDocumentStore does)
        $basePath = $this->config['storage_path'] ?? __DIR__ . '/../../../../storage';
        $root = realpath($basePath . '/' . self::ROOT_FOLDER);
        $target = realpath($basePath . '/' . ltrim($relativePath, '/'));
        if ($root === false || $target === false || !str_starts_with($target, $root . DIRECTORY_SEPARATOR) || !is_file($target)) {
            return null;
        }
        return $target;
    }

    /**
     * Archive a completed workflow run into conversation_contexts so it
     * appears in the chat sidebar and is searchable via session_search.
     *
     * Shape of the stored row (mirrors a two-turn chat):
     *   context_data = {"messages":[{"role":"user","content":<prompt>},
     *                               {"role":"assistant","content":<output>}]}
     *   provider     = "workflow:<workflowId>"
     *   title        = <first ~60 chars of the prompt>
     *
     * The `provider` prefix is the machine-readable marker used by the
     * chat sidebar to render workflow runs distinctly from chat sessions.
     *
     * Archive content: we pull the raw text from $this->nodeOutputs[$id]['output']
     * (same field shown in each agent's "Output Response" tab) rather than the
     * final workflow response. When the last agent formats content as HTML, the
     * final response is an HTML document that the chat renderer can't display
     * and carries prompt-injection risk. The markdown output of the upstream
     * agent has all the information and renders cleanly via marked.js.
     */
    private function archiveRunToConversationContexts(
        int $userId,
        int $workflowId,
        string $workflowName,
        string $userPrompt,
        string $finalOutput
    ): void {
        if ($userId <= 0) {
            return;
        }

        // Preferred: take the End node's final output (the fully integrated
        // result, including any work the formatter agent did). If it's HTML,
        // convert to markdown so the chat renders cleanly and search stays
        // clean. On conversion failure, fall back to the walk-back heuristic
        // that picks the most recent non-HTML agent output.
        $archiveOutput = $this->buildArchiveOutput($finalOutput);
        if ($archiveOutput === '' && trim($userPrompt) === '') {
            return; // nothing worth archiving
        }

        $contextsPdo = SessionSearchService::connectFromConfig($this->config);

        $messages = [
            ['role' => 'user', 'content' => $userPrompt],
            ['role' => 'assistant', 'content' => $archiveOutput],
        ];
        $contextData = json_encode(['messages' => $messages], JSON_UNESCAPED_UNICODE);

        $title = trim($userPrompt);
        if ($title === '') {
            $title = '(no prompt) — ' . $workflowName;
        }
        if (mb_strlen($title) > 60) {
            $title = mb_substr($title, 0, 60) . '…';
        }

        $provider = 'workflow:' . $workflowId;
        $messageCount = count($messages);

        $stmt = $contextsPdo->prepare('
            INSERT INTO conversation_contexts
              (user_id, title, context_data, provider, message_count)
            VALUES
              (:user_id, :title, :context_data, :provider, :message_count)
        ');
        $stmt->execute([
            'user_id' => $userId,
            'title' => $title,
            'context_data' => $contextData,
            'provider' => $provider,
            'message_count' => $messageCount,
        ]);

        error_log(sprintf(
            '[GraphWorkflowRunner] Archived workflow %d (%s) to conversation_contexts id=%s',
            $workflowId,
            $workflowName,
            $contextsPdo->lastInsertId()
        ));
    }

    /**
     * Build the content written to the archive row.
     *
     * Strategy:
     *   1. Start from $finalOutput (the End node's integrated final result).
     *   2. If it's markdown-ish (not HTML-shaped): archive it as-is.
     *   3. If it's HTML: convert to markdown via league/html-to-markdown.
     *   4. If conversion fails / returns empty: fall back to
     *      pickMarkdownAgentOutput() — walk back through nodeOutputs and
     *      use the most recent non-HTML agent output.
     */
    private function buildArchiveOutput(string $finalOutput): string
    {
        $finalOutput = trim($finalOutput);
        if ($finalOutput === '') {
            return $this->pickMarkdownAgentOutput();
        }

        if (!$this->isHtmlShaped($finalOutput)) {
            return $finalOutput;
        }

        // HTML-shaped: convert to markdown.
        if (class_exists(\League\HTMLToMarkdown\HtmlConverter::class)) {
            try {
                $converter = new \League\HTMLToMarkdown\HtmlConverter([
                    'header_style' => 'atx',    // ## Heading rather than underline
                    'strip_tags' => true,       // drop unknown tags rather than keep them
                    'hard_break' => true,       // <br> → line break
                    // Never carry executable/style/meta content into the archive.
                    // `head` subsumes title/meta/link; scripts/styles stripped too.
                    'remove_nodes' => 'script style head title meta link noscript',
                ]);
                $md = trim((string) $converter->convert($finalOutput));
                if ($md !== '') {
                    return $md;
                }
            } catch (\Throwable $e) {
                error_log('[GraphWorkflowRunner] HTML→markdown conversion failed: ' . $e->getMessage());
            }
        } else {
            error_log('[GraphWorkflowRunner] league/html-to-markdown not installed; falling back to walk-back heuristic');
        }

        // Fallback: the pre-existing walk-back picks the most recent
        // agent output that isn't HTML-shaped.
        return $this->pickMarkdownAgentOutput();
    }

    /**
     * Walk $this->nodeOutputs in reverse insertion order and return the
     * most recent agent output that is plain markdown (not HTML-shaped).
     *
     * Used as a fallback when the End node's output is HTML and conversion
     * fails, or when $finalOutput is empty.
     */
    private function pickMarkdownAgentOutput(): string
    {
        $reversed = array_reverse($this->nodeOutputs, true);

        foreach ($reversed as $nodeOutput) {
            $text = is_array($nodeOutput) ? (string) ($nodeOutput['output'] ?? '') : '';
            $text = trim($text);
            if ($text === '' || $this->isHtmlShaped($text)) {
                continue;
            }
            return $text;
        }

        // Fallback: every output looked HTML-ish. Return the most recent
        // non-empty one so we still archive something meaningful.
        foreach ($reversed as $nodeOutput) {
            $text = is_array($nodeOutput) ? (string) ($nodeOutput['output'] ?? '') : '';
            $text = trim($text);
            if ($text !== '') {
                return $text;
            }
        }

        return '';
    }

    /**
     * Heuristic: does this content contain HTML that should be converted?
     *
     * Matches against markers ANYWHERE in the content — agents often
     * write a plain-text preamble ("I'll format this as HTML...") followed
     * by a full HTML document, so a start-of-string check isn't enough.
     */
    private function isHtmlShaped(string $content): bool
    {
        if (trim($content) === '') {
            return false;
        }

        // Definite HTML markers anywhere in the content.
        if (stripos($content, '<!DOCTYPE') !== false) {
            return true;
        }
        if (stripos($content, '<html') !== false) {
            return true;
        }
        if (stripos($content, '<body') !== false) {
            return true;
        }
        if (stripos($content, '<head>') !== false) {
            return true;
        }

        // No document-level markers — fall back to tag-density check for
        // fragments like "<div><h1>Title</h1><p>...". Plain markdown with
        // an occasional inline <b> / <a> stays under the threshold.
        if (preg_match_all('/<[a-z][^>]*>/i', $content, $matches)) {
            $tagChars = 0;
            foreach ($matches[0] as $tag) {
                $tagChars += strlen($tag);
            }
            $total = strlen($content);
            return $total > 0 && ($tagChars / $total) > 0.15;
        }

        return false;
    }
}
