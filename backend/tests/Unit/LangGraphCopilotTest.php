<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;
use PHPUnit\Framework\TestCase;

/**
 * A LangGraph program compiled while its user reaches the models through GitHub Copilot (spec 2026-12-13,
 * "Compiled programs"): the program starts its copilot_bridge.py once and every model is a ChatOpenAI on
 * COPILOT_BASE_URL. The E2E runs the compiled programs in the runner venv (LANGGRAPH_TEST_PYTHON overrides)
 * against fixtures/fake_mcp_server.py's fake /chat/completions; no real Copilot is ever called.
 */
final class LangGraphCopilotTest extends TestCase
{
    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
    private const FIXTURES = __DIR__ . '/../fixtures';

    /** The bridge-start block, verbatim. */
    private const START = "if not os.environ.get(\"COPILOT_BASE_URL\"):\n"
        . "    import copilot_bridge  # GitHub Copilot bridge, copied into this folder\n"
        . "    os.environ[\"COPILOT_BASE_URL\"] = copilot_bridge.start_background()\n";

    private const FORMS = ['single' => [], 'modular' => ['modular' => true], 'a2a' => ['a2a' => true]];

    private static function agent(string $name, string $provider, string $model): array
    {
        return ['type' => 'agent-template', 'agent_name' => $name, 'agent_type' => 'standard',
            'instructions' => "You are {$name}.", 'agent_provider' => $provider, 'model' => $model,
            'tools' => [], 'settings' => ['temperature' => 0.7, 'max_tokens' => 4096]];
    }

