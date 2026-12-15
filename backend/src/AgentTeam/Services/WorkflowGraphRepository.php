<?php

declare(strict_types=1);

namespace AgentTeam\Services;

use PDO;

/**
 * Workflow Graph Repository
 *
 * Handles CRUD operations for workflow nodes and edges (graph structure).
 * Works alongside WorkflowRepository for the parent workflow entity.
 */
class WorkflowGraphRepository
{
    private PDO $db;

    public function __construct(PDO $db)
    {
        $this->db = $db;
    }

    /**
     * Batch-detect which of the given workflows contain realtime-* nodes,
     * in a single query. Used by WorkflowController::index() to set
     * runtime_mode for the sidebar list without round-tripping the full
     * graph per workflow (N+1 over remote DB latency is the slowness the
     * user reports). Returns workflow IDs that have at least one
     * realtime-* node; the rest are treated as 'batch'.
     */
    public function findRealtimeWorkflowIds(array $workflowIds): array
    {
        if (empty($workflowIds)) return [];
        $ids = array_values(array_filter(array_map('intval', $workflowIds)));
        if (empty($ids)) return [];
        $placeholders = implode(',', array_fill(0, count($ids), '?'));
        $stmt = $this->db->prepare(
            "SELECT DISTINCT workflow_id FROM workflow_nodes
             WHERE workflow_id IN ($placeholders)
               AND node_type LIKE 'realtime-%'"
        );
        $stmt->execute($ids);
        return array_map('intval', array_column($stmt->fetchAll(PDO::FETCH_ASSOC), 'workflow_id'));
    }

    /**
     * Whose rows a workflow's links resolve against, computed once on first use: [owner id, robot id or null]. The
     * robot's id when the workflow's owner may use the robot (or is the robot), else null, so a guessed robot id in a
     * node never reveals the robot's code.
     * @return \Closure(): array{0: int, 1: ?int}
     */
    private function linkScope(int $workflowId): \Closure
    {
        $scope = null;
        return function () use (&$scope, $workflowId): array {
            if ($scope === null) {
                $st = $this->db->prepare('SELECT user_id FROM agent_workflows WHERE id = ?');
                $st->execute([$workflowId]);
                $owner = (int) $st->fetchColumn();
                $own = new \Quantis\AIPortfolioAssistant\Services\RobotOwnership($this->db, ['edition' => $_ENV['GPT_EDITION'] ?? '']);
                $scope = [$owner, $own->linkRobotFor($owner)];
            }
            return $scope;
        };
    }

    /**
     * Get all nodes for a workflow
     */
    public function getNodes(int $workflowId): array
    {
        return $this->nodesIn($workflowId, $this->linkScope($workflowId));
    }

