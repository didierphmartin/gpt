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
 * A compiled LangGraph node with an output schema ends with a JSON answer following it: the agent factory's
 * response_format (OutputSchema), on the agent's turn or, with skill steps, on the last step. A workflow without a
 * schema compiles without the schema runtime; a dispatcher's schema is not applied (its answer is its route); swarm
 * packaging refuses a schema. The runs use fixtures/lg_run_probe.py's stub model (no LLM): with no provider profile,
 * create_agent forces the schema as a structured-output tool named after the schema, which the stub calls.
 */
class LangGraphOutputSchemaTest extends TestCase
{
    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
    private const FIXTURES = __DIR__ . '/../fixtures';
    private const SCHEMA = ['name' => 'memo', 'strict' => true, 'schema' => ['type' => 'object',
        'properties' => ['title' => ['type' => 'string'], 'done' => ['type' => 'boolean']], 'required' => ['title']]];

    private string $tmp = '';

    private static function python(): string
    {
        return getenv('LANGGRAPH_TEST_PYTHON') ?: self::VENV;
    }

    protected function setUp(): void
    {
        $this->tmp = sys_get_temp_dir() . '/lgschema_' . bin2hex(random_bytes(4));
        mkdir($this->tmp);
    }

    protected function tearDown(): void
    {
        if ($this->tmp !== '') {
            exec('rm -rf ' . escapeshellarg($this->tmp));
        }
    }

    private function needPython(): void
    {
        if (!is_executable(self::python())) {
            self::markTestSkipped('runner venv python missing (' . self::python() . ')');
        }
    }

