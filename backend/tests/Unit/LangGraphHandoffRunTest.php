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
 * Compiled LangGraph agents pass on and receive text, data and files as the editor's runner does: the pass_on tool,
 * a tool's declared output (_meta["synergyai/node_output"], read with resources/read), received files staged for the
 * agent's scripts at /scratch/input/<sender>/, and the input block in the receiving agent's context. Every model is
 * the stub of fixtures/lg_run_probe.py (no LLM); MCP is fixtures/fake_mcp_server.py. Runner venv
 * (LANGGRAPH_TEST_PYTHON overrides).
 */
class LangGraphHandoffRunTest extends TestCase
{
    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
    private const FIXTURES = __DIR__ . '/../fixtures';
    private const REPORT = "# Report\nhello from the tool\n";   // fake_mcp_server.py's mem://report.md

    /** @var resource|null */
    private $server = null;
    private string $url = '';
    private string $tmp = '';

    private static function python(): string
    {
        return getenv('LANGGRAPH_TEST_PYTHON') ?: self::VENV;
    }

    protected function setUp(): void
    {
        if (!is_executable(self::python())) {
            self::markTestSkipped('runner venv python missing (' . self::python() . ')');
        }
        $this->tmp = sys_get_temp_dir() . '/lghand_' . bin2hex(random_bytes(4));
        mkdir($this->tmp);
        $sock = stream_socket_server('tcp://127.0.0.1:0');
        $port = (int) substr(strrchr(stream_socket_get_name($sock, false), ':'), 1);
        fclose($sock);
        $this->server = proc_open(['python3', self::FIXTURES . '/fake_mcp_server.py', (string) $port, "{$this->tmp}/mcp.jsonl"],
            [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
        $this->url = "http://127.0.0.1:{$port}";
        for ($i = 0; $i < 50; $i++) {
            $c = @fsockopen('127.0.0.1', $port, $en, $es, 0.1);
            if ($c) {
                fclose($c);
                return;
            }
            usleep(100000);
        }
        self::fail('fake MCP server did not start');
    }

    protected function tearDown(): void
    {
        if (is_resource($this->server)) {
            proc_terminate($this->server);
            proc_close($this->server);
        }
        if ($this->tmp !== '') {
            exec('rm -rf ' . escapeshellarg($this->tmp));
        }
    }

    private function pdo(): \PDO
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $st = $pdo->prepare("INSERT INTO mcp_servers VALUES (7, '3', 'Files', ?, 1)");
        $st->execute([$this->url]);
        $pdo->exec("INSERT INTO mcp_server_tools VALUES (1, 7, 'make_report', 'Make the report', '{}')");
        return $pdo;
    }

    private static function agent(string $name, array $extra = []): array
    {
        return $extra + ['type' => 'agent-template', 'agent_name' => $name, 'agent_type' => 'standard',
            'instructions' => "You are {$name}.", 'agent_provider' => 'claude', 'model' => 'claude-sonnet-4-5',
            'tools' => [], 'settings' => ['temperature' => 0.7, 'max_tokens' => 4096]];
    }

    private static function code(string $name, string $body): array
    {
        return ['type' => 'code', 'name' => $name, 'exits' => ['next'], 'mcp_servers' => [], 'timeout_s' => 30,
            'code' => "def run(input, call_tool):\n    {$body}\n"];
    }

    /** Start(1) -> nodes 2.. in a chain -> Output. @param list<array{string, array}> $chain [node_type, config] */
    private static function chain(array $chain): array
    {
        $nodes = [['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']]];
        $edges = [];
        $prev = '1';
        foreach ($chain as $i => [$type, $cfg]) {
            $id = (string) ($i + 2);
            $nodes[] = ['id' => $id, 'node_type' => $type, 'config' => $cfg];
            $edges[] = ['from' => $prev, 'to' => $id, 'from_port' => 'output_1'];
            $prev = $id;
        }
        $nodes[] = ['id' => '9', 'node_type' => 'output', 'config' => ['type' => 'output']];
        $edges[] = ['from' => $prev, 'to' => '9', 'from_port' => 'output_1'];
        return ['nodes' => $nodes, 'edges' => $edges];
    }