    /**
     * getNodes, with the links resolved in $scope (linkScope). $lower (the run path only, never the editor): a twin's
     * Step rows are lowered first (TwinStep::lower), so a component step's component is resolved as a linked code
     * node's is.
     */
    private function nodesIn(int $workflowId, \Closure $scope, bool $lower = false): array
    {
        $stmt = $this->db->prepare(
            "SELECT * FROM workflow_nodes WHERE workflow_id = ? ORDER BY id"
        );
        $stmt->execute([$workflowId]);

        $rows = array_map(function($row) use ($lower) {
            $row['config'] = $row['config'] ? json_decode($row['config'], true) : [];
            return $lower ? TwinStep::lower($row) : $row;
        }, $stmt->fetchAll(PDO::FETCH_ASSOC));

        // Linked nodes are filled for the workflow's owner, so every reader (compilers, docs) keeps
        // receiving the node's own fields: playbook text, and a code component's body.
        // links resolve against the owner's rows or the robot's (a personal workflow may link robot rows)
        $store = new \Quantis\AIPortfolioAssistant\Playbook\PlaybookStore($this->db);
        foreach ($rows as &$row) {
            $cfg = $row['config'];
            if (($row['node_type'] ?? '') !== 'playbook' || !is_array($cfg) || !isset($cfg['playbook_id'])) {
                continue;
            }
            $pb = $store->get($scope()[0], (int) $cfg['playbook_id'], $scope()[1]);
            if ($pb === null) {
                unset($cfg['playbook']);
                $cfg['playbook_missing'] = true;
            } else {
                unset($cfg['playbook_missing']);
                $cfg['playbook'] = $pb['text'];
            }
            $row['config'] = $cfg;
        }
        unset($row);

        $codeStore = new \Quantis\AIPortfolioAssistant\CodeComponent\CodeComponentStore($this->db);
        foreach ($rows as &$row) {
            $cfg = $row['config'];
            if (!\Quantis\AIPortfolioAssistant\CodeComponent\CodeComponentStore::isCodeNode($row['node_type'] ?? null, $cfg)
                || !is_array($cfg) || empty($cfg['code_component_id'])) {
                continue;
            }
            $c = $codeStore->get($scope()[0], (int) $cfg['code_component_id'], $scope()[1]);
            unset($cfg['code'], $cfg['exits'], $cfg['mcp_servers'], $cfg['timeout_s'], $cfg['arg_decls'], $cfg['provides'], $cfg['code_component_missing']);
            if ($c === null) {
                $cfg['code_component_missing'] = true;
            } else {
                $cfg += ['code' => $c['code'], 'exits' => $c['exits'], 'mcp_servers' => $c['mcp_servers'], 'timeout_s' => $c['timeout_s'],
                    'arg_decls' => $c['args'], 'provides' => $c['provides']];
            }
            // A lowered component step: a Step has one output port, so one exit (the browser's _wfTwinComponents).
            if ((($cfg['run'] ?? null)['kind'] ?? null) === 'component') {
                $cfg['exits'] = ['done'];
            }
            $row['config'] = $cfg;
        }
        unset($row);

        // A Start on a Start option shows the option's exits as its ports: read like a linked code node's.
        foreach ($rows as &$row) {
            $cid = StartOptionGraph::optionId($row);
            if ($cid === null) {
                continue;
            }
            $cfg = $row['config'];
            unset($cfg['exits'], $cfg['start_option_label'], $cfg['start_option_missing']);
            $c = $codeStore->get($scope()[0], $cid, $scope()[1]);
            if ($c === null || $c['start_trigger'] === null) {
                $cfg['start_option_missing'] = true;
            } else {
                $cfg += ['exits' => $c['exits'], 'start_option_label' => $c['start_trigger']['label']];
            }
            $row['config'] = $cfg;
        }
        unset($row);

        return $rows;
    }

    /**
     * Get all edges for a workflow
     */
    public function getEdges(int $workflowId): array
    {
        $stmt = $this->db->prepare(
            "SELECT * FROM workflow_edges WHERE workflow_id = ? ORDER BY id"
        );
        $stmt->execute([$workflowId]);
        return $stmt->fetchAll(PDO::FETCH_ASSOC);
    }

    /**
     * Get full graph (nodes + edges) for a workflow, as runners and compilers read it: a Start on a Start
     * option is expanded into Start -> the option's code node (StartOptionGraph).
     */
    public function getGraph(int $workflowId): array
    {
        $scope = $this->linkScope($workflowId);   // one owner and robot lookup for the nodes and the expansion
        // A twin's Steps run as the node types they lower to (TwinStep), before the Workflow-node check: a workflow or
        // process step is a Workflow node. Link meta (tags) is decoded for the runner.
        $graph = [
            'nodes' => $this->nodesIn($workflowId, $scope, true),
            'edges' => $this->runEdges($workflowId)
        ];
        $graph = $this->withStartOptions($graph, $scope);
        // Workflow nodes are replaced by the workflow they use (WorkflowNodeGraph), for runners and compilers only.
        // No Workflow node, no extra query (the CONTEXTS database is remote).
        if (!in_array('workflow', array_column($graph['nodes'], 'node_type'), true)) {
            return $graph;
        }
        $row = $this->workflowRow($workflowId);
        if ($row === null) {
            return $graph;
        }
        return WorkflowNodeGraph::expand($graph, $row, function (int $id): ?array {
            $b = $this->workflowRow($id);
            if ($b === null) {
                return null;
            }
            $scope = $this->linkScope($id);
            $b['graph'] = $this->withStartOptions(['nodes' => $this->nodesIn($id, $scope, true), 'edges' => $this->runEdges($id)], $scope);
            return $b;
        });
    }

