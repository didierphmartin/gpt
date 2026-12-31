<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\DispatchRouting;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\WorkflowNodeGraph;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;

/**
 * A compiled dispatcher routes, passes on and fails as the interpreters do. Each layout's program runs from its
 * own command line in the runner venv (LANGGRAPH_TEST_PYTHON overrides) with a stub model and decision model
 * (fixtures/lg_dispatch_stub.py).
 */
class LangGraphDispatchRunTest extends TestCase
{
    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
    private const PROMPT = 'My laptop will not boot';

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

    /** @return array<string,array{string}> */
    public static function forms(): array
    {
        return ['single file' => ['single'], 'modular' => ['modular'], 'a2a' => ['a2a']];
    }

    private static function agent(string $id, string $name, string $type = 'standard', array $settings = []): array
    {
        return ['id' => $id, 'node_type' => '', 'config' => ['type' => 'agent-template', 'agent_name' => $name, 'agent_type' => $type,
            'instructions' => "You are {$name}.", 'agent_provider' => 'claude', 'model' => 'claude-sonnet-4-5', 'tools' => [],
            'settings' => $settings + ['temperature' => 0.7, 'max_tokens' => 4096]]];
    }

    private static function playbook(string $id): array
    {
        return ['id' => $id, 'node_type' => 'playbook', 'config' => ['type' => 'playbook', 'name' => 'HR book',
            'playbook' => "Title: HR book\n\nInstructions:\n1. Answer the request.", 'agent_provider' => 'claude',
            'model' => 'claude-sonnet-4-5']];
    }