    private static function pdo(): \PDO
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        return $pdo;
    }

    private static function agent(string $name, array $extra = []): array
    {
        return $extra + ['type' => 'agent-template', 'agent_name' => $name, 'agent_type' => 'standard',
            'instructions' => "You are {$name}.", 'agent_provider' => 'claude', 'model' => 'claude-sonnet-4-5',
            'tools' => [], 'settings' => ['temperature' => 0.7, 'max_tokens' => 4096]];
    }

    /** Start(1) -> agents 2.. in a chain -> Output(9). @param list<array> $agents node configs */
    private static function chain(array $agents): array
    {
        $nodes = [['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']]];
        $edges = [];
        $prev = '1';
        foreach ($agents as $i => $cfg) {
            $id = (string) ($i + 2);
            $nodes[] = ['id' => $id, 'node_type' => 'agent', 'config' => $cfg];
            $edges[] = ['from' => $prev, 'to' => $id, 'from_port' => 'output_1'];
            $prev = $id;
        }
        $nodes[] = ['id' => '9', 'node_type' => 'output', 'config' => ['type' => 'output']];
        $edges[] = ['from' => $prev, 'to' => '9', 'from_port' => 'output_1'];
        return ['nodes' => $nodes, 'edges' => $edges];
    }

    private function generator(array $graph, string $orchestration = 'workflow'): LangGraphGenerator
    {
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn((new Workflow(['id' => 44, 'name' => 'Schema run', 'user_id' => '3']))
            ->setOrchestration($orchestration));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn($graph);
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        return new LangGraphGenerator(self::pdo(), $wfRepo, $graphRepo, $agentRepo, "{$this->tmp}/skills");
    }

    /** @return array<string,string> path => code of the program in $form (single, modular, a2a) */
    private function files(array $graph, string $form): array
    {
        $gen = $this->generator($graph)->generate(44, '3', match ($form) {
            'modular' => ['modular' => true], 'a2a' => ['a2a' => true], default => [] });
        return isset($gen['files']) ? array_column($gen['files'], 'code', 'path') : ['workflow.py' => $gen['code']];
    }

    /** Writes the program under the temp dir and py_compiles every .py file; returns its root. */
    private function write(array $files, string $form): string
    {
        $root = "{$this->tmp}/{$form}";
        foreach ($files as $path => $code) {
            @mkdir(dirname("{$root}/{$path}"), 0777, true);
            file_put_contents("{$root}/{$path}", $code);
            if (str_ends_with($path, '.py')) {
                exec(escapeshellarg(self::python()) . ' -m py_compile ' . escapeshellarg("{$root}/{$path}") . ' 2>&1', $out, $rc);
                self::assertSame(0, $rc, "{$path} does not compile: " . implode("\n", $out));
            }
        }
        return $root;
    }

    /** @return array{int, string, ?string, list<array>} exit code, console, the probe's result (null when it raised), model turns */
    private function probe(array $args, array $script): array
    {
        $log = "{$this->tmp}/stub.jsonl";
        @unlink($log);
        $env = ['STUB_SCRIPT' => json_encode($script), 'STUB_LOG' => $log, 'SYNERGYAI_SKILLS_DIR' => "{$this->tmp}/skills",
            'SYNERGYAI_OUTPUT_ROOT' => "{$this->tmp}/outputs", 'SYNERGYAI_SCRATCH_DIR' => "{$this->tmp}/scratch",
            'RUNS_DIR' => "{$this->tmp}/runs"];
        $cmd = 'cd ' . escapeshellarg($this->tmp) . ' && env -u TYPESAFE_API_KEY -u MODEL_NAME';
        foreach ($env as $k => $v) {
            $cmd .= ' ' . $k . '=' . escapeshellarg($v);
        }
        $cmd .= ' ' . escapeshellarg(self::python()) . ' ' . escapeshellarg(self::FIXTURES . '/lg_run_probe.py')
            . ' ' . implode(' ', array_map('escapeshellarg', $args)) . ' 2>&1';
        exec($cmd, $out, $rc);
        $console = implode("\n", $out);
        $last = (string) end($out);
        $result = str_starts_with($last, 'RESULT ') ? substr($last, 7) : null;
        $turns = [];
        foreach (is_file($log) ? file($log, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) : [] as $line) {
            $turns[] = json_decode($line, true);
        }
        return [$rc, $console, $result, $turns];
    }

    /** Runs the whole workflow (single or modular); returns [rc, console, final output, turns]. */
    private function runWorkflow(array $graph, string $form, array $script): array
    {
        $root = $this->write($this->files($graph, $form), $form);
        [$rc, $console, $result, $turns] = $this->probe(['workflow', $form, $form === 'modular' ? $root : "{$root}/workflow.py", 'go'], $script);
        return [$rc, $console, $result === null ? null : json_decode($result, true)['output'], $turns];
    }

    private static function turnsOf(array $turns, string $marker): array
    {
        return array_values(array_filter($turns, fn($t) => str_contains($t['system'], $marker)));
    }

    /** @return array<string,array{string}> */
    public static function forms(): array
    {
        return ['single file' => ['single'], 'modular' => ['modular']];
    }

    public function test_a_workflow_without_a_schema_carries_no_schema_runtime(): void
    {
        foreach (['single', 'modular', 'a2a'] as $form) {
            $all = implode("\n", $this->files(self::chain([self::agent('Maker')]), $form));
            self::assertStringNotContainsString('OutputSchema', $all, $form);
            self::assertStringNotContainsString('response_format', $all, $form);
            self::assertStringNotContainsString('"output_schema"', $all, $form);
        }
    }

    /** @dataProvider forms */
    public function test_the_schema_is_frozen_into_the_node_entry(string $form): void
    {
        $all = implode("\n", $this->files(self::chain([self::agent('Maker', ['output_schema' => self::SCHEMA])]), $form));
        self::assertStringContainsString('"output_schema": {"name":"memo","description":"","strict":True,"schema":{"type":"object",'
            . '"properties":{"title":{"type":"string"},"done":{"type":"boolean"}},"required":["title"]}},', $all);
        self::assertStringContainsString('class OutputSchema:', $all);
        self::assertStringContainsString('create_react_agent(self.llm, tools, response_format=fmt)', $all);
        self::assertStringContainsString('def run_step(self, skill: dict, prior: str, llm, fmt=None) -> str:', $all);
        self::assertStringContainsString('def react(self, llm, tools: list, fmt=None):', $all);
    }

    /** @dataProvider forms */
    public function test_the_structured_answer_is_the_node_output(string $form): void
    {
        $this->needPython();
        $graph = self::chain([self::agent('Maker', ['output_schema' => self::SCHEMA]), self::agent('Reader')]);
        [$rc, $console, $final, $turns] = $this->runWorkflow($graph, $form, [
            'You are Maker.' => [['name' => 'memo', 'args' => ['title' => 'Été', 'done' => true]]],
            'You are Reader.' => [['name' => 'pass_on', 'args' => ['text' => 'ok']]],
        ]);
        self::assertSame(0, $rc, $console);
        $maker = self::turnsOf($turns, 'You are Maker.');
        self::assertContains('memo', $maker[0]['tools'], "the schema is offered as the structured-output tool\n{$console}");
        self::assertContains('pass_on', $maker[0]['tools'], 'pass_on is still offered');
        // The next node receives the structured answer as JSON text (non-ASCII kept as is).
        $reader = self::turnsOf($turns, 'You are Reader.');
        self::assertStringContainsString('{"title": "Été", "done": true}', end($reader[0]['messages']), $console);
        self::assertNotContains('memo', $reader[0]['tools'], 'a node without a schema is not forced');
    }

    /** @dataProvider forms */
    public function test_the_output_node_shows_the_json(string $form): void
    {
        $this->needPython();
        $graph = self::chain([self::agent('Maker', ['output_schema' => self::SCHEMA])]);
        [$rc, $console, $final] = $this->runWorkflow($graph, $form,
            ['You are Maker.' => [['name' => 'memo', 'args' => ['title' => 'Hi']]]]);
        self::assertSame(0, $rc, $console);
        self::assertSame(['title' => 'Hi'], json_decode((string) $final, true), $console);
    }

    /** @dataProvider forms */
    public function test_an_answer_outside_the_schema_fails_the_node(string $form): void
    {
        $this->needPython();
        // The stub answers in text without calling the schema's tool: there is no structured response.
        [$rc, $console, $final] = $this->runWorkflow(self::chain([self::agent('Maker', ['output_schema' => self::SCHEMA])]), $form, []);
        self::assertNotSame(0, $rc, $console);
        self::assertNull($final, $console);
        self::assertStringContainsString("Maker failed: the model gave no answer in the node's output schema", $console);
    }

    /** @dataProvider forms */
    public function test_with_skill_steps_only_the_last_step_is_forced(string $form): void
    {
        $this->needPython();
        foreach (['first', 'second'] as $dir) {
            @mkdir("{$this->tmp}/skills/{$dir}", 0777, true);
            file_put_contents("{$this->tmp}/skills/{$dir}/SKILL.md", "---\nname: {$dir}\n---\nRewrite the input ({$dir}).\n");
        }
        $graph = self::chain([self::agent('Maker', ['output_schema' => self::SCHEMA,
            'skills' => [['dir_name' => 'first', 'order' => 1], ['dir_name' => 'second', 'order' => 2]]])]);
        [$rc, $console, $final, $turns] = $this->runWorkflow($graph, $form, [
            "running the 'second' skill" => [['name' => 'memo', 'args' => ['title' => 'from the last step']]],
        ]);
        self::assertSame(0, $rc, $console);
        $maker = self::turnsOf($turns, 'You are Maker.');
        $first = self::turnsOf($turns, "running the 'first' skill");
        $second = self::turnsOf($turns, "running the 'second' skill");
        self::assertNotEmpty($maker, $console);
        self::assertNotEmpty($first, "the skill steps run\n{$console}");
        self::assertNotContains('memo', $maker[0]['tools'], 'the agent turn is not forced when skill steps follow');
        self::assertNotContains('memo', $first[0]['tools'], 'an earlier step is not forced');
        self::assertContains('memo', $second[0]['tools'], 'the last step is forced');
        self::assertSame(['title' => 'from the last step'], json_decode((string) $final, true), $console);
    }

    public function test_an_a2a_agent_server_answers_in_the_schema(): void
    {
        $this->needPython();
        $files = $this->files(self::chain([self::agent('Maker', ['output_schema' => self::SCHEMA]), self::agent('Reader')]), 'a2a');
        $maker = array_values(array_filter(array_keys($files), fn($p) => str_contains($files[$p], '"display": "Maker"')
            && str_contains($files[$p], 'NODE = {')));
        $reader = array_values(array_filter(array_keys($files), fn($p) => str_contains($files[$p], '"display": "Reader"')
            && str_contains($files[$p], 'NODE = {')));
        self::assertCount(1, $maker);
        self::assertStringContainsString('class OutputSchema:', $files[$maker[0]]);
        self::assertStringNotContainsString('OutputSchema', $files[$reader[0]], 'a server whose node has no schema is unchanged');
        $root = $this->write($files, 'a2a');
        [$rc, $console, $result] = $this->probe(['node', 'a2a', "{$root}/{$maker[0]}", 'make a memo'],
            ['You are Maker.' => [['name' => 'memo', 'args' => ['title' => 'A2A']]]]);
        self::assertSame(0, $rc, $console);
        self::assertSame(['title' => 'A2A'], json_decode((string) json_decode((string) $result, true)['text'], true), $console);
    }

    public function test_response_format_titles_the_schema_and_asks_openai_for_strict(): void
    {
        $this->needPython();
        $root = $this->write($this->files(self::chain([self::agent('Maker', ['output_schema' => self::SCHEMA + ['description' => 'A memo.']])]), 'single'), 'single');
        $py = 'import importlib.util, json, sys' . "\n"
            . 'spec = importlib.util.spec_from_file_location("wf", sys.argv[1]); m = importlib.util.module_from_spec(spec); sys.modules["wf"] = m; spec.loader.exec_module(m)' . "\n"
            . 's = m.AGENTS["2"]["output_schema"]' . "\n"
            . 'o = m.OutputSchema.response_format(s, "openai")' . "\n"
            . 'print(json.dumps({"claude": m.OutputSchema.response_format(s, "claude"), "none": m.OutputSchema.response_format(None, "claude"),'
            . ' "openai": [type(o).__name__, o.schema_spec.strict, o.schema_spec.name],'
            . ' "loose": type(m.OutputSchema.response_format({**s, "strict": False}, "openai")).__name__}))' . "\n";
        file_put_contents("{$this->tmp}/fmt.py", $py);
        exec('cd ' . escapeshellarg($this->tmp) . ' && ' . escapeshellarg(self::python()) . ' fmt.py ' . escapeshellarg("{$root}/workflow.py") . ' 2>&1', $out, $rc);
        self::assertSame(0, $rc, implode("\n", $out));
        $got = json_decode((string) end($out), true);
        self::assertSame(['type' => 'object', 'properties' => ['title' => ['type' => 'string'], 'done' => ['type' => 'boolean']],
            'required' => ['title'], 'title' => 'memo', 'description' => 'A memo.'], $got['claude']);
        self::assertNull($got['none']);
        self::assertSame(['ProviderStrategy', true, 'memo'], $got['openai']);
        self::assertSame('dict', $got['loose'], 'a schema that is not strict is passed as is');
    }

    public function test_a_dispatcher_schema_is_not_applied(): void
    {
        $graph = ['nodes' => [
            ['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']],
            ['id' => '2', 'node_type' => 'agent', 'config' => self::agent('Router', ['agent_type' => 'dispatcher', 'output_schema' => self::SCHEMA])],
            ['id' => '3', 'node_type' => 'agent', 'config' => self::agent('Billing')],
            ['id' => '4', 'node_type' => 'agent', 'config' => self::agent('Support')],
        ], 'edges' => [
            ['from' => '1', 'to' => '2', 'from_port' => 'output_1'],
            ['from' => '2', 'to' => '3', 'from_port' => 'output_1'],
            ['from' => '2', 'to' => '4', 'from_port' => 'output_1'],
        ]];
        $all = implode("\n", $this->files($graph, 'single'));
        self::assertStringContainsString('"kind": "dispatcher"', $all);
        self::assertStringNotContainsString('"output_schema"', $all);
        self::assertStringNotContainsString('OutputSchema', $all);
    }

    public function test_swarm_packaging_refuses_a_schema_naming_the_node(): void
    {
        $graph = ['nodes' => [
            ['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']],
            ['id' => '2', 'node_type' => 'agent', 'config' => self::agent('Planner', ['output_schema' => self::SCHEMA])],
            ['id' => '3', 'node_type' => 'agent', 'config' => self::agent('Booker')],
        ], 'edges' => [
            ['from' => '1', 'to' => '2', 'from_port' => 'output_1'],
            ['from' => '1', 'to' => '3', 'from_port' => 'output_1'],
        ]];
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('Node "Planner": an output schema is not supported by the swarm packaging yet. '
            . 'Remove its output schema, or turn off "Run as a swarm" in the workflow settings.');
        $this->generator($graph, 'swarm')->generate(44, '3', ['modular' => true]);
    }
}
