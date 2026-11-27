<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\AgentTeam;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\WorkflowGraphRepository;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PHPUnit\Framework\TestCase;

/**
 * A failed or STOPped node stops what follows it: the run fails and names that node.
 * Graph: Start(1) -> A(2) -> B(3) -> Output(4); A also feeds Output through a second parent C(5) in one case.
 */
final class GraphRunnerFailureStopsTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private \PDO $pdo;
    private string $runsDir;

    protected function setUp(): void
    {
        $this->pdo = new \PDO('sqlite::memory:', null, null, [\PDO::ATTR_ERRMODE => \PDO::ERRMODE_EXCEPTION]);
        $this->pdo->sqliteCreateFunction('NOW', fn() => date('Y-m-d H:i:s'), 0);
        $this->pdo->exec('CREATE TABLE agent_workflow_executions (id INTEGER PRIMARY KEY, workflow_id INTEGER, user_id INTEGER,
            input_variables TEXT, status TEXT, output TEXT, error_message TEXT, response_time_ms INTEGER, started_at TEXT, completed_at TEXT)');
        $this->pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $this->runsDir = sys_get_temp_dir() . '/wfruns_' . bin2hex(random_bytes(4));
        mkdir($this->runsDir);
    }

    protected function tearDown(): void
    {
        foreach (glob($this->runsDir . '/*') ?: [] as $f) {
            @unlink($f);
        }
        @rmdir($this->runsDir);
        Mockery::close();
    }

    public function testStopLine(): void
    {
        $this->assertSame('STOP: index: folder not found', GraphWorkflowRunner::stopLine("done\nSTOP: index: folder not found\n"));
        $this->assertSame('STOP: x', GraphWorkflowRunner::stopLine("  STOP: x  \n\n"));
        $this->assertNull(GraphWorkflowRunner::stopLine("STOP: x\nmore"));
        $this->assertNull(GraphWorkflowRunner::stopLine('all fine'));
        $this->assertNull(GraphWorkflowRunner::stopLine(''));
        $this->assertNull(GraphWorkflowRunner::stopLine(null));
    }

    /** @param array<int,array> $replies agent node id => reply of the stubbed agent run */
    private function run_(array $replies, bool $extraParent = false): array
    {
        $agent = fn(int $id, string $name) => ['id' => $id, 'node_type' => 'agent',
            'config' => ['name' => $name, 'agent_name' => $name, 'instructions' => "do {$name}", 'provider' => 'openai', 'model' => 'x']];
        $nodes = [
            ['id' => 1, 'node_type' => 'start', 'config' => []],
            $agent(2, 'A'), $agent(3, 'B'),
            ['id' => 4, 'node_type' => 'output', 'config' => []],
        ];
        $edges = [
            ['from_node_id' => 1, 'to_node_id' => 2, 'from_port' => 'output_1'],
            ['from_node_id' => 2, 'to_node_id' => 3, 'from_port' => 'output_1'],
            ['from_node_id' => 3, 'to_node_id' => 4, 'from_port' => 'output_1'],
        ];
        if ($extraParent) { // C is a live parent of B, fed by Start
            $nodes[] = $agent(5, 'C');
            $edges[] = ['from_node_id' => 1, 'to_node_id' => 5, 'from_port' => 'output_1'];
            $edges[] = ['from_node_id' => 5, 'to_node_id' => 3, 'from_port' => 'output_1'];
        }
        $graph = Mockery::mock(WorkflowGraphRepository::class);
        $graph->shouldReceive('findStartNode')->andReturn($nodes[0]);
        $graph->shouldReceive('getGraph')->andReturn(['nodes' => $nodes, 'edges' => $edges]);

        $ran = [];
        $agentRunner = Mockery::mock(AgentRunner::class);
        $agentRunner->shouldReceive('run')->andReturnUsing(function ($agent) use (&$ran, $replies) {
            $ran[] = $agent->getName();
            $r = $replies[$agent->getName()] ?? ['success' => true, 'output' => 'fine'];
            if (isset($r['throw'])) throw new \RuntimeException($r['throw']);
            return $r + ['usage' => ['input_tokens' => 1, 'output_tokens' => 1]];
        });
        $runner = new GraphWorkflowRunner($this->pdo, Mockery::mock(AgentRepository::class), $agentRunner, $graph,
            ['workflow_runs_dir' => $this->runsDir]);
        $prev = ini_set('error_log', $this->runsDir . '/php.log');
        try {
            $result = $runner->run(new Workflow(['id' => 44, 'name' => 'Fail test']), 3, ['prompt' => 'go']);
        } finally {
            ini_set('error_log', (string) $prev);
        }
        $result['ran'] = $ran;
        return $result;
    }

    public function testAFailedAgentSkipsTheNodesAfterIt(): void
    {
        $r = $this->run_(['A' => ['success' => false, 'error' => 'model exploded', 'output' => '']]);
        $this->assertSame(['A'], $r['ran']);
        $this->assertFalse($r['success']);
        $this->assertStringStartsWith('A failed:', (string) $r['output']);
        $this->assertStringContainsString('model exploded', (string) $r['output']);
    }

    public function testAStopLineStopsTheRunAndIsNamed(): void
    {
        $r = $this->run_(['A' => ['success' => true, 'output' => "looked around\nSTOP: index: folder not found"]]);
        $this->assertSame(['A'], $r['ran']);
        $this->assertFalse($r['success']);
        $this->assertSame('A failed: STOP: index: folder not found', $r['output']);
    }

    public function testANodeThatThrowsIsNamedAndSkipsWhatFollows(): void
    {
        $r = $this->run_(['A' => ['throw' => 'boom']]);
        $this->assertSame(['A'], $r['ran']);
        $this->assertFalse($r['success']);
        $this->assertSame('A failed: boom', $r['output']);
    }

    public function testASuccessfulRunIsUnchanged(): void
    {
        $r = $this->run_([]);
        $this->assertSame(['A', 'B'], $r['ran']);
        $this->assertTrue($r['success']);
    }

    /** The browser skips everything reachable from the failed node, even a node another live parent feeds. */
    public function testEveryNodeReachableFromTheFailedNodeIsSkipped(): void
    {
        // 1 -> 2(fails) -> 3 -> 5 ; 1 -> 4(live) -> 5 ; 3 -> 6
        $edges = [[1, 2], [2, 3], [3, 5], [1, 4], [4, 5], [3, 6]];
        $edges = array_map(fn($e) => ['from_node_id' => $e[0], 'to_node_id' => $e[1], 'from_port' => 'output_1'], $edges);
        $ref = new \ReflectionClass(GraphWorkflowRunner::class);
        $runner = $ref->newInstanceWithoutConstructor();
        $m = $ref->getMethod('skipAfterFailure');
        $m->setAccessible(true);
        $executed = [1, 2, 4];
        $args = [2, $edges, &$executed];
        $m->invokeArgs($runner, $args);
        sort($executed);
        $this->assertSame([1, 2, 3, 4, 5, 6], $executed);
    }
}