    /** Start -> Writer (claude) -> Editor (openai) -> Output. */
    private static function graph(): array
    {
        return ['nodes' => [
            ['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']],
            ['id' => '2', 'node_type' => 'agent-template', 'config' => self::agent('Writer', 'claude', 'claude-sonnet-4-5')],
            ['id' => '3', 'node_type' => 'agent-template', 'config' => self::agent('Editor', 'openai', 'gpt-5')],
            ['id' => '9', 'node_type' => 'output', 'config' => ['type' => 'output']],
        ], 'edges' => [
            ['from' => '1', 'to' => '2', 'from_port' => 'output_1'],
            ['from' => '2', 'to' => '3', 'from_port' => 'output_1'],
            ['from' => '3', 'to' => '9', 'from_port' => 'output_1'],
        ]];
    }

    /** @return array<string,string> path => code (the single file as its own file name) */
    private function compile(string $form, ?string $mode): array
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn(new Workflow(['id' => 44, 'name' => 'Relay run', 'user_id' => '3']));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn(self::graph());
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        $gen = new LangGraphGenerator($pdo, $wfRepo, $graphRepo, $agentRepo, sys_get_temp_dir() . '/no-skills-here');
        if ($mode !== null) {
            $gen->withLlmAccess($mode);
        }
        $out = $gen->generate(44, '3', self::FORMS[$form]);
        return isset($out['files']) ? array_column($out['files'], 'code', 'path') : [$out['filename'] => $out['code']];
    }

    /** @return array<string,string> the .py files of a compile, the copied bridge left out */
    private static function python(array $files): array
    {
        return array_filter($files, fn($c, $p) => str_ends_with($p, '.py') && $p !== 'copilot_bridge.py', ARRAY_FILTER_USE_BOTH);
    }

    public function testCopilotProgramStartsBridgeOnce(): void
    {
        foreach (['single' => null, 'modular' => 'common.py', 'a2a' => 'orchestrator.py'] as $form => $starter) {
            $py = self::python($this->compile($form, 'copilot'));
            $counts = array_filter(array_map(fn($c) => substr_count($c, self::START), $py));
            $starter ??= array_key_first($py);
            $this->assertSame([$starter => 1], $counts, "{$form}: the bridge starts once, in {$starter}");
            $code = $py[$starter];
            $start = strpos($code, self::START);
            $this->assertLessThan($start, strpos($code, 'load_dotenv(os.path.join('), "{$form}: after the .env is read (its COPILOT_GITHUB_TOKEN)");
            if ($form !== 'a2a') {
                $this->assertGreaterThan($start, strpos($code, 'def _make_llm('), "{$form}: before any model is built");
            }
        }
        // A2A: the agent servers the launcher spawns inherit its environment, COPILOT_BASE_URL included; a server
        // started alone (--no-spawn, another host) has none and starts its own bridge from the program folder.
        $a2a = $this->compile('a2a', 'copilot');
        $this->assertStringContainsString('proc = subprocess.Popen([sys.executable, "-u", path, "--port", str(port)], cwd=_HERE,'
            . "\n                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)", $a2a['orchestrator.py']);
        $this->assertStringContainsString('copilot_bridge.py', implode(',', array_keys($a2a)));
        foreach (['agents/2_writer.py', 'agents/3_editor.py'] as $agent) {
            $code = $a2a[$agent];
            $this->assertStringContainsString("if not os.environ.get(\"COPILOT_BASE_URL\"):", $code);
            $this->assertStringContainsString('    sys.path.insert(0, os.path.dirname(_HERE))', $code);
            $this->assertSame(1, substr_count($code, 'copilot_bridge.start_background()'), $agent);
        }
        $this->assertStringNotContainsString('copilot_bridge', $a2a['api.py'], 'api.py imports orchestrator, which starts it');
    }

    public function testCopilotModelClient(): void
    {
        $client = "def _copilot(model, temperature, max_tokens):\n";
        foreach (['single' => null, 'modular' => 'common.py', 'a2a' => 'agents/2_writer.py'] as $form => $factory) {
            $py = self::python($this->compile($form, 'copilot'));
            $code = $py[$factory ?? array_key_first($py)];
            $this->assertStringContainsString("        case \"copilot\":\n            return _copilot(model, temperature, max_tokens)\n", $code, $form);
            $this->assertStringContainsString($client, $code, $form);
            $fn = substr($code, strpos($code, $client), 1000);
            $this->assertLessThan(strpos($fn, 'return ChatOpenAI('), strpos($fn, "    if not os.environ.get(\"COPILOT_BASE_URL\"):\n"),
                "{$form}: an empty COPILOT_BASE_URL stops it before the client");
            $this->assertStringContainsString('return ChatOpenAI(', $fn);
            $this->assertStringContainsString('base_url=os.environ["COPILOT_BASE_URL"],', $fn);
            $this->assertStringContainsString('api_key="copilot",', $fn);
            $this->assertStringContainsString('max_tokens=max_tokens,', $fn);
            $all = implode("\n", $py);
            $this->assertStringNotContainsString('"provider": "claude"', $all, "{$form}: every agent reaches its model through Copilot");
            $this->assertStringContainsString('claude-sonnet-4-5', $all, "{$form}: models kept");
        }
    }

    /** Review M1: the emitted _copilot, run with COPILOT_BASE_URL empty, raises and builds no client. */
    public function testCopilotClientStopsWithoutBaseUrl(): void
    {
        foreach (['single' => null, 'modular' => 'common.py', 'a2a' => 'agents/2_writer.py'] as $form => $factory) {
            $py = self::python($this->compile($form, 'copilot'));
            $code = $py[$factory ?? array_key_first($py)];
            $r = CopilotFactoryProbe::run(CopilotFactoryProbe::topLevel($code, 'def _copilot('), "_copilot('gpt-5', 0.7, 4096)");
        $this->assertStringStartsWith('ERROR GitHub Copilot: COPILOT_BASE_URL is empty', $r['empty']);
        $this->assertSame([], $r['emptyCalls'], 'no client is built without the bridge');
        $this->assertSame('built', $r['set']);
            $this->assertSame('http://127.0.0.1:9/v1', $r['setCalls'][0]['base_url'], $form);
        }
    }

    public function testKeysModeUnchanged(): void
    {
        foreach (array_keys(self::FORMS) as $form) {
            $stamp = fn(array $files) => preg_replace('/^(\s*Generated:).*$/m', '$1', $files);   // the compile time
            $default = $this->compile($form, null);
            $this->assertSame($stamp($default), $stamp($this->compile($form, 'keys')), $form);
            foreach ($default as $path => $code) {
                $this->assertStringNotContainsStringIgnoringCase('copilot', $code, "{$form}: {$path}");
            }
        }
    }

    // ---------- E2E: the compiled programs against a fake OpenAI-compatible model ----------

    private static function venv(): string
    {
        return getenv('LANGGRAPH_TEST_PYTHON') ?: self::VENV;
    }

    private static function freePort(): int
    {
        $s = stream_socket_server('tcp://127.0.0.1:0');
        $port = (int) substr(strrchr((string) stream_socket_get_name($s, false), ':'), 1);
        fclose($s);
        return $port;
    }

    /** @return array{resource, string} the fake server process and its /v1 base URL */
    private static function startFakeModel(string $log): array
    {
        $port = self::freePort();
        $proc = proc_open([self::venv(), self::FIXTURES . '/fake_mcp_server.py', (string) $port, $log],
            [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
        for ($i = 0; $i < 50; $i++) {
            if (($c = @fsockopen('127.0.0.1', $port)) !== false) {
                fclose($c);
                return [$proc, "http://127.0.0.1:{$port}/v1"];
            }
            usleep(100000);
        }
        proc_terminate($proc, SIGKILL);
        self::fail('the fake model server never started listening');
    }

    /** Runs $argv in $cwd with $env (plus PATH/HOME); returns [exit code, console]. */
    private static function runProgram(array $argv, string $cwd, array $env): array
    {
        $p = proc_open($argv, [1 => ['pipe', 'w'], 2 => ['redirect', 1]], $pipes, $cwd,
            ['PATH' => (string) getenv('PATH'), 'HOME' => (string) getenv('HOME'), 'PYTHONUNBUFFERED' => '1'] + $env);
        $text = (string) stream_get_contents($pipes[1]);
        return [proc_close($p), $text];
    }

    private static function write(string $root, array $files): void
    {
        foreach ($files as $path => $code) {
            @mkdir(dirname("{$root}/{$path}"), 0777, true);
            file_put_contents("{$root}/{$path}", $code);
        }
    }

    public function testCompiledProgramsAnswerThroughCopilotBaseUrl(): void
    {
        if (!is_executable(self::venv())) {
            self::markTestSkipped('runner venv python missing (' . self::venv() . ')');
        }
        $tmp = sys_get_temp_dir() . '/lgcopilot_' . bin2hex(random_bytes(4));
        mkdir($tmp);
        [$fake, $base] = self::startFakeModel("{$tmp}/llm.jsonl");
        try {
            $env = ['COPILOT_BASE_URL' => $base, 'SYNERGYAI_OUTPUT_ROOT' => "{$tmp}/outputs", 'RUNS_DIR' => "{$tmp}/runs",
                'A2A_BASE_PORT' => (string) self::freePort()];
            foreach (['single' => null, 'modular' => 'workflow.py', 'a2a' => 'orchestrator.py'] as $form => $entry) {
                $files = $this->compile($form, 'copilot');
                $entry ??= array_key_first($files);
                self::write("{$tmp}/{$form}", $files);
                [$rc, $console] = self::runProgram([self::venv(), $entry, 'go'], "{$tmp}/{$form}", $env);
                echo "\n--- {$form} ---\n" . substr($console, -1500) . "\n";
                $this->assertSame(0, $rc, $console);
                $this->assertStringContainsString('answer from gpt-5', $console, "{$form}: the Editor's own model, through COPILOT_BASE_URL");
            }
            $models = array_map(fn($l) => json_decode($l, true)['model'], file("{$tmp}/llm.jsonl", FILE_IGNORE_NEW_LINES));
            $this->assertSame(['claude-sonnet-4-5', 'gpt-5'], array_values(array_unique($models)));
        } finally {
            proc_terminate($fake, SIGKILL);
            proc_close($fake);
            exec('rm -rf ' . escapeshellarg($tmp));
        }
    }

    /**
     * A2A without COPILOT_BASE_URL: the launcher starts the bridge once and its agent servers use it. The package's
     * copilot_bridge.py is swapped for a stand-in that logs each start and answers the fake model's URL.
     */
    public function testA2ALauncherStartsOneBridgeItsAgentsShare(): void
    {
        if (!is_executable(self::venv())) {
            self::markTestSkipped('runner venv python missing (' . self::venv() . ')');
        }
        $tmp = sys_get_temp_dir() . '/lgcopilot_' . bin2hex(random_bytes(4));
        mkdir($tmp);
        [$fake, $base] = self::startFakeModel("{$tmp}/llm.jsonl");
        try {
            $files = $this->compile('a2a', 'copilot');
            $files['copilot_bridge.py'] = "import os\n\ndef start_background(state_dir=None):\n"
                . "    with open(os.environ[\"BRIDGE_LOG\"], \"a\") as f:\n        f.write(f\"{os.getpid()}\\n\")\n"
                . "    return " . var_export($base, true) . "\n";
            self::write("{$tmp}/a2a", $files);
            [$rc, $console] = self::runProgram([self::venv(), 'orchestrator.py', 'go'], "{$tmp}/a2a", ['BRIDGE_LOG' => "{$tmp}/bridge.log",
                'SYNERGYAI_OUTPUT_ROOT' => "{$tmp}/outputs", 'A2A_BASE_PORT' => (string) self::freePort()]);
            echo "\n--- a2a, bridge started by the launcher ---\n" . substr($console, -1500) . "\n";
            $this->assertSame(0, $rc, $console);
            $this->assertStringContainsString('answer from gpt-5', $console);
            $this->assertCount(1, file("{$tmp}/bridge.log"), 'one bridge for the launcher and its two agent servers');
        } finally {
            proc_terminate($fake, SIGKILL);
            proc_close($fake);
            exec('rm -rf ' . escapeshellarg($tmp));
        }
    }
}
