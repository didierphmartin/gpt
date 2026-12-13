<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\StartOptionGraph;
use AgentTeam\Services\WorkflowNodeGraph;
use PHPUnit\Framework\TestCase;

/** A Workflow node is replaced by entry → its workflow's nodes → exit (spec 2026-12-12-workflow-node-design). */
final class WorkflowNodeGraphTest extends TestCase
{
    /** Rows as getGraph() reads them. $nodes: [id, type, name, extra config]; $edges: [from, to]. */
    public static function g(array $nodes, array $edges, int $wf = 1): array
    {
        $rows = [];
        foreach ($nodes as $n) {
            [$id, $type, $name] = $n;
            $rows[] = ['id' => (string) $id, 'workflow_id' => $wf, 'node_type' => $type, 'agent_id' => null,
                'config' => array_merge(['type' => $type, 'name' => $name], $n[3] ?? []),
                'pos_x' => 0, 'pos_y' => 0, 'drawflow_node_id' => (string) $id];
        }
        $es = [];
        foreach ($edges as $i => [$from, $to]) {
            $es[] = ['id' => (string) (100 + $i), 'workflow_id' => $wf, 'from_node_id' => (string) $from, 'to_node_id' => (string) $to,
                'from_port' => 'output_1', 'to_port' => 'input_1', 'condition_expr' => null];
        }
        return ['nodes' => $rows, 'edges' => $es];
    }

    public static function wf(int $id, string $name, array $graph, int $owner = 7, string $orch = 'workflow'): array
    {
        return ['id' => $id, 'name' => $name, 'user_id' => $owner, 'orchestration' => $orch, 'graph' => $graph];
    }

    /** B(20): Start(1) → b1(2) → Out(3) */
    public static function simpleB(int $id = 20, string $name = 'B'): array
    {
        return self::wf($id, $name, self::g([[1, 'start', 'Start'], [2, 'agent', 'b1'], [3, 'output', 'Out']], [[1, 2], [2, 3]], $id));
    }

    public static function loader(array $wfs): \Closure
    {
        $by = [];
        foreach ($wfs as $w) $by[$w['id']] = $w;
        return fn(int $id): ?array => $by[$id] ?? null;
    }

    private static function host(): array
    {
        return ['id' => 1, 'name' => 'A', 'user_id' => 7];
    }

    private static function byName(array $graph, string $name, ?string $type = null): array
    {
        $hits = array_values(array_filter($graph['nodes'], fn($n) => ($n['config']['name'] ?? null) === $name
            && ($type === null || $n['node_type'] === $type)));
        self::assertNotEmpty($hits, "no node named $name");
        return $hits;
    }

    private static function role(array $graph, string $role): array
    {
        return array_values(array_filter($graph['nodes'], fn($n) => $n['node_type'] === 'passthrough' && $n['config']['role'] === $role));
    }

    private static function hasEdge(array $graph, string $from, string $to): bool
    {
        foreach ($graph['edges'] as $e) {
            if ((string) $e['from_node_id'] === $from && (string) $e['to_node_id'] === $to) return true;
        }
        return false;
    }

