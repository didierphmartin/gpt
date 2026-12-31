<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Agent;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\MAFGenerator;
use AgentTeam\Services\StartDocumentStore;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowNodeGraph;
use AgentTeam\Services\WorkflowRepository;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PDO;
use PHPUnit\Framework\TestCase;

/**
 * MAF compiles Workflow nodes: for the same A and B, the compiled program (single file, agents in files, A2A) answers
 * as the server runner does. No model: an agent answers from its own instructions (see the stub), so the answer
 * shows which request each node saw and how the results were joined.
 */
final class MafWorkflowNodeTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
    private const FORMS = ['single' => 'generate', 'modular' => 'generatePackage', 'a2a' => 'generateA2A'];

    private string $tmp;
    private ?string $routeTo = null;
    /** @var list<string> agent inputs of the last compiled run, as {role, input} JSON lines */
    private array $compiledCalls = [];

    protected function setUp(): void
    {
        $this->tmp = sys_get_temp_dir() . '/mafwf_' . bin2hex(random_bytes(4));
        mkdir($this->tmp);
    }

    protected function tearDown(): void
    {
        exec('rm -rf ' . escapeshellarg($this->tmp));
        Mockery::close();
    }

    // ---- graphs ------------------------------------------------------------

    /** An inline agent; its instructions drive both stubs. $does: ROUTE=x; | BOOM | STOPLINE | '' (answers). */
    private static function agent(int $id, string $name, string $role, string $does = '', bool $inB = false, array $extra = []): array
    {
        return [$id, 'agent', $name, ['agent_name' => $name, 'instructions' => "ROLE={$role}; {$does}" . ($inB ? ' REQ=<<[user_prompt]>>' : ''),
            'agent_provider' => 'openai', 'model' => 'gpt-test', 'tools' => []] + $extra];
    }

    private static function g(array $nodes, array $edges, int $wf = 1): array
    {
        return WorkflowNodeGraphTest::g($nodes, $edges, $wf);
    }

    private static function wfNode(int $id, string $name, int $b): array
    {
        return [$id, 'workflow', $name, ['workflow_id' => $b]];
    }

    /** B: Start -> (Writer, Critic) -> Output. Two parents: the exit joins them under headers. */
    private static function panelB(string $writerDoes = '', array $startExtra = []): array
    {
        return WorkflowNodeGraphTest::wf(20, 'B', self::g([[1, 'start', 'Start', $startExtra], self::agent(2, 'Writer', 'bWriter', $writerDoes, true),
            self::agent(3, 'Critic', 'bCritic', '', true), [4, 'output', 'Out']], [[1, 2], [1, 3], [2, 4], [3, 4]], 20));
    }

    /** A uses B twice and has its own "Writer" between them. */
    private static function twiceA(): array
    {
        return self::g([[1, 'start', 'Start'], self::wfNode(2, 'First', 20), self::agent(3, 'Writer', 'aWriter'),
            self::wfNode(4, 'Second', 20), [5, 'output', 'Out']], [[1, 2], [2, 3], [3, 4], [4, 5]]);
    }

    private static function expand(array $a, array $wfs): array
    {
        return WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7], WorkflowNodeGraphTest::loader($wfs));
    }

    // ---- the server runner -------------------------------------------------

    /** The server's answer for the expanded graph, with the same stub: ['answer' => ...] or ['error' => ...]. */
    private function server(array $graph, string $prompt = 'A-PROMPT'): array
    {
        $pdo = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $pdo->sqliteCreateFunction('NOW', fn() => date('Y-m-d H:i:s'), 0);
        $pdo->exec('CREATE TABLE agent_workflow_executions (id INTEGER PRIMARY KEY, workflow_id INTEGER, user_id INTEGER,
            input_variables TEXT, status TEXT, output TEXT, error_message TEXT, response_time_ms INTEGER, started_at TEXT, completed_at TEXT)');
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT)');
        $reply = function (string $instructions): string {
            preg_match('/ROLE=(\w+);/', $instructions, $role);
            if (str_contains($instructions, 'BOOM')) throw new \RuntimeException("boom happened\nsecond line");
            if (str_contains($instructions, 'STOPLINE')) return "tried\nSTOP: no data";
            return $role[1] . (preg_match('/REQ=<<(.*?)>>/s', $instructions, $q) ? "<{$q[1]}>" : '');
        };
        $repo = Mockery::mock(WorkflowGraphRepository::class);
        $repo->shouldReceive('findStartNode')->andReturn(array_values(array_filter($graph['nodes'], fn($n) => $n['node_type'] === 'start'))[0]);
        $repo->shouldReceive('getGraph')->andReturn($graph);
        $agents = Mockery::mock(AgentRunner::class);
        $agents->shouldReceive('run')->andReturnUsing(function (Agent $agent, string $input) use ($reply) {
            if (preg_match('/ROUTE=(\w+);/', (string) $agent->getInstructions(), $route)) {
                return ['success' => true, 'pending_client_tool_call' => true, 'usage' => ['input_tokens' => 1, 'output_tokens' => 1],
                    'pending_tool_calls' => [['name' => 'route_to', 'input' => ['target' => $route[1], 'notes' => '']]]];
            }
            return ['success' => true, 'text' => $reply((string) $agent->getInstructions()), 'usage' => ['input_tokens' => 1, 'output_tokens' => 1]];
        });
        $tools = Mockery::mock(\Quantis\AIPortfolioAssistant\Services\ToolsManager::class);
        $tools->shouldReceive('getToolDefinitions')->andReturn([]);
        $agents->shouldReceive('getToolsManager')->andReturn($tools);
        $agents->shouldReceive('createParallelExecutor')->andReturnUsing(fn() => new class($agents, $pdo, $reply)
            extends \AgentTeam\Services\ParallelAgentExecutor {
            public function __construct($runner, $db, private \Closure $reply)
            {
                parent::__construct($runner, $db, [], false);
            }
            protected function dispatchChunk(array $chunk): array
            {
                $out = [];
                foreach ($chunk as $k => $state) {
                    try {
                        $out[$k] = ['success' => true, 'parsed' => ['text' => ($this->reply)((string) ($state['messages'][0]['content'] ?? '')),
                            'tool_calls' => [], 'usage' => null]];
                    } catch (\Throwable $e) {
                        $out[$k] = ['success' => false, 'error' => $e->getMessage()];
                    }
                }
                return $out;
            }
        });
        $agentRepo = Mockery::mock(AgentRepository::class);
        $agentRepo->shouldReceive('findById')->andReturn(null);
        $runner = new GraphWorkflowRunner($pdo, $agentRepo, $agents, $repo, ['workflow_runs_dir' => $this->tmp]);
        $prev = ini_set('error_log', $this->tmp . '/php.log');
        try {
            $out = $runner->run(new Workflow(['id' => 1, 'name' => 'A']), 7, ['prompt' => $prompt]);
        } finally {
            ini_set('error_log', (string) $prev);
        }
        return $out['success'] ? ['answer' => (string) $out['output']] : ['error' => (string) $out['output']];
    }

    // ---- the compiled program ----------------------------------------------

    private function generator(array $graph, ?StartDocumentStore $docs = null): MAFGenerator
    {
        $pdo = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $wf = $this->createMock(WorkflowRepository::class);
        $wf->method('findById')->willReturn(new Workflow(['id' => 1, 'name' => 'A', 'user_id' => '7', 'orchestration' => 'workflow']));
        $gr = $this->createMock(WorkflowGraphRepository::class);
        $gr->method('getGraph')->willReturn($graph);
        return new MAFGenerator($pdo, $wf, $gr, $this->createMock(AgentRepository::class), null, $docs);
    }

    /** Writes the compiled program and returns [folder, path => content]. */
    private function write(array $graph, string $form, ?StartDocumentStore $docs = null): array
    {
        $gen = $this->generator($graph, $docs)->{self::FORMS[$form]}(1, '7');
        $files = array_merge($gen['files'] ?? [['path' => 'workflow.py', 'code' => $gen['code']]], $gen['package_files'] ?? []);
        $dir = "{$this->tmp}/{$form}_" . bin2hex(random_bytes(3));
        foreach ($files as $f) {
            @mkdir(dirname("$dir/{$f['path']}"), 0777, true);
            file_put_contents("$dir/{$f['path']}", ($f['encoding'] ?? '') === 'base64' ? base64_decode($f['code']) : $f['code']);
        }
        return [$dir, array_column($files, 'code', 'path')];
    }

    private function compiled(array $graph, string $form, string $prompt = 'A-PROMPT', ?StartDocumentStore $docs = null): array
    {
        if (!is_executable(self::VENV)) {
            self::markTestSkipped('runner venv missing');
        }
        [$dir] = $this->write($graph, $form, $docs);
        $log = "$dir/calls.jsonl";
        $cmd = 'cd ' . escapeshellarg($dir) . ' && OPENAI_API_KEY=x CALLS_LOG=' . escapeshellarg($log)
            . ' A2A_BASE_PORT=' . random_int(20000, 40000) . ' RUNS_DIR=' . escapeshellarg("$dir/runs")
            . ' PYTHONPATH=' . escapeshellarg(__DIR__ . '/../fixtures/maf_wfnode_stub') . ' ' . escapeshellarg(self::VENV) . ' '
            . escapeshellarg(__DIR__ . '/../fixtures/maf_wfnode_probe.py') . " {$form} " . escapeshellarg($dir) . ' ' . escapeshellarg($prompt) . ' 2>&1';
        exec($cmd, $out, $rc);
        $this->compiledCalls = is_file($log) ? file($log, FILE_IGNORE_NEW_LINES) : [];
        $line = array_values(array_filter($out, fn($l) => str_starts_with($l, 'RESULT=')));
        self::assertNotEmpty($line, implode("\n", $out));
        return json_decode(substr($line[0], 7), true);
    }

    public static function forms(): array
    {
        return ['single' => ['single'], 'modular' => ['modular'], 'a2a' => ['a2a']];
    }

    /** @return array{role:string,input:string}[] the compiled run's calls of one role */
    private function inputsOf(string $role): array
    {
        return array_values(array_filter(array_map(fn($l) => json_decode($l, true), $this->compiledCalls), fn($c) => $c['role'] === $role));
    }

    // ---- tests -------------------------------------------------------------

    /** @dataProvider forms */
    public function testTheSameBTwiceAndASharedAgentNameAnswerAsTheServer(string $form): void
    {
        $graph = self::expand(self::twiceA(), [self::panelB()]);
        $server = $this->server($graph);
        self::assertStringContainsString("## 📄 Writer\n\nbWriter<aWriter>", $server['answer'] ?? '', json_encode($server));
        self::assertSame($server, $this->compiled($graph, $form));
        // Each use of B saw its own entry's input, never A's prompt.
        $seen = array_map(fn($c) => strtok($c['input'], "\n"), $this->inputsOf('bCritic'));
        sort($seen);
        self::assertSame(['Original user request: "A-PROMPT"', 'Original user request: "aWriter"'], $seen);
    }

    /** @dataProvider forms */
    public function testADispatcherRoutesToAWorkflowNode(string $form): void
    {
        $a = self::g([[1, 'start', 'Start'], self::agent(2, 'Triage', 'triage', 'ROUTE=Panel;', false, ['agent_type' => 'dispatcher']),
            self::wfNode(3, 'Panel', 20), self::agent(4, 'Other', 'other'), [5, 'output', 'Out']],
            [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]]);
        $graph = self::expand($a, [self::panelB()]);
        $server = $this->server($graph);
        self::assertStringContainsString('bWriter<A-PROMPT>', $server['answer'] ?? '', json_encode($server));
        self::assertSame($server, $this->compiled($graph, $form));
        self::assertSame([], $this->inputsOf('other'));
    }

    /** @dataProvider forms */
    public function testADispatcherInsideBRoutesOrFailsNamingB(string $form): void
    {
        $b = fn(string $to) => WorkflowNodeGraphTest::wf(20, 'B', self::g([[1, 'start', 'Start'],
            self::agent(2, 'Sorter', 'sorter', "ROUTE={$to};", true, ['agent_type' => 'dispatcher']),
            self::agent(3, 'Answer', 'answer', '', true), self::agent(4, 'Aside', 'aside', '', true), [5, 'output', 'Out']],
            [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]], 20));
        $a = self::g([[1, 'start', 'Start'], self::wfNode(2, 'W', 20), [3, 'output', 'Out']], [[1, 2], [2, 3]]);

        $graph = self::expand($a, [$b('Answer')]);
        $server = $this->server($graph);
        self::assertStringContainsString('answer<A-PROMPT>', $server['answer'] ?? '', json_encode($server));
        self::assertSame($server, $this->compiled($graph, $form));
        self::assertTrue($this->inputsOf('answer')[0]['routed'], 'the chosen child is told who routed to it');

        $graph = self::expand($a, [$b('Nowhere')]);
        $expected = ['error' => 'Workflow "B" failed at "Sorter": dispatcher "Sorter" did not route the request. '
            . 'Expected a route_to call with target in [Answer, Aside].'];
        self::assertSame($expected, $this->compiled($graph, $form));
        self::assertSame([], $this->inputsOf('answer'));
    }

    /** @dataProvider forms */
    public function testAFailureInsideBNamesTheWorkflowAndTheNode(string $form): void
    {
        foreach (['BOOM' => 'boom happened', 'STOPLINE' => 'STOP: no data'] as $does => $line) {
            $graph = self::expand(self::twiceA(), [self::panelB($does)]);
            $expected = ['error' => "Workflow \"B\" failed at \"Writer\": {$line}"];
            self::assertSame($expected, $this->server($graph));
            self::assertSame($expected, $this->compiled($graph, $form));
        }
    }

    /** @dataProvider forms */
    public function testBEndingWithoutItsOutputFailsTheRun(string $form): void
    {
        $b = WorkflowNodeGraphTest::wf(20, 'B', self::g([[1, 'start', 'Start'],
            self::agent(2, 'Sorter', 'sorter', 'ROUTE=Aside;', true, ['agent_type' => 'dispatcher']),
            self::agent(3, 'Answer', 'answer', '', true), self::agent(4, 'Aside', 'aside', '', true), [5, 'output', 'Out']],
            [[1, 2], [2, 3], [2, 4], [3, 5]], 20));
        $graph = self::expand(self::g([[1, 'start', 'Start'], self::wfNode(2, 'W', 20), [3, 'output', 'Out']], [[1, 2], [2, 3]]), [$b]);
        $expected = ['error' => 'Workflow "B" ended at "Aside" without reaching its Output'];
        self::assertSame($expected, $this->server($graph));
        self::assertSame($expected, $this->compiled($graph, $form));
    }

    /** @dataProvider forms */
    public function testAWorkflowInsideAWorkflow(string $form): void
    {
        $c = WorkflowNodeGraphTest::wf(30, 'C', self::g([[1, 'start', 'Start'], self::agent(2, 'Writer', 'cWriter', '', true),
            [3, 'output', 'Out']], [[1, 2], [2, 3]], 30));
        $b = WorkflowNodeGraphTest::wf(20, 'B', self::g([[1, 'start', 'Start'], self::agent(2, 'Writer', 'bWriter', '', true),
            self::wfNode(3, 'Inner', 30), [4, 'output', 'Out']], [[1, 2], [2, 3], [1, 4], [3, 4]], 20));
        $graph = self::expand(self::twiceA(), [$b, $c]);
        $server = $this->server($graph);
        self::assertStringContainsString('cWriter<bWriter<', $server['answer'] ?? '', json_encode($server));
        self::assertSame($server, $this->compiled($graph, $form));
    }

    /** @dataProvider forms */
    public function testBsStartDocumentsGoInFrontOfItsInput(string $form): void
    {
        mkdir("{$this->tmp}/synergyaichatroot/user_7", 0777, true);
        file_put_contents("{$this->tmp}/synergyaichatroot/user_7/brief.md", 'THE-BRIEF');
        $doc = ['name' => 'brief.md', 'path' => 'brief.md', 'mimeType' => 'text/markdown'];
        $graph = self::expand(self::g([[1, 'start', 'Start'], self::wfNode(2, 'W', 20), [3, 'output', 'Out']], [[1, 2], [2, 3]]),
            [self::panelB('', ['documents' => [$doc]])]);
        $store = new StartDocumentStore('user_7', null, $this->tmp);
        $answer = $this->compiled($graph, $form, 'A-PROMPT', $store);
        self::assertStringContainsString('bWriter<A-PROMPT>', $answer['answer'] ?? '', json_encode($answer));
        $input = $this->inputsOf('bWriter')[0]['input'];
        self::assertStringContainsString("## Attached Documents\n\n### brief.md\n```\nTHE-BRIEF\n```\n\n\n---\n\nA-PROMPT", $input);
    }

    public function testADocumentThatCannotBeCopiedIsRefused(): void
    {
        $graph = self::expand(self::g([[1, 'start', 'Start'], self::wfNode(2, 'W', 20), [3, 'output', 'Out']], [[1, 2], [2, 3]]),
            [self::panelB('', ['documents' => [['name' => 'x.md', 'path' => 'x.md']]])]);
        $this->expectExceptionMessage('Workflow node "W": the Start document "x.md" of workflow "B" cannot be copied into the program.');
        $this->generator($graph)->generate(1, '7');
    }

    public function testNamesAreUniqueAndTheReadmeNamesB(): void
    {
        $graph = self::expand(self::twiceA(), [self::panelB()]);
        foreach (array_keys(self::FORMS) as $form) {
            [, $files] = $this->write($graph, $form);
            self::assertStringContainsString("## Workflows used as steps\n\n`B` is compiled into this program", $files['README.md'], $form);
        }
        preg_match_all('/^    (\w+) = \w+Executor\(/m', $this->write($graph, 'single')[1]['workflow.py'], $m);
        self::assertSame(count($m[1]), count(array_unique($m[1])));
        $a2a = array_keys($this->write($graph, 'a2a')[1]);
        self::assertCount(5, array_filter($a2a, fn($p) => str_starts_with($p, 'servers/')));
    }

    private static function code(int $id, string $name, string $source): array
    {
        return [$id, 'code', $name, ['code' => $source, 'exits' => ['next'], 'mcp_servers' => []]];
    }

    /** A code node of B reads the entry's input, and its failure names B (A2A refuses code nodes). */
    public function testACodeNodeInsideB(): void
    {
        $b = fn(string $source) => WorkflowNodeGraphTest::wf(20, 'B', self::g([[1, 'start', 'Start'], self::code(2, 'Shout', $source),
            [3, 'output', 'Out']], [[1, 2], [2, 3]], 20));
        $a = self::g([[1, 'start', 'Start'], self::agent(2, 'a1', 'a1'), self::wfNode(3, 'W', 20), [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $good = self::expand($a, [$b("def run(input, call_tool):\n    return 'got ' + str(input)\n")]);
        $bad = self::expand($a, [$b("def run(input, call_tool):\n    raise ValueError('no')\n")]);
        foreach (['single', 'modular'] as $form) {
            $server = $this->server($good);
            self::assertSame(['answer' => 'got a1'], $server);
            self::assertSame($server, $this->compiled($good, $form));
            $failed = $this->compiled($bad, $form);
            self::assertSame($this->server($bad), $failed);
            self::assertStringStartsWith('Workflow "B" failed at "Shout": code node \'Shout\' failed: ', $failed['error']);
        }
    }
}