    /** getEdges, with each edge's meta (JSON column) decoded to an array or null, as the runner reads it. */
    private function runEdges(int $workflowId): array
    {
        return array_map(function (array $e): array {
            $m = $e['meta'] ?? null;
            $m = is_string($m) ? json_decode($m, true) : $m;
            $e['meta'] = is_array($m) ? $m : null;
            return $e;
        }, $this->getEdges($workflowId));
    }

    private function withStartOptions(array $graph, \Closure $scope): array
    {
        $codeStore = new \Quantis\AIPortfolioAssistant\CodeComponent\CodeComponentStore($this->db);
        return StartOptionGraph::expand($graph, fn(int $id): ?array => $codeStore->get($scope()[0], $id, $scope()[1]));
    }

    /** ['id', 'name', 'user_id', 'orchestration'] of a workflow, or null. */
    private function workflowRow(int $workflowId): ?array
    {
        $st = $this->db->prepare('SELECT id, name, user_id, orchestration FROM agent_workflows WHERE id = ?');
        $st->execute([$workflowId]);
        $r = $st->fetch(PDO::FETCH_ASSOC);
        return $r === false ? null : ['id' => (int) $r['id'], 'name' => (string) $r['name'], 'user_id' => (int) $r['user_id'],
            'orchestration' => (string) ($r['orchestration'] ?? 'workflow')];
    }

