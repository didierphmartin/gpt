<?php

declare(strict_types=1);

namespace AgentTeam\Controllers;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\WorkflowRepository;
use AgentTeam\Services\WorkflowRunner;
use AgentTeam\Services\WorkflowOutputStorage;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\StreamContext;
use AgentTeam\Services\ActiveWorkflowService;
use AgentTeam\Services\LiveFeed;
use AgentTeam\Services\LiveStream;
use AgentTeam\Services\WorkflowRunLog;
use AgentTeam\Services\WorkflowOwnerTransfer;
use AgentTeam\Services\WorkflowTransferError;
use Quantis\AIPortfolioAssistant\AIPortfolioAssistant;
use Quantis\AIPortfolioAssistant\Services\PrivateSkillsRefused;
use Quantis\AIPortfolioAssistant\Services\RobotAccount;
use Quantis\AIPortfolioAssistant\Services\RobotSkillPolicy;
use Quantis\AIPortfolioAssistant\Services\SkillStore;
use Quantis\AIPortfolioAssistant\Services\RobotOwnership;
use Quantis\AIPortfolioAssistant\Services\RobotPolicy;
use Quantis\AIPortfolioAssistant\Services\MCPToolsLoader;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotChoiceUnknownException;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Services\LLMProviderResolver;
use PDO;

/**
 * Workflow Controller
 *
 * Handles REST API endpoints for workflow management and execution.
 *
 * @see docs/agentDesign.md
 */
class WorkflowController
{
    private PDO $db;
    private array $config;
    private WorkflowRepository $workflowRepository;
    private WorkflowRunner $workflowRunner;
    private \AgentTeam\Services\WorkflowGraphRepository $graphRepository;
    private \AgentTeam\Services\GraphWorkflowRunner $graphWorkflowRunner;

    public function __construct(PDO $db, array $config)
    {
        $this->db = $db;
        $this->config = $config;

        // Create repositories and services
        $this->workflowRepository = new WorkflowRepository($db);

        // Create AIPortfolioAssistant for LLMManager and ToolsManager.
        // DB-overlay first so the assistant registers all providers from
        // system_llm_settings (post-cutover the file no longer has providers).
        // The user is not known yet: a run calls followRunUser() with its user.
        $this->buildRunners(LLMProviderResolver::applyDbSettings($db, $config));
    }

    private function buildRunners(array $config): void
    {
        $db = $this->db;
        $this->config = $config;
        $agentRepository = new AgentRepository($db);
        $assistant = new AIPortfolioAssistant($config);
        $assistant->setDatabase($db);

        $mcpToolsLoader = new MCPToolsLoader($db);

        $agentRunner = new AgentRunner(
            $assistant->getLLMManager(),
            $assistant->getToolsManager(),
            $mcpToolsLoader,
            $db,
            $config
        );

        $this->workflowRunner = new WorkflowRunner($db, $agentRepository, $agentRunner, $config);
        $this->graphRepository = $this->workflowRepository->getGraphRepository();
        $this->graphWorkflowRunner = new \AgentTeam\Services\GraphWorkflowRunner(
            $db,
            $agentRepository,
            $agentRunner,
            $this->graphRepository,
            $config
        );
        $this->graphWorkflowRunner->setProviderList(\AgentTeam\Services\GraphWorkflowRunner::providerListFor($db, $config));
    }

    /**
     * The runners follow the run's user (the caller, or the robot for a robot
     * workflow): when that user chose GitHub Copilot they are rebuilt on a
     * config that routes every model call to Copilot. A user on provider keys
     * keeps the runners built in the constructor.
     */
    private function followRunUser(int $runAs): void
    {
        $config = CopilotAccess::apply($this->db, $this->config, $runAs);
        if ($config !== $this->config) {
            $this->buildRunners($config);
        }
    }

    private ?RobotOwnership $ownership = null;

    private function skillPolicy(): RobotSkillPolicy
    {
        return new RobotSkillPolicy($this->db, $this->config, SkillStore::fromEnv($this->config));
    }

    /**
     * Where a compile reads the skills from: null = the skills folder (LangGraphPackage::defaultSkillsRoot()); in
     * the Docker app the skill store, with the workflow owner's visibility (the robot's for a robot workflow).
     */
    private function compileSkillsRoot(int $workflowId): ?\Closure
    {
        $store = SkillStore::fromEnv($this->config);
        if ($store === null) {
            return null;
        }
        $st = $this->db->prepare('SELECT user_id FROM agent_workflows WHERE id = ?');
        $st->execute([$workflowId]);
        $owner = (int) $st->fetchColumn();
        $asRobot = $owner === RobotAccount::id($this->db);
        return $store->compileResolver($owner, $asRobot);
    }

    /** The private skills a robot-owned workflow binds (the robot can only use public ones), else []. */
    private function robotPrivateSkills(int $workflowId): array
    {
        $st = $this->db->prepare('SELECT user_id FROM agent_workflows WHERE id = ?');
        $st->execute([$workflowId]);
        $owner = $st->fetchColumn();
        return $owner !== false && (int) $owner === RobotAccount::id($this->db) ? $this->skillPolicy()->privateSkills($workflowId) : [];
    }

    private function ownership(): RobotOwnership
    {
        return $this->ownership ??= new RobotOwnership($this->db, $this->config);
    }

    /** The 423 a locked (running robot) workflow answers to every edit. */
    public static function lockedResponse(string $name): array
    {
        return [
            'success' => false,
            'error_code' => 'locked',
            'error' => "$name is running as the robot. Unlock it first.",
            'status_code' => 423,
        ];
    }

    /** The 423 body when this workflow is robot-owned and active, else null. */
    private function lockedGuard(int $workflowId): ?array
    {
        if (!$this->ownership()->isLocked($workflowId)) {
            return null;
        }
        $stmt = $this->db->prepare('SELECT name FROM agent_workflows WHERE id = ?');
        $stmt->execute([$workflowId]);
        return self::lockedResponse((string) $stmt->fetchColumn());
    }

