<?php
declare(strict_types=1);
namespace AgentTeam\Services;

use PDO;

/**
 * WorkflowGraphAnalyzer
 *
 * Shared DSL-analysis front half for workflow compilers (LangGraph, ADK, etc.).
 *
 * Provides:
 *  - static analyzeGraph(array $graph): array  — pure, DB-free; normalises nodes/edges,
 *    builds adjacency maps, topological layers, and locates the start node.
 *  - static typeOf(array $node): string        — canonical node type from any DSL variant.
 *  - analyze(int $workflowId, ?string $userId): array — DB-backed; loads graph, enriches
 *    with agents/tools/servers from the database.
 *
 * Input DSL is the {nodes, edges} shape produced by WorkflowGraphRepository::getGraph().
 * Byte-identical contract to LangGraphGenerator — no reinterpretation of node/edge fields.
 */
class WorkflowGraphAnalyzer
{
    public function __construct(
        private PDO $db,
        private WorkflowRepository $workflowRepo,
        private WorkflowGraphRepository $graphRepo,
        private AgentRepository $agentRepo
    ) {}

    // --------------------------------------------------------------------------
    // Public static: pure graph analysis (no DB, no side effects)
    // --------------------------------------------------------------------------

    /**
     * The part of a {nodes, edges} graph a run reaches: the start node(s) and
     * everything downstream of them. A node left unconnected on the canvas
     * (kept for later, or to compare a run with and without it) is not part of
     * the workflow, so it is dropped with its edges -- every compile target
     * reads the graph through here or analyze(). A graph with no start node is
     * returned unchanged. Other keys of $graph are kept.
     */
    public static function reachableGraph(array $graph): array
    {
        $nodes = $graph['nodes'] ?? [];
        $edges = $graph['edges'] ?? [];
        $children = [];
        $seen = [];
        foreach ($edges as $e) {
            $from = (string) ($e['from'] ?? $e['from_node_id'] ?? $e['source'] ?? '');
            $to   = (string) ($e['to']   ?? $e['to_node_id']   ?? $e['target'] ?? '');
            if ($from !== '' && $to !== '') $children[$from][] = $to;
        }
        $queue = [];
        foreach ($nodes as $n) {
            if (self::typeOf($n) === 'start') $queue[] = (string) ($n['id'] ?? '');
        }
        if ($queue === []) return $graph;
        while ($queue) {
            $id = array_shift($queue);
            if ($id === '' || isset($seen[$id])) continue;
            $seen[$id] = true;
            foreach ($children[$id] ?? [] as $c) $queue[] = $c;
        }
        $graph['nodes'] = array_values(array_filter($nodes, fn($n) => isset($seen[(string) ($n['id'] ?? '')])));
        $graph['edges'] = array_values(array_filter($edges, fn($e) =>
            isset($seen[(string) ($e['from'] ?? $e['from_node_id'] ?? $e['source'] ?? '')])));
        return $graph;
    }

    public const LOOP_NEEDS = 'a loop needs a code node with an exit out of it';
    public const DEFAULT_MAX_LOOP_RUNS = 200;

    /** Max loop runs of a node: config.max_loop_runs truncated when >= 1, else 200. */
    public static function maxLoopRuns(array $node): int
    {
        $v = $node['config']['max_loop_runs'] ?? null;
        $n = is_numeric($v) ? (int) $v : 0;
        return $n >= 1 ? $n : self::DEFAULT_MAX_LOOP_RUNS;
    }

    /**
     * Refuse a workflow with a loop, for a target that cannot run loops yet. $analyzed is analyzeGraph()'s
     * result (or analyze()'s, which carries it); the loop is named by its members in order from the head.
     */
    /**
     * Refuse a graph holding a workflow used as a step (WorkflowNodeGraph's entry node), for a target that cannot
     * compile Workflow nodes yet. $graph: the expanded {nodes, edges} getGraph() returns.
     */
    public static function refuseWorkflowNodes(array $graph, string $target, bool $compilesWorkflowNodes = false): void
    {
        // A twin's documentation steps (TwinStep: twin-pause) are done by a person: no program can run them.
        $pauses = [];
        foreach ($graph['nodes'] ?? [] as $n) {
            if (($n['node_type'] ?? '') === 'twin-pause') {
                $pauses[] = trim((string) (($n['config'] ?? [])['name'] ?? '')) ?: "node {$n['id']}";
            }
        }
        if ($pauses !== []) {
            throw new \RuntimeException('Not automated yet: ' . implode(', ', $pauses));
        }
        // A checked (optional, model-chosen) skill has no compiled form yet: refused, never silently dropped.
        $checked = [];
        foreach ($graph['nodes'] ?? [] as $n) {
            $cfg = is_array($n['config'] ?? null) ? $n['config'] : [];
            $dirs = array_map(fn($s) => $s['dir'], self::checkedSkillsFromConfig($cfg));
            if ($dirs !== []) {
                $name = trim((string) ($cfg['name'] ?? $cfg['agent_name'] ?? '')) ?: "node {$n['id']}";
                $checked[] = $name . ' (' . implode(', ', $dirs) . ')';
            }
        }
        if ($checked !== []) {
            throw new \RuntimeException('Optional (checked) skills are not compiled yet: ' . implode(', ', $checked)
                . '. Give them a step number to run them in order, or run the workflow in the editor.');
        }
        // A twin link tagged File or Trigger cuts what the next step receives; no emitter reads the tags yet.
        $names = [];
        foreach ($graph['nodes'] ?? [] as $n) {
            $cfg = $n['config'] ?? [];
            $names[(string) ($n['id'] ?? '')] = trim((string) ($cfg['name'] ?? $cfg['agent_name'] ?? '')) ?: "node {$n['id']}";
        }
        $tagged = [];
        foreach ($graph['edges'] ?? [] as $e) {
            $meta = $e['meta'] ?? null;
            $meta = is_string($meta) ? json_decode($meta, true) : $meta;
            $tag = is_array($meta) ? ($meta['tag'] ?? null) : null;
            if ($tag === 'file' || $tag === 'trigger') {
                $from = (string) ($e['from_node_id'] ?? $e['from'] ?? '');
                $to = (string) ($e['to_node_id'] ?? $e['to'] ?? '');
                $tagged[] = ($names[$from] ?? "node {$from}") . ' → ' . ($names[$to] ?? "node {$to}") . " ({$tag})";
            }
        }
        if ($tagged !== []) {
            throw new \RuntimeException('Link tags are not compiled yet: ' . implode(', ', $tagged));
        }
        foreach ($graph['nodes'] ?? [] as $n) {
            $cfg = $n['config'] ?? [];
            if (!$compilesWorkflowNodes && ($n['node_type'] ?? '') === 'passthrough' && ($cfg['role'] ?? '') === 'entry') {
                throw new \RuntimeException('This workflow uses workflow "' . ($cfg['workflow_name'] ?? '') . '" (node "'
                    . ($cfg['name'] ?? '') . '"). ' . $target . ' programs cannot run Workflow nodes yet: run it in the editor or on the server.');
            }
        }
    }

