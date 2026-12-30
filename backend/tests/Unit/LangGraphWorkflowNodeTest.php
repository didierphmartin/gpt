<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Agent;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowNodeGraph;
use AgentTeam\Services\WorkflowRepository;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PDO;
use PHPUnit\Framework\TestCase;

/**
 * A compiled LangGraph program with Workflow nodes answers as the server runner does for the same A and B. Both
 * run the expanded graph with the same fake model (server: a stubbed AgentRunner; compiled: a stand-in
 * langchain_openai, fixtures/lg_fake_model). Instructions carry the rules: NAME=<name>, Q=[user_prompt]=Q,
 * STOPNOW, ROUTE:<target>.
 */
final class LangGraphWorkflowNodeTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';

    private string $dir;
    /** @var list<array{name:string,system:string,input:string}> the compiled program's model turns */
    private array $calls = [];
    private array $events = [];
    private array $files = [];

    private static function python(): string
    {
        return getenv('LANGGRAPH_TEST_PYTHON') ?: self::VENV;
    }

    protected function setUp(): void
    {
        $this->dir = sys_get_temp_dir() . '/lgnested_' . bin2hex(random_bytes(4));
        mkdir($this->dir);
    }

    protected function tearDown(): void
    {
        exec('rm -rf ' . escapeshellarg($this->dir));
        Mockery::close();
    }

    private static function db(): PDO
    {
        $pdo = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $pdo->sqliteCreateFunction('NOW', fn() => date('Y-m-d H:i:s'), 0);
        $pdo->exec('CREATE TABLE agent_workflow_executions (id INTEGER PRIMARY KEY, workflow_id INTEGER, user_id INTEGER,
            input_variables TEXT, status TEXT, output TEXT, error_message TEXT, response_time_ms INTEGER, started_at TEXT, completed_at TEXT)');
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT)');
        return $pdo;
    }

    private static function agent(int $id, string $name, string $rules = '', array $extra = []): array
    {
        return [$id, 'agent', $name, array_merge(['agent_name' => $name, 'instructions' => trim("NAME={$name}. Q=[user_prompt]=Q {$rules}"),
            'agent_provider' => 'openai', 'model' => 'gpt-test', 'tools' => []], $extra)];
    }

    private static function wf(int $id, string $name, array $nodes, array $edges): array
    {
        return WorkflowNodeGraphTest::wf($id, $name, WorkflowNodeGraphTest::g($nodes, $edges, $id));
    }

    private static function expand(array $a, array $wfs): array
    {
        return WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7], WorkflowNodeGraphTest::loader($wfs));
    }

    /** The server's answer (output, or its failure line), its stubbed agents following the same rules. */
    private function server(array $graph): string
    {
        $start = array_values(array_filter($graph['nodes'], fn($n) => $n['node_type'] === 'start' && (int) $n['workflow_id'] === 1))[0];
        $repo = Mockery::mock(WorkflowGraphRepository::class);
        $repo->shouldReceive('findStartNode')->andReturn($start);
        $repo->shouldReceive('getGraph')->andReturn($graph);
        $reply = function (string $system): string {
            if (str_contains($system, 'STOPNOW')) return "Looked.\nSTOP: no data";
            preg_match('/NAME=(\w+)/', $system, $n);
            preg_match('/Q=(.*?)=Q/s', $system, $q);
            return $n[1] . '{' . ($q[1] ?? '') . '}';
        };
        $agents = Mockery::mock(AgentRunner::class);
        $agents->shouldReceive('run')->andReturnUsing(function (Agent $agent) use ($reply) {
            $system = (string) $agent->getInstructions();
            if ($agent->getAgentType() === 'dispatcher' && preg_match('/ROUTE:(\w+)/', $system, $m)) {
                return ['success' => true, 'pending_client_tool_call' => true, 'usage' => null,
                    'pending_tool_calls' => [['name' => 'route_to', 'input' => ['target' => $m[1], 'notes' => '']]]];
            }
            return ['success' => true, 'text' => $reply($system), 'usage' => null];
        });
        $tools = Mockery::mock(\Quantis\AIPortfolioAssistant\Services\ToolsManager::class);
        $tools->shouldReceive('getToolDefinitions')->andReturn([]);
        $agents->shouldReceive('getToolsManager')->andReturn($tools);
        $agentRepo = Mockery::mock(AgentRepository::class);
        $agentRepo->shouldReceive('findById')->andReturn(null);
        $runner = new GraphWorkflowRunner(self::db(), $agentRepo, $agents, $repo, ['workflow_runs_dir' => $this->dir . '/server']);
        $prev = ini_set('error_log', $this->dir . '/php.log');
        try {
            $out = $runner->run(new Workflow(['id' => 1, 'name' => 'A']), 7, ['prompt' => 'A-PROMPT']);
        } finally {
            ini_set('error_log', (string) $prev);
        }
        return (string) $out['output'];
    }

    private function generate(array $graph, string $form, string $orchestration = 'workflow'): array
    {
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn(new Workflow(['id' => 1, 'name' => 'A', 'user_id' => '7', 'orchestration' => $orchestration]));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn($graph);
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        return (new LangGraphGenerator(self::db(), $wfRepo, $graphRepo, $agentRepo))
            ->generate(1, '7', match ($form) { 'modular' => ['modular' => true], 'a2a' => ['a2a' => true], default => [] });
    }

    /** The compiled program's answer: its output, or the error it raised. */
    private function compiled(array $graph, string $form): string
    {
        if (!is_executable(self::python())) {
            self::markTestSkipped('runner venv python missing (' . self::python() . ')');
        }
        $gen = $this->generate($graph, $form);
        $root = $this->dir . "/{$form}_" . bin2hex(random_bytes(3));
        mkdir($root);
        $files = isset($gen['files']) ? $gen['files']
            : array_merge([['path' => 'workflow.py', 'code' => $gen['code']]], $gen['package_files']);
        $this->files = array_column($files, 'code', 'path');
        foreach ($files as $f) {
            @mkdir(dirname("$root/{$f['path']}"), 0777, true);
            file_put_contents("$root/{$f['path']}", isset($f['encoding']) ? base64_decode($f['code']) : $f['code']);
        }
        $env = ['OPENAI_API_KEY' => 'x', 'RUNS_DIR' => "$root/runs", 'FAKE_CALLS' => "$root/calls.jsonl",
            'PYTHONPATH' => __DIR__ . '/../fixtures/lg_fake_model', 'A2A_BASE_PORT' => (string) random_int(21000, 40000)];
        $cmd = 'cd ' . escapeshellarg($root) . ' && ';
        foreach ($env as $k => $v) $cmd .= $k . '=' . escapeshellarg($v) . ' ';
        $cmd .= escapeshellarg(self::python()) . ' ' . escapeshellarg(__DIR__ . '/../fixtures/lg_nested_probe.py') . " $form " . escapeshellarg($root) . ' 2>&1';
        exec($cmd, $out, $rc);
        self::assertSame(0, $rc, implode("\n", $out));
        $result = json_decode(substr((string) end($out), 7), true);
        $this->calls = array_map(fn($l) => json_decode($l, true), is_file("$root/calls.jsonl") ? file("$root/calls.jsonl") : []);
        $this->events = $result['events'];
        unset($out);
        return (string) ($result['error'] ?? $result['output']);
    }

    /** @return array<string,array{string}> */
    public static function forms(): array
    {
        return ['single file' => ['single'], 'modular' => ['modular'], 'a2a' => ['a2a']];
    }

    /** B used twice, and A and B each have an agent named Writer. */
    private static function twice(): array
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'Writer'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'Writer'), [3, 'workflow', 'W1', ['workflow_id' => 20]],
            [4, 'workflow', 'W2', ['workflow_id' => 20]], self::agent(5, 'Last'), [6, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4], [4, 5], [5, 6]]);
        return self::expand($a, [$b]);
    }

    /** @dataProvider forms */
    public function testBUsedTwiceWithASharedAgentNameAnswersAsTheServer(string $form): void
    {
        $g = self::twice();
        $server = $this->server($g);
        self::assertSame('Last{A-PROMPT}', $server);
        self::assertSame($server, $this->compiled($g, $form));
        $writers = array_values(array_filter($this->calls, fn($c) => $c['name'] === 'Writer'));
        self::assertCount(3, $writers);
        // [user_prompt] and the "Original user request" line: what each entry received, never A's prompt.
        self::assertStringContainsString('Q=Writer{A-PROMPT}=Q', $writers[1]['system']);
        self::assertStringContainsString('Original user request: "Writer{A-PROMPT}"', $writers[1]['input']);
        self::assertStringContainsString('Q=Writer{Writer{A-PROMPT}}=Q', $writers[2]['system']);
        self::assertStringContainsString('Original user request: "Writer{Writer{A-PROMPT}}"', $writers[2]['input']);
    }

    /** @dataProvider forms */
    public function testANestedWorkflowAnswersAsTheServer(string $form): void
    {
        $c = self::wf(30, 'C', [[1, 'start', 'Start'], self::agent(2, 'Inner'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'Pre'), [3, 'workflow', 'V', ['workflow_id' => 30]],
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $g = self::expand($a, [$b, $c]);
        $server = $this->server($g);
        self::assertSame('Inner{Pre{A-PROMPT}}', $server);
        self::assertSame($server, $this->compiled($g, $form));
    }

    /** @dataProvider forms */
    public function testADispatcherInAChoosesTheWorkflowNode(string $form): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'Writer'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'],
            self::agent(2, 'Triage', 'ROUTE:W', ['agent_type' => 'dispatcher', 'settings' => ['routing_mode' => 'llm']]),
            self::agent(3, 'Other'), [4, 'workflow', 'W', ['workflow_id' => 20]], [5, 'output', 'Out']],
            [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]]);
        $g = self::expand($a, [$b]);
        $server = $this->server($g);
        self::assertSame('Writer{A-PROMPT}', $server);
        self::assertSame($server, $this->compiled($g, $form));
        self::assertNotContains('Other', array_column($this->calls, 'name'));
    }

    /** @dataProvider forms */
    public function testAFailureInBNamesTheWorkflowAndTheNode(string $form): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'Writer', 'STOPNOW'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'Last'),
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $g = self::expand($a, [$b]);
        $server = $this->server($g);
        self::assertSame('Workflow "B" failed at "Writer": STOP: no data', $server);
        $compiled = $this->compiled($g, $form);
        if ($form === 'a2a') {   // over A2A only the task's failure reaches the orchestrator, not the node's line
            self::assertStringStartsWith('Workflow "B" failed at "Writer": agent \'Writer\' task ', $compiled);
        } else {
            self::assertSame($server, $compiled);
        }
        self::assertNotContains('Last', array_column($this->calls, 'name'));
    }

    /** @dataProvider forms */
    public function testBEndingWithoutReachingItsOutputFailsTheRun(string $form): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'],
            self::agent(2, 'Triage', 'ROUTE:Side', ['agent_type' => 'dispatcher', 'settings' => ['routing_mode' => 'llm']]),
            self::agent(3, 'Main'), self::agent(4, 'Side'), [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'Last'),
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $g = self::expand($a, [$b]);
        $server = $this->server($g);
        self::assertSame('Workflow "B" ended at "Side" without reaching its Output', $server);
        self::assertSame($server, $this->compiled($g, $form));
        self::assertNotContains('Last', array_column($this->calls, 'name'));
    }

    /** @dataProvider forms */
    public function testAnOutputOfBWithSeveralParentsIsTheOutputRule(string $form): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'One'), self::agent(3, 'Two'), [4, 'output', 'Out']],
            [[1, 2], [1, 3], [2, 4], [3, 4]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        self::assertSame("## One\n\nOne{A-PROMPT}\n\n---\n\n## Two\n\nTwo{A-PROMPT}", $this->compiled(self::expand($a, [$b]), $form));
    }

    /** @return array<string,array{string}> */
    public static function inProcess(): array
    {
        return ['single file' => ['single'], 'modular' => ['modular']];
    }

    /** @dataProvider inProcess */
    public function testACodeNodeInBReadsTheEntryInputAsUserPromptAndEventsCarryTheHost(string $form): void
    {
        // No parent of the code node but the entry, so input is the entry's text; a loop-free B.
        $code = "def run(input, call_tool):\n    return {'route': 'next', 'output': 'CODE:' + input}\n";
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], [2, 'code', 'Calc', ['code' => $code, 'exits' => ['next'], 'tools' => []]],
            [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'First'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        self::assertSame('CODE:First{A-PROMPT}', $this->compiled(self::expand($a, [$b]), $form));
        $seen = array_map(fn($e) => [$e['type'], $e['role'] ?? null, $e['host_id'], $e['path']], $this->events);
        self::assertContains(['node_start', 'entry', 3, ['W']], $seen);
        self::assertContains(['node_complete', 'exit', 3, ['W']], $seen);
        self::assertContains(['node_complete', null, 3, ['W']], $seen);
    }

    public function testBsStartDocumentsArePackagedAndStayOutOfUserPrompt(): void
    {
        file_put_contents($this->dir . '/guide.md', 'GUIDE-TEXT');
        $b = self::wf(20, 'B', [[1, 'start', 'Start', ['documents' => [['name' => 'guide.md', 'path' => $this->dir . '/guide.md']]]],
            self::agent(2, 'Writer'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        foreach (['single', 'modular', 'a2a'] as $form) {
            self::assertSame('Writer{A-PROMPT}', $this->compiled(self::expand($a, [$b]), $form), $form);
            self::assertStringContainsString('GUIDE-TEXT', $this->calls[0]['input'], $form);
        }
    }

    public function testTheReadmeNamesTheWorkflowsCompiledIn(): void
    {
        foreach (['single', 'modular', 'a2a'] as $form) {
            $gen = $this->generate(self::twice(), $form);
            $readme = array_column($gen['files'] ?? $gen['package_files'], 'code', 'path')['README.md'];
            self::assertStringContainsString("## Workflows compiled in\n\n- `B`\n", $readme, $form);
            self::assertStringContainsString('compile this workflow again', $readme, $form);
            self::assertStringNotContainsString('**W1**', $readme, 'the two ends are not steps');
        }
    }

    public function testASwarmRefusesAWorkflowNodeByName(): void
    {
        $this->expectExceptionMessage('Workflow node "W1": a Workflow node is not supported by the swarm packaging.');
        $this->generate(self::twice(), 'modular', 'swarm');
    }
}
