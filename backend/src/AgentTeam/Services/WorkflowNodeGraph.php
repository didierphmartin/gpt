<?php

declare(strict_types=1);

namespace AgentTeam\Services;

/**
 * A Workflow node (node_type 'workflow', config.workflow_id = B) IS workflow B used as one step (spec
 * 2026-12-12-workflow-node-design). Runners and compilers know no such node, so the graph they read
 * (WorkflowGraphRepository::getGraph) has it replaced by: entry → a copy of B's nodes → exit. The entry takes B's
 * Start's place and the node's incoming links; the exit takes B's Output's place and the node's outgoing links. Both
 * are 'passthrough' nodes. The editor never sees the expansion.
 */
final class WorkflowNodeGraph
{
    /** Expanded ids start here, below StartOptionGraph::ID_OFFSET, so every "< ID_OFFSET" check sees a real node. */
    public const ID_BASE = 500_000_000;
    public const MAX_DEPTH = 8;

    public static function isExpanded(int|string $id): bool
    {
        $n = (int) $id;
        return $n >= self::ID_BASE && $n < StartOptionGraph::ID_OFFSET;
    }

    /**
     * $graph: {nodes, edges} rows as getGraph() reads them (after StartOptionGraph::expand).
     * $host: workflow A, ['id' => int, 'name' => string, 'user_id' => int].
     * $load(int $id): ['id', 'name', 'user_id', 'orchestration', 'graph' => {nodes, edges}] (B's unexpanded rows) or null.
     * Only Workflow nodes reached from Start are expanded; without one, $graph is returned as it is.
     */
    public static function expand(array $graph, array $host, callable $load): array
    {
        if (self::reachedWorkflowNodes($graph) === []) {
            return $graph;
        }
        $next = self::ID_BASE;
        $ctx = ['host' => $host, 'load' => $load, 'chain' => [['id' => (int) $host['id'], 'name' => (string) $host['name']]],
            'path' => [], 'host_id' => null];
        return self::splice($graph, $ctx, $next);
    }

    /** The Workflow nodes Start reaches, in id order. */
    private static function reachedWorkflowNodes(array $graph): array
    {
        $reached = WorkflowGraphAnalyzer::reachableGraph($graph)['nodes'] ?? [];
        $ws = array_values(array_filter($reached, fn($n) => ($n['node_type'] ?? '') === 'workflow'));
        usort($ws, fn($a, $b) => (int) $a['id'] <=> (int) $b['id']);
        return $ws;
    }

    /** Replaces every reached Workflow node of $graph by its workflow, depth first. */
    private static function splice(array $graph, array $ctx, int &$next): array
    {
        foreach (self::reachedWorkflowNodes($graph) as $w) {
            $graph = self::replace($graph, $w, $ctx, $next);
        }
        return $graph;
    }

    private static function replace(array $graph, array $w, array $ctx, int &$next): array
    {
        $cfg = is_array($w['config'] ?? null) ? $w['config'] : [];
        $wName = (string) ($cfg['name'] ?? 'Workflow');
        $b = self::loadChecked($w, $wName, $ctx);
        $bGraph = WorkflowGraphAnalyzer::reachableGraph($b['graph']);
        $start = self::onlyOfType($bGraph, 'start');
        $output = self::onlyOfType($bGraph, 'output');

        $hostId = $ctx['host_id'] ?? (int) $w['id'];
        $path = array_merge($ctx['path'], [$wName]);
        $hostWf = (int) $ctx['host']['id'];
        $entryId = $next++;

        // B's own Workflow nodes first (depth first): their nodes get ids before B's nodes do.
        $inner = self::splice($bGraph, array_merge($ctx, [
            'chain' => array_merge($ctx['chain'], [['id' => (int) $b['id'], 'name' => (string) $b['name']]]),
            'path' => $path, 'host_id' => $hostId]), $next);

        $map = [(string) $start['id'] => $entryId];
        $own = array_values(array_filter($inner['nodes'], fn($n) => !self::isExpanded($n['id'])));
        usort($own, fn($x, $y) => (int) $x['id'] <=> (int) $y['id']);
        $nodes = [];
        foreach ($own as $n) {
            if ((string) $n['id'] === (string) $start['id'] || (string) $n['id'] === (string) $output['id']) continue;
            $id = $next++;
            $map[(string) $n['id']] = $id;
            $n['id'] = $id;
            $n['workflow_id'] = $hostWf;
            $n['drawflow_node_id'] = null;
            $n['config'] = array_merge(is_array($n['config'] ?? null) ? $n['config'] : [], ['host_id' => $hostId, 'path' => $path,
                'workflow_name' => (string) $b['name'], 'prompt_from' => $entryId]);
            $nodes[] = $n;
        }
        $exitId = $next++;
        $map[(string) $output['id']] = $exitId;
        foreach ($inner['nodes'] as $n) {
            if (!self::isExpanded($n['id'])) continue;   // already renamed by the inner splice
            // An inner entry or exit has no prompt of its own: it falls back to what this workflow's entry received.
            if (!isset($n['config']['prompt_from'])) $n['config']['prompt_from'] = $entryId;
            $nodes[] = $n;
        }

        $pass = fn(int $id, string $role, array $extra) => ['id' => $id, 'workflow_id' => $hostWf, 'node_type' => 'passthrough',
            'agent_id' => null, 'config' => array_merge(['type' => 'passthrough', 'role' => $role, 'name' => $wName,
                'workflow_name' => (string) $b['name'], 'host_id' => $hostId, 'path' => $path], $extra),
            'pos_x' => (int) ($w['pos_x'] ?? 0), 'pos_y' => (int) ($w['pos_y'] ?? 0), 'drawflow_node_id' => null];
        $entry = $pass($entryId, 'entry', ['description' => (string) ($cfg['description'] ?? ''),
            'documents' => is_array($start['config']['documents'] ?? null) ? $start['config']['documents'] : []]);
        $exit = $pass($exitId, 'exit', ['entry_id' => $entryId]);

        $bEdges = $inner['edges'];
        usort($bEdges, fn($x, $y) => (int) $x['id'] <=> (int) $y['id']);
        $edges = [];
        foreach ($bEdges as $e) {
            $e['id'] = $next++;
            $e['workflow_id'] = $hostWf;
            $e['from_node_id'] = $map[(string) $e['from_node_id']] ?? $e['from_node_id'];
            $e['to_node_id'] = $map[(string) $e['to_node_id']] ?? $e['to_node_id'];
            $edges[] = $e;
        }

        $wid = (string) $w['id'];
        $outNodes = [];
        foreach ($graph['nodes'] as $n) {
            if ((string) $n['id'] === $wid) {
                array_push($outNodes, $entry, ...$nodes);
                $outNodes[] = $exit;
            } else {
                $outNodes[] = $n;
            }
        }
        $outEdges = [];
        foreach ($graph['edges'] as $e) {
            if ((string) $e['to_node_id'] === $wid) $e['to_node_id'] = $entryId;
            if ((string) $e['from_node_id'] === $wid) $e['from_node_id'] = $exitId;
            $outEdges[] = $e;
        }
        return ['nodes' => $outNodes, 'edges' => array_merge($outEdges, $edges)];
    }

