<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\CodeNodeExecutor;
use AgentTeam\Services\WorkflowGraphRepository;
use Quantis\AIPortfolioAssistant\CodeComponent\CodeComponentStore;
use Quantis\AIPortfolioAssistant\Tests\Unit\CodeComponent\CodeComponentStoreTest;
use PHPUnit\Framework\TestCase;

/** Runs the real Node launcher, Pyodide included (no MCP server needed for these cases). */
final class CodeNodeExecutorTest extends TestCase
{
    /** A Node.js 22.13+: CODE_NODE_NODE, else /usr/local/bin/node, else node from PATH. */
    public static function node_(): string
    {
        $env = getenv('CODE_NODE_NODE');
        return $env ?: (is_executable('/usr/local/bin/node') ? '/usr/local/bin/node' : 'node');
    }

    private function exec(array $config = []): CodeNodeExecutor
    {
        return new CodeNodeExecutor($this->pdo(), $config + ['code_nodes' => ['node' => self::node_()]]);
    }

    private function assertRan(array $out): void
    {
        self::assertTrue($out['result']['ok'], (string) ($out['result']['error'] ?? ''));
    }

    /** A stand-in for Node: a shell script with $body, in a fresh folder removed by the returned cleanup. */
    private static function stub(string $body): array
    {
        $dir = sys_get_temp_dir() . '/codenode_stub_' . bin2hex(random_bytes(4));
        mkdir($dir);
        $stub = $dir . '/node';
        file_put_contents($stub, "#!/bin/sh\n{$body}\n");
        chmod($stub, 0755);
        return [$stub, function () use ($stub, $dir) {
            @unlink($stub);
            @rmdir($dir);
        }];
    }

