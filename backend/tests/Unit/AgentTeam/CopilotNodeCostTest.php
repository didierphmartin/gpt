<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\AgentTeam;

use AgentTeam\Models\Agent;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\ExecutionTraceStore;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\NodeLogFormat;
use AgentTeam\Services\StreamContext;
use AgentTeam\Services\WorkflowGraphRepository;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PHPUnit\Framework\TestCase;

/**
 * Review I2: a node run through GitHub Copilot is paid by the Copilot plan. Its cost is null (never the named
 * provider's price, never "$0.00") with billing 'copilot_plan' in node_complete and the trace, whose provider
 * is 'copilot'. With provider keys the same node is priced as before, with no billing key.
 * The node names 'claude', and claude has a price.
 */
final class CopilotNodeCostTest extends TestCase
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
        $this->pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, price_input_per_1m REAL, price_output_per_1m REAL)');
        $this->pdo->exec("INSERT INTO system_llm_settings VALUES ('claude', 3.0, 15.0)");
        $this->runsDir = sys_get_temp_dir() . '/wfcost_' . bin2hex(random_bytes(4));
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

    private static function copilotConfig(array $config): array
    {
        return $config + ['llm_access' => 'copilot', 'providers' => ['copilot' => ['base_url' => 'http://127.0.0.1:8792/v1']]];
    }

    /** The traces the runner records: a store over a PDO that keeps each INSERT's parameters. */
    private function recordingTraces(GraphWorkflowRunner $runner, array &$rows): void
    {
        $pdo = Mockery::mock(\PDO::class);
        $pdo->shouldReceive('exec')->andReturn(0);
        $pdo->shouldReceive('lastInsertId')->andReturn('1');
        $pdo->shouldReceive('prepare')->andReturnUsing(function () use (&$rows) {
            $st = Mockery::mock(\PDOStatement::class);
            $st->shouldReceive('execute')->andReturnUsing(function ($params) use (&$rows) {
                $rows[] = $params;
                return true;
            });
            return $st;
        });
        $prop = new \ReflectionProperty(GraphWorkflowRunner::class, 'traceStore');
        $prop->setValue($runner, new ExecutionTraceStore($pdo));
    }

    /** Start(1) -> Writer(2, names claude) -> Output(3), run sequentially; the events and traces it records. */
    private function runSequential(array $config): array
    {
        $nodes = [
            ['id' => 1, 'node_type' => 'start', 'config' => []],
            ['id' => 2, 'node_type' => 'agent', 'config' => ['name' => 'Writer', 'agent_name' => 'Writer',
                'instructions' => 'write', 'agent_provider' => 'claude', 'provider' => 'claude', 'model' => 'claude-sonnet-5.5']],
            ['id' => 3, 'node_type' => 'output', 'config' => []],
        ];
        $edges = [
            ['from_node_id' => 1, 'to_node_id' => 2, 'from_port' => 'output_1'],
            ['from_node_id' => 2, 'to_node_id' => 3, 'from_port' => 'output_1'],
        ];
        $graph = Mockery::mock(WorkflowGraphRepository::class);
        $graph->shouldReceive('findStartNode')->andReturn($nodes[0]);
        $graph->shouldReceive('getGraph')->andReturn(['nodes' => $nodes, 'edges' => $edges]);
        $agentRunner = Mockery::mock(AgentRunner::class);
        $agentRunner->shouldReceive('run')->andReturn(['success' => true, 'output' => 'done',
            'usage' => ['input_tokens' => 1000, 'output_tokens' => 1000]]);
        $runner = new GraphWorkflowRunner($this->pdo, Mockery::mock(AgentRepository::class), $agentRunner, $graph,
            $config + ['workflow_runs_dir' => $this->runsDir]);
        $events = [];
        $runner->setStreamContext(new StreamContext(function ($e) use (&$events) { $events[] = $e; }, 3));
        $traces = [];
        $this->recordingTraces($runner, $traces);
        $prev = ini_set('error_log', $this->runsDir . '/php.log');
        try {
            $runner->run(new Workflow(['id' => 44, 'name' => 'Cost']), 3, ['prompt' => 'go']);
        } finally {
            ini_set('error_log', (string) $prev);
        }
        $complete = array_values(array_filter($events, fn($e) => ($e['type'] ?? '') === 'node_complete' && (int) $e['node_id'] === 2));
        return [$complete[0], $traces];
    }

    /** One parallel node finalized (finalizeParallelNode): its node_complete, node_log and trace. */
    private function finalizeParallel(array $config): array
    {
        $ref = new \ReflectionClass(GraphWorkflowRunner::class);
        $runner = $ref->newInstanceWithoutConstructor();
        foreach (['db' => $this->pdo, 'config' => $config, 'pricingCache' => [], 'runId' => '', 'parallelEmitted' => [],
                     'skillResultByNode' => [], 'totalInputTokens' => 0, 'totalOutputTokens' => 0] as $name => $value) {
            if ($ref->hasProperty($name)) {
                $ref->getProperty($name)->setValue($runner, $value);
            }
        }
        $events = [];
        $runner->setStreamContext(new StreamContext(function ($e) use (&$events) { $events[] = $e; }, 3));
        $traces = [];
        $this->recordingTraces($runner, $traces);
        $agent = new Agent(['id' => 9, 'name' => 'Writer', 'provider' => 'claude', 'model' => 'claude-sonnet-5.5']);
        $state = ['agent' => $agent, 'node' => ['id' => 2, 'node_type' => 'agent', 'config' => []], 'success' => true,
            'output' => 'done', 'usage' => ['input_tokens' => 1000, 'output_tokens' => 1000]];
        $results = [];
        $m = $ref->getMethod('finalizeParallelNode');
        $m->invokeArgs($runner, [2, $state, &$results]);
        $byType = fn(string $t) => array_values(array_filter($events, fn($e) => ($e['type'] ?? '') === $t));
        return [$byType('node_complete')[0], $byType('node_log'), $traces];
    }

    private static function payload(array $trace): array
    {
        return json_decode((string) $trace[':payload'], true);
    }

    public function testSequentialNodeUnderCopilotHasNoPrice(): void
    {
        [$complete, $traces] = $this->runSequential(self::copilotConfig([]));
        $this->assertNull($complete['cost_usd']);
        $this->assertSame('copilot_plan', $complete['billing']);
        $this->assertCount(1, $traces);
        $this->assertNull($traces[0][':cost_usd']);
        $this->assertSame('copilot', $traces[0][':provider']);
        $this->assertSame('copilot_plan', self::payload($traces[0])['billing']);
    }

    public function testSequentialNodeWithKeysIsPricedAsBefore(): void
    {
        [$complete, $traces] = $this->runSequential([]);
        $this->assertEqualsWithDelta(0.018, $complete['cost_usd'], 1e-9);
        $this->assertArrayNotHasKey('billing', $complete);
        $this->assertSame('claude', $traces[0][':provider']);
        $this->assertArrayNotHasKey('billing', self::payload($traces[0]));
    }

    public function testParallelNodeUnderCopilotHasNoPrice(): void
    {
        [$complete, $logs, $traces] = $this->finalizeParallel(self::copilotConfig([]));
        $this->assertNull($complete['cost_usd']);
        $this->assertSame('copilot_plan', $complete['billing']);
        $this->assertSame('completed (2000 tok, Copilot plan)', end($logs)['message']);
        $this->assertNull($traces[0][':cost_usd']);
        $this->assertSame('copilot', $traces[0][':provider']);
        $this->assertSame('copilot_plan', self::payload($traces[0])['billing']);
    }

    public function testParallelNodeWithKeysIsPricedAsBefore(): void
    {
        [$complete, $logs, $traces] = $this->finalizeParallel([]);
        $this->assertEqualsWithDelta(0.018, $complete['cost_usd'], 1e-9);
        $this->assertArrayNotHasKey('billing', $complete);
        $this->assertSame('completed (2000 tok, $0.0180)', end($logs)['message']);
        $this->assertSame('claude', $traces[0][':provider']);
    }

    public function testNodeLogFormat(): void
    {
        $this->assertSame('completed (12 tok, Copilot plan)', NodeLogFormat::completed(12, null, 'copilot_plan'));
        $this->assertSame('completed (12 tok)', NodeLogFormat::completed(12, null));
        $this->assertSame('completed (12 tok, $0.0010)', NodeLogFormat::completed(12, 0.001));
    }
}
