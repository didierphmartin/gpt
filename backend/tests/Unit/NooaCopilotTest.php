<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\NOOAGenerator;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;
use PHPUnit\Framework\TestCase;

/**
 * An NVIDIA OO Agents (NOOA) program compiled while its user reaches the models through GitHub Copilot (spec 2026-12-13,
 * "Compiled programs"): the program starts its copilot_bridge.py once and every model client is an
 * OpenAI-compatible client on COPILOT_BASE_URL -- never a provider's own endpoint. The E2E (NOOA_E2E=1) runs the
 * compiled programs against fixtures/fake_mcp_server.py's fake /chat/completions; no real Copilot is ever called. Its
 * python is NOOA_TEST_PYTHON when set (a venv with nooa[mcp]==0.0.8 and mcp<2: the runner venv has no nooa).
 */
final class NooaCopilotTest extends TestCase
{
    private const RUNNER_VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
    private const FIXTURES = __DIR__ . '/../fixtures';

    /** The bridge-start condition and call (the block's behaviour, not its every character). */
    private const GUARD = 'if not os.environ.get("COPILOT_BASE_URL"):';
    private const START = 'os.environ["COPILOT_BASE_URL"] = _copilot_bridge.start_background()';

    private const FORMS = ['single', 'modular', 'a2a'];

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
    public function compile(string $form, ?string $mode): array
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
        $gen = new NOOAGenerator($pdo, $wfRepo, $graphRepo, $agentRepo, sys_get_temp_dir() . '/no-skills-here');
        if ($mode !== null) {
            $gen->withLlmAccess($mode);
        }
        $out = match ($form) {
            'single' => $gen->generate(44, '3'),
            'modular' => $gen->generatePackage(44, '3'),
            'a2a' => $gen->generateA2A(44, '3'),
        };
        if (isset($out['files'])) {
            return array_column($out['files'], 'code', 'path');
        }
        return [$out['filename'] => $out['code']] + array_column($out['package_files'], 'code', 'path');
    }

    /** @return array<string,string> the .py files of a compile, the copied bridge left out */
    private static function python(array $files): array
    {
        return array_filter($files, fn($c, $p) => str_ends_with($p, '.py') && $p !== 'copilot_bridge.py', ARRAY_FILTER_USE_BOTH);
    }

    public function testCopilotProgramStartsBridgeOnce(): void
    {
        foreach (['single' => null, 'modular' => 'common.py', 'a2a' => 'orchestrator.py'] as $form => $starter) {
            $files = $this->compile($form, 'copilot');
            $this->assertArrayHasKey('copilot_bridge.py', $files, "{$form}: the package carries the bridge");
            $py = self::python($files);
            $starter ??= array_key_first($py);
            $counts = array_filter(array_map(fn($c) => substr_count($c, self::START), $py));
            // A2A: the launcher starts it; common.py (each agent server imports it) holds only the fallback.
            $expected = $form === 'a2a' ? ['orchestrator.py' => 1, 'common.py' => 1] : [$starter => 1];
            ksort($counts);
            ksort($expected);
            $this->assertSame($expected, $counts, "{$form}: where the bridge is started");
            $code = $py[$starter];
            $start = strpos($code, self::GUARD);
            $this->assertNotFalse($start, $form);
            $this->assertLessThan($start, strpos($code, 'load_dotenv(os.path.join('), "{$form}: after the .env is read (its COPILOT_GITHUB_TOKEN)");
            $this->assertSame(1, substr_count($code, self::GUARD), "{$form}: one guard");
            if ($form !== 'a2a') {
                $this->assertGreaterThan($start, strpos($code, 'from nooa import Agent'), "{$form}: before nooa is imported");
                $this->assertGreaterThan($start, strpos($code, 'def make_llm('), "{$form}: before any model is built");
            }
        }
        // A2A: the launcher starts the bridge before it spawns the agent servers; they inherit its environment
        // (no env= in the spawn call), COPILOT_BASE_URL included, so their common.py skips its own start.
        $a2a = $this->compile('a2a', 'copilot');
        $orch = $a2a['orchestrator.py'];
        $this->assertLessThan(strpos($orch, 'class AgentSupervisor'), strpos($orch, self::START));
        $this->assertMatchesRegularExpression('/subprocess\.Popen\(\[sys\.executable, "-u", path[^)]*\)/', $orch);
        preg_match('/subprocess\.Popen\((.*?)\)\n/s', $orch, $spawn);
        $this->assertStringNotContainsString('env=', $spawn[1], 'the agent servers get the launcher\'s environment');
        // A server started alone (--no-spawn, another host) starts its own bridge, read by path from the program
        // folder: common.py's fallback does not put anything on sys.path, and leaves no name behind for
        // `from common import *` (NOOA's common.py exports its _ names too: its __all__ is every non-dunder name).
        $common = $a2a['common.py'];
        $fallback = substr($common, strpos($common, self::GUARD), 900);
        $fallback = substr($fallback, 0, strpos($fallback, "\nPACKAGE_DIR"));
        $this->assertStringContainsString('spec_from_file_location', $fallback);
        $this->assertStringNotContainsString('sys.path', $fallback);
        $this->assertStringContainsString('del _importlib_util, _copilot_spec, _copilot_bridge', $fallback);
        $this->assertSame(0, preg_match('/^\s+(?!_)\w+\s*=(?!=)/m', $fallback), 'every name it binds is _-prefixed');
        $this->assertSame(1, substr_count($common, '__all__ = [n for n in dir() if not n.startswith("__")]'),
            'common.py\'s export rule, which the del above answers');
        $this->assertStringNotContainsString('copilot_bridge', $a2a['api.py'], 'api.py imports orchestrator, which starts it');
        foreach ($a2a as $path => $code) {
            if (str_starts_with($path, 'servers/')) {
                $this->assertStringNotContainsString('copilot_bridge', $code, "{$path}: its bridge comes from common.py");
            }
        }
    }

    public function testCopilotModelClient(): void
    {
        foreach (['single' => null, 'modular' => 'common.py', 'a2a' => 'common.py'] as $form => $factory) {
            $py = self::python($this->compile($form, 'copilot'));
            $code = $py[$factory ?? array_key_first($py)];
            // OPENAI_COMPATIBLE: copilot's base URL is COPILOT_BASE_URL (make_llm derives <PREFIX>_BASE_URL from the
            // key variable's name), its key the literal "copilot"; an empty base stops the run.
            $this->assertSame(1, substr_count($code, '    "copilot":  ("COPILOT_API_KEY",  None),'), $form);
            $this->assertSame(1, substr_count($code, '        if p == "copilot" and not base:'), $form);
            $this->assertSame(1, substr_count($code,
                'api_key="copilot" if p == "copilot" else os.environ.get(env_key), **kwargs)'), $form);
            $all = implode("\n", $py);
            $this->assertStringNotContainsString('"provider": "claude"', $all, "{$form}: every agent reaches its model through Copilot");
            $this->assertStringNotContainsString('"provider": "openai"', $all, $form);
            $this->assertSame(1, substr_count($all, 'llm=make_llm("copilot", "claude-sonnet-4-5", 4096, 0.7, None)'), "{$form}: model and form values kept");
            $this->assertSame(1, substr_count($all, 'llm=make_llm("copilot", "gpt-5", 4096, 0.7, None)'), $form);
        }
    }

    /**
     * The emitted make_llm, run (system python3, NOOA's get_llm_client recorded by a stand-in): a copilot model goes to
     * COPILOT_BASE_URL with the key "copilot" and the form's settings; with COPILOT_BASE_URL empty it raises and never
     * builds a client (it would fall back to OpenAI's own endpoint).
     */
    public function testCopilotClientNeverReachesAProviderDirectly(): void
    {
        $code = self::python($this->compile('single', 'copilot'));
        $code = reset($code);
        $from = strpos($code, 'OPENAI_COMPATIBLE = {');
        $end = strpos($code, "\n    raise RuntimeError(f\"Unknown provider {provider!r} for model {model!r}\")\n", strpos($code, 'def make_llm('));
        $this->assertNotFalse($end, 'the end of make_llm');
        $block = substr($code, $from, $end - $from) . "\n    raise RuntimeError('unknown provider')\n";
        $probe = "import json, os\nCALLS = []\ndef get_llm_client(model, **kw):\n    CALLS.append([model, kw])\n    return 'client'\n"
            . $block . "\n"
            . "os.environ['COPILOT_BASE_URL'] = 'http://127.0.0.1:9/v1'\n"
            . "make_llm('copilot', 'gpt-5', 4096, 0.7, None)\n"
            . "os.environ['COPILOT_BASE_URL'] = ''\n"
            . "try:\n    make_llm('copilot', 'gpt-5', 4096, 0.7, None)\n    print('NO ERROR')\nexcept RuntimeError as e:\n    print('ERROR', e)\n"
            . "print(json.dumps(CALLS))\n";
        $f = tempnam(sys_get_temp_dir(), 'nooacopilot_probe_');
        file_put_contents($f, $probe);
        exec('python3 ' . escapeshellarg($f) . ' 2>&1', $out, $rc);
        unlink($f);
        $this->assertSame(0, $rc, implode("\n", $out));
        $this->assertStringStartsWith('ERROR GitHub Copilot: COPILOT_BASE_URL is empty', $out[0]);
        $this->assertSame([['openai/gpt-5', ['api_base' => 'http://127.0.0.1:9/v1', 'api_key' => 'copilot',
            'max_tokens' => 4096, 'temperature' => 0.7]]], json_decode($out[1], true), 'one client, on the bridge; none without it');
    }

    /** Start -> playbook PB (deepseek "fake-pb", one #Request Approval) -> Output, in an in-memory workflow database. */
    private static function playbookGenerator(): NOOAGenerator
    {
        $pb = "Title: Time Off\n\nTrigger: PTO.\n\nInstructions:\n1. Say hello.\n2. #Request Approval from the manager then finish.\n\nActions used: #Request Approval\n";
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->setAttribute(\PDO::ATTR_DEFAULT_FETCH_MODE, \PDO::FETCH_ASSOC);
        $db->exec("CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY, user_id INTEGER, workspace_id INTEGER, name TEXT, description TEXT, steps TEXT, triggers TEXT, variables TEXT, enabled INTEGER DEFAULT 1, created_at TEXT, updated_at TEXT, output_storage_enabled INTEGER DEFAULT 0, output_folder TEXT, orchestration TEXT DEFAULT 'workflow', mlflow_tracing INTEGER DEFAULT 0, debug_mode INTEGER DEFAULT 0)");
        $db->exec('CREATE TABLE workflow_nodes (id INTEGER PRIMARY KEY, workflow_id INTEGER, node_type TEXT, agent_id INTEGER, config TEXT, pos_x INTEGER DEFAULT 0, pos_y INTEGER DEFAULT 0, drawflow_node_id TEXT, created_at TEXT)');
        $db->exec("CREATE TABLE workflow_edges (id INTEGER PRIMARY KEY, workflow_id INTEGER, from_node_id INTEGER, to_node_id INTEGER, from_port TEXT DEFAULT 'output_1', to_port TEXT DEFAULT 'input_1', condition_expr TEXT, created_at TEXT)");
        $db->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $db->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $db->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $db->exec("INSERT INTO agent_workflows (id, user_id, name, description, steps, orchestration) VALUES (74, 3, 'Playbook copilot', 'x', '[]', 'workflow')");
        $ins = $db->prepare('INSERT INTO workflow_nodes (id, workflow_id, node_type, agent_id, config, drawflow_node_id) VALUES (?, 74, ?, NULL, ?, ?)');
        $ins->execute([1, 'start', json_encode(['type' => 'start', 'prompt' => 'go']), '1']);
        $ins->execute([2, 'playbook', json_encode(['type' => 'playbook', 'name' => 'PB', 'playbook' => $pb, 'agent_provider' => 'deepseek',
            'model' => 'fake-pb', 'writes_enabled' => true]), '2']);
        $ins->execute([3, 'output', json_encode(['type' => 'output']), '3']);
        $db->exec('INSERT INTO workflow_edges (workflow_id, from_node_id, to_node_id) VALUES (74, 1, 2), (74, 2, 3)');
        return (new NOOAGenerator($db, new WorkflowRepository($db), new WorkflowGraphRepository($db), new AgentRepository($db)))
            ->withLlmAccess('copilot');
    }

    /** A playbook node's interpreter builds its model with _make_llm: that factory has the copilot arm too. */
    public function testPlaybookModelClient(): void
    {
        $code = self::playbookGenerator()->generate(74, '3')['code'];
        $factory = substr($code, strpos($code, "def _make_llm("));
        $factory = substr($factory, 0, strpos($factory, "\ndef ", 1));
        $this->assertSame(1, substr_count($factory, "        case \"copilot\":\n"));
        $arm = substr($factory, strpos($factory, "        case \"copilot\":\n"), 900);
        $arm = substr($arm, 0, strpos($arm, "        case ", 10));
        $this->assertStringContainsString('ChatOpenAI(', $arm);
        $this->assertLessThan(strpos($arm, 'ChatOpenAI('), strpos($arm, 'if not os.environ.get("COPILOT_BASE_URL"):'),
            'an empty COPILOT_BASE_URL stops it before any client is built');
        $this->assertStringContainsString('base_url=os.environ["COPILOT_BASE_URL"]', $arm);
        $this->assertStringContainsString('api_key="copilot"', $arm);
        $this->assertStringContainsString('PLAYBOOKS = ', $code);
        $this->assertStringNotContainsString('"provider": "deepseek"', $code);
        // Its docstring and its unknown-provider error name copilot too.
        $this->assertSame(1, substr_count($factory, "      copilot    → ChatOpenAI on the program's copilot_bridge.py (COPILOT_BASE_URL)\n"));
        $this->assertSame(1, substr_count($factory, 'Supported: claude, openai, gemini, grok, deepseek, kimi, glm, copilot."'));
    }

    public function testKeysModeUnchanged(): void
    {
        foreach (self::FORMS as $form) {
            // The compile time, and the compile date inside the A2A layout's WORKFLOW_VERSION = "<id>-YYYYMMDD".
            $stamp = fn(array $files) => preg_replace(
                ['/^(\s*Generated:).*$/m', '/(WORKFLOW_VERSION = ["\']\d+-)\d{8}/'], ['$1', '$1YYYYMMDD'], $files);
            $default = $this->compile($form, null);
            $this->assertSame($stamp($default), $stamp($this->compile($form, 'keys')), $form);
            foreach ($default as $path => $code) {
                $this->assertStringNotContainsStringIgnoringCase('copilot', $code, "{$form}: {$path}");
            }
            // Byte-identical to the output before Copilot mode existed: sha256 of each file, taken before the change
            // (fixtures/nooa_keys_before_copilot.json). An intended NOOA emitter change updates it, by hand:
            // NOOA_KEYS_SNAPSHOT_WRITE=1 rewrites it from the current output.
            $hashes = array_map(fn($c) => hash('sha256', $c), $stamp($default));
            $fixture = self::FIXTURES . '/nooa_keys_before_copilot.json';
            if (getenv('NOOA_KEYS_SNAPSHOT_WRITE') === '1') {
                $all = is_file($fixture) ? json_decode((string) file_get_contents($fixture), true) : [];
                $all[$form] = $hashes;
                file_put_contents($fixture, json_encode($all, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES) . "\n");
            }
            $this->assertSame(json_decode((string) file_get_contents($fixture), true)[$form], $hashes, "{$form}: keys output before Copilot mode; refresh with: NOOA_KEYS_SNAPSHOT_WRITE=1 XDEBUG_MODE=off php vendor/bin/phpunit tests/Unit/NooaCopilotTest.php --filter testKeysModeUnchanged");
        }
    }

    // ---------- E2E (NOOA_E2E=1): the compiled programs against a fake OpenAI-compatible model ----------

    /** The python that runs the compiled programs: NOOA_TEST_PYTHON, else the runner venv's. */
    private static function e2ePython(): string
    {
        return (string) (getenv('NOOA_TEST_PYTHON') ?: self::RUNNER_VENV);
    }

    private static function freePort(): int
    {
        $s = stream_socket_server('tcp://127.0.0.1:0');
        $port = (int) substr(strrchr((string) stream_socket_get_name($s, false), ':'), 1);
        fclose($s);
        return $port;
    }

    private static function requireE2E(): void
    {
        if (getenv('NOOA_E2E') !== '1') {
            self::markTestSkipped('Set NOOA_E2E=1 to run.');
        }
        if (!is_file(self::e2ePython())) {
            self::markTestSkipped('venv python missing');
        }
    }

    /** @return array{resource, string} the fake server process and its /v1 base URL */
    private static function startFakeModel(string $log): array
    {
        $port = self::freePort();
        $proc = proc_open([self::e2ePython(), self::FIXTURES . '/fake_mcp_server.py', (string) $port, $log],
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
        self::requireE2E();
        $tmp = sys_get_temp_dir() . '/nooacopilot_' . bin2hex(random_bytes(4));
        mkdir($tmp);
        [$fake, $base] = self::startFakeModel("{$tmp}/llm.jsonl");
        try {
            $env = ['COPILOT_BASE_URL' => $base, 'SYNERGYAI_OUTPUT_ROOT' => "{$tmp}/outputs", 'RUNS_DIR' => "{$tmp}/runs",
                'A2A_BASE_PORT' => (string) self::freePort()];
            foreach (['single' => null, 'modular' => 'workflow.py', 'a2a' => 'orchestrator.py'] as $form => $entry) {
                $files = $this->compile($form, 'copilot');
                $entry ??= array_key_first($files);
                self::write("{$tmp}/{$form}", $files);
                [$rc, $console] = self::runProgram([self::e2ePython(), $entry, 'go'], "{$tmp}/{$form}", $env);
                echo "\n--- {$form} ---\n" . substr($console, -1200) . "\n";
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

    /** A playbook node (its approval gate answered by PLAYBOOK_GATE_MODE=auto) reaches its model through Copilot. */
    public function testPlaybookAnswersThroughCopilotBaseUrl(): void
    {
        self::requireE2E();
        $tmp = sys_get_temp_dir() . '/nooacopilot_' . bin2hex(random_bytes(4));
        mkdir($tmp);
        [$fake, $base] = self::startFakeModel("{$tmp}/llm.jsonl");
        try {
            $files = array_column(self::playbookGenerator()->generatePackage(74, '3')['files'], 'code', 'path');
            self::write("{$tmp}/pb", $files);
            [$rc, $console] = self::runProgram([self::e2ePython(), 'workflow.py', 'go'], "{$tmp}/pb", ['COPILOT_BASE_URL' => $base,
                'PLAYBOOK_GATE_MODE' => 'auto', 'SYNERGYAI_OUTPUT_ROOT' => "{$tmp}/outputs", 'RUNS_DIR' => "{$tmp}/runs"]);
            echo "\n--- playbook package ---\n" . substr($console, -800) . "\n";
            $this->assertSame(0, $rc, $console);
            $this->assertStringContainsString('answer from fake-pb after tool', $console);
        } finally {
            proc_terminate($fake, SIGKILL);
            proc_close($fake);
            exec('rm -rf ' . escapeshellarg($tmp));
        }
    }

    /**
     * Without COPILOT_BASE_URL: the A2A launcher starts the bridge once and its agent servers use it; an agent server
     * started alone starts its own from the program folder. The package's copilot_bridge.py is swapped for a stand-in
     * that logs each start and answers the fake model's URL.
     */
    public function testBridgeStartedByTheProgram(): void
    {
        self::requireE2E();
        $tmp = sys_get_temp_dir() . '/nooacopilot_' . bin2hex(random_bytes(4));
        mkdir($tmp);
        [$fake, $base] = self::startFakeModel("{$tmp}/llm.jsonl");
        $stub = "import os\n\ndef start_background(state_dir=None):\n"
            . "    with open(os.environ[\"BRIDGE_LOG\"], \"a\") as f:\n        f.write(f\"{os.getpid()}\\n\")\n"
            . "    return " . var_export($base, true) . "\n";
        try {
            foreach (['single' => null, 'modular' => 'workflow.py', 'a2a' => 'orchestrator.py'] as $form => $entry) {
                $files = $this->compile($form, 'copilot');
                $entry ??= array_key_first($files);
                $files['copilot_bridge.py'] = $stub;
                self::write("{$tmp}/{$form}", $files);
                $log = "{$tmp}/{$form}_bridge.log";
                [$rc, $console] = self::runProgram([self::e2ePython(), $entry, 'go'], "{$tmp}/{$form}", ['BRIDGE_LOG' => $log,
                    'SYNERGYAI_OUTPUT_ROOT' => "{$tmp}/outputs", 'RUNS_DIR' => "{$tmp}/runs", 'A2A_BASE_PORT' => (string) self::freePort()]);
                echo "\n--- {$form}, bridge started by the program ---\n" . substr($console, -1200) . "\n";
                $this->assertSame(0, $rc, $console);
                $this->assertStringContainsString('answer from gpt-5', $console, $form);
                $this->assertCount(1, file($log), "{$form}: one bridge for the whole run");
            }
            // An agent server started alone (orchestrator.py --no-spawn): no COPILOT_BASE_URL, its own bridge.
            $server = array_values(array_filter(array_keys($this->compile('a2a', 'copilot')), fn($p) => str_starts_with($p, 'servers/')))[0];
            $port = self::freePort();
            $log = "{$tmp}/alone_bridge.log";
            $p = proc_open([self::e2ePython(), $server, '--port', (string) $port], [1 => ['file', "{$tmp}/alone.out", 'w'], 2 => ['redirect', 1]],
                $pipes, "{$tmp}/a2a", ['PATH' => (string) getenv('PATH'), 'HOME' => (string) getenv('HOME'), 'BRIDGE_LOG' => $log]);
            try {
                for ($i = 0; $i < 300 && !is_file($log); $i++) {
                    usleep(100000);
                }
                $this->assertFileExists($log, (string) @file_get_contents("{$tmp}/alone.out"));
                $this->assertCount(1, file($log), 'an agent server alone starts its own bridge');
            } finally {
                proc_terminate($p, SIGKILL);
                proc_close($p);
            }
        } finally {
            proc_terminate($fake, SIGKILL);
            proc_close($fake);
            exec('rm -rf ' . escapeshellarg($tmp));
        }
    }
}