    /**
     * GET /api/v1/workflows
     * List all workflows for the authenticated user
     */
    public function index(array $request): array
    {
        $userId = $request['user_id'] ?? 0;

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        try {
            // Pass false for $includeGraph to skip the per-workflow graph
            // fetch — the sidebar list doesn't need node/edge data and
            // pulling it triggers an N+1 (one query per workflow's nodes
            // PLUS one for its edges). On a remote DB that's seconds of
            // round-trip latency for a 10-workflow list. We still need
            // runtime_mode for the icon (🎙 realtime vs ⚙️ batch), so we
            // batch-detect it with a single extra query and override
            // the toApiArray()'s fallback 'batch' result below.
            $robotFor = $this->ownership()->robotFor((int) $userId);
            $workflows = $this->workflowRepository->findByUser($userId, false, $robotFor, $this->kindFilter($request));

            $ids = array_map(fn($w) => $w->getId(), $workflows);
            $realtimeIds = $this->graphRepository->findRealtimeWorkflowIds($ids);
            $realtimeSet = array_flip($realtimeIds);

            // Robot marks and locks for the whole list in at most one query (no per-row lookups on a remote DB):
            // robot rows are listed only for a caller who may use the robot.
            $robotIds = $robotFor === null ? [] : array_values(array_filter($ids,
                fn($id, $i) => $workflows[$i]->getUserId() === $robotFor, ARRAY_FILTER_USE_BOTH));
            $lockedSet = [];
            if ($robotIds !== []) {
                $st = $this->db->prepare('SELECT workflow_id FROM active_workflows WHERE workflow_id IN ('
                    . implode(',', array_fill(0, count($robotIds), '?')) . ')');
                $st->execute($robotIds);
                $lockedSet = array_flip(array_map('intval', $st->fetchAll(PDO::FETCH_COLUMN)));
            }
            $robotSet = array_flip($robotIds);

            return [
                'success' => true,
                'data' => array_map(function($workflow) use ($realtimeSet, $robotSet, $lockedSet) {
                    $arr = $workflow->toApiArray();
                    $arr['is_robot'] = isset($robotSet[$workflow->getId()]);
                    $arr['locked'] = isset($lockedSet[$workflow->getId()]);
                    $arr['runtime_mode'] = isset($realtimeSet[$workflow->getId()]) ? 'realtime' : 'batch';
                    return $arr;
                }, $workflows),
                'count' => count($workflows),
                'status_code' => 200
            ];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * POST /api/v1/workflows
     * Create a new workflow
     */
    public function create(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $body = $request['body'] ?? [];

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        // Validate required fields
        if (empty($body['name'])) {
            return [
                'success' => false,
                'error' => 'Workflow name is required',
                'status_code' => 400
            ];
        }

        // Check for graph-based workflow (from visual editor)
        // Note: Empty workflows are allowed - user can add nodes later
        $hasGraph = !empty($body['definition']['nodes']) || !empty($body['graph']['nodes']);
        $hasSteps = !empty($body['steps']) && \is_array($body['steps']);

        // Names -> ids before anything is inserted: an unknown name must not leave an empty workflow behind.
        $resolved = null;
        if ($hasGraph) {
            $graphData = $body['definition'] ?? $body['graph'] ?? [];
            try {
                $resolved = (new \AgentTeam\Services\WorkflowRefResolver($this->db))
                    ->resolve((int) $userId, $graphData['nodes'] ?? $graphData['steps'] ?? [], $graphData['edges'] ?? [],
                        $this->ownership()->robotFor((int) $userId), (string) $body['name']);
            } catch (\AgentTeam\Services\UnresolvedRefsException $e) {
                return ['success' => false, 'error' => 'unknown references', 'error_code' => 'unknown_references', 'missing' => $e->missing, 'status_code' => 422];
            }
        }

        try {
            $workflow = new Workflow();
            $workflow->setUserId($userId)
                     ->setName($body['name'])
                     ->setDescription($body['description'] ?? '')
                     ->setTriggers($body['triggers'] ?? [])
                     ->setVariables($body['variables'] ?? [])
                     ->setEnabled($body['enabled'] ?? true)
                     ->setWorkspaceId($body['workspace_id'] ?? null)
                     ->setOutputStorageEnabled((bool) ($body['output_storage_enabled'] ?? false))
                     ->setOutputFolder($body['output_folder'] ?? null)
                     ->setOrchestration((string) ($body['orchestration'] ?? 'workflow'))
                     ->setKind((string) ($body['kind'] ?? 'workflow'))
                     ->setMlflowTracing(!empty($body['mlflow_tracing']))
                     ->setDebugMode(!empty($body['debug_mode']));

            // Set steps (for backward compatibility or legacy workflows)
            if ($hasSteps) {
                $workflow->setSteps($body['steps']);

                // Validate steps
                $errors = $workflow->validateSteps();
                if (!empty($errors)) {
                    return [
                        'success' => false,
                        'error' => 'Invalid workflow steps',
                        'validation_errors' => $errors,
                        'status_code' => 400
                    ];
                }
            } else {
                // For graph-based workflows, set empty steps (graph is source of truth)
                $workflow->setSteps([]);
            }

            // Create the workflow first to get its ID
            $created = $this->workflowRepository->create($workflow);

            error_log("[WorkflowController] Created workflow ID: " . $created->getId());
            error_log("[WorkflowController] hasGraph: " . ($hasGraph ? 'true' : 'false'));

            // If we have graph data, save it
            if ($hasGraph) {
                $graphData = $body['definition'] ?? $body['graph'] ?? [];
                $nodes = $graphData['nodes'] ?? $graphData['steps'] ?? [];
                $edges = $graphData['edges'] ?? [];

                error_log("[WorkflowController] Saving graph with " . count($nodes) . " nodes and " . count($edges) . " edges");

                try {
                    $this->graphRepository->saveGraph($created->getId(), $resolved['nodes'], $resolved['edges']);
                    error_log("[WorkflowController] Graph saved successfully");
                } catch (\Exception $e) {
                    error_log("[WorkflowController] Error saving graph: " . $e->getMessage());
                    throw $e;
                }

                // Reload with graph data
                $created = $this->workflowRepository->findById($created->getId(), true);
            }

            return [
                'success' => true,
                'data' => $created->toArray(),
                'message' => 'Workflow created successfully',
                'status_code' => 201
            ];
        } catch (\AgentTeam\Services\UnresolvedRefsException $e) {
            return ['success' => false, 'error' => 'unknown references', 'error_code' => 'unknown_references', 'missing' => $e->missing, 'status_code' => 422];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * GET /api/v1/workflows/{id}/generate-python
     * Generate a standalone LangGraph Python script from the workflow.
     *
     * Query parameters:
     *   - ?a2a=1: Multi-file A2A manifest mode. Returns {root, files: [{path, code}, ...]} (always JSON).
     *   - ?modular=1: Multi-file "agents in separate files" mode (one importable
     *     module per node plus workflow.py/common.py). Same manifest shape as A2A.
     *   - ?download=1: In single-file mode, return raw Python (text/x-python). Ignored in multi-file modes.
     *   - ?format=zip: Export -- the same generation for the chosen mode as one zip
     *     (application/zip, "<workflow>_<mode>.zip"), ARCHITECTURE.md included;
     *     see langGraphZipResponse(). Wins over download=1.
     *
     * Returns either:
     *   - Multi-file (?a2a=1 or ?modular=1): {success: true, data: {root, files}} (JSON only)
     *   - Single-file with ?download=1: Content-Type: text/x-python (raw source)
     *   - Single-file default: application/json {filename, code, architecture, package_files}
     *     (package_files: the requirements.txt, .env.example and README.md the Export zips beside the script)
     *   - ?format=zip: application/zip (raw bytes)
     */
    public function generatePython(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $download = ($request['query']['download'] ?? '0') === '1';
        $zip = ($request['query']['format'] ?? '') === 'zip';

        if (!$userId) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }
        if (!$workflowId) {
            return ['success' => false, 'error' => 'Workflow ID is required', 'status_code' => 400];
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return ['success' => false, 'error' => 'Workflow not found or access denied', 'status_code' => 404];
            }

            if ($private = $this->robotPrivateSkills($workflowId)) {
                return RobotSkillPolicy::refusal($private);
            }

            $agentRepo = new \AgentTeam\Services\AgentRepository($this->db);
            // A packaged Start document is copied only from this user's own document storage.
            $docStore = new \AgentTeam\Services\StartDocumentStore(
                $this->getUserStorageFolder((int) $userId),
                fn() => $this->getUniversalFSAdapter((int) $userId),
                $this->config['storage_path'] ?? __DIR__ . '/../../../../storage'
            );
            $gen = new \AgentTeam\Services\LangGraphGenerator(
                $this->db,
                $this->workflowRepository,
                $this->graphRepository,
                $agentRepo,
                $this->compileSkillsRoot($workflowId),
                $docStore
            );
            $a2a = ($request['query']['a2a'] ?? '0') === '1';
            // A2A wins if both are set: the two are mutually exclusive in the
            // editor's form, so this only guards a hand-written URL.
            $modular = !$a2a && ($request['query']['modular'] ?? '0') === '1';
            if ($zip && !class_exists(\ZipArchive::class)) {
                return ['success' => false, 'error' => 'Export needs the PHP zip extension (ZipArchive), which this server does not have.',
                    'status_code' => 500];
            }
            // POST: the editor sends the MCP servers' settings for the README (only it can read them).
            $gen->withServerSettings($request['body']['server_settings'] ?? []);
            // Keys or GitHub Copilot: the choice of the user whose keys the package gets (the robot's for a robot workflow).
            $llmAccess = \AgentTeam\Services\CopilotCompile::mode($this->db, $this->config, $workflowId, (int) $userId);
            $gen->withLlmAccess($llmAccess);
            $result = $gen->generate($workflowId, (string) $userId, ['a2a' => $a2a, 'modular' => $modular]);
            // The editor writes COPILOT_GITHUB_TOKEN instead of provider keys into a Copilot package's .env.
            $result['llm_access'] = $llmAccess;
            if ($zip) {
                return self::langGraphZipResponse($result, $a2a ? 'a2a' : ($modular ? 'modular' : 'single'));
            }
            if ($a2a || $modular) {
                // Multi-file output: always JSON (the editor writes the folder itself).
                return ['success' => true, 'data' => $result, 'status_code' => 200];
            }

            if ($download) {
                return [
                    'success' => true,
                    'raw_body' => $result['code'],
                    'headers' => [
                        'Content-Type' => 'text/x-python; charset=utf-8',
                        'Content-Disposition' => 'attachment; filename="' . $result['filename'] . '"',
                        'X-LLM-Access' => $result['llm_access'],
                    ],
                    'status_code' => 200,
                ];
            }

            return [
                'success' => true,
                'data' => $result,
                'status_code' => 200,
            ];
        } catch (CopilotChoiceUnknownException $e) {
            return $e->response();
        } catch (\Throwable $e) {
            error_log('[WorkflowController] generatePython failed: ' . $e->getMessage());
            return ['success' => false, 'error' => $e->getMessage(), 'status_code' => 500];
        }
    }

    /**
     * The Export download: one generation result as a zip whose
     * entries all sit under one folder -- the result's root for a package,
     * the script's own name for a single file -- with ARCHITECTURE.md beside
     * the code (a package already lists it among its files; a single file
     * carries it under 'architecture', null for an ingestion pipeline) and, for a single file, the
     * requirements.txt, .env.example and README.md it carries under 'package_files'. The zip is named after
     * the workflow and the mode: "<workflow>_<mode>.zip".
     */
    public static function langGraphZipResponse(array $result, string $mode): array
    {
        if (isset($result['files'])) {
            $folder = $result['root'];
            $files = $result['files'];
        } else {
            $folder = preg_replace('/\.py$/', '', $result['filename']);
            $files = [['path' => $result['filename'], 'code' => $result['code']]];
            if (($result['architecture'] ?? null) !== null) {   // none for an ingestion pipeline
                $files[] = ['path' => 'ARCHITECTURE.md', 'code' => $result['architecture']];
            }
            // requirements.txt, .env.example, README.md: the script reads the .env beside it.
            array_push($files, ...($result['package_files'] ?? []));
        }
        // "dispatcher_demo_modular_swarm" / "dispatcher_demo_langgraph" -> "dispatcher_demo"
        $slug = preg_replace('/_(langgraph|modular|a2a|adk|maf|nooa)(_a2a)?(_swarm)?$/', '', $folder);
        $tmp = tempnam(sys_get_temp_dir(), 'lgzip');
        try {
            $zip = new \ZipArchive();
            if ($zip->open($tmp, \ZipArchive::OVERWRITE) !== true) {
                throw new \RuntimeException('could not create the zip archive');
            }
            foreach ($files as $f) {
                // A binary file (a skill's image, a Start document) travels base64-encoded.
                $zip->addFromString("{$folder}/{$f['path']}", ($f['encoding'] ?? '') === 'base64' ? base64_decode($f['code']) : $f['code']);
            }
            $zip->close();
            $bytes = file_get_contents($tmp);
        } finally {
            @unlink($tmp);
        }
        return [
            'success' => true,
            'raw_body' => $bytes,
            'headers' => [
                'Content-Type' => 'application/zip',
                'Content-Disposition' => "attachment; filename=\"{$slug}_{$mode}.zip\"",
                'Content-Length' => (string) strlen($bytes),
            ],
            'status_code' => 200,
        ];
    }

    /**
     * GET /api/v1/workflows/{id}/generate-adk | generate-maf | generate-nooa
     * The workflow compiled for Google ADK, Microsoft Agent Framework or NVIDIA NOOA, in the code structure the
     * query names (as generate-python): ?modular=1 (or ?package=1) agents in separate files -- a package
     * {root, files}; ?a2a=1 one A2A agent server per node + an orchestrator {root, files}; else a single file
     * {filename, code}, raw with ?download=1. ?format=zip returns the structure as one zip.
     */
    public function generateAdk(array $request): array
    {
        return $this->compiledTargetResponse($request, \AgentTeam\Services\ADKGenerator::class, 'adk');
    }

    public function generateMaf(array $request): array
    {
        return $this->compiledTargetResponse($request, \AgentTeam\Services\MAFGenerator::class, 'maf');
    }

    public function generateNooa(array $request): array
    {
        return $this->compiledTargetResponse($request, \AgentTeam\Services\NOOAGenerator::class, 'nooa');
    }

    /** The shared body of generate-adk / -maf / -nooa: the generator class differs, nothing else. */
    private function compiledTargetResponse(array $request, string $generatorClass, string $target): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $q = $request['query'] ?? [];
        if (!$userId) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }
        if (!$workflowId) {
            return ['success' => false, 'error' => 'Workflow ID is required', 'status_code' => 400];
        }
        $mode = ($q['a2a'] ?? '0') === '1' ? 'a2a'
            : ((($q['modular'] ?? '0') === '1' || !empty($q['package'])) ? 'modular' : 'single');
        $zip = ($q['format'] ?? '') === 'zip';
        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return ['success' => false, 'error' => 'Workflow not found or access denied', 'status_code' => 404];
            }
            if ($zip && !class_exists(\ZipArchive::class)) {
                return ['success' => false, 'error' => 'Export needs the PHP zip extension (ZipArchive), which this server does not have.',
                    'status_code' => 500];
            }
            if ($private = $this->robotPrivateSkills($workflowId)) {
                return RobotSkillPolicy::refusal($private);
            }
            // A packaged Start document is copied only from this user's own document storage.
            $gen = new $generatorClass(
                $this->db,
                $this->workflowRepository,
                $this->graphRepository,
                new \AgentTeam\Services\AgentRepository($this->db),
                $this->compileSkillsRoot($workflowId),
                new \AgentTeam\Services\StartDocumentStore(
                    $this->getUserStorageFolder((int) $userId),
                    fn() => $this->getUniversalFSAdapter((int) $userId),
                    $this->config['storage_path'] ?? __DIR__ . '/../../../../storage'
                )
            );
            $gen->withServerSettings($request['body']['server_settings'] ?? []);   // POST: the README's MCP server settings
            // Keys or GitHub Copilot: the choice of the user whose keys the package gets (the robot's for a robot workflow).
            $llmAccess = \AgentTeam\Services\CopilotCompile::mode($this->db, $this->config, $workflowId, (int) $userId);
            $gen->withLlmAccess($llmAccess);
            $result = match ($mode) {
                'a2a' => $gen->generateA2A($workflowId, (string) $userId),
                'modular' => $gen->generatePackage($workflowId, (string) $userId),
                default => $gen->generate($workflowId, (string) $userId),
            };
            // The editor writes COPILOT_GITHUB_TOKEN instead of provider keys into a Copilot package's .env.
            $result['llm_access'] = $llmAccess;
            if ($zip) {
                return self::langGraphZipResponse($result, "{$target}_{$mode}");
            }
            if ($mode === 'single' && ($q['download'] ?? '0') === '1') {
                return [
                    'success' => true,
                    'raw_body' => $result['code'],
                    'headers' => [
                        'Content-Type' => 'text/x-python; charset=utf-8',
                        'Content-Disposition' => 'attachment; filename="' . $result['filename'] . '"',
                        'X-LLM-Access' => $result['llm_access'],
                    ],
                    'status_code' => 200,
                ];
            }
            return ['success' => true, 'data' => $result, 'status_code' => 200];
        } catch (CopilotChoiceUnknownException $e) {
            return $e->response();
        } catch (\Throwable $e) {
            error_log("[WorkflowController] generate-{$target} ({$mode}) failed: " . $e->getMessage());
            return ['success' => false, 'error' => $e->getMessage(), 'status_code' => 500];
        }
    }

    /**
     * GET /api/v1/workflows/{id}
     * Get a specific workflow
     */
    public function show(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $query = $request['query'] ?? [];

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }

            // Include graph data by default or if requested
            $includeGraph = ($query['include_graph'] ?? 'true') !== 'false';
            $workflow = $this->workflowRepository->findById($workflowId, $includeGraph);

            if (!$workflow) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found',
                    'status_code' => 404
                ];
            }

            return [
                'success' => true,
                'data' => $workflow->toArray() + [
                    'is_robot' => $this->ownership()->isRobotOwned($workflowId),
                    'locked' => $this->ownership()->isLocked($workflowId),
                ],
                'status_code' => 200
            ];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /** GET /workflows?kind=twin lists twins; no (or an unknown) kind lists workflows only. */
    private function kindFilter(array $request): string
    {
        $k = (string) ($request['query']['kind'] ?? 'workflow');
        return $k === 'twin' ? 'twin' : 'workflow';
    }

    /**
     * PUT /api/v1/workflows/{id}
     * Update a workflow
     */
    public function update(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $body = $request['body'] ?? [];

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->isOwner($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }
            if ($locked = $this->lockedGuard($workflowId)) {
                return $locked;
            }

            $workflow = $this->workflowRepository->findById($workflowId);

            if (!$workflow) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found',
                    'status_code' => 404
                ];
            }

            // Update fields
            if (isset($body['name'])) {
                $workflow->setName($body['name']);
            }
            if (isset($body['description'])) {
                $workflow->setDescription($body['description']);
            }
            if (isset($body['steps'])) {
                $workflow->setSteps($body['steps']);
            }
            if (isset($body['triggers'])) {
                $workflow->setTriggers($body['triggers']);
            }
            if (isset($body['variables'])) {
                $workflow->setVariables($body['variables']);
            }
            if (isset($body['enabled'])) {
                $workflow->setEnabled((bool) $body['enabled']);
            }
            if (isset($body['workspace_id'])) {
                $workflow->setWorkspaceId($body['workspace_id']);
            }
            if (isset($body['output_storage_enabled'])) {
                $workflow->setOutputStorageEnabled((bool) $body['output_storage_enabled']);
            }
            if (array_key_exists('output_folder', $body)) {
                $workflow->setOutputFolder($body['output_folder']);
            }
            // Orchestration is a property of the workflow, not of a build:
            // the live interpreter and every compile target read the same value.
            if (isset($body['orchestration'])) {
                $workflow->setOrchestration((string) $body['orchestration']);
            }
            // Kind stays as stored unless the payload names one (an editor save may omit it).
            if (isset($body['kind'])) {
                $workflow->setKind((string) $body['kind']);
            }
            // Like orchestration: every compile target reads it from the workflow.
            if (array_key_exists('mlflow_tracing', $body)) {
                $workflow->setMlflowTracing(!empty($body['mlflow_tracing']));
            }
            if (array_key_exists('debug_mode', $body)) {
                $workflow->setDebugMode(!empty($body['debug_mode']));
            }

            // Check for graph-based workflow (from visual editor)
            $hasGraph = !empty($body['definition']['nodes']) || !empty($body['graph']['nodes']);

            // Validate steps if updated (only for legacy workflows)
            if (isset($body['steps']) && !$hasGraph) {
                $errors = $workflow->validateSteps();
                if (!empty($errors)) {
                    return [
                        'success' => false,
                        'error' => 'Invalid workflow steps',
                        'validation_errors' => $errors,
                        'status_code' => 400
                    ];
                }
            }

            // Names are unique per owner (uq_workflows_user_name): a robot workflow renamed onto another robot workflow's name.
            if (isset($body['name']) && $this->nameTaken($workflow->getUserId(), (string) $body['name'], $workflowId)) {
                return self::nameTakenResponse((string) $body['name']);
            }

            // Links resolve against the workflow's OWNER (and the robot's rows when the owner is the robot or may use
            // it), never the editor's own rows; a robot workflow may link only what the robot can use. Checked before
            // anything is written.
            $resolved = null;
            if ($hasGraph) {
                $graphData = $body['definition'] ?? $body['graph'] ?? [];
                $nodes = $graphData['nodes'] ?? $graphData['steps'] ?? [];
                $edges = $graphData['edges'] ?? [];
                $owner = $workflow->getUserId();
                $refs = new \AgentTeam\Services\WorkflowRefResolver($this->db);
                $resolved = $refs->resolve($owner, $nodes, $edges, $this->ownership()->linkRobotFor($owner), $workflow->getName(), (int) $workflowId);
                if ($owner === $this->ownership()->robotId()) {
                    $foreign = $refs->foreignToRobot($owner, $resolved['nodes']);
                    if ($foreign !== []) {
                        throw new \AgentTeam\Services\UnresolvedRefsException($foreign);
                    }
                }
            }

            // Update the workflow metadata
            try {
                $updated = $this->workflowRepository->update($workflow);
            } catch (\PDOException $e) {
                if (isset($body['name']) && $e->getCode() === '23000') {
                    return self::nameTakenResponse((string) $body['name']);   // lost a race for the name
                }
                throw $e;
            }

            error_log("[WorkflowController] Update - hasGraph: " . ($hasGraph ? 'true' : 'false'));

            // If we have graph data, update it
            if ($resolved !== null) {
                error_log("[WorkflowController] Updating graph with " . count($resolved['nodes']) . " nodes and " . count($resolved['edges']) . " edges");

                // Validate the graph
                // First clear and save, then validate
                try {
                    $this->graphRepository->saveGraph($workflowId, $resolved['nodes'], $resolved['edges']);
                    error_log("[WorkflowController] Graph updated successfully");
                } catch (\Exception $e) {
                    error_log("[WorkflowController] Error updating graph: " . $e->getMessage());
                    throw $e;
                }

                // Note: Validation is done when running the workflow, not when saving
                // This allows saving work-in-progress workflows with incomplete connections

                // Reload with graph data
                $updated = $this->workflowRepository->findById($workflowId, true);
            }

            return [
                'success' => true,
                'data' => $updated->toArray(),
                'message' => 'Workflow updated successfully',
                'status_code' => 200
            ];
        } catch (\AgentTeam\Services\UnresolvedRefsException $e) {
            return ['success' => false, 'error' => 'unknown references', 'error_code' => 'unknown_references',
                'missing' => $e->missing, 'status_code' => 422];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /** Another workflow of this owner already has the name. */
    private function nameTaken(int $ownerId, string $name, int $workflowId): bool
    {
        $st = $this->db->prepare('SELECT 1 FROM agent_workflows WHERE user_id = ? AND name = ? AND id <> ?');
        $st->execute([$ownerId, $name, $workflowId]);
        return $st->fetchColumn() !== false;
    }

    private static function nameTakenResponse(string $name): array
    {
        return ['success' => false, 'error_code' => 'name_taken', 'error' => "A workflow named \"$name\" already exists.", 'status_code' => 409];
    }

    /**
     * DELETE /api/v1/workflows/{id}
     * Delete a workflow
     */
    public function destroy(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->isOwner($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }
            if ($locked = $this->lockedGuard($workflowId)) {
                return $locked;
            }

            $this->workflowRepository->delete($workflowId);

            return [
                'success' => true,
                'message' => 'Workflow deleted successfully',
                'status_code' => 200
            ];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * POST /api/v1/workflows/{id}/run
     * Execute a workflow
     */
    public function run(array $request): array
    {
        // Multi-agent runs routinely exceed PHP's default 120s — raise to the
        // same ceiling ChatController uses (600s). Without this, a long run is
        // killed mid-flight and the caller gets a connection error, not JSON.
        @set_time_limit(600);

        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $body = $request['body'] ?? [];

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        // App-key auth is scope-gated. A JWT-authed user reaches the
        // ownership check below unrestricted; an app key must explicitly
        // carry `workflows:run` or `workflows:run:<id>` in its scopes.
        // ($userId is already the app key's bound user — set by the
        // middleware — so the canUserAccess() ownership check still holds.)
        if (($request['auth_type'] ?? null) === 'app_key') {
            $scopes = $request['app_key_scopes'] ?? [];
            $scopeAllowed = in_array('workflows:run', $scopes, true)
                || in_array("workflows:run:{$workflowId}", $scopes, true);
            if (!$scopeAllowed) {
                return [
                    'success' => false,
                    'error' => 'App key not authorized for this workflow (missing scope workflows:run)',
                    'status_code' => 403
                ];
            }
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }
            if ($private = $this->robotPrivateSkills($workflowId)) {
                return RobotSkillPolicy::refusal($private);
            }
            if ($locked = $this->lockedGuard($workflowId)) {
                return $locked;
            }

            $workflow = $this->workflowRepository->findById($workflowId);

            if (!$workflow) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found',
                    'status_code' => 404
                ];
            }

            if (!$workflow->isEnabled()) {
                return [
                    'success' => false,
                    'error' => 'Workflow is disabled',
                    'status_code' => 400
                ];
            }

            // A swarm is a conversation, not a run: one active agent at a time,
            // control moving by handoff, and state held between prompts. This
            // endpoint walks the graph topologically, so it would execute Start's
            // fan-out concurrently — the DAG reading of a canvas that means
            // something else entirely. v1(a) implements the swarm in the editor's
            // interpreter only, so refuse here rather than silently running the
            // wrong architecture.
            if ($workflow->getOrchestration() === 'swarm') {
                return [
                    'success' => false,
                    'error' => 'This workflow is set to swarm orchestration, which runs as a conversation in the editor. Open it and click Start.',
                    'status_code' => 400
                ];
            }

            // Get input variables from request
            $inputVariables = $body['variables'] ?? $body['inputs'] ?? [];

            // Check if this is a graph-based workflow
            $hasGraphNodes = $this->graphRepository->getNodes($workflowId);
            $isGraphWorkflow = !empty($hasGraphNodes);

            // Run the workflow with the appropriate runner: a robot workflow runs (and is recorded) as the robot
            $runAs = $this->ownership()->runAs((int) $userId, $workflowId);
            $this->followRunUser($runAs);
            if ($isGraphWorkflow) {
                $result = $this->graphWorkflowRunner->run($workflow, $runAs, $inputVariables);
            } else {
                $result = $this->workflowRunner->run($workflow, $runAs, $inputVariables);
            }

            $result['status_code'] = $result['success'] ? 200 : 500;

            return $result;
        } catch (CopilotChoiceUnknownException $e) {
            return $e->response();
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * POST /api/v1/workflows/run
     * Execute a workflow addressed by name instead of numeric id.
     * Body: { workflow: string, variables?: object }
     *
     * The name is resolved against the caller's own workflows — (user_id,
     * name) is unique — then the robot's when the caller may use the robot
     * (the caller's own wins a tie); execution then delegates to run(), so the scope
     * check, ownership check, enabled check and run path are all identical
     * to the id-based endpoint. The numeric id never leaves the server.
     */
    public function runByName(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $body = $request['body'] ?? [];
        $name = trim((string) ($body['workflow'] ?? ''));

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }
        if ($name === '') {
            return [
                'success' => false,
                'error' => 'A "workflow" name is required',
                'status_code' => 400
            ];
        }

        $stmt = $this->db->prepare(
            "SELECT id FROM agent_workflows WHERE user_id = ? AND name = ? LIMIT 1"
        );
        $stmt->execute([$userId, $name]);
        $workflowId = $stmt->fetchColumn();
        $robot = $this->ownership()->robotFor((int) $userId);
        if ($workflowId === false && $robot !== null) {
            $stmt->execute([$robot, $name]);
            $workflowId = $stmt->fetchColumn();
        }

        if ($workflowId === false) {
            return [
                'success' => false,
                'error' => "No workflow named \"{$name}\" found for this account",
                'status_code' => 404
            ];
        }

        $request['params']['id'] = (int) $workflowId;
        return $this->run($request);
    }

    /**
     * A run-stream run is attended only when the request body sets `attended: true`: the caller can answer a twin's
     * documentation step (client_tool_call twin_pause). Otherwise such a step stops the run at once.
     */
    public static function runIsAttended(array $body): bool
    {
        return ($body['attended'] ?? false) === true;
    }

    /**
     * POST /api/v1/workflows/{id}/run-stream
     * Execute a workflow with SSE streaming for real-time node updates
     */
    public function runStream(array $request): void
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $body = $request['body'] ?? [];

        // Set SSE headers immediately
        header('Content-Type: text/event-stream');
        header('Cache-Control: no-cache');
        header('Connection: keep-alive');
        header('X-Accel-Buffering: no');

        // Disable output buffering
        if (ob_get_level()) {
            ob_end_clean();
        }

        // Create SSE callback
        $sseCallback = function ($event) {
            echo "data: " . json_encode($event) . "\n\n";
            if (ob_get_level()) {
                ob_flush();
            }
            flush();
        };

        // Validation
        if (!$userId) {
            $sseCallback(['type' => 'error', 'error' => 'Authentication required']);
            echo "data: [DONE]\n\n";
            flush();
            return;
        }

        if (!$workflowId) {
            $sseCallback(['type' => 'error', 'error' => 'Workflow ID is required']);
            echo "data: [DONE]\n\n";
            flush();
            return;
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                $sseCallback(['type' => 'error', 'error' => 'Workflow not found or access denied']);
                echo "data: [DONE]\n\n";
                flush();
                return;
            }
            if ($private = $this->robotPrivateSkills($workflowId)) {
                $sseCallback(['type' => 'error', 'error' => RobotSkillPolicy::MESSAGE, 'code' => 'private_skills', 'skills' => $private]);
                echo "data: [DONE]\n\n";
                flush();
                return;
            }
            if ($locked = $this->lockedGuard($workflowId)) {
                $sseCallback(['type' => 'error', 'error' => $locked['error']]);
                echo "data: [DONE]\n\n";
                flush();
                return;
            }

            $workflow = $this->workflowRepository->findById($workflowId);

            if (!$workflow) {
                $sseCallback(['type' => 'error', 'error' => 'Workflow not found']);
                echo "data: [DONE]\n\n";
                flush();
                return;
            }

            if (!$workflow->isEnabled()) {
                $sseCallback(['type' => 'error', 'error' => 'Workflow is disabled']);
                echo "data: [DONE]\n\n";
                flush();
                return;
            }

            // See run(): a swarm cannot be walked topologically, and running it
            // as a DAG would execute Start's fan-out concurrently instead of
            // handing one conversation between agents.
            if ($workflow->getOrchestration() === 'swarm') {
                $sseCallback(['type' => 'error', 'error' => 'This workflow is set to swarm orchestration, which runs as a conversation in the editor. Open it and click Start.']);
                echo "data: [DONE]\n\n";
                flush();
                return;
            }

            // Get input variables from request
            $inputVariables = $body['variables'] ?? $body['inputs'] ?? [];

            // Inline folder-backed skill bundle from the browser. Only
            // present when the user has the editor open and at least one
            // node is bound to a local-FS skill — see
            // workflow-editor.js::_collectClientSkillsForRun.
            $clientSkills = is_array($body['client_skills'] ?? null) ? $body['client_skills'] : [];

            // Inline content for any locally-stored document attached to
            // a node. Browser reads files via the local FS adapter at run
            // start so the agent can see them like cloud-stored docs.
            $inlineDocuments = is_array($body['inline_documents'] ?? null) ? $body['inline_documents'] : [];

            // Scratch-file metadata for workflows that have a folder-backed
            // skill agent. The browser pre-stashes the file content for
            // Pyodide /scratch/<name> at tool-call time, and the agent's
            // prompt sees a "file at /scratch/<name>" reference instead
            // of the full body. Saves ~14K input tokens per LLM call.
            // See workflow-editor.js::_collectInlineDocumentsForRun.
            $scratchFiles = is_array($body['scratch_files'] ?? null) ? $body['scratch_files'] : [];
            error_log("[WorkflowController] runStream: inline_documents keys=" . json_encode(array_keys($inlineDocuments)) . ", scratch_files=" . json_encode(array_column($scratchFiles, 'path')) . ", client_skills keys=" . json_encode(array_keys($clientSkills)));

            // Check if this is a graph-based workflow
            $hasGraphNodes = $this->graphRepository->getNodes($workflowId);
            $isGraphWorkflow = !empty($hasGraphNodes);

            $this->followRunUser($this->ownership()->runAs((int) $userId, $workflowId));
            if ($isGraphWorkflow) {
                // Validate graph before running
                $validationErrors = $this->graphRepository->validateGraph($workflowId);
                if (!empty($validationErrors)) {
                    $sseCallback([
                        'type' => 'error',
                        'error' => 'Invalid workflow: ' . implode(', ', $validationErrors)
                    ]);
                    echo "data: [DONE]\n\n";
                    flush();
                    return;
                }

                // Create StreamContext for SSE events
                $streamContext = new StreamContext($sseCallback, $userId);
                $this->graphWorkflowRunner->setStreamContext($streamContext);
                // Unattended unless the caller says it can answer a twin_pause (GraphWorkflowRunner::setAttended).
                $this->graphWorkflowRunner->setAttended(self::runIsAttended($body));

                // Run the graph workflow with streaming; a robot workflow runs (and is recorded) as the robot.
                // The stream context keeps the caller: the browser at the editor answers its client tools.
                $result = $this->graphWorkflowRunner->run($workflow, $this->ownership()->runAs((int) $userId, $workflowId),
                    $inputVariables, $clientSkills, $inlineDocuments, $scratchFiles);
            } else {
                // Old-style workflow doesn't support streaming
                $sseCallback(['type' => 'info', 'message' => 'Step-based workflow - running without streaming']);
                $result = $this->workflowRunner->run($workflow, $this->ownership()->runAs((int) $userId, $workflowId), $inputVariables);
                $sseCallback([
                    'type' => 'workflow_complete',
                    'success' => $result['success'] ?? false,
                    'output' => $result['output'] ?? null,
                    'node_outputs' => $result['node_outputs'] ?? [],
                ]);
            }

        } catch (CopilotChoiceUnknownException $e) {
            $sseCallback(['type' => 'error', 'error' => $e->getMessage(), 'code' => CopilotChoiceUnknownException::CODE]);
        } catch (\Throwable $e) {
            // Catch both Exception and Error (e.g., TypeError, Error)
            $sseCallback(['type' => 'error', 'error' => $e->getMessage()]);
        }

        echo "data: [DONE]\n\n";
        flush();
    }

    /**
     * POST /api/v1/workflows/playbook-node/run
     * SSE endpoint for the Playbook-interpreter node runner: streams the
     * interpreter's round/tool_call/tool_result/message/gate_request/final
     * events as they happen, then a terminal `event: done` (or
     * `event: error`) frame. Body: { node_config, prompt }. Mirrors the SSE
     * header/flush pattern of runStream() above.
     */
    public function runPlaybookNode(array $request): void
    {
        // Playbook legs run rounds of LLM calls + tool execution and can run
        // well past PHP's default 120s — same reasoning as run()'s @set_time_limit(600) above.
        @set_time_limit(0);

        $userId = (int) ($request['user_id'] ?? 0);
        $body = $request['body'] ?? [];

        header('Content-Type: text/event-stream');
        header('Cache-Control: no-cache');
        header('Connection: keep-alive');
        header('X-Accel-Buffering: no');

        if (ob_get_level()) {
            ob_end_clean();
        }

        $sseCallback = function (array $event) {
            echo "data: " . json_encode($event) . "\n\n";
            if (ob_get_level()) {
                ob_flush();
            }
            flush();
        };

        if (!$userId) {
            echo "event: error\n";
            echo "data: " . json_encode(['error' => 'Authentication required']) . "\n\n";
            flush();
            return;
        }

        // A locked robot workflow's node does not run (checked after access: runAs is the caller's otherwise).
        $workflowId = (int) ($body['workflow_id'] ?? 0);
        if ($workflowId > 0 && ($locked = $this->ownership()->lockedRunName($userId, $workflowId)) !== null) {
            http_response_code(423);
            echo "event: error\n";
            echo "data: " . json_encode(self::lockedResponse($locked)) . "\n\n";
            flush();
            return;
        }

        $nodeConfig = is_array($body['node_config'] ?? null) ? $body['node_config'] : [];
        $prompt = (string) ($body['prompt'] ?? '');
        // The first parent's text names the playbook and the job (as on the server engine); the prompt when absent.
        $parentText = isset($body['parent_text']) && is_string($body['parent_text']) ? $body['parent_text'] : $prompt;

        try {
            $fromInput = \AgentTeam\Services\PlaybookSource::isFromInput($nodeConfig);
            $reason = null;
            $result = [];
            if ($fromInput) {
                // The playbook is named by the job in the request text (the robot's published copy).
                $src = \AgentTeam\Services\PlaybookSource::fromInput($this->db, $userId, $nodeConfig, $parentText);
                if ($src['ok']) {
                    $nodeConfig['playbook'] = $src['text'];
                    unset($nodeConfig['playbook_id']);
                } else {
                    $reason = $src['reason'];
                }
            } elseif (isset($nodeConfig['playbook_id'])) {
                // A node linked to the collection sends playbook_id; the text is read here, for its owner.
                $pb = (new \Quantis\AIPortfolioAssistant\Playbook\PlaybookStore($this->db))->get($userId, (int) $nodeConfig['playbook_id'],
                    $this->ownership()->robotFor($userId));
                if ($pb === null) {
                    throw new \RuntimeException("Playbook #{$nodeConfig['playbook_id']} not found");
                }
                $nodeConfig['playbook'] = $pb['text'];
            }
            $hasExits = is_array($nodeConfig['exits'] ?? null) && $nodeConfig['exits'] !== [];
            $transcript = '';
            if ($reason === null) {
                try {
                    $runner = $this->playbookNodeRunner();
                    // Attended: gates go to the person at the editor. A robot workflow's node (workflow_id)
                    // takes its tools from the robot's MCP servers and its model calls follow the robot's
                    // GitHub Copilot choice; the run and its gates stay the caller's.
                    $mcpUser = $workflowId > 0 ? $this->ownership()->runAs($userId, $workflowId) : $userId;
                    $result = $runner->run($userId, $nodeConfig, $prompt, $sseCallback, false, $mcpUser);
                    $transcript = (string) ($result['output'] ?? '');
                    $reason = \AgentTeam\Services\PlaybookOutcome::reason((string) ($result['status'] ?? ''), $result['gate'] ?? null);
                } catch (\Throwable $e) {
                    if (!$hasExits) {
                        throw $e;
                    }
                    $reason = \AgentTeam\Services\PlaybookOutcome::errorReason($e);
                }
            }
            $res = \AgentTeam\Services\PlaybookOutcome::nodeResult($reason, $transcript,
                $fromInput || $hasExits ? \AgentTeam\Services\PlaybookSource::jobLine($parentText) : null);
            $result['exit'] = $res['exit'];
            // An old one-output node keeps its transcript as it was (no failure line, no exit routing).
            if ($hasExits || $fromInput) {
                $result['output'] = $res['text'];
            }

            echo "event: done\n";
            echo "data: " . json_encode($result) . "\n\n";
            flush();
        } catch (\Throwable $e) {
            echo "event: error\n";
            echo "data: " . json_encode(['error' => $e->getMessage()]) . "\n\n";
            flush();
        }
    }

    /** Where workflow outputs are read (a seam for tests). */
    protected function outputStorage(): WorkflowOutputStorage
    {
        return new WorkflowOutputStorage($this->db, $this->config);
    }

    /** The playbook node runner of runPlaybookNode (a seam for tests). */
    protected function playbookNodeRunner(): \AgentTeam\Services\PlaybookNodeRunner
    {
        return new \AgentTeam\Services\PlaybookNodeRunner($this->config);
    }

    /**
     * POST /api/v1/workflows/tool-result
     * Browser-side dispatcher posts here after running a workflow's
     * client-side tool (run_skill_script). Body shape:
     *   { tool_call_id, success, output, log_messages?, outputs?, error? }
     * The runner's awaitResult() picks the file up and resumes.
     *
     * No DB, no per-user check beyond auth — the tool_call_id is
     * 32-char random hex (~128 bits) so a forged POST can't collide
     * with a real pending call.
     */
    public function toolResult(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        if (!$userId) {
            return ['error' => 'Authentication required', 'status_code' => 401];
        }

        $body = $request['body'] ?? [];
        $toolCallId = isset($body['tool_call_id']) ? (string) $body['tool_call_id'] : '';
        if ($toolCallId === '' || !preg_match('/^[a-f0-9]{32}$/', $toolCallId)) {
            return ['error' => 'Invalid tool_call_id', 'status_code' => 400];
        }

        $bridge = new \AgentTeam\Services\SkillToolBridge();
        $bridge->writeResult($toolCallId, $body);
        return ['success' => true];
    }

    /**
     * GET /api/v1/workflows/{id}/executions
     * Get execution history for a workflow
     */
    public function executions(array $request): array
    {
        $userId = (int) ($request['user_id'] ?? 0);
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $query = $request['query'] ?? [];

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }

            $limit = isset($query['limit']) ? (int) $query['limit'] : 50;
            $offset = isset($query['offset']) ? (int) $query['offset'] : 0;

            $executions = $this->workflowRunner->getExecutionHistory($workflowId, $limit, $offset);

            return [
                'success' => true,
                'data' => $executions,
                'count' => count($executions),
                'status_code' => 200
            ];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * GET /api/v1/workflows/{id}/live?cursor=… — the live overlay's stream (spec 2026-10-15 live-overlay §3.3):
     * the workflow's run events as the server runner writes them, and the user's active row, for 50 s; the
     * client reconnects with the cursor of the closing "bye".
     */
    public function live(array $request): array
    {
        $userId = (int) ($request['user_id'] ?? 0);
        $workflowId = (int) ($request['params']['id'] ?? 0);
        header('Content-Type: text/event-stream');
        header('Cache-Control: no-cache');
        header('X-Accel-Buffering: no');
        while (ob_get_level()) {
            ob_end_clean();
        }
        if (session_status() === PHP_SESSION_ACTIVE) {
            session_write_close();
        }
        set_time_limit(60);
        $emit = function (string $event, array $data): void {
            echo $event === 'ping' ? ": ping\n\n" : "event: {$event}\ndata: " . json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) . "\n\n";
            flush();
        };
        // streaming_handled keeps index.php from appending a JSON body after the stream.
        $handled = ['streaming_handled' => true];
        if (!$userId || !$workflowId || !$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
            $emit('error', ['error' => $userId ? 'Workflow not found or access denied' : 'Authentication required']);
            return $handled;
        }
        $log = new WorkflowRunLog(WorkflowRunLog::defaultDir($this->config));
        $active = new ActiveWorkflowService($this->db);
        $activeOwner = $this->ownership()->runAs($userId, $workflowId);
        $cursor = isset($request['query']['cursor']) ? (string) $request['query']['cursor'] : null;
        LiveStream::run(
            fn(?string $c) => LiveFeed::next($log, $workflowId, $c),
            // a person's own row (whichever workflow it is, as GET /workflows/active); a robot workflow's own row of the robot's several
            $activeOwner === $userId ? fn() => $active->get($userId) : fn() => $active->forWorkflow($workflowId),
            $emit,
            fn(float $s) => usleep((int) ($s * 1e6)),
            fn() => microtime(true),
            fn() => connection_aborted() === 1,
            $cursor === '' ? null : $cursor
        );
        return $handled;
    }

    /**
     * GET /api/v1/workflows/runs/{runId}/events
     * Return the persisted per-run event log (JSONL) for the node form to
     * replay.
     *
     * Access model (intentional — see spec 2026-06-24 §A5): every backend
     * request already carries a login-issued auth token (enforced upstream by
     * the auth middleware), so only logged-in users reach this handler. There
     * is deliberately no per-run ownership check, unlike the workflow-id
     * endpoints: a run is addressable only by its unguessable 128-bit id, which
     * is not enumerable and never leaves the owner's own session. This is a
     * conscious choice for an authenticated app, not a missing guard.
     */
    public function runEvents(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        if (!$userId) {
            return ['error' => 'Authentication required', 'status_code' => 401];
        }

        $runId = (string) ($request['params']['runId'] ?? '');
        if (!preg_match('/^[a-f0-9]{32}$/', $runId)) {
            return ['error' => 'Invalid runId', 'status_code' => 400];
        }

        $log = new \AgentTeam\Services\WorkflowRunLog(
            \AgentTeam\Services\WorkflowRunLog::defaultDir($this->config)
        );
        $events = $log->read($runId);
        if ($events === null) {
            return ['error' => 'Run not found', 'status_code' => 404];
        }

        return ['run_id' => $runId, 'events' => $events];
    }

    /**
     * POST /api/v1/workflows/{id}/toggle
     * Toggle workflow enabled/disabled
     */
    public function toggle(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->isOwner($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }
            if ($locked = $this->lockedGuard($workflowId)) {
                return $locked;
            }

            $this->workflowRepository->toggleEnabled($workflowId);
            $workflow = $this->workflowRepository->findById($workflowId);

            return [
                'success' => true,
                'data' => $workflow->toApiArray(),
                'message' => $workflow->isEnabled() ? 'Workflow enabled' : 'Workflow disabled',
                'status_code' => 200
            ];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * PUT /api/v1/workflows/{id}/owner  body {owner: 'robot', confirm: bool}
     * confirm false: what the transfer would do (WorkflowOwnerTransfer::preview); true: move it to the robot.
     */
    public function owner(array $request): array
    {
        $userId = (int) ($request['user_id'] ?? 0);
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $body = $request['body'] ?? [];
        if ($userId <= 0) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }
        if (($body['owner'] ?? null) !== 'robot') {
            return ['success' => false, 'error' => "owner must be 'robot'", 'error_code' => 'invalid', 'status_code' => 422];
        }
        if ((new RobotPolicy($this->db, $this->config))->canUse($userId)) {
            RobotAccount::ensure($this->db);   // before ownership() reads the robot's id
        }
        try {
            $transfer = new WorkflowOwnerTransfer($this->db, $this->ownership(), $this->skillPolicy());
            $preview = $transfer->preview($userId, $workflowId);
            if ($locked = $this->lockedGuard($workflowId)) {
                return $locked;
            }
            $data = ($body['confirm'] ?? false) === true ? $transfer->toRobot($userId, $workflowId) : $preview;
            return ['success' => true, 'data' => $data, 'status_code' => 200];
        } catch (PrivateSkillsRefused $e) {
            return RobotSkillPolicy::refusal($e->skills);
        } catch (WorkflowTransferError $e) {
            return ['success' => false, 'error' => $e->getMessage(), 'error_code' => $e->kind, 'status_code' => $e->status]
                + ($e->clashes !== [] ? ['clashes' => $e->clashes] : []);
        }
    }

    /**
     * POST /api/v1/workflows/{id}/duplicate
     * Duplicate a workflow
     */
    public function duplicate(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $body = $request['body'] ?? [];

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }

            $newName = $body['name'] ?? null;
            $duplicated = $this->workflowRepository->duplicate($workflowId, $userId, $newName);

            if (!$duplicated) {
                return [
                    'success' => false,
                    'error' => 'Failed to duplicate workflow',
                    'status_code' => 500
                ];
            }

            return [
                'success' => true,
                'data' => ['id' => $duplicated->getId(), 'name' => $duplicated->getName()],
                'message' => 'Workflow duplicated successfully',
                'status_code' => 201
            ];
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * GET /api/v1/workflows/{id}/outputs
     * List all stored outputs for a workflow
     */
    public function listOutputs(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId) {
            return [
                'success' => false,
                'error' => 'Workflow ID is required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }

            // a robot workflow's outputs are the robot's runs': read as the robot
            $outputStorage = $this->outputStorage();
            $result = $outputStorage->listOutputs($workflowId, $this->ownership()->runAs((int) $userId, $workflowId));

            return array_merge($result, ['status_code' => 200]);
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * GET /api/v1/workflows/{id}/outputs/{filename}
     * Get a specific workflow output file
     */
    public function getOutput(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $filename = $request['params']['filename'] ?? '';

        if (!$userId) {
            return [
                'success' => false,
                'error' => 'Authentication required',
                'status_code' => 401
            ];
        }

        if (!$workflowId || empty($filename)) {
            return [
                'success' => false,
                'error' => 'Workflow ID and filename are required',
                'status_code' => 400
            ];
        }

        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return [
                    'success' => false,
                    'error' => 'Workflow not found or access denied',
                    'status_code' => 404
                ];
            }

            // a robot workflow's outputs are the robot's runs': read as the robot
            $outputStorage = $this->outputStorage();
            $result = $outputStorage->getOutput($workflowId, $this->ownership()->runAs((int) $userId, $workflowId), $filename);

            return array_merge($result, ['status_code' => $result['success'] ? 200 : 404]);
        } catch (\Exception $e) {
            return [
                'success' => false,
                'error' => $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    // =========================================================================
    // NODE DOCUMENT ATTACHMENT METHODS
    // =========================================================================

    private const UNIVERSALFS_PATH = '/Applications/XAMPP/xamppfiles/htdocs/universalfs';
    private const ROOT_FOLDER = 'synergyaichatroot';
    private const UNIVERSALFS_USER_ID = 'Synergyaichat';
    private const MAX_FILE_SIZE = 1024 * 1024; // 1MB

    private const ALLOWED_MIME_TYPES = [
        'text/plain', 'text/markdown', 'text/csv', 'text/html', 'text/css',
        'application/json', 'application/xml', 'application/pdf',
        'image/png', 'image/jpeg', 'image/gif', 'image/webp',
        'text/x-python', 'text/x-php', 'application/javascript',
        'application/x-httpd-php', 'text/x-java', 'text/x-c', 'text/x-c++',
    ];

    /**
     * POST /api/v1/workflows/{id}/nodes/{nodeId}/documents
     * Upload a document to attach to a workflow node
     */
    public function uploadNodeDocument(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $nodeId = (int) ($request['params']['nodeId'] ?? 0);

        if (!$userId) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }

        if (!$workflowId || !$nodeId) {
            return ['success' => false, 'error' => 'Workflow ID and Node ID are required', 'status_code' => 400];
        }

        // Check access
        if (!$this->workflowRepository->isOwner($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
            return ['success' => false, 'error' => 'Workflow not found or access denied', 'status_code' => 404];
        }
        if ($locked = $this->lockedGuard($workflowId)) {
            return $locked;
        }

        // Verify node exists
        $node = $this->graphRepository->getNode($nodeId);
        if (!$node || (int)$node['workflow_id'] !== $workflowId) {
            return ['success' => false, 'error' => 'Node not found', 'status_code' => 404];
        }

        // Check if file was uploaded
        if (empty($_FILES['file']) || $_FILES['file']['error'] !== UPLOAD_ERR_OK) {
            $errorMsg = isset($_FILES['file']) ? $this->getUploadErrorMessage($_FILES['file']['error']) : 'No file uploaded';
            return ['success' => false, 'error' => $errorMsg, 'status_code' => 400];
        }

        $file = $_FILES['file'];

        // Validate file size
        if ($file['size'] > self::MAX_FILE_SIZE) {
            return ['success' => false, 'error' => 'File exceeds 1MB limit', 'status_code' => 400];
        }

        // Validate MIME type
        $mimeType = $this->detectMimeType($file['tmp_name'], $file['name']);
        if (!$this->isAllowedMimeType($mimeType)) {
            return [
                'success' => false,
                'error' => "File type not allowed: {$mimeType}",
                'status_code' => 400
            ];
        }

        try {
            // Generate unique document ID
            $docId = uniqid('doc_', true);
            $filename = $this->sanitizeFilename($file['name']);

            // Get user's storage folder
            $userFolder = $this->getUserStorageFolder($userId);

            // Build storage path: synergyaichatroot/{user_folder}/workflow_docs/{workflowId}/{docId}_{filename}
            $storagePath = "workflow_docs/{$workflowId}/{$docId}_{$filename}";
            $fullPath = self::ROOT_FOLDER . "/{$userFolder}/{$storagePath}";

            // Store file via universalFS only
            $adapter = $this->getUniversalFSAdapter($userId);
            if (!$adapter) {
                return [
                    'success' => false,
                    'error' => 'Storage system (UniversalFS) not available',
                    'status_code' => 503
                ];
            }

            // Ensure directory exists
            $dirPath = "/" . self::ROOT_FOLDER . "/{$userFolder}/workflow_docs/{$workflowId}";
            try {
                $adapter->mkdir($dirPath);
            } catch (\Exception $e) {
                // Directory may already exist
            }

            // Write file via universalFS
            $stream = fopen($file['tmp_name'], 'r');
            $adapter->writeStream("/{$fullPath}", $stream);
            fclose($stream);

            // Create document metadata
            $document = [
                'id' => $docId,
                'name' => $filename,
                'path' => $storagePath,
                'fullPath' => $fullPath,
                'mimeType' => $mimeType,
                'size' => $file['size'],
                'addedAt' => date('c'),
            ];

            // Update node config with new document
            $config = $node['config'] ?? [];
            if (!isset($config['documents'])) {
                $config['documents'] = [];
            }
            $config['documents'][] = $document;

            // Save updated node config
            $this->graphRepository->updateNode($nodeId, [
                'config' => $config,
                'node_type' => $node['node_type'],
                'agent_id' => $node['agent_id'],
                'pos_x' => $node['pos_x'],
                'pos_y' => $node['pos_y'],
            ]);

            return [
                'success' => true,
                'document' => $document,
                'message' => 'Document uploaded successfully',
                'status_code' => 201
            ];

        } catch (\Exception $e) {
            error_log("[WorkflowController] uploadNodeDocument error: " . $e->getMessage());
            return [
                'success' => false,
                'error' => 'Failed to upload document: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * POST /api/v1/workflows/{id}/nodes/{nodeId}/documents/metadata
     * Save document metadata for locally stored files (File System Access API)
     */
    public function saveDocumentMetadata(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $nodeId = (int) ($request['params']['nodeId'] ?? 0);
        $body = $request['body'] ?? [];

        if (!$userId) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }

        if (!$workflowId || !$nodeId) {
            return ['success' => false, 'error' => 'Workflow ID and Node ID are required', 'status_code' => 400];
        }

        // Check access
        if (!$this->workflowRepository->isOwner($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
            return ['success' => false, 'error' => 'Workflow not found or access denied', 'status_code' => 404];
        }
        if ($locked = $this->lockedGuard($workflowId)) {
            return $locked;
        }

        // Verify node exists
        $node = $this->graphRepository->getNode($nodeId);
        if (!$node || (int)$node['workflow_id'] !== $workflowId) {
            return ['success' => false, 'error' => 'Node not found', 'status_code' => 404];
        }

        // Validate document metadata
        $docData = $body['document'] ?? null;
        if (!$docData || empty($docData['id']) || empty($docData['name'])) {
            return ['success' => false, 'error' => 'Document metadata required (id, name)', 'status_code' => 400];
        }

        try {
            // Build document metadata (for local files, no server-side file storage)
            $document = [
                'id' => $docData['id'],
                'name' => $docData['name'],
                'path' => $docData['path'] ?? null,
                'localUri' => $docData['localUri'] ?? null,
                'mimeType' => $docData['mimeType'] ?? 'application/octet-stream',
                'size' => $docData['size'] ?? 0,
                'storage' => 'local', // Mark as locally stored
                'addedAt' => $docData['addedAt'] ?? date('c'),
            ];

            // Update node config with new document
            $config = $node['config'] ?? [];
            if (!isset($config['documents'])) {
                $config['documents'] = [];
            }
            $config['documents'][] = $document;

            // Save updated node config
            $this->graphRepository->updateNode($nodeId, [
                'config' => $config,
                'node_type' => $node['node_type'],
                'agent_id' => $node['agent_id'],
                'pos_x' => $node['pos_x'],
                'pos_y' => $node['pos_y'],
            ]);

            return [
                'success' => true,
                'document' => $document,
                'message' => 'Document metadata saved',
                'status_code' => 201
            ];

        } catch (\Exception $e) {
            error_log("[WorkflowController] saveDocumentMetadata error: " . $e->getMessage());
            return [
                'success' => false,
                'error' => 'Failed to save document metadata: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * GET /api/v1/workflows/{id}/nodes/{nodeId}/documents
     * List all documents attached to a workflow node
     */
    public function listNodeDocuments(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $nodeId = (int) ($request['params']['nodeId'] ?? 0);

        if (!$userId) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }

        if (!$workflowId || !$nodeId) {
            return ['success' => false, 'error' => 'Workflow ID and Node ID are required', 'status_code' => 400];
        }

        // Check access
        if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
            return ['success' => false, 'error' => 'Workflow not found or access denied', 'status_code' => 404];
        }

        // Get node
        $node = $this->graphRepository->getNode($nodeId);
        if (!$node || (int)$node['workflow_id'] !== $workflowId) {
            return ['success' => false, 'error' => 'Node not found', 'status_code' => 404];
        }

        $documents = $node['config']['documents'] ?? [];

        return [
            'success' => true,
            'documents' => $documents,
            'count' => count($documents),
            'status_code' => 200
        ];
    }

    /**
     * GET /api/v1/workflows/{id}/nodes/{nodeId}/documents/{docId}/content
     * The stored bytes of a document attached to a node, with its MIME type. The editor stages them as files
     * for the node's skill scripts. Same access check as show(); a local-storage document is not on the server.
     */
    public function downloadNodeDocument(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $nodeId = (int) ($request['params']['nodeId'] ?? 0);
        $docId = (string) ($request['params']['docId'] ?? '');
        $notFound = ['success' => false, 'error' => 'Document not found', 'status_code' => 404];

        if (!$userId) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }
        if (!$workflowId || !$nodeId || $docId === '') {
            return ['success' => false, 'error' => 'Workflow ID, Node ID, and Document ID are required', 'status_code' => 400];
        }
        try {
            if (!$this->workflowRepository->canUserAccess($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
                return $notFound;
            }
            $node = $this->graphRepository->getNode($nodeId);
            if (!$node || (int) $node['workflow_id'] !== $workflowId) {
                return $notFound;
            }
            foreach (($node['config']['documents'] ?? []) as $doc) {
                if (($doc['id'] ?? null) !== $docId) {
                    continue;
                }
                $bytes = $this->nodeDocumentStore((int) $userId)->read($doc);
                if ($bytes === null) {
                    return $notFound;
                }
                return [
                    'success' => true,
                    'raw_body' => $bytes,
                    'headers' => [
                        'Content-Type' => $doc['mimeType'] ?? 'application/octet-stream',
                        'Content-Length' => (string) strlen($bytes),
                    ],
                    'status_code' => 200,
                ];
            }
            return $notFound;
        } catch (\Exception $e) {
            return ['success' => false, 'error' => $e->getMessage(), 'status_code' => 500];
        }
    }

    /** Reads a node document from this user's own storage (a test overrides it). */
    protected function nodeDocumentStore(int $userId): \AgentTeam\Services\StartDocumentStore
    {
        return new \AgentTeam\Services\StartDocumentStore(
            $this->getUserStorageFolder($userId),
            fn() => $this->getUniversalFSAdapter($userId),
            $this->config['storage_path'] ?? __DIR__ . '/../../../../storage'
        );
    }

    /**
     * DELETE /api/v1/workflows/{id}/nodes/{nodeId}/documents/{docId}
     * Remove a document from a workflow node
     */
    public function deleteNodeDocument(array $request): array
    {
        $userId = $request['user_id'] ?? 0;
        $workflowId = (int) ($request['params']['id'] ?? 0);
        $nodeId = (int) ($request['params']['nodeId'] ?? 0);
        $docId = $request['params']['docId'] ?? '';

        if (!$userId) {
            return ['success' => false, 'error' => 'Authentication required', 'status_code' => 401];
        }

        if (!$workflowId || !$nodeId || empty($docId)) {
            return ['success' => false, 'error' => 'Workflow ID, Node ID, and Document ID are required', 'status_code' => 400];
        }

        // Check ownership
        if (!$this->workflowRepository->isOwner($userId, $workflowId, $this->ownership()->robotFor((int) $userId))) {
            return ['success' => false, 'error' => 'Workflow not found or access denied', 'status_code' => 404];
        }
        if ($locked = $this->lockedGuard($workflowId)) {
            return $locked;
        }

        // Get node
        $node = $this->graphRepository->getNode($nodeId);
        if (!$node || (int)$node['workflow_id'] !== $workflowId) {
            return ['success' => false, 'error' => 'Node not found', 'status_code' => 404];
        }

        $config = $node['config'] ?? [];
        $documents = $config['documents'] ?? [];

        // Find and remove document
        $documentToDelete = null;
        $updatedDocuments = [];
        foreach ($documents as $doc) {
            if ($doc['id'] === $docId) {
                $documentToDelete = $doc;
            } else {
                $updatedDocuments[] = $doc;
            }
        }

        if (!$documentToDelete) {
            return ['success' => false, 'error' => 'Document not found', 'status_code' => 404];
        }

        try {
            // Only delete file from remote storage - local files are managed by browser
            $storageType = $documentToDelete['storage'] ?? 'remote';

            if ($storageType === 'remote') {
                // Delete from remote storage via universalFS only
                $userFolder = $this->getUserStorageFolder($userId);
                $fullPath = self::ROOT_FOLDER . "/{$userFolder}/{$documentToDelete['path']}";

                $adapter = $this->getUniversalFSAdapter($userId);
                if ($adapter) {
                    try {
                        $adapter->delete("/{$fullPath}");
                    } catch (\Exception $e) {
                        // File may not exist or deletion failed
                        error_log("[WorkflowController] Could not delete remote file via universalFS: " . $e->getMessage());
                    }
                } else {
                    // No adapter available - log error but continue to remove metadata
                    error_log("[WorkflowController] UniversalFS adapter not available, cannot delete remote file");
                }
            } else {
                // Local storage (File System Access API) - file is on user's machine
                // Backend only removes metadata; frontend handles file deletion if needed
                error_log("[WorkflowController] Document is stored locally, skipping file deletion");
            }

            // Update node config
            $config['documents'] = $updatedDocuments;
            $this->graphRepository->updateNode($nodeId, [
                'config' => $config,
                'node_type' => $node['node_type'],
                'agent_id' => $node['agent_id'],
                'pos_x' => $node['pos_x'],
                'pos_y' => $node['pos_y'],
            ]);

            return [
                'success' => true,
                'message' => 'Document deleted successfully',
                'status_code' => 200
            ];

        } catch (\Exception $e) {
            error_log("[WorkflowController] deleteNodeDocument error: " . $e->getMessage());
            return [
                'success' => false,
                'error' => 'Failed to delete document: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    // =========================================================================
    // HELPER METHODS FOR DOCUMENT STORAGE
    // =========================================================================

    /**
     * Get universalFS adapter for a user
     */
    private function getUniversalFSAdapter(int $userId): ?object
    {
        $autoloadPath = self::UNIVERSALFS_PATH . '/vendor/autoload.php';

        if (!file_exists($autoloadPath)) {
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

            return $adapterFactory->connect(self::UNIVERSALFS_USER_ID, $provider);

        } catch (\Exception $e) {
            error_log("[WorkflowController] universalFS adapter error: " . $e->getMessage());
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
     * Get user's storage folder from settings
     */
    private function getUserStorageFolder(int $userId): string
    {
        $stmt = $this->db->prepare("SELECT storage_folder FROM users WHERE id = ?");
        $stmt->execute([$userId]);
        $result = $stmt->fetch(\PDO::FETCH_ASSOC);
        return $result['storage_folder'] ?? "user_{$userId}";
    }

    /**
     * Get local storage path (fallback when universalFS not available)
     */
    private function getLocalStoragePath(string $relativePath): string
    {
        $basePath = $this->config['storage_path'] ?? __DIR__ . '/../../../../storage';
        return $basePath . '/' . ltrim($relativePath, '/');
    }

    /**
     * Detect MIME type of uploaded file
     */
    private function detectMimeType(string $tmpPath, string $originalName): string
    {
        // Try finfo first
        if (function_exists('finfo_open')) {
            $finfo = finfo_open(FILEINFO_MIME_TYPE);
            $mimeType = finfo_file($finfo, $tmpPath);
            finfo_close($finfo);

            // finfo returns application/octet-stream for text files sometimes
            if ($mimeType !== 'application/octet-stream') {
                return $mimeType;
            }
        }

        // Fallback to extension-based detection
        return $this->guessMimeTypeFromExtension($originalName);
    }

    /**
     * Guess MIME type from file extension
     */
    private function guessMimeTypeFromExtension(string $filename): string
    {
        $ext = strtolower(pathinfo($filename, PATHINFO_EXTENSION));

        return match ($ext) {
            'txt' => 'text/plain',
            'md' => 'text/markdown',
            'html', 'htm' => 'text/html',
            'css' => 'text/css',
            'js' => 'application/javascript',
            'json' => 'application/json',
            'xml' => 'application/xml',
            'pdf' => 'application/pdf',
            'png' => 'image/png',
            'jpg', 'jpeg' => 'image/jpeg',
            'gif' => 'image/gif',
            'webp' => 'image/webp',
            'csv' => 'text/csv',
            'php' => 'text/x-php',
            'py' => 'text/x-python',
            'java' => 'text/x-java',
            'c', 'h' => 'text/x-c',
            'cpp', 'hpp' => 'text/x-c++',
            'sql' => 'application/sql',
            'yaml', 'yml' => 'text/yaml',
            default => 'application/octet-stream',
        };
    }

    /**
     * Check if MIME type is allowed
     */
    private function isAllowedMimeType(string $mimeType): bool
    {
        // Allow text/* types
        if (str_starts_with($mimeType, 'text/')) {
            return true;
        }

        // Allow image/* types
        if (str_starts_with($mimeType, 'image/')) {
            return true;
        }

        return in_array($mimeType, self::ALLOWED_MIME_TYPES);
    }

    /**
     * Sanitize filename for storage
     */
    private function sanitizeFilename(string $filename): string
    {
        // Remove path components
        $filename = basename($filename);

        // Replace unsafe characters
        $filename = preg_replace('/[^a-zA-Z0-9._-]/', '_', $filename);

        // Limit length
        if (strlen($filename) > 100) {
            $ext = pathinfo($filename, PATHINFO_EXTENSION);
            $name = pathinfo($filename, PATHINFO_FILENAME);
            $filename = substr($name, 0, 90) . '.' . $ext;
        }

        return $filename;
    }

    /**
     * Get human-readable upload error message
     */
    private function getUploadErrorMessage(int $errorCode): string
    {
        return match ($errorCode) {
            UPLOAD_ERR_INI_SIZE => 'File exceeds server upload limit',
            UPLOAD_ERR_FORM_SIZE => 'File exceeds form upload limit',
            UPLOAD_ERR_PARTIAL => 'File was only partially uploaded',
            UPLOAD_ERR_NO_FILE => 'No file was uploaded',
            UPLOAD_ERR_NO_TMP_DIR => 'Missing temporary folder',
            UPLOAD_ERR_CANT_WRITE => 'Failed to write file to disk',
            UPLOAD_ERR_EXTENSION => 'File upload stopped by extension',
            default => 'Unknown upload error',
        };
    }
}