    /** Writes the program (single file or package) under the temp dir; returns the probe's target. */
    private function program(array $graph, string $form): string
    {
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn(new Workflow(['id' => 44, 'name' => 'Handoff run', 'user_id' => '3']));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn($graph);
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        $gen = (new LangGraphGenerator($this->pdo(), $wfRepo, $graphRepo, $agentRepo, "{$this->tmp}/skills"))
            ->generate(44, '3', $form === 'modular' ? ['modular' => true] : []);
        $root = "{$this->tmp}/{$form}";
        $files = isset($gen['files']) ? array_column($gen['files'], 'code', 'path') : ['workflow.py' => $gen['code']];
        foreach ($files as $path => $code) {
            @mkdir(dirname("{$root}/{$path}"), 0777, true);
            file_put_contents("{$root}/{$path}", $code);
        }
        return $form === 'modular' ? $root : "{$root}/workflow.py";
    }

    /**
     * Runs the program once through lg_run_probe.py with the stub model scripted by $script.
     * @return array{int, string, ?string, list<array>} exit code, console, final output (null when the run raised), model turns
     */
    private function runWorkflow(array $graph, string $form, array $script, array $extraEnv = []): array
    {
        $target = $this->program($graph, $form);
        $log = "{$this->tmp}/stub.jsonl";
        @unlink($log);
        $env = ['STUB_SCRIPT' => json_encode($script), 'STUB_LOG' => $log, 'SYNERGYAI_SKILLS_DIR' => "{$this->tmp}/skills",
            'SYNERGYAI_OUTPUT_ROOT' => "{$this->tmp}/outputs", 'SYNERGYAI_SCRATCH_DIR' => "{$this->tmp}/scratch",
            'RUNS_DIR' => "{$this->tmp}/runs"] + $extraEnv;
        $cmd = 'cd ' . escapeshellarg($this->tmp) . ' && env -u TYPESAFE_API_KEY -u MODEL_NAME';
        foreach ($env as $k => $v) {
            $cmd .= ' ' . $k . '=' . escapeshellarg($v);
        }
        $cmd .= ' ' . escapeshellarg(self::python()) . ' ' . escapeshellarg(self::FIXTURES . '/lg_run_probe.py')
            . ' workflow ' . ($form === 'modular' ? 'modular' : 'single') . ' ' . escapeshellarg($target) . ' go 2>&1';
        exec($cmd, $out, $rc);
        $console = implode("\n", $out);
        $last = (string) end($out);
        $final = str_starts_with($last, 'RESULT ') ? json_decode(substr($last, 7), true)['output'] : null;
        $turns = [];
        foreach (is_file($log) ? file($log, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) : [] as $line) {
            $turns[] = json_decode($line, true);
        }
        return [$rc, $console, $final, $turns];
    }

    /** The model turns of the node whose system message contains $marker. */
    private static function turnsOf(array $turns, string $marker): array
    {
        return array_values(array_filter($turns, fn($t) => str_contains($t['system'], $marker)));
    }

    /** @return array<string,array{string}> */
    public static function forms(): array
    {
        return ['single file' => ['single'], 'modular' => ['modular']];
    }

    /** @dataProvider forms */
    public function test_pass_on_data_reaches_code_node(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker')], ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ['You are Maker.' => [['name' => 'pass_on', 'args' => ['data' => ['x' => 1]]]]]);
        self::assertSame(0, $rc, $console);
        self::assertSame("got {'x': 1}", $final, $console);
    }

    /** @dataProvider forms */
    public function test_declared_file_reaches_next_agent_scripts(string $form): void
    {
        @mkdir("{$this->tmp}/skills/probe/scripts", 0777, true);
        file_put_contents("{$this->tmp}/skills/probe/SKILL.md", "---\nname: probe\n---\nCopy the input with scripts/copy.py.\n");
        file_put_contents("{$this->tmp}/skills/probe/scripts/copy.py",
            "import sys\nopen(sys.argv[2], 'w', encoding='utf-8').write(open(sys.argv[1], encoding='utf-8').read())\nprint('copied')\n");
        $graph = self::chain([
            ['agent', self::agent('Maker', ['tools' => ['make_report']])],
            ['agent', self::agent('Reader', ['bound_skill' => ['dir_name' => 'probe']])],
        ]);
        [$rc, $console, $final, $turns] = $this->runWorkflow($graph, $form, [
            'You are Maker.' => [['name' => 'make_report', 'args' => []]],
            "running the 'probe' skill" => [['name' => 'run_skill_script', 'args' => ['script' => 'scripts/copy.py',
                'argv' => ['/scratch/input/Maker/report.md', '/outputs/got.md'], 'read_outputs' => ['/outputs/got.md']]]],
        ]);
        self::assertSame(0, $rc, $console);
        // Reader's script read the file Maker's tool declared, staged at /scratch/input/Maker/report.md
        self::assertSame(self::REPORT, $final, $console);
        $block = "Input from node \"Maker\":\nthe report\nfiles (in /scratch/input/Maker/): report.md (text/plain, "
            . strlen(self::REPORT) . ' B)';
        $reader = self::turnsOf($turns, 'You are Reader.');
        self::assertNotEmpty($reader, $console);
        self::assertStringContainsString("\n\n" . $block . "\n\n---", end($reader[0]['messages']));
        self::assertStringNotContainsString('### Input from: Maker', end($reader[0]['messages']));
    }