    public static function refuseLoops(array $analyzed, string $target): void
    {
        $loop = ($analyzed['loops'] ?? [])[0] ?? null;
        if ($loop === null) {
            return;
        }
        $byId = $analyzed['byId'] ?? [];
        $names = array_map(fn($m) => '"' . self::loopNameOf($byId, (string) $m) . '"', $loop['members']);
        throw new \RuntimeException('This workflow has a loop (' . implode(' → ', $names) . ' → back to ' . $names[0] . '). '
            . $target . ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.');
    }

    /**
     * The plan a compiled program's Flow (CompiledRuntimeEmit::flowBlock) runs on, baked as JSON: only the nodes a
     * Start reaches (the editor runs nothing else), in analyzeGraph()'s order.
     *   {start: [ids], nodes: {id: {kind, name, parents, children, exit_targets: {exit: [ids]}|null,
     *    dispatch: [menu ids]|null, max_loop_runs}}, loops: [{head, from, members, exit_out}], closing: ["from>to"]}
     * exit_targets (code nodes; playbook and Start nodes with exits) are read from $rawEdges, whose from_port says the exit.
     * exit_out is the head's first exit (in port order) with a link leaving the loop (WorkflowLoops.exitOut).
     * nodes and exit_targets are objects, so json_encode keeps them objects whatever the ids.
     *
     * @param array $analyzed analyzeGraph()'s result (or analyze()'s)
     * @param array $rawEdges the graph's edges with from_port
     */
    public static function flowPlan(array $analyzed, array $rawEdges): array
    {
        $byId = $analyzed['byId'];
        $order = array_map('strval', $analyzed['order']);
        $start = array_values(array_filter($order, fn($id) => self::typeOf($byId[$id]) === 'start'));
        $reached = [];
        $todo = $start;
        while ($todo) {
            $id = (string) array_pop($todo);
            if (isset($reached[$id])) continue;
            $reached[$id] = true;
            foreach ($analyzed['children'][$id] ?? [] as $c) $todo[] = (string) $c;
        }
        $only = fn(array $ids) => array_values(array_filter(array_map('strval', $ids), fn($i) => isset($reached[$i])));
        $menus = self::dispatchMenus($analyzed)['menus'];
        $nodes = [];
        foreach ($order as $id) {
            if (!isset($reached[$id])) continue;
            $n = $byId[$id];
            $kind = self::typeOf($n);
            $cfg = is_array($n['config'] ?? null) ? $n['config'] : [];
            $exits = is_array($cfg['exits'] ?? null) && $cfg['exits'] !== [] ? array_values(array_map('strval', $cfg['exits'])) : null;
            if ($kind === 'code') $exits ??= ['next'];
            elseif ($kind !== 'playbook' && $kind !== 'start') $exits = null;   // a Start on a Start option routes by its exits
            $nodes[$id] = [
                'kind' => $kind,
                'name' => self::loopNameOf($byId, $id),
                'parents' => $only($analyzed['parents'][$id] ?? []),
                'children' => $only($analyzed['children'][$id] ?? []),
                'exit_targets' => $exits === null ? null
                    : (object) CodeNodeEmit::exitTargets($id, $exits, $rawEdges, array_map('strval', array_keys($reached))),
                'dispatch' => isset($menus[$id]) ? array_map(fn($t) => (string) $t['id'], $menus[$id]) : null,
                'max_loop_runs' => self::maxLoopRuns($n),
            ];
        }
        $loops = [];
        foreach ($analyzed['loops'] ?? [] as $l) {
            $head = (string) $l['to'];
            if (!isset($nodes[$head])) continue;
            $members = array_map('strval', $l['members']);
            $exitOut = '';
            foreach ((array) ($nodes[$head]['exit_targets'] ?? []) as $exit => $targets) {
                if (array_diff($targets, $members) !== []) { $exitOut = (string) $exit; break; }
            }
            $loops[] = ['head' => $head, 'from' => (string) $l['from'], 'members' => $members, 'exit_out' => $exitOut];
        }
        $closing = array_values(array_filter(array_map('strval', array_keys($analyzed['closing'] ?? [])),
            fn($k) => isset($reached[explode('>', $k, 2)[0]])));
        return ['start' => $start, 'nodes' => (object) $nodes, 'loops' => $loops, 'closing' => $closing];
    }

    /** Display name of a node in messages (nameOf in workflow-loops.js). */
    private static function loopNameOf(array $byId, string $id): string
    {
        $c = is_array($byId[$id]['config'] ?? null) ? $byId[$id]['config'] : [];
        foreach ([$c['agent_name'] ?? null, $c['name'] ?? null] as $v) {
            if ($v !== null && (string) $v !== '') return (string) $v;
        }
        return "node $id";
    }

    /**
     * The loops of a {nodes, edges} graph, walking from every Start (WorkflowLoops.loops): a link to a node
     * still open closes a loop. Returns [{from, to, output, members, error}]; the closing link is moved to the
     * member's link back into the loop's code node, and error is LOOP_NEEDS when no member code node has a
     * link leaving the loop. Reads the raw edges, one link per edge.
     *
     * @return list<array{from:string,to:string,output:string,members:list<string>,error:?string}>
     */
    public static function loops(array $graph): array
    {
        $byId = [];
        foreach ($graph['nodes'] ?? [] as $n) {
            $id = (string) ($n['id'] ?? '');
            if ($id !== '') $byId[$id] = $n;
        }
        $links = [];
        foreach ($byId as $id => $_) $links[(string) $id] = [];
        foreach ($graph['edges'] ?? [] as $e) {
            $from = (string) ($e['from'] ?? $e['from_node_id'] ?? $e['source'] ?? '');
            $to   = (string) ($e['to']   ?? $e['to_node_id']   ?? $e['target'] ?? '');
            if ($from === '' || $to === '' || !isset($byId[$from]) || !isset($byId[$to])) continue;
            $links[$from][] = ['to' => $to, 'output' => (string) ($e['from_port'] ?? 'output_1')];
        }
        $reach = function (string $from) use ($links): array {
            $seen = [$from => true];
            $todo = [$from];
            while ($todo) {
                foreach ($links[array_pop($todo)] as $l) {
                    if (!isset($seen[$l['to']])) { $seen[$l['to']] = true; $todo[] = $l['to']; }
                }
            }
            return $seen;
        };

        $state = [];
        $closing = [];
        $visit = function (string $id) use (&$visit, &$state, &$closing, $links): void {
            $state[$id] = 'open';
            foreach ($links[$id] as $l) {
                $st = $state[$l['to']] ?? null;
                if ($st === 'open') $closing[] = ['from' => $id] + $l;
                elseif ($st === null) $visit($l['to']);
            }
            $state[$id] = 'done';
        };
        foreach ($byId as $id => $n) {
            $id = (string) $id;
            if (self::typeOf($n) === 'start' && !isset($state[$id])) $visit($id);
        }

        $out = [];
        foreach ($closing as $c) {
            $fromHead = $reach($c['to']);
            $members = [];
            foreach (array_keys($fromHead) as $id) {
                if (isset($reach((string) $id)[$c['from']])) $members[] = (string) $id;
            }
            $inLoop = array_flip($members);
            $gate = null;
            foreach ($members as $m) {
                if (self::typeOf($byId[$m]) !== 'code') continue;
                foreach ($links[$m] as $l) {
                    if (!isset($inLoop[$l['to']])) { $gate = $m; break 2; }
                }
            }
            if ($gate === null) {
                $out[] = ['from' => $c['from'], 'to' => $c['to'], 'output' => $c['output'], 'members' => $members, 'error' => self::LOOP_NEEDS];
                continue;
            }
            $entry = ['from' => $c['from'], 'to' => $c['to'], 'output' => $c['output'], 'members' => $members, 'error' => null];
            foreach ($members as $m) {
                foreach ($links[$m] as $l) {
                    if ($l['to'] === $gate) {
                        $entry = ['from' => $m, 'to' => $gate, 'output' => $l['output'], 'members' => $members, 'error' => null];
                        break 2;
                    }
                }
            }
            $out[] = $entry;
        }
        return $out;
    }

    /**
     * Pure, DB-free analysis of a {nodes, edges} graph.
     *
     * Accepts all edge-field aliases used across the DSL:
     *   from / from_node_id / source   →  from
     *   to   / to_node_id   / target   →  to
     *
     * Returns:
     *   byId        array<string,array>   node keyed by string id
     *   order       string[]              topological node-id order (Kahn)
     *   edges       array<int,array{from:string,to:string}>  normalised
     *   children    array<string,string[]> node id → child ids
     *   parents     array<string,string[]> node id → parent ids
     *   layers      string[][]            topological layers (layer 0 = roots)
     *   startNodeId string                id of the first 'start' node found
     */
    public static function analyzeGraph(array $graph): array
    {
        $nodes = $graph['nodes'] ?? [];
        $edges = $graph['edges'] ?? [];

        // Index nodes by string id.
        $byId = [];
        foreach ($nodes as $n) {
            $id = (string) ($n['id'] ?? '');
            if ($id === '') {
                continue;
            }
            $byId[$id] = $n;
        }

        // Normalise edges; build adjacency maps.
        $norm     = [];
        $children = [];
        $parents  = [];
        foreach ($byId as $id => $_) {
            $children[$id] = [];
            $parents[$id]  = [];
        }
        foreach ($edges as $e) {
            $from = (string) ($e['from'] ?? $e['from_node_id'] ?? $e['source'] ?? '');
            $to   = (string) ($e['to']   ?? $e['to_node_id']   ?? $e['target'] ?? '');
            // Two exits of one node linked to the same node are one connection here (which exit leads
            // where is read from the raw edges: CodeNodeEmit::exitTargets).
            if ($from === '' || $to === '' || !isset($byId[$from]) || !isset($byId[$to]) || in_array($to, $children[$from], true)) {
                continue;
            }
            $norm[]           = ['from' => $from, 'to' => $to];
            $children[$from][] = $to;
            $parents[$to][]   = $from;
        }

        // Loops: their closing links are left out of the topological sort below.
        $allLoops = self::loops($graph);
        $loops = [];
        $closing = [];
        $loopHeads = [];
        foreach ($allLoops as $l) {
            if ($l['error'] !== null) {
                throw new \RuntimeException(self::LOOP_NEEDS . ': '
                    . implode(', ', array_map(fn($m) => self::loopNameOf($byId, (string) $m), $l['members'])));
            }
            $loops[] = $l;
            $closing[$l['from'] . '>' . $l['to']] = true;
            $loopHeads[$l['to']] = $l;
        }

        // Topological layers via Kahn (longest-path level assignment).
        // Each node is assigned the maximum depth over all paths from any root.
        $indeg = [];
        foreach ($byId as $id => $_) {
            $indeg[$id] = count($parents[$id]);
        }
        $level = [];
        $queue = [];
        foreach ($closing as $key => $_) {
            [$cf, $ct] = explode('>', (string) $key, 2);
            if (in_array($ct, $children[$cf] ?? [], true)) $indeg[$ct]--;
        }
        foreach ($indeg as $id => $d) {
            $id = (string) $id;
            if ($d === 0) {
                $queue[]    = $id;
                $level[$id] = 0;
            }
        }
        $order = [];
        $work  = $indeg;
        while ($queue) {
            $id      = (string) array_shift($queue);
            $order[] = $id;
            foreach ($children[$id] as $c) {
                if (isset($closing["$id>$c"])) continue;
                $level[$c] = max($level[$c] ?? 0, ($level[$id] ?? 0) + 1);
                if (--$work[$c] === 0) {
                    $queue[] = $c;
                }
            }
        }
        if (count($order) !== count($byId)) {
            throw new \RuntimeException('Workflow graph has a cycle that is not a loop (no code node exits it): '
                . implode(', ', array_map(fn($i) => self::loopNameOf($byId, (string) $i), array_values(array_diff(array_map('strval', array_keys($byId)), $order)))));
        }

        $layers = [];
        foreach ($level as $id => $lv) {
            // Cast to string: PHP auto-coerces numeric string keys to ints when
            // they appear as array keys, so $id here may be int — force string.
            $layers[$lv][] = (string) $id;
        }
        ksort($layers);
        $layers = array_values($layers);

        // Locate start node.
        // Cast to string: PHP auto-coerces numeric string array keys to int,
        // so $id from foreach ($byId as $id => _) may be int without the cast.
        $startNodeId = '';
        foreach ($byId as $id => $n) {
            if (self::typeOf($n) === 'start') {
                $startNodeId = (string) $id;
                break;
            }
        }

        return [
            'byId'        => $byId,
            'order'       => $order,
            'edges'       => $norm,
            'children'    => $children,
            'parents'     => $parents,
            'layers'      => $layers,
            'startNodeId' => $startNodeId,
            'loops'       => $loops,
            'closing'     => $closing,
            'loopHeads'   => $loopHeads,
        ];
    }

    /**
     * Canonical node type — accepts the DSL fields used across all code paths:
     *   node['node_type'], node['type'], node['config']['type']
     *
     * Field precedence mirrors LangGraphGenerator::nodeType(): node_type first.
     */
    public static function typeOf(array $n): string
    {
        // The DB column can be '' for editor-saved agent-template nodes: an
        // empty value falls through to config.type (else those nodes vanished
        // from every compile target that reads the type from here).
        foreach ([$n['node_type'] ?? null, $n['type'] ?? null, $n['config']['type'] ?? null] as $t) {
            if ($t !== null && (string) $t !== '') {
                return (string) $t;
            }
        }
        return 'agent';
    }

    /**
     * Uniform node descriptors for the generated-script documentation, the
     * same for every compile target and every workflow shape. One entry per
     * node in topological order:
     *   id, type, name, provider, model, temperature, max_tokens, thinking,
     *   tools (names), skills (labels), dispatch (menu names, dispatcher
     *   agents only), playbook (title/writes/bound/unbound, playbook nodes
     *   only), supported (does this target run the node?), parents/children
     *   ("name (id)" labels), prompt (start node only).
     *
     * @param array $byId     nodes by id           @param string[] $order   topological order
     * @param array $edges    normalised {from,to}  @param array $agents  analyze()-shaped agent map
     * @param array $extra    per-node overrides: ['dispatch' => [...], 'playbook' => [...]]
     * @param string[] $runnable node types this target executes
     */
    /**
     * docNodes() over an analyze()-shaped array. Hand-built fixtures (tests)
     * may carry only 'agents': the graph is then reconstructed from them.
     */
    /**
     * Dispatcher menus over an analyze()-shaped array.
     *
     * A dispatcher agent's outgoing edges are a MENU, not a parallel fan-out:
     * exactly ONE child runs, the one the dispatcher names (the compiled twin
     * of DispatchRouting in the PHP runner, and of the voice stack's
     * handoff_to). Every compile target needs the same three answers -- which
     * nodes are dispatchers, what is on each menu and in what order, and which
     * child is reachable only through a menu -- so they are resolved here
     * rather than three times over, each subtly differently.
     *
     * Menu order is EDGE order, matching what the canvas draws. Only
     * agent/agent-template/code children and Workflow entries are menu entries, as in
     * DispatchRouting::targets; a playbook is not a choice. A dispatcher's child that is not on the
     * menu never runs.
     *
     * @return array{menus: array<string, list<array{id: string, name: string}>>, routedBy: array<string, string>}
     *         menus:    dispatcher node id => its menu, in edge order
     *         routedBy: child node id => the dispatcher node id that owns it
     */
    public static function dispatchMenus(array $analyzed): array
    {
        $byId  = (array) ($analyzed['byId'] ?? []);
        $order = (array) ($analyzed['order'] ?? array_keys($byId));
        $menus = [];
        $routedBy = [];
        foreach ($order as $nid) {
            $nid = (string) $nid;
            $node = $byId[$nid] ?? null;
            if (!is_array($node) || !in_array(self::typeOf($node), ['agent', 'agent-template'], true)) {
                continue;
            }
            $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
            if ((string) ($cfg['agent_type'] ?? '') !== 'dispatcher') {
                continue;
            }
            $targets = [];
            foreach ((array) ($analyzed['edges'] ?? []) as $e) {
                $from = (string) ($e['from'] ?? $e['from_node_id'] ?? '');
                $to   = (string) ($e['to'] ?? $e['to_node_id'] ?? '');
                if ($from !== $nid || $to === '') {
                    continue;
                }
                $child = $byId[$to] ?? null;
                // A Workflow node is a branch too: its entry (WorkflowNodeGraph), as DispatchRouting has it.
                $isEntry = is_array($child) && self::typeOf($child) === 'passthrough' && ($child['config']['role'] ?? '') === 'entry';
                if (!is_array($child) || (!$isEntry && !in_array(self::typeOf($child), ['agent', 'agent-template', 'code'], true))) {
                    continue;
                }
                $targets[] = ['id' => $to, 'name' => self::displayNameOf($child, $analyzed, $to)];
                $routedBy[$to] = $nid;
            }
            if ($targets !== []) {
                $menus[$nid] = $targets;
            }
        }
        return ['menus' => $menus, 'routedBy' => $routedBy];
    }

    /** Display name for a node: the agents map first (it carries the resolved name), then config. */
    private static function displayNameOf(array $node, array $analyzed, string $id): string
    {
        $fromAgents = (string) (($analyzed['agents'][$id]['name'] ?? '') ?: '');
        if ($fromAgents !== '') {
            return $fromAgents;
        }
        $cfg = is_array($node['config'] ?? null) ? $node['config'] : [];
        foreach (['agent_name', 'name', 'label'] as $k) {
            if ((string) ($cfg[$k] ?? '') !== '') {
                return (string) $cfg[$k];
            }
        }
        return (string) ($node['name'] ?? $id);
    }

    public static function docNodesFromAnalyzed(array $analyzed, array $extra = [],
                                                array $runnable = ['start', 'agent', 'agent-template', 'output']): array
    {
        $agents = (array) ($analyzed['agents'] ?? []);
        $byId = (array) ($analyzed['byId'] ?? []);
        if ($byId === []) {
            foreach ($agents as $id => $ag) {
                $byId[(string) $id] = ['id' => (string) $id, 'config' => ['type' => 'agent', 'agent_name' => $ag['name'] ?? "agent_{$id}"]];
            }
        }
        $order = (array) ($analyzed['order'] ?? array_keys($byId));
        return self::docNodes($byId, $order, (array) ($analyzed['edges'] ?? []), $agents, $extra, $runnable);
    }

    public static function docNodes(array $byId, array $order, array $edges, array $agents,
                                    array $extra = [], array $runnable = ['start', 'agent', 'agent-template', 'output']): array
    {
        $children = []; $parents = [];
        foreach ($edges as $e) {
            $f = (string) ($e['from'] ?? $e['from_node_id'] ?? ''); $t = (string) ($e['to'] ?? $e['to_node_id'] ?? '');
            if ($f === '' || $t === '') continue;
            $children[$f][] = $t; $parents[$t][] = $f;
        }
        $nameOf = function (string $id) use ($byId, $agents): string {
            $n = $byId[$id] ?? [];
            $c = is_array($n['config'] ?? null) ? $n['config'] : [];
            $t = self::typeOf($n);
            if ($t === 'start') return 'Start';
            if ($t === 'output') return 'Output';
            $name = (string) ($agents[$id]['name'] ?? $c['agent_name'] ?? $c['name'] ?? $n['name'] ?? '');
            return $name !== '' ? $name : "node_{$id}";
        };
        $label = fn(string $id) => $nameOf($id) . " ({$id})";
        $out = [];
        foreach ($order as $id) {
            $id = (string) $id;
            $n = $byId[$id] ?? [];
            $c = is_array($n['config'] ?? null) ? $n['config'] : [];
            $t = self::typeOf($n);
            $ag = $agents[$id] ?? null;
            $d = [
                'id' => $id, 'type' => $t, 'name' => $nameOf($id),
                'provider' => (string) ($ag['provider'] ?? $c['agent_provider'] ?? $c['provider'] ?? $c['llm_provider'] ?? ''),
                'model' => (string) ($ag['model'] ?? $c['model'] ?? ''),
                'temperature' => $ag['temperature'] ?? ($c['settings']['temperature'] ?? null),
                'max_tokens' => $ag['max_tokens'] ?? ($c['settings']['max_tokens'] ?? null),
                'thinking' => $ag['thinking'] ?? ($c['settings']['thinking'] ?? null),
                'tools' => array_values(array_map(fn($x) => (string) (is_array($x) ? ($x['name'] ?? '') : $x), $ag['tools'] ?? [])),
                'skills' => array_map(fn($s) => $s['dir'] ?? (isset($s['inline']) ? 'inline skill' : 'skill'), $ag['skills'] ?? self::compilerSkills($c)),
                'dispatch' => [], 'playbook' => null,
                'supported' => in_array($t, $runnable, true),
                'parents' => array_map($label, $parents[$id] ?? []),
                'children' => array_map($label, $children[$id] ?? []),
                'prompt' => $t === 'start' ? (string) ($c['prompt'] ?? '') : '',
            ];
            if ($t === 'start' || $t === 'output') {
                $d['provider'] = ''; $d['model'] = ''; $d['temperature'] = null; $d['max_tokens'] = null; $d['thinking'] = null;
            }
            $x = $extra[$id] ?? [];
            if (isset($x['dispatch'])) {
                $d['dispatch'] = array_values($x['dispatch']);
            } elseif (in_array($t, ['agent', 'agent-template'], true) && (string) ($c['agent_type'] ?? '') === 'dispatcher') {
                $d['dispatch'] = array_map($nameOf, array_values(array_filter($children[$id] ?? [],
                    fn($ch) => in_array(self::typeOf($byId[$ch] ?? []), ['agent', 'agent-template', 'code'], true)
                        || (self::typeOf($byId[$ch] ?? []) === 'passthrough' && ($byId[$ch]['config']['role'] ?? '') === 'entry'))));
            }
            if ($t === 'playbook') {
                $text = is_string($c['playbook'] ?? null) ? $c['playbook'] : '';
                $title = preg_match('/^\s*(?:#+\s*|\*\*)?Title:\s*(.+?)\s*(?:\*\*)?$/mi', $text, $m) ? trim($m[1]) : '';
                $d['playbook'] = ($x['playbook'] ?? []) + ['title' => $title, 'writes' => !empty($c['writes_enabled']), 'bound' => null, 'unbound' => null];
            }
            $out[] = $d;
        }
        return $out;
    }

    /**
     * A node's skills as entries, numbered ones (ascending) then checked ones: the
     * `skills` list when the config has one, else the old single `bound_skill` as
     * step 1. Same rules as SkillPick.normalize (skill-pick.js): an entry without a
     * string dir_name is dropped, the first of a repeated dir_name wins, `order` is a
     * positive integer or null (checked).
     *
     * @return list<array>
     */
    public static function skillEntries(array $config): array
    {
        $out = [];
        if (is_array($config['skills'] ?? null)) {
            $seen = [];
            foreach ($config['skills'] as $s) {
                if (!is_array($s) || !is_string($s['dir_name'] ?? null) || $s['dir_name'] === '' || isset($seen[$s['dir_name']])) {
                    continue;
                }
                $seen[$s['dir_name']] = true;
                $s['order'] = self::skillOrder($s['order'] ?? null);
                $out[] = $s;
            }
        } else {
            $bs = $config['bound_skill'] ?? null;
            if (is_array($bs) && is_string($bs['dir_name'] ?? null) && $bs['dir_name'] !== '') {
                $bs['order'] = 1;
                $out[] = $bs;
            }
        }
        $numbered = array_values(array_filter($out, fn($e) => $e['order'] !== null));
        usort($numbered, fn($x, $y) => $x['order'] <=> $y['order']);
        return array_merge($numbered, array_values(array_filter($out, fn($e) => $e['order'] === null)));
    }

    /** JS Math.floor(Number(v)) kept when positive and finite, else null. */
    private static function skillOrder(mixed $v): ?int
    {
        if (is_bool($v)) {
            $v = (int) $v;
        }
        if (!is_int($v) && !is_float($v) && !(is_string($v) && is_numeric($v))) {
            return null;
        }
        $n = floor((float) $v);
        return is_finite($n) && $n > 0 && $n < PHP_INT_MAX ? (int) $n : null;
    }

    /**
     * The numbered skill steps of an agent node, in run order: [['dir' => , 'order' => ], ...],
     * or the legacy inline skill_content string as [['inline' => ]] when the node has no
     * structured skills at all. Returns [] when it has neither.
     */
    public static function skillsFromConfig(array $config): array
    {
        $out = [];
        foreach (self::skillEntries($config) as $e) {
            if ($e['order'] !== null) {
                $out[] = ['dir' => trim($e['dir_name']), 'order' => $e['order']];
            }
        }
        if ($out === [] && self::skillEntries($config) === [] && trim((string) ($config['skill_content'] ?? '')) !== '') {
            $out[] = ['inline' => (string) $config['skill_content']];
        }
        return $out;
    }

    /** The checked (optional, model-chosen) skills of an agent node: [['dir' => ], ...]. */
    public static function checkedSkillsFromConfig(array $config): array
    {
        $out = [];
        foreach (self::skillEntries($config) as $e) {
            if ($e['order'] === null) {
                $out[] = ['dir' => trim($e['dir_name'])];
            }
        }
        return $out;
    }

    /** skillsFromConfig() without `order`: the shape the compile generators emit (unchanged by this feature). */
    public static function compilerSkills(array $config): array
    {
        return array_map(function ($s) {
            unset($s['order']);
            return $s;
        }, self::skillsFromConfig($config));
    }

    // --------------------------------------------------------------------------
    // Public instance: DB-backed full analysis
    // --------------------------------------------------------------------------

    /**
     * Load a workflow from the DB, run analyzeGraph(), and enrich the result
     * with agent details, the MCP tool/server catalog filtered to only tools
     * that agents in this workflow actually use, and start-node metadata.
     *
     * @return array{
     *   workflow: array{id:int,name:string},
     *   byId: array<string,array>,
     *   order: string[],
     *   agents: array<string,array>,
     *   edges: array<int,array{from:string,to:string}>,
     *   children: array<string,string[]>,
     *   parents: array<string,string[]>,
     *   layers: string[][],
     *   startNodeId: string,
     *   usedCatalog: array<string,array>,
     *   usedServers: array<string,array>,
     *   startPrompt: string,
     *   startDocuments: array,
     * }
     */
    public function analyze(int $workflowId, ?string $userId = null): array
    {
        $wf = $this->workflowRepo->findById($workflowId);
        if (!$wf) {
            throw new \RuntimeException('Workflow not found');
        }
        // Only what Start reaches is the workflow: unconnected canvas nodes stay out.
        $graph = self::reachableGraph($this->graphRepo->getGraph($workflowId));
        $base  = self::analyzeGraph($graph);

        // Build the agents map — only agent/agent-template nodes.
        $agents = [];
        foreach ($base['order'] as $id) {
            $n = $base['byId'][$id];
            if (!in_array(self::typeOf($n), ['agent', 'agent-template'], true)) {
                continue;
            }
            $c     = $n['config'] ?? [];
            // Read agent_id from node root or config, matching LangGraphGenerator line 350.
            $agentId = $n['agent_id'] ?? ($c['agent_id'] ?? null);
            $tools   = $c['selectedTools'] ?? $c['tools'] ?? [];
            if (!is_array($tools)) {
                $tools = [];
            }
            // agent_id fallback: when inline tool list is empty, pull tools from
            // the agent DB record — mirrors LangGraphGenerator lines 380–416.
            if ($agentId !== null && $agentId !== '') {
                try {
                    $agent = $this->agentRepo->findById((int) $agentId);
                    if ($agent !== null) {
                        $agentArr   = $agent->toArray();
                        $agentTools = $agentArr['tools'] ?? null;
                        if (empty($tools) && is_array($agentTools)) {
                            foreach ($agentTools as $tool) {
                                $tname = null;
                                if (is_string($tool)) {
                                    $tname = $tool;
                                } elseif (is_array($tool)) {
                                    $tname = $tool['name'] ?? $tool['tool_name'] ?? null;
                                }
                                if ($tname) {
                                    if (strpos($tname, 'mcp_') === 0) {
                                        $tname = substr($tname, 4);
                                    }
                                    $tools[] = $tname;
                                }
                            }
                        }
                    }
                } catch (\Throwable $_) {
                    // Swallow: matches Python's broad except in LangGraphGenerator.
                }
            }
            // The node's output schema (inline, else the saved one it names); a provider that cannot force it is refused.
            $outputSchema = \Quantis\AIPortfolioAssistant\Services\OutputSchema::ofNode($c, $this->db,
                is_numeric($userId) ? (int) $userId : null, (string) ($c['agent_name'] ?? "agent_$id"));
            \Quantis\AIPortfolioAssistant\Services\OutputSchema::refuseUnsupported($outputSchema,
                (string) ($c['agent_provider'] ?? $c['provider'] ?? $c['llm_provider'] ?? 'claude'),
                (string) ($c['agent_name'] ?? "agent_$id"));
            $agents[$id] = [
                'name'             => (string) ($c['agent_name'] ?? "agent_$id"),
                'systemPrompt'     => (string) ($c['systemPrompt'] ?? $c['instructions'] ?? ''),
                'provider'         => (string) ($c['agent_provider'] ?? $c['provider'] ?? $c['llm_provider'] ?? 'claude'),
                'model'            => (string) ($c['model'] ?? ''),
                'temperature'      => $c['settings']['temperature'] ?? null,
                'max_tokens'       => $c['settings']['max_tokens'] ?? null,
                // Per-agent Thinking switch ('on'|'off'|null=provider default) —
                // the node form attribute added 2026-07-17; compile targets
                // honor it the same way AgentRunner/providers do in-platform.
                'thinking'         => (in_array($c['settings']['thinking'] ?? null, ['on', 'off'], true)
                                        ? $c['settings']['thinking'] : null),
                'tools'            => array_values(array_map('strval', is_array($tools) ? $tools : [])),
                'skill_content'    => (string) ($c['skill_content'] ?? ''),
                'skills'           => self::compilerSkills($c),
                'output_schema_id' => $c['output_schema_id'] ?? null,
                // { name, description, strict, schema } or null: the node's final answer must be this JSON.
                'output_schema'    => $outputSchema,
                'documents'        => $c['documents'] ?? [],
            ];
        }

        // Resolve empty models to the provider's default (system_llm_settings.model) —
        // the same source LangGraphGenerator uses and the "Default: <name>" the editor
        // shows. A provider-only node (blank model) then compiles to a real model
        // instead of an empty one (which produced e.g. LiteLlm(model="kimi/") at runtime).
        $providerDefaults = [];
        try {
            foreach ($this->db->query("SELECT provider_key, model FROM system_llm_settings WHERE enabled = 1") as $rowP) {
                $providerDefaults[strtolower((string) ($rowP['provider_key'] ?? ''))] = (string) ($rowP['model'] ?? '');
            }
        } catch (\Throwable $_) {
            // Table missing/unreadable: leave models blank; _make_model raises loudly at runtime.
        }
        foreach ($agents as $aid => $ag) {
            if ((string) ($ag['model'] ?? '') === '') {
                $agents[$aid]['model'] = $providerDefaults[strtolower((string) $ag['provider'])] ?? '';
            }
        }

        // Reuse the exact same tool/server catalog logic LangGraphGenerator uses.
        [$usedCatalog, $usedServers] = $this->buildToolCatalog($agents, $userId);

        $startNode = $base['byId'][$base['startNodeId']] ?? [];
        return array_merge($base, [
            'workflow'       => ['id' => $workflowId, 'name' => ($wf->getName() ?: "workflow_$workflowId")],
            'agents'         => $agents,
            'usedCatalog'    => $usedCatalog,
            'usedServers'    => $usedServers,
            'startPrompt'    => (string) ($startNode['config']['prompt'] ?? ''),
            'startDocuments' => $startNode['config']['documents'] ?? [],
            // Output-node storage setting: whether to persist the final result and where.
            // The compiled script honours these so its result lands in the same place the
            // browser interpreter uses (the Output node's advertised storage location).
            'outputStorageEnabled' => $wf->isOutputStorageEnabled(),
            'outputFolder'         => $wf->getOutputFolder(),
        ]);
    }

    // --------------------------------------------------------------------------
    // Private: tool/server catalog assembly (lifted verbatim from
    // LangGraphGenerator::loadMcpToolsWithServers + the catalog-filter block in
    // LangGraphGenerator::generate, lines ~220-244 and ~305-548).
    // --------------------------------------------------------------------------

    /**
     * Fetch MCP tools with server info (url, name, headers), matching
     * the Python loader.list_mcp_tools_with_servers() shape.
     *
     * @return array<int, array<string,mixed>>
     */
    /**
     * Playbook binding ids ("<server slug>.<tool>") over the MCP registry,
     * keyed the way LoaderMcpExecutor::availableTools() keys them -- which is
     * what a playbook's #Action bindings are resolved against.
     *
     * Lifted out of LangGraphGenerator so every compile target resolves a
     * playbook's actions from the same catalog. A target that builds this map
     * differently would bind the same playbook to different tools, which is the
     * one thing a "the same workflow on four runtimes" promise cannot allow.
     */
    /** slug => ['url', 'name'] for every MCP server the user can call (CodeNodeEmit::slug of the name). */
    public function serverIndex(?string $userId = null): array
    {
        $out = [];
        foreach (self::registeredServers($this->db, $userId) as $s) {
            $out[CodeNodeEmit::slug($s['name'])] = ['url' => $s['url'], 'name' => $s['name']];
        }
        return $out;
    }

    /**
     * The enabled MCP servers the user may call (global ones, then their own, which win on a shared name), from
     * mcp_servers itself: a server with no cached tools yet (it was down when its tools were last listed) is
     * still registered, and a code node only needs its address.
     * @return list<array{name:string,url:string}>
     */
    public static function registeredServers(PDO $db, ?string $userId): array
    {
        $own = $userId !== null && $userId !== '';
        $stmt = $db->prepare('SELECT name, url, user_id FROM mcp_servers WHERE enabled = 1 AND (user_id IS NULL'
            . ($own ? ' OR user_id = :uid' : '') . ')');
        $stmt->execute($own ? ['uid' => $userId] : []);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);
        usort($rows, fn($a, $b) => ($b['user_id'] === null) <=> ($a['user_id'] === null));
        $out = [];
        foreach ($rows as $r) {
            $name = (string) ($r['name'] ?? '');
            $url = (string) ($r['url'] ?? '');
            if ($name !== '' && $url !== '') {
                $out[] = ['name' => $name, 'url' => $url];
            }
        }
        return $out;
    }

