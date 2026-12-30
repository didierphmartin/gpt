<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\CodeNodeExecutor;
use AgentTeam\Services\CodeNodeStep;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\SkillToolBridge;
use AgentTeam\Services\StreamContext;
use AgentTeam\Services\TwinStep;
use AgentTeam\Services\WorkflowGraphRepository;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Tests\Unit\Support\DispatcherDemoFixture;

/**
 * A Digital Twin run on the server (spec 2026-12-14 §3-4): Steps lowered by TwinStep, envelopes on code nodes,
 * link tags filtering what a step receives, and a documentation step's pause (attended: the client-tool bridge;
 * unattended: the run stops). Fakes as GraphWorkflowRunnerCodeNodeTest (real harness in the Node launcher's Pyodide, SQLite DB).
 */
final class GraphWorkflowRunnerTwinTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private \PDO $pdo;
    private string $runsDir;
    /** @var array<int,array> events the run emitted */
    private array $events = [];
    /** Called with each event as the run emits it. */
    private ?\Closure $onEvent = null;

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

    private static function step(int $id, string $name, ?array $run, string $doc = ''): array
    {
        return ['id' => $id, 'node_type' => 'step', 'config' => ['type' => 'step', 'name' => $name, 'doc' => $doc, 'run' => $run]];
    }

    private static function code(string $src): array
    {
        return ['kind' => 'code', 'code' => $src];
    }

    private static function edge(int $from, int $to, ?string $tag = null): array
    {
        return ['from_node_id' => $from, 'to_node_id' => $to, 'from_port' => 'output_1', 'to_port' => 'input_1',
            'meta' => $tag === null ? null : ['tag' => $tag, 'detail' => '', 'transport' => ['name' => '', 'note' => '', 'driver' => null]]];
    }

    /**
     * Runs a twin whose steps are lowered as the repository lowers them (getGraph). $answer: what the browser posts
     * back for a twin_pause call (null: nobody answers).
     */
    private function runTwin(array $nodes, array $edges, array $config = [], ?array $answer = null, array $wf = []): array
    {
        $graphRows = TwinStep::lowerGraph(['nodes' => $nodes, 'edges' => $edges]);
        $graph = Mockery::mock(WorkflowGraphRepository::class);
        $graph->shouldReceive('findStartNode')->andReturn($nodes[0]);
        $graph->shouldReceive('getGraph')->andReturn($graphRows);
        $agentRunner = Mockery::mock(AgentRunner::class);
        $agentRunner->shouldNotReceive('run');
        $runner = new GraphWorkflowRunner($this->pdo, Mockery::mock(AgentRepository::class), $agentRunner, $graph,
            array_replace_recursive(['workflow_runs_dir' => $this->runsDir, 'code_nodes' => ['node' => CodeNodeExecutorTest::node_()]], $config));
        // The browser at the editor: it answers a twin_pause as soon as it sees the call (the bridge rendezvous).
        $runner->setStreamContext(new StreamContext(function (array $ev) use ($answer): void {
            $this->events[] = $ev;
            if ($this->onEvent !== null) {
                ($this->onEvent)($ev);
            }
            if (($ev['type'] ?? '') === 'client_tool_call' && $answer !== null) {
                (new SkillToolBridge())->writeResult((string) $ev['tool_call_id'], ['tool_call_id' => $ev['tool_call_id']] + $answer);
            }
        }));
        $prev = ini_set('error_log', $this->runsDir . '/php.log');
        try {
            return $runner->run(new Workflow(['id' => 71, 'name' => 'Twin test'] + $wf), 3, ['prompt' => 'go']);
        } finally {
            ini_set('error_log', (string) $prev);
        }
    }

    private function docTwin(): array
    {
        return [[['id' => 1, 'node_type' => 'start', 'config' => []], self::step(2, 'Review', null, '# Check it'),
            ['id' => 3, 'node_type' => 'output', 'config' => []]], [self::edge(1, 2), self::edge(2, 3)]];
    }

    public function test_unattended_doc_step_stops_with_message(): void
    {
        [$nodes, $edges] = $this->docTwin();
        $out = $this->runTwin($nodes, $edges);
        self::assertFalse($out['success']);
        self::assertSame("Step 'Review' is not automated yet", $out['error']);
        self::assertSame([], array_filter($this->events, fn($e) => ($e['type'] ?? '') === 'client_tool_call'), 'no one is asked');
    }

    public function test_attended_doc_step_asks_through_the_bridge_and_hands_on_its_envelope(): void
    {
        $nodes = [['id' => 1, 'node_type' => 'start', 'config' => []], self::step(2, 'Review', null, '# Check it'),
            self::step(3, 'Echo', self::code("def run(input, call_tool):\n    return input\n")),
            ['id' => 4, 'node_type' => 'output', 'config' => []]];
        $edges = [self::edge(1, 2), self::edge(2, 3, 'data'), self::edge(3, 4)];
        $out = $this->runTwin($nodes, $edges, ['attended' => true],
            ['cancelled' => false, 'envelope' => ['text' => '', 'data' => ['n' => 1], 'files' => []]]);
        self::assertTrue($out['success'], $out['error'] ?? '');
        $calls = array_values(array_filter($this->events, fn($e) => ($e['type'] ?? '') === 'client_tool_call'));
        self::assertCount(1, $calls);
        self::assertMatchesRegularExpression('/^[a-f0-9]{32}$/', $calls[0]['tool_call_id']);
        $call = $calls[0]['tool_calls'][0];
        self::assertSame($calls[0]['tool_call_id'], $call['id']);
        self::assertSame('twin_pause', $call['function']['name']);
        self::assertSame(['node_id' => 2, 'name' => 'Review', 'doc' => '# Check it', 'tags' => ['data']], $call['function']['arguments']);
        self::assertSame(['text' => '', 'data' => ['n' => 1], 'files' => []], $out['node_outputs'][2]['envelope']);
        self::assertSame('{"n":1}', $out['node_outputs'][2]['output']);
        self::assertSame('{"n": 1}', $out['output'], 'Echo received the data, as in the browser run');
    }

    public function test_attended_doc_step_cancelled_ends_the_run(): void
    {
        [$nodes, $edges] = $this->docTwin();
        $out = $this->runTwin($nodes, $edges, ['attended' => true], ['cancelled' => true]);
        self::assertFalse($out['success']);
        self::assertSame("Run cancelled at step 'Review'", $out['error']);
    }

    public function test_attended_doc_step_timed_out_ends_the_run(): void
    {
        [$nodes, $edges] = $this->docTwin();
        $out = $this->runTwin($nodes, $edges, ['attended' => true, 'twin_pause_timeout_ms' => 300]);
        self::assertFalse($out['success']);
        self::assertSame("Run cancelled at step 'Review'", $out['error']);
    }

    public function test_code_step_output_carries_an_envelope_and_data_passes_as_in_the_browser(): void
    {
        // Twin B of the browser run: S1 passes data only, S2 returns its input.
        $nodes = [['id' => 1, 'node_type' => 'start', 'config' => []],
            self::step(2, 'S1', self::code("def run(input, call_tool):\n    return {'route': 'done', 'data': {'n': 1}}\n")),
            self::step(3, 'S2', self::code("def run(input, call_tool):\n    return input\n")),
            ['id' => 4, 'node_type' => 'output', 'config' => []]];
        $out = $this->runTwin($nodes, [self::edge(1, 2), self::edge(2, 3, 'data'), self::edge(3, 4)]);
        self::assertTrue($out['success'], $out['error'] ?? '');
        $s1 = $out['node_outputs'][2];
        self::assertSame(['text' => '{"n": 1}', 'data' => ['n' => 1], 'files' => []], $s1['envelope']);
        self::assertSame($s1['output'], $s1['envelope']['text']);
        self::assertSame('{"n": 1}', $out['output']);
    }

    public function test_a_data_only_code_node_still_hands_its_json_text_to_a_workflow_step(): void
    {
        // Not a twin: Code (run() passes data alone) -> the entry of a Workflow node (B's prompt) -> Output.
        $nodes = [['id' => 1, 'node_type' => 'start', 'config' => []],
            ['id' => 2, 'node_type' => 'code', 'config' => ['name' => 'S1', 'exits' => ['done'], 'mcp_servers' => [], 'timeout_s' => 10,
                'code' => "def run(input, call_tool):\n    return {'route': 'done', 'data': {'n': 1}}\n"]],
            ['id' => 3, 'node_type' => 'passthrough', 'config' => ['type' => 'passthrough', 'role' => 'entry', 'name' => 'W', 'documents' => []]],
            ['id' => 4, 'node_type' => 'output', 'config' => []]];
        $out = $this->runTwin($nodes, [self::edge(1, 2), self::edge(2, 3), self::edge(3, 4)]);
        self::assertTrue($out['success'], $out['error'] ?? '');
        self::assertSame('{"n": 1}', $out['node_outputs'][3]['output'], 'B receives the JSON, not an empty prompt');
        self::assertSame('{"n": 1}', $out['output']);
    }

    public function test_parents_keep_the_text_and_only_the_harness_input_drops_a_text_that_renders_the_data(): void
    {
        $nodes = [2 => ['id' => 2, 'node_type' => 'code', 'config' => ['name' => 'S1']], 3 => ['id' => 3, 'node_type' => 'code', 'config' => []]];
        $outputs = [2 => ['type' => 'code', 'output' => '{"n": 1}', 'envelope' => ['text' => '{"n": 1}', 'data' => ['n' => 1], 'files' => []]]];
        $edges = [self::edge(2, 3)];
        self::assertSame('{"n": 1}', CodeNodeStep::parents(3, $edges, $nodes, $outputs)[0]['text']);
        $h = CodeNodeStep::harnessParents(3, $edges, $nodes, $outputs)[0];
        self::assertSame('', $h['text']);
        self::assertSame(['n' => 1], $h['data']);
        // Text and data both given: the harness receives both ({text, data}), as in the browser.
        $outputs[2]['envelope']['text'] = $outputs[2]['output'] = 'own';
        self::assertSame('own', CodeNodeStep::harnessParents(3, $edges, $nodes, $outputs)[0]['text']);
    }

    public function test_trigger_link_passes_empty_input(): void
    {
        $nodes = [2 => ['id' => 2, 'node_type' => 'code', 'config' => ['name' => 'S1']],
            3 => ['id' => 3, 'node_type' => 'code', 'config' => ['name' => 'S2']]];
        $outputs = [2 => ['type' => 'code', 'output' => 'hello',
            'envelope' => ['text' => 'hello', 'data' => ['a' => 1], 'files' => [['name' => 'x', 'ref' => 'node-output:/r/x', 'type' => 'text/plain']]]]];
        $parents = CodeNodeStep::parents(3, [self::edge(2, 3, 'trigger')], $nodes, $outputs);
        self::assertCount(1, $parents);
        self::assertSame('', $parents[0]['text']);
        self::assertNull($parents[0]['data'] ?? null);
        self::assertSame([], $parents[0]['files'] ?? []);
    }

    public function test_file_link_passes_only_files(): void
    {
        $nodes = [2 => ['id' => 2, 'node_type' => 'code', 'config' => ['name' => 'S1']],
            3 => ['id' => 3, 'node_type' => 'code', 'config' => ['name' => 'S2']]];
        $outputs = [2 => ['type' => 'code', 'output' => 't',
            'envelope' => ['text' => 't', 'data' => ['a' => 1], 'files' => [['name' => 'x', 'ref' => 'node-output:/r/x', 'type' => 'text/plain']]]]];
        $parents = CodeNodeStep::parents(3, [self::edge(2, 3, 'file')], $nodes, $outputs);
        self::assertCount(1, $parents);
        self::assertCount(1, $parents[0]['files']);
        self::assertSame('node-output:/r/x', $parents[0]['files'][0]['ref']);
        self::assertNull($parents[0]['data']);
        self::assertSame('', $parents[0]['text']);
    }

    public function test_untagged_links_pass_the_envelope_and_plain_parents_are_unchanged(): void
    {
        $nodes = [1 => ['id' => 1, 'node_type' => 'start', 'config' => []],
            2 => ['id' => 2, 'node_type' => 'code', 'config' => ['name' => 'S1']],
            3 => ['id' => 3, 'node_type' => 'code', 'config' => ['name' => 'S2']]];
        $outputs = [1 => ['type' => 'start', 'output' => 'go'], 2 => ['type' => 'code', 'output' => 'own text',
            'envelope' => ['text' => 'own text', 'data' => ['a' => 1], 'files' => []]]];
        $parents = CodeNodeStep::parents(3, [self::edge(1, 3), self::edge(2, 3)], $nodes, $outputs);
        self::assertSame(['name' => 'start', 'text' => 'go', 'start' => true], $parents[0]);
        self::assertSame(['name' => 'S1', 'text' => 'own text', 'start' => false, 'data' => ['a' => 1]], $parents[1]);
    }

    public function test_a_tagged_link_from_a_node_without_envelope_cuts_its_text(): void
    {
        $nodes = [1 => ['id' => 1, 'node_type' => 'start', 'config' => []], 3 => ['id' => 3, 'node_type' => 'code', 'config' => []]];
        $outputs = [1 => ['type' => 'start', 'output' => 'go']];
        self::assertSame('go', CodeNodeStep::parents(3, [self::edge(1, 3, 'data')], $nodes, $outputs)[0]['text']);
        self::assertSame('', CodeNodeStep::parents(3, [self::edge(1, 3, 'trigger')], $nodes, $outputs)[0]['text']);
    }

    /**
     * A(70, a twin): Start -> P (process step, B) -> D (documentation step) -> Out, with a tagged link.
     * B(80, a twin): Start -> Q (documentation step) -> Out. Both owned by user 3.
     */
    private static function twinDb(): \PDO
    {
        $db = DispatcherDemoFixture::pdo();
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (70, 3, 'A', '[]', 'twin'), (80, 3, 'B', '[]', 'twin')");
        $node = $db->prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
        $rows = [
            [701, 70, 'start', ['type' => 'start', 'name' => 'Start']],
            [702, 70, 'step', ['type' => 'step', 'name' => 'P', 'doc' => '', 'run' => ['kind' => 'process', 'workflow_id' => 80]]],
            [703, 70, 'step', ['type' => 'step', 'name' => 'D', 'doc' => 'do it', 'run' => null]],
            [704, 70, 'output', ['type' => 'output', 'name' => 'Out']],
            [801, 80, 'start', ['type' => 'start', 'name' => 'Start']],
            [802, 80, 'step', ['type' => 'step', 'name' => 'Q', 'doc' => '', 'run' => null]],
            [803, 80, 'output', ['type' => 'output', 'name' => 'Out']],
        ];
        foreach ($rows as [$id, $wf, $type, $cfg]) {
            $node->execute([$id, $wf, $type, json_encode($cfg)]);
        }
        $edge = $db->prepare('INSERT INTO workflow_edges (id, workflow_id, from_node_id, to_node_id, meta) VALUES (?, ?, ?, ?, ?)');
        foreach ([[7001, 70, 701, 702, null], [7002, 70, 702, 703, '{"tag":"trigger"}'], [7003, 70, 703, 704, null],
                     [8001, 80, 801, 802, null], [8002, 80, 802, 803, '{"tag":"file"}']] as $e) {
            $edge->execute($e);
        }
        return $db;
    }

    public function test_run_graph_lowers_steps_of_the_twin_and_of_a_process_step(): void
    {
        $g = (new WorkflowGraphRepository(self::twinDb()))->getGraph(70);
        $types = array_column($g['nodes'], 'node_type');
        self::assertNotContains('step', $types);
        self::assertNotContains('workflow', $types, 'the process step was expanded');
        $byName = [];
        foreach ($g['nodes'] as $n) {
            $byName[$n['config']['name'] ?? ''][] = $n;
        }
        self::assertSame('twin-pause', $byName['D'][0]['node_type']);
        self::assertSame('twin-pause', $byName['Q'][0]['node_type'], "B's steps are lowered too");
        self::assertSame(702, $byName['Q'][0]['config']['host_id']);
        $metas = array_column(array_filter($g['edges'], fn($e) => $e['meta'] !== null), 'meta');
        self::assertContains(['tag' => 'trigger'], $metas, 'edge meta is decoded on the run path');
        self::assertContains(['tag' => 'file'], $metas);
    }

    public function test_editor_graph_keeps_steps(): void
    {
        $g = (new WorkflowGraphRepository(self::twinDb()))->getGraphForFrontend(70);
        self::assertSame(['start', 'step', 'step', 'output'], array_column($g['nodes'], 'type'));
    }

    public function test_component_step_runs_its_component_with_one_exit(): void
    {
        $db = DispatcherDemoFixture::pdo();
        $db->exec("CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT NOT NULL DEFAULT 'person')");
        $db->exec('CREATE TABLE IF NOT EXISTS packages (role TEXT PRIMARY KEY, name TEXT, builtin INTEGER, capabilities TEXT, updated_at TEXT)');
        $db->exec('CREATE TABLE code_components (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL,
            description TEXT, code TEXT NOT NULL, exits TEXT NOT NULL, mcp_servers TEXT NOT NULL, timeout_s INTEGER NOT NULL DEFAULT 30,
            start_trigger TEXT, args TEXT, provides TEXT, created_at TEXT, updated_at TEXT)');
        $db->exec("INSERT INTO code_components (id, user_id, name, code, exits, mcp_servers) VALUES
            (5, 3, 'n-one', 'def run(input, call_tool):\n    return 1\n', '[\"a\",\"b\"]', '[]')");
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, steps, kind) VALUES (90, 3, 'C', '[]', 'twin')");
        $node = $db->prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, config) VALUES (?, ?, ?, ?)');
        $node->execute([901, 90, 'start', json_encode(['type' => 'start'])]);
        $node->execute([902, 90, 'step', json_encode(['type' => 'step', 'name' => 'S1', 'run' => ['kind' => 'component', 'code_component_id' => 5]])]);
        $node->execute([903, 90, 'output', json_encode(['type' => 'output'])]);
        $g = (new WorkflowGraphRepository($db))->getGraph(90);
        $s1 = array_values(array_filter($g['nodes'], fn($n) => (int) $n['id'] === 902))[0];
        self::assertSame('code', $s1['node_type']);
        self::assertStringContainsString('return 1', $s1['config']['code']);
        self::assertSame(['done'], $s1['config']['exits'], 'a Step has one output port');
    }

    /** The run's own folder (CodeNodeExecutor::runFolder), filled with $files once the run has its id. */
    private function fillRunFolder(array $files, ?string &$folder): void
    {
        $this->onEvent = function (array $ev) use ($files, &$folder): void {
            if (($ev['type'] ?? '') === 'workflow_start') {
                $folder = CodeNodeExecutor::runFolder((string) $ev['run_id']);
                foreach ($files as $name => $body) {
                    @mkdir(dirname($folder . '/' . $name), 0777, true);
                    file_put_contents($folder . '/' . $name, $body);
                }
            }
        };
    }

    private static function rmTree(?string $dir): void
    {
        if ($dir === null || !is_dir($dir)) {
            return;
        }
        foreach (new \RecursiveIteratorIterator(new \RecursiveDirectoryIterator($dir, \FilesystemIterator::SKIP_DOTS),
            \RecursiveIteratorIterator::CHILD_FIRST) as $f) {
            $f->isDir() ? rmdir($f->getPathname()) : unlink($f->getPathname());
        }
        rmdir($dir);
    }

    public function test_a_file_ref_reaches_the_next_code_step_as_a_path_through_a_workflow_exit(): void
    {
        $folder = null;
        $this->fillRunFolder(['r1/a.csv' => "col1,col2\n1,2\n"], $folder);
        $make = "def run(input, call_tool):\n    return {'route': 'done', 'text': 't', "
            . "'files': [{'name': 'a.csv', 'ref': 'node-output:/r1/a.csv', 'type': 'text/csv'}]}\n";
        $read = "def run(input, call_tool):\n    f = input['files'][0]\n    return open(f['path']).readline().strip()\n";
        $nodes = [['id' => 1, 'node_type' => 'start', 'config' => []], self::step(2, 'Make', self::code($make)),
            ['id' => 5, 'node_type' => 'passthrough', 'config' => ['type' => 'passthrough', 'role' => 'exit', 'name' => 'W']],
            self::step(3, 'Read', self::code($read)), ['id' => 4, 'node_type' => 'output', 'config' => []]];
        $edges = [self::edge(1, 2), self::edge(2, 5), self::edge(5, 3), self::edge(3, 4)];
        try {
            $out = $this->runTwin($nodes, $edges);
        } finally {
            self::rmTree($folder);
        }
        self::assertNotNull($folder);
        self::assertTrue($out['success'], $out['error'] ?? '');
        self::assertSame('col1,col2', $out['output']);
        self::assertSame('node-output:/r1/a.csv', $out['node_outputs'][5]['envelope']['files'][0]['ref']);
    }

    /**
     * Final review C-1: node A passes on a file with a `path` of its choosing, or a ref under a workflow output_folder
     * that names a server folder; node B must not get the server's file in either case.
     */
    public function test_two_code_nodes_cannot_pass_a_server_file_on(): void
    {
        $dir = sys_get_temp_dir() . '/twin_c1_' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents($dir . '/secret.txt', 'SERVER-SECRET');
        $read = "def run(input, call_tool):\n    f = input['files'][0]\n"
            . "    return {'route': 'done', 'output': 'path ' + repr(f.get('path')) + ': ' + (open(f['path']).read() if f.get('path') else '-')}\n";
        $cases = [
            'a path of its own' => ["'files': [{'name': 'loot.txt', 'ref': 'anything', 'path': " . var_export($dir . '/secret.txt', true) . "}]", []],
            'a ref under output_folder' => ["'files': [{'name': 'secret.txt', 'ref': 'node-output:/secret.txt', 'type': 'text/plain'}]",
                ['output_folder' => $dir]],
        ];
        try {
            foreach ($cases as $case => [$files, $wf]) {
                $a = "def run(input, call_tool):\n    return {'route': 'done', 'text': 'here', {$files}}\n";
                $nodes = [['id' => 1, 'node_type' => 'start', 'config' => []],
                    ['id' => 2, 'node_type' => 'code', 'config' => ['name' => 'A', 'code' => $a, 'exits' => ['done'], 'mcp_servers' => [], 'timeout_s' => 10]],
                    ['id' => 3, 'node_type' => 'code', 'config' => ['name' => 'B', 'code' => $read, 'exits' => ['done'], 'mcp_servers' => [], 'timeout_s' => 10]],
                    ['id' => 4, 'node_type' => 'output', 'config' => []]];
                $out = $this->runTwin($nodes, [self::edge(1, 2), self::edge(2, 3), self::edge(3, 4)], [], null, $wf);
                self::assertTrue($out['success'], "{$case}: " . ($out['error'] ?? ''));
                self::assertSame('path None: -', $out['output'], $case);
            }
        } finally {
            @unlink($dir . '/secret.txt');
            @rmdir($dir);
        }
    }
}