    /** @dataProvider forms */
    public function test_no_pass_on_is_text_only(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker')], ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final, $turns] = $this->runWorkflow($graph, $form, []);
        self::assertSame(0, $rc, $console);
        self::assertStringStartsWith("got 'answer to: ", (string) $final, "the reply reaches the code node as text\n{$console}");
        $maker = self::turnsOf($turns, 'You are Maker.');
        self::assertContains('pass_on', $maker[0]['tools'], 'every agent is offered pass_on');
        self::assertStringEndsWith("\n\nOnly what you pass with pass_on(text, data, files) reaches the next node; your reply alone is passed as text. "
            . 'pass_on(forward: true) passes on everything this node received (text, data, files) unchanged.', $maker[0]['system']);
    }

    /** @dataProvider forms */
    public function test_unreadable_ref_fails_the_node(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker')], ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ['You are Maker.' => [['name' => 'pass_on', 'args' => [
            'files' => [['name' => 'x.md', 'ref' => 'node-output:/x.md', 'type' => 'text/markdown']]]]]]);
        self::assertNotSame(0, $rc, $console);
        self::assertNull($final, $console);
        self::assertStringContainsString('pass_on: file "x.md" (node-output:/x.md) could not be read: '
            . 'this node\'s scripts wrote no /node-output/x.md in this run', $console);
        self::assertStringNotContainsString('[node] [9] output', $console, 'the Output after it is skipped');
        self::assertStringNotContainsString("got ", $console, 'the code child is skipped');
    }

    /** @dataProvider forms */
    public function test_instructions_naming_pass_on_get_one_reminder(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker', ['instructions' => 'You are Maker. Call pass_on with your result.'])]]);
        [$rc, $console, , $turns] = $this->runWorkflow($graph, $form, []);
        self::assertSame(0, $rc, $console);
        $maker = self::turnsOf($turns, 'You are Maker.');
        $reminder = 'You ended your turn without calling pass_on, so nothing reaches the next node. If your task succeeded, '
            . 'call pass_on now with the text and data your instructions ask for, then reply with the same lines. '
            . 'If it failed, reply with your STOP line instead.';
        self::assertCount(2, $maker, "one turn, then one reminded turn\n{$console}");
        self::assertSame($reminder, end($maker[1]['messages']));
    }

    /** @dataProvider forms */
    public function test_pass_on_a_script_file(string $form): void
    {
        @mkdir("{$this->tmp}/skills/writer/scripts", 0777, true);
        file_put_contents("{$this->tmp}/skills/writer/SKILL.md", "---\nname: writer\n---\nWrite with scripts/w.py.\n");
        file_put_contents("{$this->tmp}/skills/writer/scripts/w.py",
            "import os, sys\nos.makedirs(sys.argv[1], exist_ok=True)\nopen(os.path.join(sys.argv[1], 'a.txt'), 'w').write('from the script')\n");
        $graph = self::chain([['agent', self::agent('Maker', ['bound_skill' => ['dir_name' => 'writer']])],
            ['code', self::code('Check', "return 'got ' + open(input['files'][0]['path']).read() + ' / ' + input['text']")]]);
        // The skill runs as the node's step, offered pass_on as every step is in the editor.
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ["running the 'writer' skill" => [
            ['name' => 'run_skill_script', 'args' => ['script' => 'scripts/w.py', 'argv' => ['/node-output']]],
            ['name' => 'pass_on', 'args' => ['text' => 'see file', 'files' => [['name' => 'a.txt', 'ref' => 'node-output:/a.txt', 'type' => 'text/plain']]]],
        ]]);
        self::assertSame(0, $rc, $console);
        self::assertSame('got from the script / see file', $final, $console);
    }
    /** A skill whose scripts are given as name => code. */
    private function skill(string $dir, array $scripts): void
    {
        @mkdir("{$this->tmp}/skills/{$dir}/scripts", 0777, true);
        file_put_contents("{$this->tmp}/skills/{$dir}/SKILL.md", "---\nname: {$dir}\n---\nRun the scripts.\n");
        foreach ($scripts as $name => $code) {
            file_put_contents("{$this->tmp}/skills/{$dir}/scripts/{$name}", $code);
        }
    }

    /**
     * Fix round 1: a pass_on in the same turn as the script that writes its file, even listed first, finds it.
     * @dataProvider forms
     */
    public function test_pass_on_in_the_same_round_as_its_script(string $form): void
    {
        $this->skill('writer', ['w.py' => "import os, sys, time\ntime.sleep(0.5)\nopen(os.path.join(sys.argv[1], 'a.txt'), 'w').write('from the script')\n"]);
        $graph = self::chain([['agent', self::agent('Maker', ['bound_skill' => ['dir_name' => 'writer']])],
            ['code', self::code('Check', "return 'got ' + open(input['files'][0]['path']).read() + ' / ' + input['text']")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ["running the 'writer' skill" => [[
            ['name' => 'pass_on', 'args' => ['text' => 'see file', 'files' => [['name' => 'a.txt', 'ref' => 'node-output:/a.txt', 'type' => 'text/plain']]]],
            ['name' => 'run_skill_script', 'args' => ['script' => 'scripts/w.py', 'argv' => ['/node-output']]],
        ]]]);
        self::assertSame(0, $rc, $console);
        self::assertSame('got from the script / see file', $final, $console);
    }

    /**
     * Fix round 1: a declaration is per step: the tool's (main turn) is not passed on when the last step declares nothing.
     * @dataProvider forms
     */
    public function test_the_last_steps_declaration_is_passed_on(string $form): void
    {
        $this->skill('plain', []);
        $graph = self::chain([['agent', self::agent('Maker', ['tools' => ['make_report'], 'bound_skill' => ['dir_name' => 'plain']])],
            ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ['You are Maker.' => [['name' => 'make_report', 'args' => []]]]);
        self::assertSame(0, $rc, $console);
        self::assertStringStartsWith("got 'answer to: ", (string) $final, "the step's reply, not the tool's report.md\n{$console}");
    }

    /**
     * Fix round 1: a skill that declares through $CONVERT_NODE_OUTPUT (convert-to-*'s core_finish.py) declares as in the browser.
     * @dataProvider forms
     */
    public function test_a_script_declares_through_convert_node_output(string $form): void
    {
        $this->skill('conv', ['c.py' => "import os\nfrom pathlib import Path\nout = Path(os.environ.get('CONVERT_NODE_OUTPUT', '/node-output'))\n"
            . "if out.is_dir():\n    (out / 'index.md').write_text('# Converted')\n    (out / '_summary.txt').write_text('converted 3/3')\n"]);
        $graph = self::chain([['agent', self::agent('Maker', ['bound_skill' => ['dir_name' => 'conv']])],
            ['code', self::code('Check', "return 'got ' + input['text'] + ' / ' + open(input['files'][0]['path']).read()")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ["running the 'conv' skill" => [
            ['name' => 'run_skill_script', 'args' => ['script' => 'scripts/c.py']]]]);
        self::assertSame(0, $rc, $console);
        self::assertSame('got converted 3/3 / # Converted', $final, $console);
    }

    /**
     * Fix round 1 (stepFailedAfter): a script failing after the step declared its output fails the node.
     * @dataProvider forms
     */
    public function test_a_script_failing_after_a_declaration_fails_the_node(string $form): void
    {
        $this->skill('twice', ['ok.py' => "import sys\nopen(sys.argv[1] + '/a.txt', 'w').write('x')\n", 'bad.py' => "import sys\nsys.exit(3)\n"]);
        $graph = self::chain([['agent', self::agent('Maker', ['bound_skill' => ['dir_name' => 'twice']])],
            ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ["running the 'twice' skill" => [
            ['name' => 'run_skill_script', 'args' => ['script' => 'scripts/ok.py', 'argv' => ['/node-output']]],
            ['name' => 'run_skill_script', 'args' => ['script' => 'scripts/bad.py']],
        ]]);
        self::assertNotSame(0, $rc, $console);
        self::assertNull($final, $console);
        self::assertStringContainsString('[node] [2] ✗ RuntimeError: answer to: ', $console);
        self::assertStringNotContainsString('[node] [9] output', $console);
    }

    /**
     * An mcp-resource:// ref is read from the server it names.
     * @dataProvider forms
     */
    public function test_pass_on_an_mcp_resource(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker', ['tools' => ['make_report']])],
            ['code', self::code('Check', "return 'got ' + open(input['files'][0]['path']).read()")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ['You are Maker.' => [['name' => 'pass_on', 'args' => [
            'files' => [['name' => 'r.md', 'ref' => 'mcp-resource://Files/mem://report.md', 'type' => 'text/markdown']]]]]]);
        self::assertSame(0, $rc, $console);
        self::assertSame('got ' . self::REPORT, $final, $console);
    }

    /**
     * An mcp-resource:// ref the server cannot read fails the node with the editor's text; what follows is skipped.
     * @dataProvider forms
     */
    public function test_pass_on_an_unreadable_mcp_resource_fails_the_node(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker', ['tools' => ['make_report']])],
            ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ['You are Maker.' => [['name' => 'pass_on', 'args' => [
            'files' => [['name' => 'r.md', 'ref' => 'mcp-resource://Files/mem://missing', 'type' => 'text/markdown']]]]]]);
        self::assertNotSame(0, $rc, $console);
        self::assertNull($final, $console);
        self::assertStringContainsString('pass_on: file "r.md" (mcp-resource://Files/mem://missing) could not be read: resource not found', $console);
        self::assertStringNotContainsString('[node] [9] output', $console);
        self::assertStringNotContainsString('got ', $console);
    }

    /**
     * A reply whose last non-empty line starts with STOP: fails the node (NodeEnvelope.isStop), with the editor's
     * text (CodeNode.failureSummary); nothing is passed on though the node declared a file, and what follows is skipped.
     * @dataProvider forms
     */
    public function test_a_stop_reply_fails_the_node_though_it_declared_a_file(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker', ['tools' => ['make_report']])],
            ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ['You are Maker.' => [['name' => 'make_report', 'args' => []]]],
            ['STUB_REPLY' => json_encode(['You are Maker.' => "I checked the report.\nSTOP: validate: failed\n"])]);
        self::assertNotSame(0, $rc, $console);
        self::assertNull($final, $console);
        self::assertStringContainsString('[node] [2] ✗ RuntimeError: Maker failed: STOP: validate: failed', $console);
        self::assertStringNotContainsString('got ', $console, 'the code child is skipped');
        self::assertStringNotContainsString('[node] [9] output', $console, 'the Output after it is skipped');
    }

    /**
     * STOP: only on the last non-empty line fails the node; earlier in the reply it is text like any other.
     * @dataProvider forms
     */
    public function test_a_stop_line_before_the_end_does_not_fail_the_node(string $form): void
    {
        $graph = self::chain([['agent', self::agent('Maker')], ['code', self::code('Check', "return 'got ' + repr(input)")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, [],
            ['STUB_REPLY' => json_encode(['You are Maker.' => "STOP: not really\nall good"])]);
        self::assertSame(0, $rc, $console);
        self::assertSame("got 'STOP: not really\\nall good'", $final, $console);
    }

    /**
     * On a LangChain/LangGraph with no tool-call hook (neither AgentMiddleware.awrap_tool_call nor
     * ToolNode(awrap_tool_call=)) an agent still runs and passes on: its pass_on waits for the scripts in flight.
     * @dataProvider forms
     */
    public function test_without_tool_call_hooks_an_agent_still_passes_on(string $form): void
    {
        $this->skill('writer', ['w.py' => "import os, sys, time\ntime.sleep(0.5)\nopen(os.path.join(sys.argv[1], 'a.txt'), 'w').write('from the script')\n"]);
        $graph = self::chain([['agent', self::agent('Maker', ['bound_skill' => ['dir_name' => 'writer']])],
            ['code', self::code('Check', "return 'got ' + open(input['files'][0]['path']).read() + ' / ' + input['text']")]]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form, ["running the 'writer' skill" => [[
            ['name' => 'run_skill_script', 'args' => ['script' => 'scripts/w.py', 'argv' => ['/node-output']]],
            ['name' => 'pass_on', 'args' => ['text' => 'see file', 'files' => [['name' => 'a.txt', 'ref' => 'node-output:/a.txt', 'type' => 'text/plain']]]],
        ]]], ['STUB_NO_TOOL_HOOKS' => '1']);
        self::assertSame(0, $rc, $console);
        self::assertStringContainsString('no tool-call hook', $console, 'the fallback ran');
        self::assertSame('got from the script / see file', $final, $console);
    }
}