    public function availableToolsById(?string $userId = null): array
    {
        $out = [];
        foreach ($this->loadMcpToolsWithServers($userId) as $t) {
            $surl  = (string) ($t['server_url'] ?? '');
            $tname = (string) ($t['tool_name'] ?? $t['name'] ?? '');
            if ($surl === '' || $tname === '') {
                continue;
            }
            // EXACTLY LangGraphGenerator::serverSlug() -- no trimming. A slug that
            // differs by one underscore is a binding that resolves on one target
            // and not on another.
            $slug = strtolower((string) preg_replace('/[^a-z0-9]+/i', '_', (string) ($t['server_name'] ?? '')));
            $schema = $t['input_schema'] ?? null;
            $out[$slug . '.' . $tname] = [
                'server_url'   => $surl,
                'tool'         => $tname,
                'description'  => (string) ($t['tool_description'] ?? $t['description'] ?? ''),
                'input_schema' => $schema === null ? new \stdClass() : $schema,
            ];
        }
        return $out;
    }

    private function loadMcpToolsWithServers(?string $userId = null): array
    {
        // Global servers plus the caller's own registrations — the registry
        // chat and the browser runner see (mirrors LangGraphGenerator).
        $sql  = "SELECT t.*, s.name AS server_name, s.url AS server_url
                FROM mcp_server_tools t
                JOIN mcp_servers s ON t.server_id = s.id
                WHERE s.enabled = 1 AND (s.user_id IS NULL" . ($userId !== null && $userId !== '' ? " OR s.user_id = :uid" : '') . ")";
        $stmt = $this->db->prepare($sql);
        $stmt->execute($userId !== null && $userId !== '' ? ['uid' => $userId] : []);
        $rows = $stmt->fetchAll(PDO::FETCH_ASSOC);

        $out = [];
        foreach ($rows as $row) {
            $schemaRaw = $row['input_schema'] ?? null;
            $schema    = null;
            if (is_string($schemaRaw) && $schemaRaw !== '') {
                // ASSOCIATIVE decode is load-bearing: the generators walk the
                // schema with is_array() checks — an object decode made every
                // check fail, silently stripping ALL tool parameters from the
                // ADK/MAF exports (models called search tools with keywords
                // that never reached the MCP server: "keyword parameter is
                // required" despite a correct call).
                $schema = json_decode($schemaRaw, true);
                if ($schema === null && json_last_error() !== JSON_ERROR_NONE) {
                    $schema = null;
                }
            }
            $row['input_schema'] = $schema;
            $out[] = $row;
        }
        return $out;
    }