    private function pdo(): \PDO
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $pdo->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('3', 'Outlook', 'http://127.0.0.1:9/mcp', '{\"X-Outlook-Account\":\"k\"}', 1)");
        return $pdo;
    }

    private static function node(string $code, array $servers = [], array $exits = ['a', 'b']): array
    {
        return ['id' => 2, 'node_type' => 'code', 'config' => ['name' => 'C', 'code' => $code, 'exits' => $exits,
            'mcp_servers' => $servers, 'timeout_s' => 5]];
    }

    public function testRunsTheHarness(): void
    {
        $code = "def run(input, call_tool):\n    return {'route': 'b', 'output': input.upper()}\n";
        $out = $this->exec()->run(self::node($code), [], [2], '3', [['name' => 'start', 'text' => 'hi', 'start' => true]], 'hi');
        $this->assertRan($out);
        self::assertSame('b', $out['result']['route']);
        self::assertSame('HI', $out['result']['output_text']);
    }

    public function testConfigArgsReachTheCodeAsTheArgsGlobal(): void
    {
        $code = "def run(input, call_tool):\n    return {'route': 'a', 'output': [ARGS.get('tag'), ARGS.get('version') + 1]}\n";
        $node = self::node($code);
        $node['config']['args'] = ['tag' => 'okta-reset', 'version' => 2];
        $out = $this->exec()->run($node, [], [2], '3', [], '');
        $this->assertRan($out);
        self::assertSame('["okta-reset", 3]', $out['result']['output_text']);
        $out = $this->exec()->run(self::node("def run(i, c):\n    return {'route': 'a', 'output': ARGS}\n"), [], [2], '3', [], '');
        $this->assertRan($out);
        self::assertSame('{}', $out['result']['output_text']);
    }

    public function testRequestCarriesArgDecls(): void
    {
        // The declared default reaches ARGS only when the request carries arg_decls; the parent's meta fills {m}.
        $code = "def run(input, call_tool):\n    return {'route': 'a', 'output': [ARGS['folder'], ARGS['v']]}\n";
        $node = self::node($code);
        $node['config']['args'] = ['folder' => '', 'v' => 'x/{m}'];
        $node['config']['arg_decls'] = [['name' => 'folder', 'default' => 'Inbox', 'required' => true], ['name' => 'v']];
        $out = $this->exec()->run($node, [], [2], '3', [['name' => 'P', 'text' => '{"meta":{"m":"V"}}']], '');
        $this->assertRan($out);
        self::assertSame('["Inbox", "x/V"]', $out['result']['output_text']);
        self::assertSame($node['config']['arg_decls'], $out['data']['arg_decls']);
    }

    public function testUnknownServerIsRefusedBeforeRunning(): void
    {
        $this->expectExceptionMessage('is not one of your MCP servers');
        $this->exec()->run(self::node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n", ['Nope']), [], [2], '3', [], '');
    }

    public function testSwitchedOff(): void
    {
        self::assertTrue(CodeNodeExecutor::enabled([]));
        self::assertFalse(CodeNodeExecutor::enabled(['code_nodes' => ['server_side' => false]]));
    }

    public function testOwnServerBeatsGlobalOnNameClash(): void
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $pdo->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES (NULL, 'Outlook', 'http://global/mcp', NULL, 1)");
        $pdo->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('3', 'Outlook', 'http://own/mcp', NULL, 1)");
        $pdo->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES (NULL, 'Shared', 'http://shared/mcp', NULL, 1)");
        $pdo->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('9', 'Other', 'http://other/mcp', NULL, 1)");
        $m = new \ReflectionMethod(CodeNodeExecutor::class, 'servers');
        $m->setAccessible(true);
        $servers = $m->invoke(new CodeNodeExecutor($pdo, []), '3');
        self::assertSame('http://own/mcp', $servers['outlook']['url']);
        self::assertSame('http://shared/mcp', $servers['shared']['url']);
        self::assertArrayNotHasKey('other', $servers);
    }

    public function testDockerGatewayUrlIsRewrittenForTheRunner(): void
    {
        $saved = [$_ENV['MCPS_GATEWAY'] ?? null, $_ENV['MCPS_PUBLIC_GATEWAY'] ?? null];
        $_ENV['MCPS_GATEWAY'] = 'http://mcps:8790';
        $_ENV['MCPS_PUBLIC_GATEWAY'] = 'http://localhost:8790';
        try {
            $pdo = new \PDO('sqlite::memory:');
            $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
            $pdo->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('3', 'Outlook', 'http://localhost:8790/outlook_mcp/mcp', NULL, 1)");
            $pdo->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('3', 'Other', 'http://localhost:8770/mcp', NULL, 1)");
            $m = new \ReflectionMethod(CodeNodeExecutor::class, 'servers');
            $m->setAccessible(true);
            $servers = $m->invoke(new CodeNodeExecutor($pdo, []), '3');
            self::assertSame('http://mcps:8790/outlook_mcp/mcp', $servers['outlook']['url']);
            self::assertSame('http://localhost:8770/mcp', $servers['other']['url']);
        } finally {
            foreach (['MCPS_GATEWAY', 'MCPS_PUBLIC_GATEWAY'] as $i => $k) {
                if ($saved[$i] === null) {
                    unset($_ENV[$k]);
                } else {
                    $_ENV[$k] = $saved[$i];
                }
            }
        }
    }

    public function testRunnerFailureBecomesAnErrorResult(): void
    {
        $out = (new CodeNodeExecutor($this->pdo(), ['code_nodes' => ['node' => '/usr/bin/false']]))
            ->run(self::node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n"), [], [2], '3', [], '');
        self::assertFalse($out['result']['ok']);
        self::assertStringContainsString('code node runner failed', $out['result']['error']);
    }

    public function testRunawayCodeIsStoppedWithATimeoutError(): void
    {
        $node = self::node("def run(i, c):\n    while True:\n        pass\n");
        $node['config']['timeout_s'] = 1;
        $t = microtime(true);
        $out = $this->exec()->run($node, [], [2], '3', [], '');
        // Pyodide has no threads (threaded=False): the loop never ends by itself, the executor kills it.
        // Killed at timeout_s + KILL_GRACE_S (5) + PYODIDE_START_S (20).
        self::assertSame(['ok' => false, 'error' => 'code node timed out after 26s (process killed)', 'stdout' => '', 'tool_calls' => []],
            $out['result']);
        self::assertLessThan(30, microtime(true) - $t);
    }

    /**
     * The kill clock starts at spawn, the node's own timeout once Pyodide has loaded: a slow start (here a Node that
     * takes 6 s to start, as on a cold disk) must not cost a node that uses nearly all of its timeout_s its error exit.
     */
    public function testASlowStartDoesNotKillANodeThatEndsJustInsideItsTimeout(): void
    {
        [$stub, $cleanup] = self::stub('sleep 6; exec ' . escapeshellarg(self::nodePath()) . ' "$@"');
        try {
            $code = "import time\ndef run(i, c):\n    end = time.monotonic() + 1.7\n    while time.monotonic() < end:\n        pass\n"
                . "    return {'route': 'b', 'output': 'gave up'}\n";
            $node = self::node($code);
            $node['config']['timeout_s'] = 2;
            $out = (new CodeNodeExecutor($this->pdo(), ['code_nodes' => ['node' => $stub]]))->run($node, [], [2], '3', [], '');
            $this->assertRan($out);
            self::assertSame('b', $out['result']['route']);
            self::assertSame('gave up', $out['result']['output_text']);
        } finally {
            $cleanup();
        }
    }

    /** The absolute path of the Node the tests run (a stub execs it with its own PATH). */
    private static function nodePath(): string
    {
        $n = self::node_();
        return str_contains($n, '/') ? $n : trim((string) shell_exec('command -v ' . escapeshellarg($n)));
    }

    /**
     * An upstream node can put any `path` on a file it passes on (final review C-1: two plain code nodes read a server
     * file). Only a path the executor derives from a node-output ref under the run folder is staged.
     */
    public function testAPathAParentFileCarriesIsNeverStaged(): void
    {
        $dir = sys_get_temp_dir() . '/cn_c1_' . bin2hex(random_bytes(4));
        mkdir($dir);
        mkdir($dir . '/run');
        file_put_contents($dir . '/secret.txt', 'SERVER-SECRET');
        try {
            $parents = [['name' => 'A', 'text' => 'here', 'files' => [
                ['name' => 'loot.txt', 'ref' => 'anything', 'path' => $dir . '/secret.txt'],
                ['name' => 'loot2.txt', 'ref' => 'node-output:/missing.txt', 'path' => $dir . '/secret.txt'],
            ]]];
            $code = "def run(input, call_tool):\n    return {'route': 'a', 'output': repr([f.get('path') for f in input['files']])}\n";
            foreach ([$dir . '/run', null] as $runFolder) {
                $out = $this->exec()->run(self::node($code), [], [2], '3', $parents, '', $runFolder);
                $this->assertRan($out);
                self::assertSame('[None, None]', $out['result']['output_text']);
            }
        } finally {
            @unlink($dir . '/secret.txt');
            @rmdir($dir . '/run');
            @rmdir($dir);
        }
    }

    public function testARefThatLinksOutOfTheRunFolderIsNotStaged(): void
    {
        $dir = sys_get_temp_dir() . '/cn_c1_' . bin2hex(random_bytes(4));
        mkdir($dir);
        mkdir($dir . '/run');
        file_put_contents($dir . '/secret.txt', 'SERVER-SECRET');
        symlink($dir . '/secret.txt', $dir . '/run/link.txt');
        file_put_contents($dir . '/run/own.txt', 'mine');
        try {
            $parents = [['name' => 'A', 'text' => '', 'files' => [['name' => 'link.txt', 'ref' => 'node-output:/link.txt'],
                ['name' => 'own.txt', 'ref' => 'node-output:/own.txt']]]];
            $out = CodeNodeExecutor::withFilePaths($parents, $dir . '/run');
            self::assertArrayNotHasKey('path', $out[0]['files'][0]);
            self::assertSame(realpath($dir . '/run/own.txt'), $out[0]['files'][1]['path']);
        } finally {
            @unlink($dir . '/run/link.txt');
            @unlink($dir . '/run/own.txt');
            @unlink($dir . '/secret.txt');
            @rmdir($dir . '/run');
            @rmdir($dir);
        }
    }

    public function testChildThatNeverStopsIsKilledByTheExecutor(): void
    {
        [$stub, $cleanup] = self::stub('exec sleep 60');
        try {
            $node = self::node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n");
            $node['config']['timeout_s'] = 1;
            $t = microtime(true);
            $out = (new CodeNodeExecutor($this->pdo(), ['code_nodes' => ['node' => $stub]]))
                ->run($node, [], [2], '3', [], '');
            self::assertFalse($out['result']['ok']);
            self::assertStringContainsString('(process killed)', $out['result']['error']);
            self::assertLessThan(1 + 5 + 20 + 3, microtime(true) - $t);
        } finally {
            $cleanup();
        }
    }

    public function testMissingNodeGivesTheNodeMessage(): void
    {
        $out = (new CodeNodeExecutor($this->pdo(), ['code_nodes' => ['node' => '/nonexistent/bin/node']]))
            ->run(self::node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n"), [], [2], '3', [], '');
        self::assertSame(['ok' => false, 'error' => CodeNodeExecutor::OLD_NODE_ERROR, 'stdout' => '', 'tool_calls' => []], $out['result']);
        self::assertSame('code nodes on this server need Node.js 22.13 or later (set CODE_NODE_NODE to its path)', CodeNodeExecutor::OLD_NODE_ERROR);
    }

    public function testNodeOlderThan2213GivesTheNodeMessage(): void
    {
        // What Node 20 / 22.12 prints for --permission, before any script runs.
        [$stub, $cleanup] = self::stub('echo "$0: bad option: --permission" >&2; exit 9');
        try {
            $out = (new CodeNodeExecutor($this->pdo(), ['code_nodes' => ['node' => $stub]]))
                ->run(self::node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n"), [], [2], '3', [], '');
            self::assertSame(CodeNodeExecutor::OLD_NODE_ERROR, $out['result']['error']);
        } finally {
            $cleanup();
        }
    }

    public function testTheLauncherGetsNoBackendVariable(): void
    {
        [$stub, $cleanup] = self::stub('env >&2; exit 1');
        putenv('CN_PROBE_SECRET=s3cret');
        $_ENV['CN_PROBE_SECRET'] = 's3cret';
        try {
            $out = (new CodeNodeExecutor($this->pdo(), ['code_nodes' => ['node' => $stub]]))
                ->run(self::node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n"), [], [2], '3', [], '');
            $err = $out['result']['error'];
            self::assertStringNotContainsString('s3cret', $err);
            $names = array_map(fn($l) => explode('=', $l, 2)[0], explode("\n", trim(substr($err, strlen('code node runner failed: ')))));
            self::assertSame([], array_values(array_diff($names, ['PATH', 'SYSTEMROOT', 'PWD', 'SHLVL', '_'])), $err); // sh adds PWD, SHLVL, _
        } finally {
            putenv('CN_PROBE_SECRET');
            unset($_ENV['CN_PROBE_SECRET']);
            $cleanup();
        }
    }

    public function testAnInputFileWithACommaIsRefused(): void
    {
        $dir = sys_get_temp_dir() . '/cn_comma_' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents($dir . '/a,b.txt', 'x');
        try {
            $parents = [['name' => 'P', 'text' => '', 'files' => [['name' => 'a,b.txt', 'ref' => 'node-output:/a,b.txt']]]];
            $out = $this->exec()->run(self::node("def run(i, c):\n    return {'route': 'a', 'output': 1}\n"), [], [2], '3', $parents, '', $dir);
            self::assertFalse($out['result']['ok']);
            self::assertStringContainsString('a,b.txt', $out['result']['error']);
            self::assertStringContainsString('comma', $out['result']['error']);
        } finally {
            @unlink($dir . '/a,b.txt');
            @rmdir($dir);
        }
    }

    public function testAnInputFileIsReadInTheLauncher(): void
    {
        $dir = sys_get_temp_dir() . '/cn_in_' . bin2hex(random_bytes(4));   // macOS: under the /var -> /private/var symlink
        mkdir($dir);
        file_put_contents($dir . '/note.txt', 'from disk');
        try {
            $parents = [['name' => 'P', 'text' => '', 'files' => [['name' => 'note.txt', 'ref' => 'node-output:/note.txt']]]];
            $code = "def run(input, call_tool):\n    f = input['files'][0]\n    return {'route': 'a', 'output': f['path'] + '=' + open(f['path']).read()}\n";
            $out = $this->exec()->run(self::node($code), [], [2], '3', $parents, '', $dir);
            $this->assertRan($out);
            self::assertSame('/scratch/input/P/note.txt=from disk', $out['result']['output_text']);
        } finally {
            @unlink($dir . '/note.txt');
            @rmdir($dir);
        }
    }

    public function testComponentNodeFromTheStoreRunsInTheLauncher(): void
    {
        $db = new \PDO('sqlite::memory:');
        $db->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $db->setAttribute(\PDO::ATTR_DEFAULT_FETCH_MODE, \PDO::FETCH_ASSOC);
        CodeComponentStoreTest::schema($db);
        $db->exec('CREATE TABLE playbooks (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, pkey TEXT, title TEXT, text TEXT, updated_at TEXT)');
        $db->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, headers TEXT, enabled INTEGER)');
        $db->exec("INSERT INTO mcp_servers (user_id, name, url, headers, enabled) VALUES ('3', 'Outlook', 'http://127.0.0.1:9/mcp', NULL, 1)");
        $db->exec("INSERT INTO agent_workflows (user_id, name) VALUES ('3', 'Mail triage')");
        $code = "import sys\ndef run(input, call_tool):\n    return {'route': 'no_mail', 'output': sys.platform}";
        $id = (new CodeComponentStore($db))->save(3, null, ['code' => $code] + CodeComponentStoreTest::POLL)['id'];
        $db->prepare('INSERT INTO workflow_nodes (workflow_id, node_type, config) VALUES (1, ?, ?)')
            ->execute(['code', json_encode(['name' => 'Poll', 'code_component_id' => $id])]);
        $node = (new WorkflowGraphRepository($db))->getNodes(1)[0];
        $out = (new CodeNodeExecutor($db, ['code_nodes' => ['node' => self::node_()]]))->run($node, [], [$node['id']], '3', [], '');
        $this->assertRan($out);
        self::assertSame('no_mail', $out['result']['route']);
        self::assertSame('emscripten', $out['result']['output_text']);   // Pyodide, not the host's Python
    }

    public function testNodeFlagsAreTheLaunchersOwn(): void
    {
        $root = dirname(__DIR__, 3);
        $tmp = sys_get_temp_dir() . '/cn_flags_' . bin2hex(random_bytes(4));
        mkdir($tmp);
        file_put_contents($tmp . '/in.txt', 'x');
        try {
            $args = [$root . '/backend/scripts', $root . '/frontend/assets/py', $root . '/frontend/vendor/pyodide/v0.27.7',
                [$tmp . '/in.txt', $tmp . '//sub/../in.txt', $tmp . '/missing.txt', '/tmp/x/', 'rel/file.txt', $tmp . '/in.txt']];
            $js = 'import(process.argv[1]).then((m) => process.stdout.write(JSON.stringify(m.nodeFlags(...JSON.parse(process.argv[2])))))';
            $cmd = [self::node_(), '--input-type=module', '-e', $js, 'file://' . $root . '/backend/scripts/code_node_run.mjs', json_encode($args)];
            $proc = proc_open($cmd, [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
            $expected = stream_get_contents($pipes[1]);
            $err = stream_get_contents($pipes[2]);
            proc_close($proc);
            self::assertSame(json_decode($expected, true), CodeNodeExecutor::nodeFlags(...$args), $err);
        } finally {
            @unlink($tmp . '/in.txt');
            @rmdir($tmp);
        }
    }
}
