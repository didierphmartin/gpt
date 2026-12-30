<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Agent;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\ADKGenerator;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\CodeNodeEmit;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\PlaybookEmit;
use AgentTeam\Services\WorkflowGraphAnalyzer;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowNodeGraph;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PDO;
use PHPUnit\Framework\TestCase;

/**
 * Workflow nodes compiled to ADK: each scenario runs the same expanded graph on the server runner (agents stubbed)
 * and as a compiled program on google-adk (a fake model, the runner venv), in the single file, with agents in separate
 * files and as A2A, and compares who ran and what the run answered.
 */
final class AdkWorkflowNodeTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private const DRIVER = __DIR__ . '/../fixtures/adk_fake_llm_run.py';
    private const LAYOUTS = ['single', 'modular', 'a2a'];

    /** An inline agent node row: [id, name]. */
    private static function agent(int $id, string $name, array $extra = [], ?string $instructions = null): array
    {
        return [$id, 'agent', $name, array_merge(['agent_name' => $name, 'instructions' => $instructions ?? "You are {$name}.",
            'agent_provider' => 'openai', 'model' => 'gpt-test', 'tools' => []], $extra)];
    }

    private static function dispatcher(int $id, string $name): array
    {
        return self::agent($id, $name, ['agent_type' => 'dispatcher', 'settings' => ['routing_mode' => 'llm']]);
    }

    private static function wf(int $id, string $name, array $nodes, array $edges): array
    {
        return WorkflowNodeGraphTest::wf($id, $name, WorkflowNodeGraphTest::g($nodes, $edges, $id));
    }

    private static function expand(array $a, array $wfs): array
    {
        return WorkflowNodeGraph::expand($a, ['id' => 1, 'name' => 'A', 'user_id' => 7], WorkflowNodeGraphTest::loader($wfs));
    }

    /** What the generator's analysis gives the emitter, for an expanded graph of agents and code nodes. */
    private static function analyzed(array $graph): array
    {
        $a = array_merge(WorkflowGraphAnalyzer::analyzeGraph($graph), [
            'workflow' => ['id' => 1, 'name' => 'A'], 'generated_at' => '2026-01-01 00:00:00 UTC',
            'usedCatalog' => [], 'usedServers' => [], 'startPrompt' => 'A-PROMPT', 'startDocuments' => [],
            'agents' => [], 'playbooks' => [], 'code' => [],
        ]);
        foreach ($a['order'] as $id) {
            $n = $a['byId'][$id];
            $c = $n['config'];
            if ($n['node_type'] === 'agent') {
                $a['agents'][$id] = ['name' => $c['agent_name'], 'systemPrompt' => $c['instructions'], 'provider' => 'openai',
                    'model' => 'gpt-test', 'temperature' => null, 'max_tokens' => null, 'tools' => [], 'skills' => [],
                    'skill_content' => '', 'output_schema_id' => null, 'documents' => []];
            } elseif ($n['node_type'] === 'playbook') {
                $a['playbooks'][$id] = PlaybookEmit::nodeData($n, [], [], '3');
            } elseif ($n['node_type'] === 'code') {
                $a['code'][$id] = CodeNodeEmit::nodeData($n, $graph['edges'], [], array_keys($a['byId']));
            }
        }
        return $a;
    }

    // ---- the server runner -------------------------------------------------

    /** @return array{output: string, calls: list<string>, success: bool} */
    private function server(array $graph, array $replies, ?string $routeTo, string $prompt): array
    {
        $pdo = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION, PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC]);
        $pdo->sqliteCreateFunction('NOW', fn() => date('Y-m-d H:i:s'), 0);
        $pdo->exec('CREATE TABLE agent_workflow_executions (id INTEGER PRIMARY KEY, workflow_id INTEGER, user_id INTEGER,
            input_variables TEXT, status TEXT, output TEXT, error_message TEXT, response_time_ms INTEGER, started_at TEXT, completed_at TEXT)');
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT)');
        $dir = sys_get_temp_dir() . '/adkwf_' . bin2hex(random_bytes(4));
        mkdir($dir);
        $calls = [];
        $start = array_values(array_filter($graph['nodes'], fn($n) => $n['node_type'] === 'start' && (int) $n['workflow_id'] === 1))[0];
        $repo = Mockery::mock(WorkflowGraphRepository::class);
        $repo->shouldReceive('findStartNode')->andReturn($start);
        $repo->shouldReceive('getGraph')->andReturn($graph);
        $reply = function (string $name) use (&$replies, &$calls): string {
            $calls[] = $name;
            if (!isset($replies[$name])) return "answer of {$name}";
            return count($replies[$name]) > 1 ? array_shift($replies[$name]) : $replies[$name][0];
        };
        $agents = Mockery::mock(AgentRunner::class);
        $agents->shouldReceive('run')->andReturnUsing(function (Agent $agent) use ($reply, $routeTo) {
            if ($agent->getAgentType() === 'dispatcher' && $routeTo !== null) {
                $reply($agent->getName());
                return ['success' => true, 'pending_client_tool_call' => true, 'usage' => ['input_tokens' => 1, 'output_tokens' => 1],
                    'pending_tool_calls' => [['name' => 'route_to', 'input' => ['target' => $routeTo, 'notes' => '']]]];
            }
            return ['success' => true, 'text' => $reply($agent->getName()), 'usage' => ['input_tokens' => 1, 'output_tokens' => 1]];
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
                    $out[$k] = ['success' => true, 'parsed' => ['text' => ($this->reply)($state['agent']->getName()), 'tool_calls' => [], 'usage' => null]];
                }
                return $out;
            }
        });
        $agentRepo = Mockery::mock(AgentRepository::class);
        $agentRepo->shouldReceive('findById')->andReturn(null);
        $runner = new GraphWorkflowRunner($pdo, $agentRepo, $agents, $repo, ['workflow_runs_dir' => $dir]);
        $prev = ini_set('error_log', $dir . '/php.log');
        try {
            $out = $runner->run(new Workflow(['id' => 1, 'name' => 'A']), 7, ['prompt' => $prompt]);
        } finally {
            ini_set('error_log', (string) $prev);
        }
        return ['output' => (string) $out['output'], 'calls' => $calls, 'success' => (bool) $out['success']];
    }

    // ---- the compiled program ----------------------------------------------

    private static function python(): string
    {
        $py = (getenv('HOME') ?: '') . '/Documents/synergyAI/python/.venv/bin/python';
        if (!is_file($py) || (exec(escapeshellarg($py) . ' -c "import google.adk" 2>&1', $o, $rc) !== false && $rc !== 0)) {
            self::markTestSkipped('no runner venv with google-adk');
        }
        return $py;
    }

    private static function write(string $dir, array $files): void
    {
        foreach ($files as $f) {
            is_dir(dirname("$dir/{$f['path']}")) || mkdir(dirname("$dir/{$f['path']}"), 0777, true);
            file_put_contents("$dir/{$f['path']}", $f['code']);
        }
    }

    private static function script(array $analyzed, string $layout): array
    {
        $dir = sys_get_temp_dir() . '/adkwfc_' . bin2hex(random_bytes(4));
        mkdir($dir);
        if ($layout === 'single') {
            file_put_contents("$dir/main.py", ADKGenerator::emitAdk($analyzed));
            return [$dir, 'main.py'];
        }
        if ($layout === 'a2a') {
            self::write($dir, ADKGenerator::a2aPackage($analyzed)['files']);
            return [$dir, 'orchestrator.py'];
        }
        $analyzed['package'] = $analyzed['code'] === [];   // code nodes: the source in the file, not code/
        [$workflow, $common, $agents] = ADKGenerator::packageFiles($analyzed);
        self::write($dir, array_merge([['path' => 'workflow.py', 'code' => $workflow], ['path' => 'common.py', 'code' => $common]], $agents));
        return [$dir, 'workflow.py'];
    }

    /**
     * Runs the compiled program; $replies by agent name (a list: one per copy of the agent, in node id order).
     * @return array{output: string, calls: list<string>, success: bool, log: string, seen: array}
     */
    private function compiled(array $analyzed, string $layout, array $replies, ?string $routeTo, string $prompt,
        string $playbooks = 'resolved'): array
    {
        $py = self::python();
        [$dir, $script] = self::script($analyzed, $layout);
        $byId = [];
        $used = [];
        $ids = array_keys($analyzed['agents']);
        sort($ids);
        foreach ($ids as $id) {
            $name = $analyzed['agents'][$id]['name'];
            $k = $used[$name] ?? 0;
            $used[$name] = $k + 1;
            $list = $replies[$name] ?? ["answer of {$name}"];
            $text = $list[min($k, count($list) - 1)];
            $cfg = $analyzed['byId'][$id]['config'];
            if (($cfg['agent_type'] ?? '') === 'dispatcher' && $routeTo !== null) {
                $text = $routeTo;
                if ($layout === 'a2a') {   // the A2A driver's dispatcher replies are the child id
                    foreach (ADKGenerator::menus($analyzed)[(string) $id] as $t) {
                        if ($t['name'] === $routeTo) $text = (string) $t['id'];
                    }
                }
            }
            $byId[(string) $id] = $text;
        }
        $opts = json_encode(['replies' => (object) $byId, 'prompt' => $prompt, 'playbooks' => $playbooks]);
        $out = [];
        exec('cd ' . escapeshellarg($dir) . ' && ' . escapeshellarg($py) . ' ' . escapeshellarg(self::DRIVER) . ' ' . $script . ' '
            . escapeshellarg($opts) . ' 2>&1', $out, $code);
        $log = implode("\n", $out);
        $names = fn(array $calls) => array_map(fn($c) => $analyzed['agents'][(string) $c['node']]['name'], $calls);
        if ($code !== 0) {
            self::assertSame(1, preg_match('/WorkflowStepError: (.*)$/m', $log, $m), $log);
            return ['output' => $m[1], 'calls' => [], 'success' => false, 'log' => $log, 'seen' => []];
        }
        $line = preg_grep('/^RESULT /', $out);
        $run = json_decode(substr((string) end($line), 7), true);
        return ['output' => $run['final'], 'calls' => $names($run['calls']), 'success' => true, 'log' => $log, 'seen' => $run['calls'],
            'playbooks' => $run['playbooks']];
    }

    /** Runs both and compares; returns [server, compiled by layout]. */
    private function same(array $a, array $wfs, array $replies = [], ?string $routeTo = null, array $layouts = self::LAYOUTS): array
    {
        $graph = self::expand($a, $wfs);
        $server = $this->server($graph, $replies, $routeTo, 'A-PROMPT');
        $got = [];
        foreach ($layouts as $layout) {
            $got[$layout] = $c = $this->compiled(self::analyzed($graph), $layout, $replies, $routeTo, 'A-PROMPT');
            self::assertSame($server['output'], $c['output'], "{$layout}\n{$c['log']}");
            self::assertSame($server['success'], $c['success'], "{$layout}\n{$c['log']}");
            if ($server['success']) {
                $x = $server['calls']; $y = $c['calls'];
                sort($x); sort($y);
                self::assertSame($x, $y, "{$layout}\n{$c['log']}");
            }
        }
        return [$server, $got];
    }

    // ---- scenarios ---------------------------------------------------------

    private static function simpleB(): array
    {
        return self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'Writer'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
    }

    /** B used twice, A and B share the agent name "Writer": every copy runs, and each sees its own input. */
    public function testTheSameBTwiceAndASharedAgentName(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'Writer', [], 'A wants [user_prompt].'),
            [3, 'workflow', 'W1', ['workflow_id' => 20]], [4, 'workflow', 'W2', ['workflow_id' => 20]], [5, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4], [4, 5]]);
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'Writer', [], 'Q=[user_prompt].'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        [$server, $got] = $this->same($a, [$b], ['Writer' => ['FIRST', 'SECOND', 'THIRD']]);
        self::assertSame('THIRD', $server['output']);
        foreach (['single', 'modular'] as $layout) {
            $seen = $got[$layout]['seen'];
            self::assertStringContainsString('A wants A-PROMPT.', $seen[0]['instruction']);
            self::assertStringContainsString('Q=FIRST.', $seen[1]['instruction']);
            self::assertSame('FIRST', $seen[1]['contents'], 'B gets its input, never A\'s prompt');
            self::assertSame('SECOND', $seen[2]['contents']);
        }
        self::assertStringContainsString('Original user request: "FIRST"', $got['a2a']['seen'][1]['contents']);
        self::assertStringNotContainsString('A-PROMPT', $got['a2a']['seen'][1]['contents']);
    }

    /** B's Output with two parents: `## <source>` blocks; B's first nodes in parallel see W's input only. */
    public function testParallelNodesInBAndTheOutputRule(): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'b1'), self::agent(3, 'b2'), [4, 'output', 'Out']],
            [[1, 2], [1, 3], [2, 4], [3, 4]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a1'), self::agent(6, 'a2'),
            [3, 'workflow', 'W', ['workflow_id' => 20]], self::agent(4, 'a4'), [5, 'output', 'Out']],
            [[1, 2], [1, 6], [2, 3], [3, 4], [6, 4], [4, 5]]);
        [, $got] = $this->same($a, [$b]);
        foreach ($got['single']['seen'] as $call) {
            if (str_contains($call['instruction'], 'You are b1.') || str_contains($call['instruction'], 'You are b2.')) {
                self::assertSame('answer of a1', $call['contents']);
            }
        }
        $last = array_values(array_filter($got['modular']['seen'], fn($c) => str_contains($c['instruction'], 'You are a4.')))[0];
        self::assertStringContainsString("## 📄 b1\n\nanswer of b1\n\n---\n\n## 📄 b2\n\nanswer of b2", $last['instruction']);
    }

    public function testBOutputIsTheAnswer(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 4]]);
        [$server] = $this->same($a, [self::simpleB()]);
        self::assertSame('answer of Writer', $server['output']);
    }

    public function testNestedWorkflows(): void
    {
        $c = self::wf(30, 'C', [[1, 'start', 'Start'], self::agent(2, 'c1', [], 'Q=[user_prompt].'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::agent(2, 'b0'), [3, 'workflow', 'V', ['workflow_id' => 30]], [4, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        [$server, $got] = $this->same($a, [$b, $c], ['b0' => ['FROM-B0']]);
        self::assertSame('answer of c1', $server['output']);
        self::assertStringContainsString('Q=FROM-B0.', $got['single']['seen'][2]['instruction']);
    }

    public function testAFailedBNodeNamesTheWorkflow(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'a3'),
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        [$server] = $this->same($a, [self::simpleB()], ['Writer' => ["Looked.\nSTOP: no data"]]);
        self::assertSame('Workflow "B" failed at "Writer": STOP: no data', $server['output']);
    }

    public function testADispatcherInBThatSkipsTheOutputFailsTheRun(): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], self::dispatcher(2, 'd'), self::agent(3, 'b_out'), self::agent(4, 'b_side'),
            [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], self::agent(3, 'a3'),
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        [$server] = $this->same($a, [$b], [], 'b_side');
        self::assertSame('Workflow "B" ended at "b_side" without reaching its Output', $server['output']);
        [$server] = $this->same($a, [$b], [], 'b_out');
        self::assertTrue($server['success']);
    }

    /** A dispatcher of A routes to the Workflow node by its name; the node gets what the dispatcher received. */
    public function testADispatcherInAChoosesTheWorkflowNode(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::dispatcher(2, 'd'), self::agent(3, 'x'),
            [4, 'workflow', 'W', ['workflow_id' => 20]], [5, 'output', 'Out']], [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]]);
        [, $got] = $this->same($a, [self::simpleB()], [], 'W');
        self::assertSame('A-PROMPT', $got['single']['seen'][1]['contents']);
        $this->same($a, [self::simpleB()], [], 'x');
        // W as the only branch is a menu all the same.
        $only = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::dispatcher(2, 'd'), [4, 'workflow', 'W', ['workflow_id' => 20]],
            [5, 'output', 'Out']], [[1, 2], [2, 4], [4, 5]]);
        $this->same($only, [self::simpleB()], [], 'W');
    }

    /** Code nodes of B (no A2A: it takes no code nodes): the request they see, their data through the exit, a failure. */
    public function testCodeNodesInB(): void
    {
        $code = fn(int $id, string $name, string $src) => [$id, 'code', $name, ['code' => $src, 'exits' => ['ok'], 'mcp_servers' => []]];
        $b = fn(string $src) => self::wf(20, 'B', [[1, 'start', 'Start'], $code(2, 'Pack', $src), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            $code(4, 'Read', "def run(input, call_tool):\n    return {'route': 'ok', 'output': repr(input)}"), [5, 'output', 'Out']],
            [[1, 2], [2, 3], [3, 4], [4, 5]]);
        $pack = "def run(input, call_tool):\n    return {'route': 'ok', 'text': 'T:' + str(input), 'data': {'n': 1}}";
        $graph = self::expand($a, [$b($pack)]);
        foreach (['single', 'modular'] as $layout) {
            $got = $this->compiled(self::analyzed($graph), $layout, [], null, 'A-PROMPT');
            self::assertSame("{'text': 'T:answer of a1', 'data': {'n': 1}}", $got['output'], $got['log']);
        }
        $fail = "def run(input, call_tool):\n    raise ValueError('boom')";
        $got = $this->compiled(self::analyzed(self::expand($a, [$b($fail)])), 'single', [], null, 'A-PROMPT');
        self::assertSame('Workflow "B" failed at "Pack": ValueError: boom', $got['output'], $got['log']);
    }

    /** A playbook in B reads W's input; unresolved without exits, it fails the run under B's name. */
    public function testAPlaybookInB(): void
    {
        $b = self::wf(20, 'B', [[1, 'start', 'Start'], [2, 'playbook', 'Reset', ['playbook' => "Title: Reset\nInstructions: Say hello.\n",
            'provider' => 'claude', 'model' => 'm']], [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], self::agent(2, 'a1'), [3, 'workflow', 'W', ['workflow_id' => 20]],
            [4, 'output', 'Out']], [[1, 2], [2, 3], [3, 4]]);
        $analyzed = self::analyzed(self::expand($a, [$b]));
        foreach (['single', 'modular'] as $layout) {
            $got = $this->compiled($analyzed, $layout, [], null, 'A-PROMPT');
            self::assertSame('answer of a1', $got['playbooks'][0]['request'], $got['log']);
            self::assertStringContainsString('[playbook run: resolved]', $got['output']);
        }
        foreach (self::LAYOUTS as $layout) {
            if ($layout === 'a2a') continue;   // the A2A driver stubs whole node servers
            $got = $this->compiled($analyzed, $layout, [], null, 'A-PROMPT', 'failed');
            self::assertSame('Workflow "B" failed at "Reset": playbook node failed: failed', $got['output'], $got['log']);
        }
    }

    /** B's Start documents go in front of what W received, and do not enter the request B's nodes see. */
    public function testBStartDocuments(): void
    {
        $doc = sys_get_temp_dir() . '/adkwf_guide_' . bin2hex(random_bytes(4)) . '.md';
        file_put_contents($doc, 'THE GUIDE');
        $b = self::wf(20, 'B', [[1, 'start', 'Start', ['documents' => [['name' => 'guide.md', 'path' => $doc]]]],
            self::agent(2, 'b1', [], 'Q=[user_prompt].'), [3, 'output', 'Out']], [[1, 2], [2, 3]]);
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 4]]);
        $analyzed = self::analyzed(self::expand($a, [$b]));
        foreach (self::LAYOUTS as $layout) {
            $got = $this->compiled($analyzed, $layout, [], null, 'A-PROMPT');
            $call = $got['seen'][0];
            self::assertStringContainsString("## Attached Documents\n\n### guide.md\n```\nTHE GUIDE", $call['instruction'] . $call['contents'], $got['log']);
            if ($layout !== 'a2a') {
                self::assertStringContainsString('Q=A-PROMPT.', $call['instruction']);
                self::assertSame('A-PROMPT', $call['contents']);
            }
        }
    }

    public function testTheReadmeAndTheDocstringNameTheWorkflowsCompiledIn(): void
    {
        $a = WorkflowNodeGraphTest::g([[1, 'start', 'Start'], [2, 'workflow', 'W', ['workflow_id' => 20]], [4, 'output', 'Out']],
            [[1, 2], [2, 4]]);
        $analyzed = self::analyzed(self::expand($a, [self::simpleB()]));
        self::assertStringContainsString('The workflows used as steps ("B") are compiled in', ADKGenerator::emitAdk($analyzed));
        $files = array_column(ADKGenerator::a2aPackage($analyzed)['files'], 'code', 'path');
        self::assertStringContainsString("## Workflows compiled in\n\nThe workflows used as steps (\"B\")", $files['README.md']);
        self::assertStringContainsString('compile "A" again', $files['README.md']);
    }
}
