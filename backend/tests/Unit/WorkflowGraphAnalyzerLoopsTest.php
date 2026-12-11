<?php
declare(strict_types=1);

use AgentTeam\Services\WorkflowGraphAnalyzer as A;
use PHPUnit\Framework\TestCase;

/** Ports the loops/plan cases of frontend/tests/workflow-loops.test.mjs to the analyzer's {nodes, edges}. */
final class WorkflowGraphAnalyzerLoopsTest extends TestCase
{
    /** @param array<int|string,string> $types id => type; @param array<int,array> $edges [from, to, port = 1] */
    private function graph(array $types, array $edges, array $names = []): array
    {
        $nodes = [];
        foreach ($types as $id => $t) {
            $n = ['id' => (string) $id, 'node_type' => $t];
            if (isset($names[$id])) $n['config'] = ['name' => $names[$id]];
            $nodes[] = $n;
        }
        $es = [];
        foreach ($edges as $e) {
            $es[] = ['from' => (string) $e[0], 'to' => (string) $e[1], 'from_port' => 'output_' . ($e[2] ?? 1)];
        }
        return ['nodes' => $nodes, 'edges' => $es];
    }

    private function wf10(): array
    {
        return $this->graph([1 => 'start', 2 => 'agent', 3 => 'code', 4 => 'agent', 5 => 'agent', 6 => 'output'],
            [[1, 2], [2, 3], [2, 4], [3, 4, 1], [4, 3], [3, 5, 2], [5, 6]]);
    }

    public function testClosingEdgeIsTheOneBackToTheCodeNode(): void
    {
        $loops = A::loops($this->wf10());
        $this->assertCount(1, $loops);
        $l = $loops[0];
        $this->assertSame(['4', '3', 'output_1'], [$l['from'], $l['to'], $l['output']]);
        $m = $l['members']; sort($m);
        $this->assertSame(['3', '4'], $m);
        $this->assertNull($l['error']);
    }

    public function testClosingLinkIgnoresDrawingOrder(): void
    {
        $g = $this->graph([1 => 'start', 2 => 'agent', 3 => 'code', 4 => 'agent', 5 => 'agent'],
            [[1, 2], [2, 4], [2, 3], [3, 4, 1], [4, 3], [3, 5, 2]]);
        $l = A::loops($g)[0];
        $this->assertSame(['4', '3'], [$l['from'], $l['to']]);
    }

    public function testNoCycleNoLoop(): void
    {
        $this->assertSame([], A::loops($this->graph([1 => 'start', 2 => 'agent', 3 => 'agent'], [[1, 2], [2, 3]])));
    }

    public function testCyclesThatCannotRun(): void
    {
        $a = A::loops($this->graph([1 => 'start', 2 => 'agent', 3 => 'agent'], [[1, 2], [2, 3], [3, 2]]));
        $this->assertCount(1, $a);
        $this->assertSame(A::LOOP_NEEDS, $a[0]['error']);
        $b = A::loops($this->graph([1 => 'start', 2 => 'code', 3 => 'agent'], [[1, 2], [2, 3], [3, 2]]));
        $this->assertSame(A::LOOP_NEEDS, $b[0]['error']);
    }

    public function testNodeNoStartReachesMakesNoLoop(): void
    {
        $this->assertSame([], A::loops($this->graph([1 => 'start', 2 => 'agent', 3 => 'code', 4 => 'agent'], [[1, 2], [3, 4], [4, 3]])));
    }

    public function testAnalyzeGraphReportsClosingHeadsAndKeepsTopologicalOrder(): void
    {
        $r = A::analyzeGraph($this->wf10());
        $this->assertSame(['4>3' => true], $r['closing']);
        $this->assertSame(['3'], array_map('strval', array_keys($r['loopHeads'])));
        $this->assertSame('4', $r['loopHeads']['3']['from']);
        $this->assertCount(1, $r['loops']);
        $this->assertCount(6, $r['order']);
        $this->assertLessThan(array_search('3', $r['order']), array_search('2', $r['order']));
    }

    public function testTwoAgentCycleThrowsNamingMembers(): void
    {
        $g = $this->graph([1 => 'start', 2 => 'agent', 3 => 'agent'], [[1, 2], [2, 3], [3, 2]], [2 => 'Writer']);
        try {
            A::analyzeGraph($g);
            $this->fail('expected exception');
        } catch (\RuntimeException $e) {
            $this->assertStringStartsWith('a loop needs a code node with an exit out of it: ', $e->getMessage());
            $this->assertStringContainsString('Writer', $e->getMessage());
            $this->assertStringContainsString('node 3', $e->getMessage());
        }
    }

    public function testMaxLoopRuns(): void
    {
        $this->assertSame(200, A::maxLoopRuns([]));
        $this->assertSame(200, A::maxLoopRuns(['config' => ['max_loop_runs' => 0]]));
        $this->assertSame(200, A::maxLoopRuns(['config' => ['max_loop_runs' => 'x']]));
        $this->assertSame(7, A::maxLoopRuns(['config' => ['max_loop_runs' => '7.9']]));
        $this->assertSame(3, A::maxLoopRuns(['config' => ['max_loop_runs' => 3]]));
    }

    public function testRealWf10Shape(): void
    {
        $g = $this->graph([1483 => 'start', 1484 => 'agent', 1485 => 'agent', 1486 => 'agent', 1487 => 'agent',
                1488 => 'output', 1489 => 'code', 1490 => 'agent', 1491 => 'agent-template', 1492 => 'output'],
            [[1483, 1484], [1484, 1489], [1484, 1485], [1484, 1491], [1485, 1487], [1485, 1489], [1486, 1488],
                [1487, 1488], [1489, 1490, 1], [1489, 1486, 2], [1490, 1489], [1491, 1492]]);
        $loops = A::loops($g);
        $this->assertCount(1, $loops);
        $this->assertSame(['1490', '1489'], [$loops[0]['from'], $loops[0]['to']]);
        $m = $loops[0]['members']; sort($m);
        $this->assertSame(['1489', '1490'], $m);
        $this->assertNull($loops[0]['error']);

        $r = A::analyzeGraph($g);
        $this->assertCount(10, $r['order']);
        $this->assertGreaterThan(array_search('1485', $r['order']), array_search('1489', $r['order']));
        $flat = [];
        foreach ($r['layers'] as $i => $ids) foreach ($ids as $id) $flat[$id] = $i;
        $this->assertGreaterThan($flat['1489'], $flat['1490']);
    }
}