    /** Start(1), the given nodes, an Output(9), links "from>to". */
    private static function graph(array $nodes, string $links): array
    {
        return [
            'nodes' => [['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => self::PROMPT]], ...$nodes,
                        ['id' => '9', 'node_type' => 'output', 'config' => ['type' => 'output']]],
            'edges' => array_map(function (string $l) {
                [$from, $to] = explode('>', $l);
                return ['from' => $from, 'to' => $to, 'from_port' => 'output_1'];
            }, explode(' ', $links)),
        ];
    }

    private static function desk(array $settings = []): array
    {
        return self::graph([self::agent('2', 'techBuddy', 'dispatcher', $settings), self::agent('3', 'IT claims'),
            self::agent('4', 'Human resources'), self::playbook('5')], '1>2 2>3 2>4 2>5 3>9 4>9 5>9');
    }

    /** @return array{int, string, list<array>} exit code, console output, the stub's log */
    private function program(array $graph, string $form, array $env): array
    {
        $gen = (new LangGraphGenerator(LangGraphA2AGeneratorTest::pdo(), ...$this->repositories($graph)))
            ->generate(44, '3', match ($form) { 'modular' => ['modular' => true], 'a2a' => ['a2a' => true], default => [] });
        $dir = sys_get_temp_dir() . '/lgdispatch_' . bin2hex(random_bytes(4));
        mkdir($dir);
        $files = isset($gen['files']) ? array_column($gen['files'], 'code', 'path') : ['workflow.py' => $gen['code']];
        $stub = 'import sys; sys.path.insert(0, ' . json_encode(dirname(__DIR__) . '/fixtures', JSON_UNESCAPED_SLASHES) . '); '
            . "import lg_dispatch_stub; lg_dispatch_stub.install(sys.modules[__name__], sys.modules.get(\"common\"))\n\n";
        foreach ($files as $path => $code) {
            @mkdir(dirname("$dir/$path"), 0777, true);
            if (str_ends_with($path, '.py') && $path !== 'api.py') {
                $code = str_replace('if __name__ == "__main__":', $stub . 'if __name__ == "__main__":', $code);
            }
            file_put_contents("$dir/$path", $code);
        }
        $env += ['STUB_LOG' => "$dir/stub.jsonl", 'RUNS_DIR' => "$dir/runs", 'A2A_BASE_PORT' => (string) random_int(20000, 40000),
                 'JEV_API_KEY' => 'k'];
        $set = implode(' ', array_map(fn($k, $v) => $k . '=' . escapeshellarg($v), array_keys($env), $env));
        $entry = $form === 'a2a' ? 'orchestrator.py' : 'workflow.py';
        exec('cd ' . escapeshellarg($dir) . " && env {$set} " . escapeshellarg(self::python()) . " {$entry} "
            . escapeshellarg(self::PROMPT) . ' < /dev/null 2>&1', $out, $rc);
        $log = is_file("$dir/stub.jsonl") ? array_map(fn($l) => json_decode($l, true), file("$dir/stub.jsonl")) : [];
        exec('rm -rf ' . escapeshellarg($dir));
        return [$rc, implode("\n", $out), $log];
    }

    private function repositories(array $graph): array
    {
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn(new Workflow(['id' => 44, 'name' => 'Dispatcher demo', 'user_id' => '3']));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn($graph);
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        return [$wfRepo, $graphRepo, $agentRepo];
    }

    /** The system prompts of the model turns. */
    private static function systems(array $log): array
    {
        return array_values(array_filter(array_column($log, 'system'), 'strlen'));
    }

    private static function systemOf(array $log, string $marker): ?string
    {
        foreach (self::systems($log) as $s) {
            if (str_contains($s, $marker)) {
                return $s;
            }
        }
        return null;
    }

    private static function routeTo(string $target, string $notes): string
    {
        return json_encode(['## Routing' => [['name' => 'route_to', 'args' => ['target' => $target, 'notes' => $notes]]]]);
    }

    /** @dataProvider forms */
    public function testTheChosenChildIsToldWhoSentItAndTheNotesAndThePlaybookNeverRuns(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(['routing_mode' => 'llm']), $form, ['STUB_SCRIPT' => self::routeTo('IT claims', 'it is the vpn')]);
        self::assertSame(0, $rc, $out);
        $child = self::systemOf($log, 'You are IT claims.');
        self::assertNotNull($child, $out);
        self::assertStringContainsString('You are IT claims.' . "\n\n" . DispatchRouting::routedPrompt('IT claims', 'techBuddy', 'it is the vpn'), $child);
        if ($form === 'a2a') {   // no pass_on there: nothing follows the routed prompt
            self::assertStringEndsWith(DispatchRouting::routedPrompt('IT claims', 'techBuddy', 'it is the vpn'), $child);
        }
        self::assertStringContainsString('## Dispatcher notes\nit is the vpn', str_replace("\n", '\n', implode('', array_merge(...array_column($log, 'messages')))));
        self::assertNull(self::systemOf($log, 'You are Human resources.'), 'an unchosen branch never runs');
        self::assertStringNotContainsString('[node] [5]', $out, 'a playbook is not on the menu and never runs');
        self::assertStringNotContainsString('HR book', self::systemOf($log, '## Routing'));
    }

