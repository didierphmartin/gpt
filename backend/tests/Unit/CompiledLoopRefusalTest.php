<?php
declare(strict_types=1);

use AgentTeam\Services\CompiledA2AEmit;
use AgentTeam\Services\WorkflowGraphAnalyzer as A;
use PHPUnit\Framework\TestCase;

/** Targets that cannot run loops yet name the loop and say what to do. */
final class CompiledLoopRefusalTest extends TestCase
{
    private function analyzed(): array
    {
        $types = [1 => 'start', 2 => 'agent', 3 => 'code', 4 => 'agent', 5 => 'agent', 6 => 'output'];
        $names = [3 => 'Gate', 4 => 'Worker'];
        $nodes = [];
        foreach ($types as $id => $t) {
            $n = ['id' => (string) $id, 'node_type' => $t];
            if (isset($names[$id])) $n['config'] = ['name' => $names[$id]];
            $nodes[] = $n;
        }
        $edges = [];
        foreach ([[1, 2], [2, 3], [2, 4], [3, 4, 1], [4, 3], [3, 5, 2], [5, 6]] as $e) {
            $edges[] = ['from' => (string) $e[0], 'to' => (string) $e[1], 'from_port' => 'output_' . ($e[2] ?? 1)];
        }
        return A::analyzeGraph(['nodes' => $nodes, 'edges' => $edges]);
    }

    /** @return array<string,array{string}> */
    public static function targets(): array
    {
        return [['Google ADK'], ['Microsoft Agent Framework'], ['NVIDIA OO Agents'], ['A2A'], ['LangGraph swarm']];
    }

    /** @dataProvider targets */
    public function testRefusesWithTheLoopNamed(string $target): void
    {
        $this->expectException(RuntimeException::class);
        $this->expectExceptionMessage('This workflow has a loop ("Gate" → "Worker" → back to "Gate"). ' . $target
            . ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.');
        A::refuseLoops($this->analyzed(), $target);
    }

    public function testA2AEmitRefuses(): void
    {
        $this->expectExceptionMessage('A2A programs cannot run loops yet');
        CompiledA2AEmit::refuse($this->analyzed());
    }

    public function testNoLoopNoRefusal(): void
    {
        A::refuseLoops(['loops' => [], 'byId' => []], 'Google ADK');
        $this->assertTrue(true);
    }
}