    /**
     * Save a node to the workflow
     * Returns the node ID
     */
    public function createNode(int $workflowId, array $nodeData): int
    {
        // Get drawflow node ID (the frontend Drawflow ID)
        $drawflowNodeId = $nodeData['id'] ?? $nodeData['drawflow_node_id'] ?? null;

        // Determine node type - check multiple sources
        $nodeType = $nodeData['node_type'] ?? $nodeData['type'] ?? $nodeData['config']['type'] ?? 'agent';

        if ($nodeType === 'condition' || $nodeType === 'switch') {
            throw new \InvalidArgumentException("Node type '{$nodeType}' is no longer supported. Use an agent with branching logic instead.");
        }

        // Ensure type is also stored in config for redundancy
        $config = $nodeData['config'] ?? $nodeData['data'] ?? [];
        if (!isset($config['type'])) {
            $config['type'] = $nodeType;
        }
        // A linked playbook node stores only the link; the text and the missing flag are derived on read.
        if (isset($config['playbook_id'])) {
            unset($config['playbook'], $config['playbook_missing']);
        }
        // A linked code node stores only the link; its body and the missing flag are derived on read.
        if ($nodeType === 'code' && isset($config['code_component_id'])) {
            unset($config['code'], $config['exits'], $config['mcp_servers'], $config['timeout_s'], $config['arg_decls'], $config['provides'], $config['code_component_missing']);
        }
        // A Start on a Start option stores only the option; its exits, label and missing flag are derived on read.
        if ($nodeType === 'start') {
            unset($config['exits'], $config['start_option_label'], $config['start_option_missing']);
        }

        // Validate agent_id: must be null or a valid integer (foreign key constraint)
        // Strings like "node_3" are not valid - treat them as null
        $agentId = $nodeData['agent_id'] ?? null;
        if ($agentId !== null && !is_numeric($agentId)) {
            $agentId = null;  // Invalid agent_id, use null instead
        }
        $agentId = $agentId !== null ? (int) $agentId : null;

        $sql = "INSERT INTO workflow_nodes
                (workflow_id, node_type, agent_id, config, pos_x, pos_y, drawflow_node_id)
                VALUES (:workflow_id, :node_type, :agent_id, :config, :pos_x, :pos_y, :drawflow_node_id)";

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            'workflow_id' => $workflowId,
            'node_type' => $nodeType,
            'agent_id' => $agentId,
            'config' => json_encode($config),
            'pos_x' => (int) ($nodeData['pos_x'] ?? $nodeData['position']['x'] ?? 0),
            'pos_y' => (int) ($nodeData['pos_y'] ?? $nodeData['position']['y'] ?? 0),
            'drawflow_node_id' => $drawflowNodeId
        ]);

        return (int) $this->db->lastInsertId();
    }

    /**
     * Update a node
     */
    public function updateNode(int $nodeId, array $nodeData): bool
    {
        // Determine node type - check multiple sources
        $nodeType = $nodeData['node_type'] ?? $nodeData['type'] ?? $nodeData['config']['type'] ?? 'agent';

        if ($nodeType === 'condition' || $nodeType === 'switch') {
            throw new \InvalidArgumentException("Node type '{$nodeType}' is no longer supported. Use an agent with branching logic instead.");
        }

        // Ensure type is also stored in config for redundancy
        $config = $nodeData['config'] ?? $nodeData['data'] ?? [];
        if (!isset($config['type'])) {
            $config['type'] = $nodeType;
        }
        // A linked playbook node stores only the link; the text and the missing flag are derived on read.
        if (isset($config['playbook_id'])) {
            unset($config['playbook'], $config['playbook_missing']);
        }
        // A linked code node stores only the link; its body and the missing flag are derived on read.
        if ($nodeType === 'code' && isset($config['code_component_id'])) {
            unset($config['code'], $config['exits'], $config['mcp_servers'], $config['timeout_s'], $config['arg_decls'], $config['provides'], $config['code_component_missing']);
        }
        // A Start on a Start option stores only the option; its exits, label and missing flag are derived on read.
        if ($nodeType === 'start') {
            unset($config['exits'], $config['start_option_label'], $config['start_option_missing']);
        }

        // Validate agent_id: must be null or a valid integer (foreign key constraint)
        // Strings like "node_3" are not valid - treat them as null
        $agentId = $nodeData['agent_id'] ?? null;
        if ($agentId !== null && !is_numeric($agentId)) {
            $agentId = null;  // Invalid agent_id, use null instead
        }
        $agentId = $agentId !== null ? (int) $agentId : null;

        $sql = "UPDATE workflow_nodes SET
                node_type = :node_type,
                agent_id = :agent_id,
                config = :config,
                pos_x = :pos_x,
                pos_y = :pos_y
                WHERE id = :id";

        $stmt = $this->db->prepare($sql);
        return $stmt->execute([
            'id' => $nodeId,
            'node_type' => $nodeType,
            'agent_id' => $agentId,
            'config' => json_encode($config),
            'pos_x' => (int) ($nodeData['pos_x'] ?? $nodeData['position']['x'] ?? 0),
            'pos_y' => (int) ($nodeData['pos_y'] ?? $nodeData['position']['y'] ?? 0)
        ]);
    }

    /**
     * Delete a node
     */
    public function deleteNode(int $nodeId): bool
    {
        $stmt = $this->db->prepare("DELETE FROM workflow_nodes WHERE id = ?");
        return $stmt->execute([$nodeId]);
    }

    /**
     * Create an edge between nodes
     */
    public function createEdge(int $workflowId, array $edgeData): int
    {
        $sql = "INSERT INTO workflow_edges
                (workflow_id, from_node_id, to_node_id, from_port, to_port, condition_expr, meta)
                VALUES (:workflow_id, :from_node_id, :to_node_id, :from_port, :to_port, :condition_expr, :meta)";

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            'workflow_id' => $workflowId,
            'from_node_id' => (int) $edgeData['from_node_id'],
            'to_node_id' => (int) $edgeData['to_node_id'],
            'from_port' => $edgeData['from_port'] ?? 'output_1',
            'to_port' => $edgeData['to_port'] ?? 'input_1',
            'condition_expr' => $edgeData['condition_expr'] ?? null,
            'meta' => is_array($edgeData['meta'] ?? null) ? json_encode($edgeData['meta']) : null,
        ]);

        return (int) $this->db->lastInsertId();
    }

    /**
     * Delete an edge
     */
    public function deleteEdge(int $edgeId): bool
    {
        $stmt = $this->db->prepare("DELETE FROM workflow_edges WHERE id = ?");
        return $stmt->execute([$edgeId]);
    }

    /**
     * Delete all nodes and edges for a workflow
     */
    public function clearGraph(int $workflowId): bool
    {
        // Edges will be deleted by CASCADE, but let's be explicit
        $this->db->prepare("DELETE FROM workflow_edges WHERE workflow_id = ?")->execute([$workflowId]);
        $this->db->prepare("DELETE FROM workflow_nodes WHERE workflow_id = ?")->execute([$workflowId]);
        return true;
    }

    /**
     * Save complete graph (replaces all nodes and edges)
     *
     * @param int $workflowId The workflow ID
     * @param array $nodes Array of node data from frontend
     * @param array $edges Array of edge data from frontend
     * @return array Map of temporary IDs to database IDs
     */
    public function saveGraph(int $workflowId, array $nodes, array $edges): array
    {
        // Retry on transient InnoDB lock errors (deadlock / lock-wait). Concurrent saves of
        // the same workflow (manual Save + the debounced auto-save) can deadlock on the
        // clearGraph DELETE + node INSERTs. These are transient by nature -- the loser retries.
        for ($attempt = 1; ; $attempt++) {
            try {
                return $this->saveGraphOnce($workflowId, $nodes, $edges);
            } catch (\PDOException $e) {
                if ($attempt < 5 && $this->isTransientLockError($e)) {
                    usleep(50000 * $attempt);   // 50ms, 100ms, 150ms, 200ms backoff
                    continue;
                }
                throw $e;
            }
        }
    }

    /** SQLSTATE 40001 = serialization failure (deadlock); 1213 = deadlock; 1205 = lock-wait timeout. */
    private function isTransientLockError(\Throwable $e): bool
    {
        $msg = $e->getMessage();
        return (string)$e->getCode() === '40001'
            || stripos($msg, 'deadlock') !== false
            || stripos($msg, 'lock wait timeout') !== false
            || strpos($msg, '1213') !== false
            || strpos($msg, '1205') !== false;
    }

    private function saveGraphOnce(int $workflowId, array $nodes, array $edges): array
    {
        // Start transaction
        $this->db->beginTransaction();

        try {
            // Clear existing graph
            $this->clearGraph($workflowId);

            // Insert nodes and track ID mapping (temp_id => db_id)
            $nodeIdMap = [];

            foreach ($nodes as $node) {
                // The frontend uses string IDs like "1", "2", etc.
                $tempId = $node['id'] ?? null;
                $dbId = $this->createNode($workflowId, $node);

                if ($tempId !== null) {
                    $nodeIdMap[(string)$tempId] = $dbId;
                }
            }

            // Insert edges with mapped node IDs
            foreach ($edges as $edge) {
                $fromTempId = (string)($edge['from'] ?? $edge['from_node_id']);
                $toTempId = (string)($edge['to'] ?? $edge['to_node_id']);

                // Map temp IDs to actual database IDs
                $fromDbId = $nodeIdMap[$fromTempId] ?? null;
                $toDbId = $nodeIdMap[$toTempId] ?? null;

                if ($fromDbId && $toDbId) {
                    $this->createEdge($workflowId, [
                        'from_node_id' => $fromDbId,
                        'to_node_id' => $toDbId,
                        'from_port' => $edge['from_port'] ?? 'output_1',
                        'to_port' => $edge['to_port'] ?? 'input_1',
                        'condition_expr' => $edge['condition_expr'] ?? $edge['condition'] ?? null,
                        'meta' => $edge['meta'] ?? null,
                    ]);
                }
            }

            $this->db->commit();
            return $nodeIdMap;

        } catch (\Exception $e) {
            if ($this->db->inTransaction()) {
                $this->db->rollBack();
            }
            throw $e;
        }
    }

    /**
     * Get graph in frontend format (Drawflow compatible)
     */
    public function getGraphForFrontend(int $workflowId): array
    {
        $nodes = $this->getNodes($workflowId);
        $edges = $this->getEdges($workflowId);

        // Convert to frontend format
        $frontendNodes = [];
        foreach ($nodes as $node) {
            // Get type from node_type column, or from config, defaulting to 'agent'
            $nodeType = $node['node_type'] ?? $node['config']['type'] ?? 'agent';

            // Ensure type is also in config for redundancy
            $config = $node['config'] ?? [];
            if (!isset($config['type'])) {
                $config['type'] = $nodeType;
            }

            $frontendNodes[] = [
                'id' => (string) $node['id'],
                'type' => $nodeType,
                'agent_id' => $node['agent_id'],
                'config' => $config,
                'position' => [
                    'x' => (int) $node['pos_x'],
                    'y' => (int) $node['pos_y']
                ]
            ];
        }

        $frontendEdges = [];
        foreach ($edges as $edge) {
            $frontendEdges[] = self::edgeForFrontend($edge);
        }

        return [
            'nodes' => $frontendNodes,
            'edges' => $frontendEdges
        ];
    }

    /** One workflow_edges row as the editor reads it; meta (JSON column) is decoded to an array or null. */
    public static function edgeForFrontend(array $edge): array
    {
        $meta = $edge['meta'] ?? null;
        if (is_string($meta)) {
            $meta = json_decode($meta, true);
        }
        return [
            'id' => (string) $edge['id'],
            'from' => (string) $edge['from_node_id'],
            'to' => (string) $edge['to_node_id'],
            'from_port' => $edge['from_port'],
            'to_port' => $edge['to_port'],
            'condition' => $edge['condition_expr'],
            'meta' => is_array($meta) ? $meta : null,
        ];
    }

    /**
     * Find start node for a workflow
     */
    public function findStartNode(int $workflowId): ?array
    {
        $stmt = $this->db->prepare(
            "SELECT * FROM workflow_nodes WHERE workflow_id = ? AND node_type = 'start' LIMIT 1"
        );
        $stmt->execute([$workflowId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);

        if ($row) {
            $row['config'] = $row['config'] ? json_decode($row['config'], true) : [];
        }

        return $row ?: null;
    }

    /**
     * Find output nodes for a workflow
     */
    public function findOutputNodes(int $workflowId): array
    {
        $stmt = $this->db->prepare(
            "SELECT * FROM workflow_nodes WHERE workflow_id = ? AND node_type = 'output'"
        );
        $stmt->execute([$workflowId]);

        return array_map(function($row) {
            $row['config'] = $row['config'] ? json_decode($row['config'], true) : [];
            return $row;
        }, $stmt->fetchAll(PDO::FETCH_ASSOC));
    }

    /**
     * Get edges from a specific node
     */
    public function getOutgoingEdges(int $nodeId): array
    {
        $stmt = $this->db->prepare(
            "SELECT * FROM workflow_edges WHERE from_node_id = ?"
        );
        $stmt->execute([$nodeId]);
        return $stmt->fetchAll(PDO::FETCH_ASSOC);
    }

    /**
     * Get edges to a specific node
     */
    public function getIncomingEdges(int $nodeId): array
    {
        $stmt = $this->db->prepare(
            "SELECT * FROM workflow_edges WHERE to_node_id = ?"
        );
        $stmt->execute([$nodeId]);
        return $stmt->fetchAll(PDO::FETCH_ASSOC);
    }

    /**
     * Get a node by ID
     */
    public function getNode(int $nodeId): ?array
    {
        $stmt = $this->db->prepare("SELECT * FROM workflow_nodes WHERE id = ?");
        $stmt->execute([$nodeId]);
        $row = $stmt->fetch(PDO::FETCH_ASSOC);

        if ($row) {
            $row['config'] = $row['config'] ? json_decode($row['config'], true) : [];
        }

        return $row ?: null;
    }

    /**
     * Get next nodes (following outgoing edges)
     */
    public function getNextNodes(int $nodeId): array
    {
        $stmt = $this->db->prepare(
            "SELECT n.*, e.condition_expr, e.from_port, e.to_port
             FROM workflow_nodes n
             INNER JOIN workflow_edges e ON n.id = e.to_node_id
             WHERE e.from_node_id = ?
             ORDER BY n.id"
        );
        $stmt->execute([$nodeId]);

        return array_map(function($row) {
            $row['config'] = $row['config'] ? json_decode($row['config'], true) : [];
            return $row;
        }, $stmt->fetchAll(PDO::FETCH_ASSOC));
    }

    /**
     * Validate graph structure
     */
    public function validateGraph(int $workflowId): array
    {
        $errors = [];
        $nodes = $this->getNodes($workflowId);
        $edges = $this->getEdges($workflowId);

        error_log("[validateGraph] Workflow $workflowId: " . count($nodes) . " nodes, " . count($edges) . " edges");
        error_log("[validateGraph] Nodes: " . json_encode(array_map(fn($n) => ['id' => $n['id'], 'type' => $n['node_type']], $nodes)));
        error_log("[validateGraph] Edges: " . json_encode($edges));

        // Check for start node
        $startNodes = array_filter($nodes, fn($n) => $n['node_type'] === 'start');
        if (count($startNodes) === 0) {
            $errors[] = 'Workflow must have a Start node';
        } elseif (count($startNodes) > 1) {
            $errors[] = 'Workflow can only have one Start node';
        }

        // Check for output node
        $outputNodes = array_filter($nodes, fn($n) => $n['node_type'] === 'output');
        if (count($outputNodes) === 0) {
            $errors[] = 'Workflow must have at least one Output node';
        }

        // Check for disconnected nodes (no incoming or outgoing edges)
        $nodeIds = array_column($nodes, 'id');
        $connectedNodes = [];
        foreach ($edges as $edge) {
            $connectedNodes[$edge['from_node_id']] = true;
            $connectedNodes[$edge['to_node_id']] = true;
        }

        foreach ($nodes as $node) {
            // Start nodes don't need incoming edges
            if ($node['node_type'] === 'start') {
                if (!isset($connectedNodes[$node['id']]) || count(array_filter($edges, fn($e) => $e['from_node_id'] == $node['id'])) === 0) {
                    $errors[] = 'Start node must be connected to at least one other node';
                }
                continue;
            }

            // Output nodes don't need outgoing edges
            if ($node['node_type'] === 'output') {
                if (!isset($connectedNodes[$node['id']]) || count(array_filter($edges, fn($e) => $e['to_node_id'] == $node['id'])) === 0) {
                    $errors[] = 'Output node must have at least one incoming connection';
                }
                continue;
            }

            // Other nodes should have both
            if (!isset($connectedNodes[$node['id']])) {
                $errors[] = "Node '{$node['node_type']}' (ID: {$node['id']}) is not connected";
            }
        }

        return $errors;
    }
}