    /** @dataProvider forms */
    public function testAReplyThatNamesABranchWithoutRouteToFailsTheRun(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(['routing_mode' => 'llm']), $form,
            ['STUB_REPLY' => json_encode(['## Routing' => 'IT claims handles this.'])]);
        self::assertSame(1, $rc, $out);
        self::assertStringContainsString('Error: dispatcher "techBuddy" did not route the request. Expected a route_to call with target in [IT claims, Human resources].', $out);
        self::assertCount(1, self::systems($log), 'no branch ran');
    }

    /** @dataProvider forms */
    public function testADecisionModelThatFailsFailsTheRun(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(['routing_mode' => 'jev']), $form, ['STUB_JEV' => 'raise']);
        self::assertSame(1, $rc, $out);
        self::assertStringContainsString('Error: dispatcher "techBuddy" did not route the request (jev: error: router down).', $out);
        self::assertSame([], self::systems($log), 'no branch ran');
    }

    /** @dataProvider forms */
    public function testNotClassifiedWithNoUnclearBranchIsTheAnswer(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(['routing_mode' => 'jev']), $form, ['STUB_JEV' => 'unclear']);
        self::assertSame(0, $rc, $out);
        self::assertStringContainsString('Not classified: dispatcher "techBuddy" did not route the request (jev: unclear: the request names no branch).', $out);
        self::assertSame([], self::systems($log), 'no branch ran');
    }

    /** @dataProvider forms */
    public function testADecisionRouteHasNoNotesInTheRoutedPrompt(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(['routing_mode' => 'jev']), $form, ['STUB_JEV' => 'IT claims']);
        self::assertSame(0, $rc, $out);
        self::assertStringContainsString(DispatchRouting::routedPrompt('IT claims', 'techBuddy', ''), (string) self::systemOf($log, 'You are IT claims.'));
        self::assertStringNotContainsString('Notes from the dispatcher', (string) self::systemOf($log, 'You are IT claims.'));
        // Start is the only parent: the router reads the user prompt alone.
        self::assertSame(self::PROMPT, $log[0]['jev']['state']['request']);
    }

    /** @dataProvider forms */
    public function testTheDecisionModelReadsTheInterpretersTaskText(string $form): void
    {
        $g = self::graph([self::agent('6', 'Alpha'), self::agent('2', 'techBuddy', 'dispatcher', ['routing_mode' => 'jev']),
            self::agent('3', 'IT claims'), self::agent('4', 'Human resources')], '1>6 6>2 2>3 2>4 3>9 4>9');
        [$rc, $out, $log] = $this->program($g, $form, ['STUB_JEV' => 'IT claims', 'STUB_REPLY' => json_encode(['You are Alpha.' => 'a summary'])]);
        self::assertSame(0, $rc, $out);
        self::assertSame("Do your job on the following input:\n\n## Alpha\na summary",
            array_values(array_filter($log, fn($l) => isset($l['jev'])))[0]['jev']['state']['request']);
    }

    /** Start -> [workflow B: its entry -> techBuddy -> IT claims | Human resources -> its exit] -> Output */
    private static function nested(): array
    {
        $agent = function (int $id, string $name, string $type = 'standard', array $settings = []): array {
            return [$id, 'agent', $name, self::agent((string) $id, $name, $type, $settings)['config'] + []];
        };
        $b = WorkflowNodeGraphTest::wf(20, 'B', WorkflowNodeGraphTest::g([[1, 'start', 'Start'],
            $agent(2, 'techBuddy', 'dispatcher', ['routing_mode' => 'jev']), $agent(3, 'IT claims'), $agent(4, 'Human resources'),
            [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]], 20));
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start', ['prompt' => self::PROMPT]], [2, 'workflow', 'W', ['workflow_id' => 20]],
            [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        return WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7], WorkflowNodeGraphTest::loader([$b]));
    }

    /** @dataProvider forms */
    public function testAfterAWorkflowEntryTheDecisionModelReadsTheRequestAlone(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::nested(), $form, ['STUB_JEV' => 'IT claims']);
        self::assertSame(0, $rc, $out);
        self::assertSame(self::PROMPT, array_values(array_filter($log, fn($l) => isset($l['jev'])))[0]['jev']['state']['request']);
    }

    /** @dataProvider forms */
    public function testADispatcherWithNoBranchOnItsMenuIsAPlainAgent(string $form): void
    {
        $g = self::graph([self::agent('2', 'techBuddy', 'dispatcher'), self::playbook('5')], '1>2 2>5 5>9');
        [$rc, $out, $log] = $this->program($g, $form, []);
        self::assertSame(0, $rc, $out);
        self::assertNull(self::systemOf($log, '## Routing'), 'no menu, no routing rules');
        self::assertStringContainsString('[node] [5]', $out, 'its playbook child runs as usual');
    }
}
