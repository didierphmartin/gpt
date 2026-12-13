<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Agent;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowNodeGraph;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PDO;
use PHPUnit\Framework\TestCase;

/**
 * The server runner runs an expanded Workflow node (spec 2026-12-12-workflow-node-design): B between entry and exit,
 * B's nodes seeing the node's input as their user prompt, failures inside B named after B.
 */
final class GraphWorkflowRunnerWorkflowNodeTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private PDO $pdo;
    private string $runsDir;
    /** @var array<int, array{name: string, input: string, instructions: string}> every agent call, in order */
    private array $calls = [];

    protected function setUp(): void
    {
        $this->pdo = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $this->pdo->sqliteCreateFunction('NOW', fn() => date('Y-m-d H:i:s'), 0);
        $this->pdo->exec('CREATE TABLE agent_workflow_executions (id INTEGER PRIMARY KEY, workflow_id INTEGER, user_id INTEGER,
            input_variables TEXT, status TEXT, output TEXT, error_message TEXT, response_time_ms INTEGER, started_at TEXT, completed_at TEXT)');
        $this->pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $this->pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT)');
        $this->runsDir = sys_get_temp_dir() . '/wfnode_' . bin2hex(random_bytes(4));
        mkdir($this->runsDir);
        $this->calls = [];
    }

    protected function tearDown(): void
    {
        foreach (glob($this->runsDir . '/*') ?: [] as $f) {
            @unlink($f);
        }
        @rmdir($this->runsDir);
        Mockery::close();
    }

    /** An inline agent node: [id, name, instructions]. */
    private static function agent(int $id, string $name, string $instructions = 'Do it.', array $extra = []): array
    {
        return [$id, 'agent', $name, array_merge(['agent_name' => $name, 'instructions' => $instructions, 'agent_provider' => 'openai',
            'model' => 'gpt-test', 'tools' => []], $extra)];
    }

    /**
     * Runs A with B (both built with WorkflowNodeGraphTest::g) expanded; $replies: agent name => fn(string $input): string.
     * @return array the run result
     */
    private function runA(array $a, array $wfs, array $replies, string $prompt = 'A-PROMPT'): array
    {
        $graph = WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7], WorkflowNodeGraphTest::loader($wfs));
        $start = array_values(array_filter($graph['nodes'], fn($n) => $n['node_type'] === 'start' && (int) $n['workflow_id'] === 1))[0];
        $repo = Mockery::mock(WorkflowGraphRepository::class);
        $repo->shouldReceive('findStartNode')->andReturn($start);
        $repo->shouldReceive('getGraph')->andReturn($graph);
        $agents = Mockery::mock(AgentRunner::class);
        $agents->shouldReceive('run')->andReturnUsing(function (Agent $agent, string $input) use ($replies) {
            $this->calls[] = ['name' => $agent->getName(), 'input' => $input, 'instructions' => (string) $agent->getInstructions()];
            $reply = $replies[$agent->getName()] ?? fn() => 'ok';
            return ['success' => true, 'text' => $reply($input), 'usage' => ['input_tokens' => 1, 'output_tokens' => 1]];
        });
        $runner = new GraphWorkflowRunner($this->pdo, Mockery::mock(AgentRepository::class), $agents, $repo,
            ['workflow_runs_dir' => $this->runsDir]);
        $prev = ini_set('error_log', $this->runsDir . '/php.log');
        try {
            return $runner->run(new Workflow(['id' => 1, 'name' => 'A']), 7, ['prompt' => $prompt]);
        } finally {
            ini_set('error_log', (string) $prev);
        }
    }

    private function call(string $name, int $nth = 0): array
    {
        $hits = array_values(array_filter($this->calls, fn($c) => $c['name'] === $name));
        self::assertArrayHasKey($nth, $hits, "agent {$name} call #{$nth} never happened");
        return $hits[$nth];
    }

    /** B(20): Start → b1 → Out, b1 with $instructions. */
    private static function b(string $instructions = 'Do it.'): array
    {
        return WorkflowNodeGraphTest::wf(20, 'B', WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'b1', $instructions),
            [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
    }

    public function testBRunsBetweenEntryAndExitAndAContinuesWithBsAnswer(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'a3'),
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $out = $this->runA($a, [self::b()], ['b1' => fn() => 'B-ANSWER', 'a3' => fn(string $in) => "A3 GOT: {$in}"]);
        self::assertTrue($out['success'], (string) ($out['error'] ?? ''));
        self::assertStringContainsString('A-PROMPT', $this->call('b1')['input']);
        self::assertStringContainsString('B-ANSWER', $this->call('a3')['input']);
        self::assertStringStartsWith('A3 GOT:', (string) $out['output']);
    }

    public function testBNodesSeeTheEntryInputAsUserPrompt(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            self::agent(4, 'a4', 'A=[user_prompt]'), [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5]]);
        $this->runA($a, [self::b('Q=[user_prompt]')], ['a1' => fn() => 'FROM-A1']);
        self::assertStringStartsWith('Q=FROM-A1', $this->call('b1')['instructions']);
        self::assertStringStartsWith('A=A-PROMPT', $this->call('a4')['instructions'], "B's prompt must not stick for A's nodes");
    }

    public function testTheSameBTwiceSeesEachEntrysInput(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W1', ['workflow_id' => 20]],
            [3, 'workflow', 'W2', ['workflow_id' => 20]], [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $n = 0;
        $out = $this->runA($a, [self::b('Q=[user_prompt]')], ['b1' => function () use (&$n) { return 'PASS-' . ++$n; }]);
        self::assertTrue($out['success'], (string) ($out['error'] ?? ''));
        self::assertStringStartsWith('Q=A-PROMPT', $this->call('b1', 0)['instructions']);
        self::assertStringStartsWith('Q=PASS-1', $this->call('b1', 1)['instructions']);
        self::assertSame('PASS-2', $out['output']);
    }

    public function testNodeEventsCarryHostIdAndPath(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 4]]);
        $this->runA($a, [self::b()], []);
        $events = [];
        foreach (glob($this->runsDir . '/*.jsonl') ?: [] as $f) {
            foreach (file($f, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
                $events[] = json_decode($line, true);
            }
        }
        $b1 = array_values(array_filter($events, fn($e) => ($e['type'] ?? '') === 'node_start' && ($e['path'] ?? null) === ['W']
            && ($e['node_type'] ?? '') === 'agent'));
        self::assertNotEmpty($b1, 'b1 node_start with path [W]');
        self::assertSame(2, $b1[0]['host_id']);
    }
}
