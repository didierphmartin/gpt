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
    /** The target a dispatcher agent routes to (route_to), or null. */
    private ?string $routeTo = null;
    /** The /providers list the runner checks the models against (setProviderList); null: no list given. */
    private ?array $providers = null;
    /** Agents by id, for agent_id nodes. */
    private array $agentRows = [];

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
    private function runA(array $a, array $wfs, array $replies, string $prompt = 'A-PROMPT', mixed $listOverride = 'none'): array
    {
        $graph = WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7], WorkflowNodeGraphTest::loader($wfs));
        $start = array_values(array_filter($graph['nodes'], fn($n) => $n['node_type'] === 'start' && (int) $n['workflow_id'] === 1))[0];
        $repo = Mockery::mock(WorkflowGraphRepository::class);
        $repo->shouldReceive('findStartNode')->andReturn($start);
        $repo->shouldReceive('getGraph')->andReturn($graph);
        $agents = Mockery::mock(AgentRunner::class);
        $agents->shouldReceive('run')->andReturnUsing(function (Agent $agent, string $input) use ($replies) {
            $this->calls[] = ['name' => $agent->getName(), 'input' => $input, 'instructions' => (string) $agent->getInstructions()];
            if ($agent->getAgentType() === 'dispatcher' && $this->routeTo !== null) {
                return ['success' => true, 'pending_client_tool_call' => true, 'usage' => ['input_tokens' => 1, 'output_tokens' => 1],
                    'pending_tool_calls' => [['name' => 'route_to', 'input' => ['target' => $this->routeTo, 'notes' => '']]]];
            }
            $reply = $replies[$agent->getName()] ?? fn() => 'ok';
            return ['success' => true, 'text' => $reply($input), 'usage' => ['input_tokens' => 1, 'output_tokens' => 1]];
        });
        $tools = Mockery::mock(\Quantis\AIPortfolioAssistant\Services\ToolsManager::class);
        $tools->shouldReceive('getToolDefinitions')->andReturn([]);
        $agents->shouldReceive('getToolsManager')->andReturn($tools);
        // Parallel agents go through the executor's concurrent round, not AgentRunner::run: record them the same way.
        $test = $this;
        $agents->shouldReceive('createParallelExecutor')->andReturnUsing(fn() => new class($agents, $this->pdo, $test, $replies)
            extends \AgentTeam\Services\ParallelAgentExecutor {
            public function __construct($runner, $db, private $test, private array $replies)
            {
                parent::__construct($runner, $db, [], false);
            }
            protected function dispatchChunk(array $chunk): array
            {
                $out = [];
                foreach ($chunk as $k => $state) {
                    $name = $state['agent']->getName();
                    $input = (string) ($state['input'] ?? '');
                    $this->test->recordCall($name, $input, (string) ($state['messages'][0]['content'] ?? ''));
                    $reply = $this->replies[$name] ?? fn() => 'ok';
                    $out[$k] = ['success' => true, 'parsed' => ['text' => $reply($input), 'tool_calls' => [], 'usage' => null]];
                }
                return $out;
            }
        });
        $agentRepo = Mockery::mock(AgentRepository::class);
        $agentRepo->shouldReceive('findById')->andReturnUsing(fn($id) => $this->agentRows[(int) $id] ?? null);
        $runner = new GraphWorkflowRunner($this->pdo, $agentRepo, $agents, $repo,
            ['workflow_runs_dir' => $this->runsDir]);
        if ($this->providers !== null) {
            $providers = $listOverride === 'none' ? $this->providers : $listOverride;
            $runner->setProviderList(fn(int $userId) => $providers);
        }
        $prev = ini_set('error_log', $this->runsDir . '/php.log');
        try {
            return $runner->run(new Workflow(['id' => 1, 'name' => 'A']), 7, ['prompt' => $prompt]);
        } finally {
            ini_set('error_log', (string) $prev);
        }
    }

    public function recordCall(string $name, string $input, string $instructions): void
    {
        $this->calls[] = ['name' => $name, 'input' => $input, 'instructions' => $instructions];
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

    public function testEntryAndExitEventsCarryTheirRole(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 4]]);
        $this->runA($a, [self::b()], []);
        $roles = [];
        foreach (glob($this->runsDir . '/*.jsonl') ?: [] as $f) {
            foreach (file($f, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
                $e = json_decode($line, true);
                if (($e['node_type'] ?? '') === 'passthrough') $roles[] = [$e['type'], $e['role'] ?? null];
            }
        }
        self::assertContains(['node_start', 'entry'], $roles);
        self::assertContains(['node_complete', 'exit'], $roles);
    }

    public function testModelsOutsideTheCopilotPlanRefuseTheRunBeforeAnyNode(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a2'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $this->providers = [['name' => 'copilot', 'available' => true, 'supported_models' => ['gpt-5.2'], 'model' => 'gpt-5.2']];
        $out = $this->runA($a, [self::b()], []);
        self::assertFalse($out['success']);
        self::assertSame(implode("\n", [
            "This workflow can't run yet:",
            '- a2: model "gpt-test" from openai is not in your GitHub Copilot plan.',
            '- W › b1: model "gpt-test" from openai is not in your GitHub Copilot plan.',
        ]), $out['error']);
        self::assertSame([], $this->calls, 'no node runs');
    }

    public function testALinkedAgentIsCheckedWithItsOwnModel(): void
    {
        $this->agentRows[55] = new Agent(['id' => 55, 'user_id' => 7, 'name' => 'Linked', 'agent_type' => 'worker',
            'provider' => 'copilot', 'model' => 'gpt-4o', 'instructions' => 'x', 'tools' => [], 'settings' => []]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'agent', 'Linked', ['agent_name' => 'Linked', 'model' => 'gpt-5.2']],
            [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        foreach ($a['nodes'] as &$n) {
            if ((int) $n['id'] === 2) $n['agent_id'] = 55;
        }
        unset($n);
        $this->providers = [['name' => 'copilot', 'available' => true, 'supported_models' => ['gpt-5.2'], 'model' => 'gpt-5.2']];
        $out = $this->runA($a, [], []);
        self::assertSame("This workflow can't run yet:\n- Linked: model \"gpt-4o\" from copilot is not in your GitHub Copilot plan.", $out['error'] ?? null);
    }

    public function testAListThatCannotBeReadRunsAsBefore(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a2'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $this->providers = [];   // replaced below by a list closure returning null
        $out = $this->runA($a, [], ['a2' => fn() => 'fine'], 'P', null);
        self::assertTrue($out['success']);
        self::assertSame('fine', $out['output']);
    }

    public function testAFailedBNodeNamesTheWorkflow(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'a3'),
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $out = $this->runA($a, [self::b()], ['b1' => fn() => "Looked.\nSTOP: no data"]);
        self::assertFalse($out['success']);
        self::assertSame('Workflow "B" failed at "b1": STOP: no data', $out['output']);
        self::assertSame([], array_filter($this->calls, fn($c) => $c['name'] === 'a3'), "A's next node never runs");
    }

    public function testADispatcherInBThatSkipsTheOutputFailsTheRun(): void
    {
        // B: Start → d (dispatcher) → {b_out → Out, b_side (leaf)}; d routes to b_side.
        $b = WorkflowNodeGraphTest::wf(20, 'B', WorkflowNodeGraphTest::g([[1, 'start', 'Start'],
            self::agent(2, 'd', 'Route it.', ['agent_type' => 'dispatcher', 'settings' => ['routing_mode' => 'llm']]),
            self::agent(3, 'b_out'), self::agent(4, 'b_side'), [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5]], 20));
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'a3'),
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $this->routeTo = 'b_side';
        $out = $this->runA($a, [$b], []);
        self::assertFalse($out['success']);
        self::assertSame('Workflow "B" ended at "b_side" without reaching its Output', $out['output']);
        self::assertSame([], array_filter($this->calls, fn($c) => $c['name'] === 'a3'));
    }

    /** Review fix: an A dispatcher sees the Workflow node by its name and can choose it. */
    public function testADispatcherInACanChooseTheWorkflowNode(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'],
            self::agent(2, 'd', 'Route it.', ['agent_type' => 'dispatcher', 'settings' => ['routing_mode' => 'llm']]),
            self::agent(3, 'x'), [4, 'workflow', 'W', ['workflow_id' => 20]], [5, 'output', 'Out']],
            [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]]);
        $this->routeTo = 'W';
        $out = $this->runA($a, [self::b()], ['b1' => fn() => 'B-ANSWER']);
        self::assertTrue($out['success'], (string) ($out['error'] ?? ''));
        self::assertStringContainsString('W', $this->call('d')['instructions'], 'W is on the menu');
        self::assertSame([], array_filter($this->calls, fn($c) => $c['name'] === 'x'));
        self::assertSame('B-ANSWER', $out['output']);
    }

    /** Review fix: a Workflow node beside two agents right after Start runs (it used to be dropped, the Output waited forever). */
    public function testAWorkflowNodeBesideParallelAgentsAfterStartRuns(): void
    {
        set_time_limit(20);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'p1'), self::agent(3, 'p2'),
            [4, 'workflow', 'W', ['workflow_id' => 20]], [5, 'output', 'Out']], [[1, 2], [1, 3], [1, 4], [2, 5], [3, 5], [4, 5]]);
        $out = $this->runA($a, [self::b()], ['b1' => fn() => 'B-ANSWER']);
        set_time_limit(0);
        self::assertTrue($out['success'], (string) ($out['error'] ?? ''));
        self::assertStringContainsString('B-ANSWER', (string) $out['output']);
    }

    /** Review fix: [user_prompt] inside B is what W received, without B's Start documents. */
    public function testBStartDocumentsDoNotEnterUserPrompt(): void
    {
        $b = WorkflowNodeGraphTest::wf(20, 'B', WorkflowNodeGraphTest::g([[1, 'start', 'Start',
            ['documents' => [['storage' => 'local', 'id' => 'd1', 'name' => 'guide.md']]]],
            self::agent(2, 'b1', 'Q=[user_prompt]'), [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 4]]);
        $this->runA($a, [$b], []);
        $call = $this->call('b1');
        self::assertStringStartsWith('Q=A-PROMPT', $call['instructions']);
        self::assertStringNotContainsString('guide.md', $call['instructions']);
        self::assertStringContainsString('guide.md', $call['input'], "the documents still reach B's first node");
    }

    /** Review fix: a nested workflow falls back to its enclosing workflow's input, not A's prompt. */
    public function testANestedEntryFallsBackToTheEnclosingInput(): void
    {
        $c = WorkflowNodeGraphTest::wf(30, 'C', WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'c1', 'Q=[user_prompt]'),
            [3, 'output', 'Out']], [[1, 2], [2, 3]], 30));
        $b = WorkflowNodeGraphTest::wf(20, 'B', WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'b0'),
            [3, 'workflow', 'V', ['workflow_id' => 30]], [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]], 20));
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $this->runA($a, [$b, $c], ['a1' => fn() => 'FROM-A1', 'b0' => fn() => '']);
        self::assertStringStartsWith('Q=FROM-A1', $this->call('c1')['instructions']);
    }

    /** Review coverage: B's first nodes run in parallel; each sees W's input, and A's later node sees A's prompt again. */
    public function testParallelNodesInBSeeTheEntryInputAndAGetsItsPromptBack(): void
    {
        $b = WorkflowNodeGraphTest::wf(20, 'B', WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'b1', 'Q=[user_prompt]'),
            self::agent(3, 'b2', 'Q=[user_prompt]'), [4, 'output', 'Out']], [[1, 2], [1, 3], [2, 4], [3, 4]], 20));
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            self::agent(4, 'a4', 'A=[user_prompt]'), [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5]]);
        $out = $this->runA($a, [$b], ['a1' => fn() => 'FROM-A1']);
        self::assertTrue($out['success'], (string) ($out['error'] ?? ''));
        self::assertStringContainsString('Q=FROM-A1', $this->call('b1')['instructions']);
        self::assertStringContainsString('Q=FROM-A1', $this->call('b2')['instructions']);
        self::assertStringStartsWith('A=A-PROMPT', $this->call('a4')['instructions']);
    }

    /** Spec "The node passes on" / entry: what the Workflow node received, data and files too, not only its text. */
    public function testTheEntryPassesOnItsLoneSendersDataAndFiles(): void
    {
        $runner = new GraphWorkflowRunner($this->pdo, Mockery::mock(AgentRepository::class), Mockery::mock(AgentRunner::class),
            Mockery::mock(WorkflowGraphRepository::class), ['workflow_runs_dir' => $this->runsDir]);
        $entry = ['id' => 500000001, 'node_type' => 'passthrough', 'config' => ['role' => 'entry', 'name' => 'W']];
        $set = function (string $prop, array $value) use ($runner) {
            $r = new \ReflectionProperty(GraphWorkflowRunner::class, $prop);
            $r->setAccessible(true);
            $r->setValue($runner, $value);
        };
        $set('graphNodes', [5 => ['id' => 5, 'node_type' => 'code', 'config' => ['name' => 'Pick']], 500000001 => $entry]);
        $files = [['name' => 'a.pdf', 'ref' => 'node-output:/r/a.pdf', 'type' => 'application/pdf']];
        $set('nodeOutputs', [5 => ['output' => 'picked', 'agent_name' => 'Pick',
            'envelope' => ['text' => 'picked', 'data' => ['k' => 1], 'files' => $files]]]);
        $m = new \ReflectionMethod(GraphWorkflowRunner::class, 'executePassthroughNode');
        $m->setAccessible(true);
        $out = $m->invoke($runner, $entry, [['from_node_id' => 5, 'to_node_id' => 500000001]], [5], 'A-PROMPT');
        self::assertSame('picked', $out['output']);
        self::assertSame(['text' => 'picked', 'data' => ['k' => 1], 'files' => $files], $out['envelope'] ?? null);
    }
}