    /** B's row, checked: it may be used as a step here. */
    private static function loadChecked(array $w, string $wName, array $ctx): array
    {
        $bId = (int) (($w['config'] ?? [])['workflow_id'] ?? 0);
        $say = "Workflow node \"{$wName}\": ";
        $b = $bId > 0 ? ($ctx['load'])($bId) : null;
        if ($b === null) {
            throw new WorkflowNodeError("{$say}the workflow it uses (id {$bId}) no longer exists.");
        }
        $bName = (string) $b['name'];
        $names = array_column($ctx['chain'], 'name');
        if (in_array((int) $b['id'], array_column($ctx['chain'], 'id'), true)) {
            $back = implode(' → ', array_merge($names, [$bName]));
            throw new WorkflowNodeError("{$say}workflow \"{$bName}\" leads back to a workflow already running ({$back}).");
        }
        if (count($ctx['chain']) > self::MAX_DEPTH) {
            $deep = implode(' → ', array_merge($names, [$bName]));
            throw new WorkflowNodeError("{$say}workflows are nested more than " . self::MAX_DEPTH . " deep ({$deep}).");
        }
        $host = $ctx['host'];
        if ((int) $b['user_id'] !== (int) $host['user_id']) {
            throw new WorkflowNodeError("{$say}workflow \"{$bName}\" belongs to another owner than \"{$host['name']}\".");
        }
        $reached = WorkflowGraphAnalyzer::reachableGraph($b['graph'])['nodes'] ?? [];
        $types = array_map(fn($n) => (string) ($n['node_type'] ?? ''), $reached);
        $start = null;
        foreach ($reached as $n) {
            if (($n['node_type'] ?? '') === 'start') { $start = $n; break; }
        }
        $kind = match (true) {
            ($b['orchestration'] ?? 'workflow') === 'swarm' => 'a swarm',
            (($start['config'] ?? [])['runtime_mode'] ?? 'batch') === 'realtime'
                || array_filter($types, fn($t) => str_starts_with($t, 'realtime-')) !== [] => 'a realtime (voice)',
            array_intersect($types, ['loader', 'splitter', 'vectorstore']) !== [] => 'an ingestion',
            default => null,
        };
        if ($kind !== null) {
            throw new WorkflowNodeError("{$say}workflow \"{$bName}\" is {$kind} workflow and cannot be used as a step.");
        }
        if ($start !== null && StartOptionGraph::optionId($start) !== null) {
            throw new WorkflowNodeError("{$say}workflow \"{$bName}\" starts on a Start option and cannot be used as a step.");
        }
        $outputs = count(array_keys($types, 'output', true));
        if ($start === null || $outputs !== 1) {
            throw new WorkflowNodeError("{$say}workflow \"{$bName}\" must have exactly one Output node (it has {$outputs}).");
        }
        return $b;
    }

    /** The node of $type in B's reached graph (the checks guarantee there is exactly one). */
    private static function onlyOfType(array $graph, string $type): array
    {
        foreach ($graph['nodes'] as $n) {
            if (($n['node_type'] ?? '') === $type) return $n;
        }
        throw new \RuntimeException("Workflow has no {$type} node.");
    }
}
