<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;

/**
 * The answer of a compiled run with several Output nodes is the editor's: the first Output node by id. Two of them
 * finishing in the same step do not crash the program. The programs run in the runner venv (LANGGRAPH_TEST_PYTHON
 * overrides) with every agent stubbed (fixtures/lg_answer_probe.py).
 */
class LangGraphAnswerTest extends TestCase
{
    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';

    private static function python(): string
    {
        return getenv('LANGGRAPH_TEST_PYTHON') ?: self::VENV;
    }

    protected function setUp(): void
    {
        if (!is_executable(self::python())) {
            self::markTestSkipped('runner venv python missing (' . self::python() . ')');
        }
    }

    /** Start(1), agents by id (a name starting "Triage" or "Sorter" is a dispatcher), Output nodes, links "from>to". */
    private static function graph(array $agents, array $outputs, string $links): array
    {
        $nodes = [['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']]];
        foreach ($agents as $id => $name) {
            $nodes[] = ['id' => (string) $id, 'node_type' => '', 'config' => ['type' => 'agent-template', 'agent_name' => $name,
                'agent_type' => in_array($name, ['Triage', 'Sorter'], true) ? 'dispatcher' : 'standard',
                'instructions' => "You are {$name}.", 'agent_provider' => 'claude', 'model' => 'claude-sonnet-4-5',
                'tools' => [], 'settings' => ['temperature' => 0.7, 'max_tokens' => 4096]]];
        }
        foreach ($outputs as $id) {
            $nodes[] = ['id' => (string) $id, 'node_type' => 'output', 'config' => ['type' => 'output']];
        }
        $edges = array_map(function (string $l) {
            [$from, $to] = explode('>', $l);
            return ['from' => $from, 'to' => $to, 'from_port' => 'output_1'];
        }, explode(' ', $links));
        return ['nodes' => $nodes, 'edges' => $edges];
    }

    private function answer(array $graph, string $form, string $route = ''): string
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn(new Workflow(['id' => 44, 'name' => 'Answer run', 'user_id' => '3']));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn($graph);
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        $gen = (new LangGraphGenerator($pdo, $wfRepo, $graphRepo, $agentRepo))
            ->generate(44, '3', match ($form) { 'modular' => ['modular' => true], 'a2a' => ['a2a' => true], default => [] });
        $dir = sys_get_temp_dir() . '/lganswer_' . bin2hex(random_bytes(4));
        mkdir($dir);
        $files = isset($gen['files']) ? array_column($gen['files'], 'code', 'path') : ['workflow.py' => $gen['code']];
        foreach ($files as $path => $code) {
            @mkdir(dirname("$dir/$path"), 0777, true);
            file_put_contents("$dir/$path", $code);
        }
        $cmd = 'cd ' . escapeshellarg($dir) . ' && RUNS_DIR=' . escapeshellarg("$dir/runs") . ' '
            . escapeshellarg(self::python()) . ' ' . escapeshellarg(__DIR__ . '/../fixtures/lg_answer_probe.py')
            . ' ' . $form . ' ' . escapeshellarg($dir) . ' ' . escapeshellarg($route) . ' 2>&1';
        exec($cmd, $out, $rc);
        exec('rm -rf ' . escapeshellarg($dir));
        self::assertSame(0, $rc, implode("\n", $out));
        return json_decode(substr((string) end($out), 7), true)['output'];
    }

    /** @return array<string,array{string}> */
    public static function forms(): array
    {
        return ['single file' => ['single'], 'modular' => ['modular'], 'a2a' => ['a2a']];
    }

    /** @dataProvider forms */
    public function testTwoOutputsInTheSameStepAnswerWithTheFirstById(string $form): void
    {
        $g = self::graph([2 => 'Alice', 3 => 'Bob'], [9, 8], '1>2 1>3 2>9 3>8');
        self::assertSame('from Bob', $this->answer($g, $form));
    }

    /** @dataProvider forms */
    public function testALaterOutputDoesNotReplaceTheFirstById(string $form): void
    {
        $g = self::graph([2 => 'Alice', 3 => 'Bob'], [8, 9], '1>2 2>8 2>3 3>9');
        self::assertSame('from Alice', $this->answer($g, $form));
    }

    /** @dataProvider forms */
    public function testWhenTheFirstOutputsBranchIsNotTakenTheOutputThatRanAnswers(string $form): void
    {
        $g = self::graph([2 => 'Triage', 3 => 'Alice', 4 => 'Bob'], [8, 9], '1>2 2>3 2>4 3>8 4>9');
        self::assertSame('from Alice', $this->answer($g, $form, 'Alice'));
        self::assertSame('from Bob', $this->answer($g, $form, 'Bob'));
    }

    /** @dataProvider forms */
    public function testTwoDispatchersThatDoNotClassifyInTheSameStepLeaveTheFirstMessage(string $form): void
    {
        $g = self::graph([2 => 'Triage', 3 => 'Sorter', 4 => 'Alice', 5 => 'Bob', 6 => 'Carol', 7 => 'Dan'], [8, 9], '1>2 1>3 2>4 2>5 3>6 3>7 4>8 5>8 6>9 7>9');
        self::assertSame('Not classified: dispatcher "Triage" did not route the request.', $this->answer($g, $form));
    }
}