    /**
     * Build the MCP tool/server catalogs filtered to only tools referenced by agents.
     *
     * This is a lift-and-shift of the catalog-assembly logic in
     * LangGraphGenerator::generate() (lines ~305-548).
     *
     * @param  array<string,array> $agents  The agents map built by analyze(); each entry
     *                                      has a 'tools' key (raw names, may include mcp_ prefix).
     * @return array{0: array<string,array>, 1: array<string,array>}
     *                                      [usedCatalog, usedServers]
     */
    private function buildToolCatalog(array $agents, ?string $userId = null): array
    {
        // Load the enabled MCP tools (global + the user's own) with their server info.
        $mcpTools = $this->loadMcpToolsWithServers($userId);

        // Build the full server registry and tool catalog (same logic as LangGraphGenerator).
        $serverRegistry = [];
        $toolCatalog    = [];
        foreach ($mcpTools as $t) {
            $surl  = (string) ($t['server_url']  ?? '');
            $sname = (string) ($t['server_name'] ?? '');
            $tname = (string) ($t['tool_name']   ?? $t['name'] ?? '');
            if ($surl === '' || $tname === '') {
                continue;
            }
            if (!isset($serverRegistry[$surl])) {
                $serverRegistry[$surl] = ['name' => $sname];
            }
            $desc = $t['tool_description'] ?? $t['description'] ?? '';
            if ($desc === null) {
                $desc = '';
            }
            $schema = $t['input_schema'] ?? null;
            if ($schema === null) {
                $schema = new \stdClass();
            }
            $toolCatalog[$tname] = [
                'server_url'   => $surl,
                'description'  => $desc,
                'input_schema' => $schema,
            ];
        }

        // Collect all tool names referenced by agents across the workflow.
        // Strip the mcp_ prefix so names match the catalog keys (same normalisation
        // LangGraphGenerator applies during agent-data resolution).
        $allNeededTools = [];
        foreach ($agents as $agentEntry) {
            $rawTools = $agentEntry['tools'] ?? [];
            foreach ($rawTools as $tool) {
                $tname = null;
                if (is_string($tool)) {
                    $tname = $tool;
                } elseif (is_array($tool)) {
                    $tname = $tool['name'] ?? $tool['tool_name'] ?? null;
                }
                if ($tname !== null && $tname !== '') {
                    if (strpos($tname, 'mcp_') === 0) {
                        $tname = substr($tname, 4);
                    }
                    $allNeededTools[$tname] = true;
                }
            }
        }

        // Filter catalog to only tools actually used by agents.
        $usedCatalog = [];
        foreach ($toolCatalog as $k => $v) {
            if (isset($allNeededTools[$k])) {
                $usedCatalog[$k] = $v;
            }
        }

        // Filter servers to only those whose tools are used.
        $usedServers = [];
        foreach ($usedCatalog as $entry) {
            $surl = $entry['server_url'] ?? '';
            if ($surl !== '' && isset($serverRegistry[$surl])) {
                $usedServers[$surl] = $serverRegistry[$surl];
            }
        }

        return [$usedCatalog, $usedServers];
    }
}