    public function testWorkflowNodeIsReplacedByEntryCopiedNodesAndExit(): void
    {
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20, 'description' => 'uses B']],
            [3, 'agent', 'a3'], [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $out = WorkflowNodeGraph::expand($a, self::host(), self::loader([self::simpleB()]));

        self::assertSame([], array_filter($out['nodes'], fn($n) => $n['node_type'] === 'workflow'));
        self::assertCount(2, array_filter($out['nodes'], fn($n) => $n['node_type'] === 'start' || $n['node_type'] === 'output'),
            "only A's Start and Output remain");
        [$entry] = self::role($out, 'entry');
        [$exit] = self::role($out, 'exit');
        [$b1] = self::byName($out, 'b1');
        $e = (string) $entry['id']; $x = (string) $exit['id']; $b = (string) $b1['id'];
        self::assertTrue(self::hasEdge($out, '1', $e));
        self::assertTrue(self::hasEdge($out, $e, $b));
        self::assertTrue(self::hasEdge($out, $b, $x));
        self::assertTrue(self::hasEdge($out, $x, '3'));
        self::assertSame('W', $entry['config']['name']);
        self::assertSame('uses B', $entry['config']['description']);
        self::assertSame('B', $entry['config']['workflow_name']);
        self::assertSame((int) $e, $b1['config']['prompt_from']);
        self::assertSame(2, $b1['config']['host_id']);
        self::assertSame(['W'], $b1['config']['path']);
        self::assertSame('B', $b1['config']['workflow_name']);
        self::assertSame(1, $b1['workflow_id']);
        self::assertSame((int) $e, $exit['config']['entry_id']);
    }

    public function testIdsAreDeterministicAndInTheExpandedRange(): void
    {
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
        $one = WorkflowNodeGraph::expand($a, self::host(), self::loader([self::simpleB()]));
        $two = WorkflowNodeGraph::expand($a, self::host(), self::loader([self::simpleB()]));
        self::assertSame($one, $two);
        foreach ($one['nodes'] as $n) {
            if (in_array((string) $n['id'], ['1', '4'], true)) continue;
            self::assertTrue(WorkflowNodeGraph::isExpanded($n['id']));
            self::assertLessThan(StartOptionGraph::ID_OFFSET, (int) $n['id']);
            self::assertGreaterThanOrEqual(WorkflowNodeGraph::ID_BASE, (int) $n['id']);
        }
        self::assertFalse(WorkflowNodeGraph::isExpanded(4));
        self::assertFalse(WorkflowNodeGraph::isExpanded(StartOptionGraph::ID_OFFSET + 3));
    }

    public function testTheSameWorkflowUsedTwiceGetsDistinctCopies(): void
    {
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W1', ['workflow_id' => 20]], [3, 'workflow', 'W2', ['workflow_id' => 20]],
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $out = WorkflowNodeGraph::expand($a, self::host(), self::loader([self::simpleB()]));
        $entries = self::role($out, 'entry');
        self::assertCount(2, $entries);
        $b1s = self::byName($out, 'b1');
        self::assertCount(2, $b1s);
        self::assertNotSame($b1s[0]['id'], $b1s[1]['id']);
        $entryIds = array_map(fn($e) => (int) $e['id'], $entries);
        $from = array_map(fn($b) => $b['config']['prompt_from'], $b1s);
        sort($entryIds); sort($from);
        self::assertSame($entryIds, $from);
        // W1's exit feeds W2's entry
        $w2entry = self::byName($out, 'W2', 'passthrough');
        $w1exit = array_values(array_filter(self::role($out, 'exit'), fn($n) => $n['config']['name'] === 'W1'))[0];
        $w2e = array_values(array_filter($w2entry, fn($n) => $n['config']['role'] === 'entry'))[0];
        self::assertTrue(self::hasEdge($out, (string) $w1exit['id'], (string) $w2e['id']));
    }

    public function testNestedWorkflowKeepsOutermostHostAndGrowsThePath(): void
    {
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
        $b = self::wf(20, 'B', self::g([[1, 'start', 'Start'], [2, 'workflow', 'V', ['workflow_id' => 30]], [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
        $c = self::wf(30, 'C', self::g([[1, 'start', 'Start'], [2, 'agent', 'c1'], [3, 'output', 'Out']], [[1, 2], [2, 3]], 30));
        $out = WorkflowNodeGraph::expand($a, self::host(), self::loader([$b, $c]));
        [$c1] = self::byName($out, 'c1');
        self::assertSame(2, $c1['config']['host_id']);
        self::assertSame(['W', 'V'], $c1['config']['path']);
        self::assertSame('C', $c1['config']['workflow_name']);
        $vEntry = array_values(array_filter(self::role($out, 'entry'), fn($n) => $n['config']['name'] === 'V'))[0];
        self::assertSame((int) $vEntry['id'], $c1['config']['prompt_from']);
        self::assertSame(2, $vEntry['config']['host_id']);
        self::assertSame([], array_filter($out['nodes'], fn($n) => $n['node_type'] === 'workflow'));
    }

    public function testAnUnreachedWorkflowNodeIsLeftAloneAndNotLoaded(): void
    {
        $a = self::g([[1, 'start', 'Start'], [3, 'agent', 'a3'], [4, 'output', 'Out'], [2, 'workflow', 'W', ['workflow_id' => 20]]],
            [[1, 3], [3, 4]]);
        $out = WorkflowNodeGraph::expand($a, self::host(), function (int $id) { self::fail('B must not be loaded'); });
        self::assertSame($a, $out);
    }

    public function testEntryCarriesBStartDocuments(): void
    {
        $docs = [['doc_id' => 'd1', 'name' => 'guide.md']];
        $b = self::wf(20, 'B', self::g([[1, 'start', 'Start', ['documents' => $docs]], [2, 'agent', 'b1'], [3, 'output', 'Out']],
            [[1, 2], [2, 3]], 20));
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
        $out = WorkflowNodeGraph::expand($a, self::host(), self::loader([$b]));
        [$entry] = self::role($out, 'entry');
        self::assertSame($docs, $entry['config']['documents']);
    }

    private static function aUsing(int $bId = 20): array
    {
        return self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => $bId]], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
    }

    private function refused(array $wfs, string $message, ?array $a = null): void
    {
        $this->expectException(\AgentTeam\Services\WorkflowNodeError::class);
        $this->expectExceptionMessage($message);
        WorkflowNodeGraph::expand($a ?? self::aUsing(), self::host(), self::loader($wfs));
    }

    public function testMissingWorkflow(): void
    {
        $this->refused([], 'Workflow node "W": the workflow it uses (id 20) no longer exists.');
    }

    public function testNoOutput(): void
    {
        $this->refused([self::wf(20, 'B', self::g([[1, 'start', 'Start'], [2, 'agent', 'b1']], [[1, 2]], 20))],
            'Workflow node "W": workflow "B" must have exactly one Output node (it has 0).');
    }

    public function testTwoOutputs(): void
    {
        $this->refused([self::wf(20, 'B', self::g([[1, 'start', 'Start'], [2, 'agent', 'b1'], [3, 'output', 'O1'], [4, 'output', 'O2']],
            [[1, 2], [2, 3], [2, 4]], 20))], 'Workflow node "W": workflow "B" must have exactly one Output node (it has 2).');
    }

    public function testOtherOwner(): void
    {
        $b = self::simpleB();
        $b['user_id'] = 99;
        $this->refused([$b], 'Workflow node "W": workflow "B" belongs to another owner than "A".');
    }

    public function testSwarm(): void
    {
        $b = self::simpleB();
        $b['orchestration'] = 'swarm';
        $this->refused([$b], 'Workflow node "W": workflow "B" is a swarm workflow and cannot be used as a step.');
    }

    public function testRealtime(): void
    {
        $this->refused([self::wf(20, 'B', self::g([[1, 'start', 'Start', ['runtime_mode' => 'realtime']], [2, 'agent', 'b1'], [3, 'output', 'Out']],
            [[1, 2], [2, 3]], 20))], 'Workflow node "W": workflow "B" is a realtime (voice) workflow and cannot be used as a step.');
    }

    public function testIngestion(): void
    {
        $this->refused([self::wf(20, 'B', self::g([[1, 'start', 'Start'], [2, 'loader', 'L'], [3, 'output', 'Out']],
            [[1, 2], [2, 3]], 20))], 'Workflow node "W": workflow "B" is an ingestion workflow and cannot be used as a step.');
    }

    public function testStartOption(): void
    {
        $this->refused([self::wf(20, 'B', self::g([[1, 'start', 'Start', ['start_option' => 5]], [2, 'agent', 'b1'], [3, 'output', 'Out']],
            [[1, 2], [2, 3]], 20))], 'Workflow node "W": workflow "B" starts on a Start option and cannot be used as a step.');
    }

    public function testCycleNamesTheChain(): void
    {
        $b = self::wf(20, 'B', self::g([[1, 'start', 'Start'], [2, 'workflow', 'Back', ['workflow_id' => 1]], [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
        $a = self::wf(1, 'A', self::aUsing());
        $this->refused([$a, $b], 'Workflow node "Back": workflow "A" leads back to a workflow already running (A → B → A).');
    }

    /** Workflows 20..(20+$n-1), each using the next; the last is a plain B. */
    private static function chainOf(int $n): array
    {
        $wfs = [];
        for ($i = 0; $i < $n; $i++) {
            $id = 20 + $i;
            $wfs[] = $i === $n - 1 ? self::simpleB($id, "B{$i}")
                : self::wf($id, "B{$i}", self::g([[1, 'start', 'Start'], [2, 'workflow', "W{$i}", ['workflow_id' => $id + 1]], [3, 'output', 'Out']],
                    [[1, 2], [2, 3]], $id));
        }
        return $wfs;
    }

    public function testEightDeepIsAllowed(): void
    {
        $out = WorkflowNodeGraph::expand(self::aUsing(), self::host(), self::loader(self::chainOf(8)));
        self::assertNotEmpty(self::byName($out, 'b1'));
    }

    public function testNineDeepIsRefused(): void
    {
        $this->expectException(\AgentTeam\Services\WorkflowNodeError::class);
        $this->expectExceptionMessage('workflows are nested more than 8 deep (A → B0 → B1 → B2 → B3 → B4 → B5 → B6 → B7 → B8)');
        WorkflowNodeGraph::expand(self::aUsing(), self::host(), self::loader(self::chainOf(9)));
    }
}
