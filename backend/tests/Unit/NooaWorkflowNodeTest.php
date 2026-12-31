<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Agent;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\NOOAGenerator;
use AgentTeam\Services\ParallelAgentExecutor;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowNodeGraph;
use AgentTeam\Services\WorkflowRepository;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PDO;
use PHPUnit\Framework\TestCase;

/**
 * NOOA compiles Workflow nodes: the same A and B give the server runner's answer (agents stubbed on both sides),
 * in the single file, with agents in separate files and as A2A. fixtures/compiler/nooa_workflow_probe.py runs the
 * whole compiled program.
 */
final class NooaWorkflowNodeTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private const FORMS = ['single', 'modular', 'a2a'];

    /** An inline agent node row: [id, type, name, config]. */
    private static function agent(int $id, string $name, string $instructions = 'Do it.', array $extra = []): array
    {
        return [$id, 'agent', $name, array_merge(['agent_name' => $name, 'instructions' => $instructions,
            'agent_provider' => 'claude', 'model' => 'm', 'tools' => []], $extra)];
    }

    private static function dispatcher(int $id, string $name): array
    {
        return self::agent($id, $name, "Route it, {$name}.", ['agent_type' => 'dispatcher', 'settings' => ['routing_mode' => 'llm']]);
    }

    private static function g(array $nodes, array $links, int $wf = 1): array
    {
        return WorkflowNodeGraphTest::g($nodes, $links, $wf);
    }

    private static function wf(int $id, string $name, array $nodes, array $links): array
    {
        return WorkflowNodeGraphTest::wf($id, $name, self::g($nodes, $links, $id));
    }

    private static function expand(array $a, array $wfs): array
    {
        return WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7], WorkflowNodeGraphTest::loader($wfs));
    }

    private static function db(): PDO
    {
        $pdo = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $pdo->sqliteCreateFunction('NOW', fn() => date('Y-m-d H:i:s'), 0);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE agent_workflow_executions (id INTEGER PRIMARY KEY, workflow_id INTEGER, user_id INTEGER,
            input_variables TEXT, status TEXT, output TEXT, error_message TEXT, response_time_ms INTEGER, started_at TEXT, completed_at TEXT)');
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT)');
        return $pdo;
    }

    private static function reply(array $replies, array &$count, string $name, string $instructions): string
    {
        $n = $count[$name] = ($count[$name] ?? 0) + 1;
        $said = $replies[$name] ?? "answer of {$name}";
        if (is_array($said)) {
            $said = $said[$n - 1];
        }
        return str_replace(['{instructions}', '{n}'], [explode("\n", $instructions)[0], (string) $n], $said);
    }

    /** The server runner on the expanded graph: ['answer' => ?string, 'error' => ?string]. A dispatcher's reply is its route. */
    private function server(array $graph, array $replies): array
    {
        $dir = sys_get_temp_dir() . '/nooawf_server_' . bin2hex(random_bytes(4));
        mkdir($dir);
        $start = array_values(array_filter($graph['nodes'], fn($n) => $n['node_type'] === 'start'))[0];
        $repo = Mockery::mock(WorkflowGraphRepository::class);
        $repo->shouldReceive('findStartNode')->andReturn($start);
        $repo->shouldReceive('getGraph')->andReturn($graph);
        $count = [];
        $agents = Mockery::mock(AgentRunner::class);
        $agents->shouldReceive('run')->andReturnUsing(function (Agent $agent, string $input) use ($replies, &$count) {
            $said = self::reply($replies, $count, $agent->getName(), (string) $agent->getInstructions());
            if ($agent->getAgentType() === 'dispatcher') {
                return ['success' => true, 'pending_client_tool_call' => true, 'usage' => [],
                    'pending_tool_calls' => [['name' => 'route_to', 'input' => ['target' => $said, 'notes' => '']]]];
            }
            return ['success' => true, 'text' => $said, 'usage' => []];
        });
        $tools = Mockery::mock(\Quantis\AIPortfolioAssistant\Services\ToolsManager::class);
        $tools->shouldReceive('getToolDefinitions')->andReturn([]);
        $agents->shouldReceive('getToolsManager')->andReturn($tools);
        $pdo = self::db();
        $say = function (string $name, string $instructions) use ($replies, &$count): string {
            return self::reply($replies, $count, $name, $instructions);
        };
        $agents->shouldReceive('createParallelExecutor')->andReturnUsing(fn() => new class($agents, $pdo, $say)
            extends ParallelAgentExecutor {
            public function __construct($runner, $db, private \Closure $say)
            {
                parent::__construct($runner, $db, [], false);
            }
            protected function dispatchChunk(array $chunk): array
            {
                $out = [];
                foreach ($chunk as $k => $state) {
                    $text = ($this->say)($state['agent']->getName(), (string) $state['agent']->getInstructions());
                    $out[$k] = ['success' => true, 'parsed' => ['text' => $text, 'tool_calls' => [], 'usage' => null]];
                }
                return $out;
            }
        });
        $agentRepo = Mockery::mock(AgentRepository::class);
        $agentRepo->shouldReceive('findById')->andReturn(null);
        $runner = new GraphWorkflowRunner($pdo, $agentRepo, $agents, $repo, ['workflow_runs_dir' => $dir]);
        $prev = ini_set('error_log', $dir . '/php.log');
        try {
            $out = $runner->run(new Workflow(['id' => 1, 'name' => 'A']), 7, ['prompt' => 'A-PROMPT']);
        } finally {
            ini_set('error_log', (string) $prev);
            foreach (glob($dir . '/*') ?: [] as $f) {
                @unlink($f);
            }
            @rmdir($dir);
        }
        return $out['success'] ? ['answer' => (string) $out['output'], 'error' => null]
            : ['answer' => null, 'error' => (string) $out['output']];
    }

    private function generator(array $graph): NOOAGenerator
    {
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn(new Workflow(['id' => 1, 'name' => 'A', 'user_id' => '7']));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn($graph);
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        return new NOOAGenerator(self::db(), $wfRepo, $graphRepo, $agentRepo, '/nonexistent');
    }

    /** The compiled files of $form, by path (the single file is "program.py"). */
    private function compile(array $graph, string $form): array
    {
        $gen = $this->generator($graph);
        $out = match ($form) {
            'single' => $gen->generate(1, '7'),
            'modular' => $gen->generatePackage(1, '7'),
            'a2a' => $gen->generateA2A(1, '7'),
        };
        return $form === 'single' ? ['program.py' => $out['code']] + array_column($out['package_files'], 'code', 'path')
            : array_column($out['files'], 'code', 'path');
    }

    private function compiled(array $files, string $form, array $replies, array $spec = []): array
    {
        $dir = sys_get_temp_dir() . '/nooawf_' . bin2hex(random_bytes(4));
        mkdir($dir);
        foreach ($files as $path => $code) {
            @mkdir(dirname("$dir/$path"), 0777, true);
            file_put_contents("$dir/$path", $code);
        }
        $target = $form === 'single' ? "$dir/program.py" : $dir;
        $python = getenv('NOOA_TEST_PYTHON') ?: 'python3';
        exec(escapeshellarg($python) . ' ' . escapeshellarg(dirname(__DIR__) . '/fixtures/compiler/nooa_workflow_probe.py') . ' '
            . escapeshellarg($target) . ' ' . escapeshellarg(json_encode((object) ($spec + ['replies' => (object) $replies])))
            . " 2>$dir/stderr.log", $out, $rc);
        $log = (string) @file_get_contents("$dir/stderr.log");
        exec('rm -rf ' . escapeshellarg($dir));
        self::assertSame(0, $rc, $form . ': ' . $log);
        return json_decode((string) end($out), true);
    }

    /** The server's answer (or failure message) is every compiled form's. Returns the compiled runs, by form. */
    private function assertAsServer(array $graph, array $replies, array $forms = self::FORMS): array
    {
        $server = $this->server($graph, $replies);
        $runs = [];
        foreach ($forms as $form) {
            $run = $this->compiled($this->compile($graph, $form), $form, $replies);
            self::assertSame($server, ['answer' => $run['answer'], 'error' => $run['error']], $form);
            $runs[$form] = $run;
        }
        return $runs + ['server' => $server];
    }

    private static function call(array $run, string $name, int $nth = 0): array
    {
        return array_values(array_filter($run['calls'], fn($c) => $c['name'] === $name))[$nth];
    }

    /** B(20): Start → Writer → Out. */
    private static function b(string $instructions = 'B [user_prompt]'): array
    {
        return self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'Writer', $instructions), [3, 'output', 'Out']],
            [[1, 2], [2, 3]]);
    }

    public function testBUsedTwiceAndAnAgentNameSharedWithA(): void
    {
        $a = self::g([[1, 'start', 'Start'], self::agent(2, 'Writer', 'A writes.'), [3, 'workflow', 'W1', ['workflow_id' => 20]],
            [4, 'workflow', 'W2', ['workflow_id' => 20]], self::agent(5, 'Editor'), [6, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4], [4, 6]]);
        $graph = self::expand($a, [self::b()]);
        $runs = $this->assertAsServer($graph, ['Writer' => '<{n} {instructions}>']);
        self::assertSame('<3 B <2 B <1 A writes.>>>', $runs['server']['answer']);
        foreach (self::FORMS as $form) {
            self::assertStringStartsWith('B <1 A writes.>', self::call($runs[$form], 'Writer', 1)['instructions'], $form);
            self::assertStringContainsString('Original user request: "<1 A writes.>"', self::call($runs[$form], 'Writer', 1)['input'], $form);
            self::assertStringContainsString('Original user request: "<2 B <1 A writes.>>"', self::call($runs[$form], 'Writer', 2)['input'], $form);
        }
        // Three Writers, three of everything: classes, files, servers.
        $files = array_keys($this->compile($graph, 'a2a'));
        self::assertCount(3, preg_grep('#^servers/\d+_writer\.py$#', $files));
        self::assertCount(3, preg_grep('#^agents/(node_\d+_)?writer\.py$#', $files));
    }

    public function testBsOutputWithSeveralParentsAndASingleParentAfterIt(): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'b1', 'b1 [user_prompt]'), self::agent(3, 'b2'), [4, 'output', 'Out']],
            [[1, 2], [1, 3], [2, 4], [3, 4]]);
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $runs = $this->assertAsServer(self::expand($a, [$b]), ['b1' => '{instructions}', 'b2' => 'two']);
        self::assertSame("## 📄 b1\n\nb1 A-PROMPT\n\n---\n\n## 📄 b2\n\ntwo", $runs['server']['answer']);
    }

    public function testADispatcherInAChoosesTheWorkflowNode(): void
    {
        $a = self::g([[1, 'start', 'Start'], self::dispatcher(2, 'd'), self::agent(3, 'x'), [4, 'workflow', 'W', ['workflow_id' => 20]],
            [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]]);
        $runs = $this->assertAsServer(self::expand($a, [self::b()]), ['d' => 'W', 'Writer' => '{instructions}']);
        self::assertSame('B A-PROMPT', $runs['server']['answer']);
    }

    public function testADispatcherInBThatDoesNotRouteFailsTheRunNamingB(): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::dispatcher(2, 'd'), self::agent(3, 'b_out'), [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $runs = $this->assertAsServer(self::expand($a, [$b]), ['d' => 'nobody']);
        self::assertSame('Workflow "B" failed at "d": dispatcher "d" did not route the request. '
            . 'Expected a route_to call with target in [b_out].', $runs['server']['error']);
    }

    public function testAStopLineInBFailsTheRunNamingB(): void
    {
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'a3'), [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $runs = $this->assertAsServer(self::expand($a, [self::b()]), ['Writer' => "Looked.\nSTOP: no data"]);
        self::assertSame('Workflow "B" failed at "Writer": STOP: no data', $runs['server']['error']);
        foreach (self::FORMS as $form) {
            self::assertSame(['Writer'], array_column($runs[$form]['calls'], 'name'), $form);
        }
    }

    public function testBEndingWithoutItsOutputFailsTheRun(): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::dispatcher(2, 'd'), self::agent(3, 'b_out'), self::agent(4, 'b_side'),
            [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5]]);
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'a3'), [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $runs = $this->assertAsServer(self::expand($a, [$b]), ['d' => 'b_side']);
        self::assertSame('Workflow "B" ended at "b_side" without reaching its Output', $runs['server']['error']);
    }

    public function testNestedWorkflows(): void
    {
        $c = self::wf(30, 'C', [[1, 'start', 'Start'], self::agent(2, 'c1', 'c1 [user_prompt]'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'b0', 'b0 [user_prompt]'), [3, 'workflow', 'V', ['workflow_id' => 30]],
            self::agent(4, 'b9', 'b9 [user_prompt]'), [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5], [3, 5]]);
        $a = self::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $runs = $this->assertAsServer(self::expand($a, [$b, $c]), ['a1' => 'FROM-A1', 'b0' => '{instructions}',
            'c1' => '{instructions}', 'b9' => '{instructions}']);
        self::assertStringContainsString('c1 b0 FROM-A1', $runs['server']['answer']);
        self::assertStringContainsString('b9 FROM-A1', $runs['server']['answer']);
    }

    public function testBStartDocumentsReachBsFirstNodeAndNotTheUserRequest(): void
    {
        $doc = sys_get_temp_dir() . '/nooawf_guide_' . bin2hex(random_bytes(4)) . '.md';
        file_put_contents($doc, 'THE GUIDE');
        $b = self::wf(20, 'B', [[1, 'start', 'Start', ['documents' => [['name' => 'guide.md', 'path' => $doc]]]],
            self::agent(2, 'b1', 'Q [user_prompt]'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
        $graph = self::expand($a, [$b]);
        $run = $this->compiled($this->compile($graph, 'single'), 'single', ['b1' => '{instructions}']);
        @unlink($doc);
        self::assertSame('Q A-PROMPT', $run['answer']);
        self::assertStringContainsString("## Attached Documents\n\n### guide.md\n```\nTHE GUIDE\n```\n\n\n---\n\nA-PROMPT", $run['calls'][0]['input']);
        self::assertStringContainsString('Original user request: "A-PROMPT"', $run['calls'][0]['input']);
    }

    public function testACodeNodeInBReadsTheEntrysRequest(): void
    {
        $code = "def run(input, call_tool):\n    return 'code saw ' + str(input)";
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], [2, 'code', 'Shout', ['code' => $code]], [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = self::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $graph = self::expand($a, [$b]);
        foreach (['single', 'modular'] as $form) {
            $run = $this->compiled($this->compile($graph, $form), $form, ['a1' => 'FROM-A1']);
            self::assertSame('code saw FROM-A1', $run['answer'], $form);
        }
        try {
            $this->compile($graph, 'a2a');
            self::fail('A2A has no code node');
        } catch (\RuntimeException $e) {
            self::assertStringStartsWith("Code node 'Shout' of the workflow 'B' used as a step", $e->getMessage());
        }
    }

    public function testAFailedPlaybookInBNamesB(): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'b1'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
        $graph = self::expand($a, [$b]);
        foreach ($graph['nodes'] as &$n) {   // b1 becomes a playbook without exits: a failed one fails the run
            if (($n['config']['name'] ?? '') === 'b1') {
                $n['node_type'] = 'playbook';
                $n['config'] = ['type' => 'playbook', 'name' => 'PB', 'playbook' => "Title: T\nInstructions: do it", 'agent_provider' => 'claude', 'model' => 'm']
                    + array_intersect_key($n['config'], array_flip(['host_id', 'path', 'workflow_name', 'prompt_from']));
            }
        }
        unset($n);
        foreach (self::FORMS as $form) {
            $run = $this->compiled($this->compile($graph, $form), $form, [], ['playbook' => 'failed']);
            self::assertSame('Workflow "B" failed at "PB": playbook node failed: status:failed', $run['error'], $form);
        }
    }

    public function testTheReadmeNamesTheWorkflowsCompiledIn(): void
    {
        $a = self::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']], [[1, 2], [2, 4]]);
        foreach (self::FORMS as $form) {
            $readme = $this->compile(self::expand($a, [self::b()]), $form)['README.md'];
            self::assertStringContainsString('## Workflows compiled in', $readme, $form);
            self::assertStringContainsString('To pick up later changes to "B", compile "A" again.', $readme, $form);
            self::assertStringContainsString('1. **W** -- starts the workflow "B", used as a step.', $readme, $form);
        }
    }

    public function testAWorkflowWithoutWorkflowNodesHasNothingOfThem(): void
    {
        $graph = self::g([[1, 'start', 'Start'], self::agent(2, 'a', 'Q [user_prompt]'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        foreach (self::FORMS as $form) {
            $all = implode("\n", $this->compile($graph, $form));
            self::assertDoesNotMatchRegularExpression('/WorkflowSteps|prompt_from|_USER_PROMPT|STEP_EVENTS|compiled in\b.*##/', $all, $form);
        }
    }
}
