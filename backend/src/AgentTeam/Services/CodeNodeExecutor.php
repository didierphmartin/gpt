<?php
declare(strict_types=1);

namespace AgentTeam\Services;

use Quantis\AIPortfolioAssistant\Services\McpEndpoint;

/**
 * Runs one code node server-side: backend/scripts/code_node_run.mjs, the harness in Pyodide (as in the editor) under
 * a short-lived Node with its permission model on (no fs write, no child process, fs read of the launcher, harness,
 * Pyodide and input files only), started with no backend variable in its environment. The node reaches the user's MCP
 * servers it checked, with their stored headers (held by the launcher's MCP worker, never by Python). Switched off
 * with CODE_NODES_SERVER_SIDE=0. Node is code_nodes.node (CODE_NODE_NODE), 22.13 or later; never python3.
 */
final class CodeNodeExecutor
{
    private const SCRIPTS_DIR = __DIR__ . '/../../../scripts'; // src/AgentTeam/Services -> backend/scripts
    /** The launcher and its MCP worker, read by Node from SCRIPTS_DIR (code_node_run.mjs nodeFlags). */
    private const SCRIPTS = ['code_node_run.mjs', 'code_node_mcp_worker.mjs'];
    private const HARNESS_DIR = __DIR__ . '/../../../../frontend/assets/py';
    private const PYODIDE_DIR = __DIR__ . '/../../../../frontend/vendor/pyodide/v0.27.7';
    /** The only variables the launcher gets: what Node itself needs to start. */
    private const CHILD_ENV = ['PATH', 'SYSTEMROOT'];
    /** code_node_run.mjs OLD_NODE_ERROR: Node missing, or older than 22.13 (it then rejects --permission). */
    public const OLD_NODE_ERROR = 'code nodes on this server need Node.js 22.13 or later (set CODE_NODE_NODE to its path)';
    /** Extra seconds beyond the node's own timeout before the process is killed. */
    private const KILL_GRACE_S = 5;
    /**
     * Seconds allowed for Node and Pyodide to start (3-4 s measured, more on a cold disk or a busy host): the node's
     * own timeout starts once Pyodide has loaded, the kill clock at spawn.
     */
    private const PYODIDE_START_S = 20;

    public function __construct(private \PDO $db, private array $config)
    {
    }

    public static function enabled(array $config): bool
    {
        return (bool) ($config['code_nodes']['server_side'] ?? true);
    }

    private const REF_PREFIX = 'node-output:/';

    /**
     * The absolute path of a `node-output:/<run>/<name>` file ref under the run folder; null for any other ref and for
     * a path that leaves the folder (a `..` segment, or an absolute path after the prefix). A guard on the run
     * folder's own layout, not a sandbox.
     */
    public static function resolveFileRef(string $ref, string $runFolder): ?string
    {
        if (!str_starts_with($ref, self::REF_PREFIX)) {
            return null;
        }
        $rest = substr($ref, strlen(self::REF_PREFIX));
        // A backslash or NUL is refused too: Windows takes a backslash as a separator, and NUL cuts a path short.
        if ($rest === '' || str_starts_with($rest, '/') || strpbrk($rest, "\\\0") !== false
            || in_array('..', explode('/', $rest), true)) {
            return null;
        }
        return rtrim($runFolder, '/') . '/' . $rest;
    }

    /**
     * The run's own folder, which the backend owns: <temp>/synergyai-runs/<run id> (a random id per run). The
     * workflow's output_folder is not used: the user sets it, and it names a folder of their output storage, not a
     * server path, so a ref under it could reach any server file (`node-output:/.env`).
     */
    public static function runFolder(string $runId): string
    {
        return sys_get_temp_dir() . '/synergyai-runs/' . $runId;
    }

    /**
     * $parents with each file's `path` set here alone: any `path` a file already carries is dropped (an upstream node
     * chose it), and a file whose ref resolves to an existing file under $runFolder gets that file's real path. A
     * link that leads out of the folder gives no path. With no run folder, every path is dropped. The ref stays.
     */
    public static function withFilePaths(array $parents, ?string $runFolder): array
    {
        $root = $runFolder !== null ? realpath($runFolder) : false;
        foreach ($parents as &$p) {
            if (!is_array($p) || !is_array($p['files'] ?? null)) {
                continue;
            }
            foreach ($p['files'] as $i => $f) {
                if (!is_array($f)) {
                    continue;
                }
                unset($p['files'][$i]['path']);
                $path = $root !== false && is_string($f['ref'] ?? null) ? self::resolveFileRef($f['ref'], $runFolder) : null;
                $real = $path !== null ? realpath($path) : false;
                if ($real !== false && is_file($real) && str_starts_with($real, $root . '/')) {
                    $p['files'][$i]['path'] = $real;
                }
            }
        }
        return $parents;
    }

    public function run(array $node, array $edges, array $nodeIds, string $userId, array $parents, string $userPrompt, ?string $runFolder = null): array
    {
        $parents = self::withFilePaths($parents, $runFolder);
        $servers = $this->servers($userId);
        $slugToUrl = [];
        foreach ($servers as $slug => $s) {
            $slugToUrl[$slug] = $s['url'];
        }
        $data = CodeNodeEmit::nodeData($node, $edges, $slugToUrl, $nodeIds, CodeNodeEmit::RUN_SERVER);
        $request = [
            'source' => $data['source'], 'exits' => $data['exits'], 'timeout_s' => $data['timeout_s'],
            'parents' => $parents, 'user_prompt' => $userPrompt, 'name' => $data['display'],
            'args' => (object) (is_array($cfgArgs = ($node['config'] ?? [])['args'] ?? null) ? $cfgArgs : []),
            'arg_decls' => $data['arg_decls'],
            'servers' => (object) array_intersect_key($servers, array_flip($data['mcp_servers'])),
        ];
        return ['data' => $data, 'result' => $this->spawn($request, $data['timeout_s'] + self::KILL_GRACE_S + self::PYODIDE_START_S)];
    }

    /**
     * slug => {url, headers}: enabled global servers plus the user's own; the user's row wins a name clash.
     * The url is the one this backend can reach (McpEndpoint::internal: the Docker gateway rewrite).
     */
    private function servers(string $userId): array
    {
        $stmt = $this->db->prepare('SELECT name, url, headers, user_id FROM mcp_servers WHERE enabled = 1 AND (user_id IS NULL OR user_id = ?)');
        $stmt->execute([$userId]);
        $rows = $stmt->fetchAll(\PDO::FETCH_ASSOC);
        usort($rows, fn($a, $b) => ($b['user_id'] === null) <=> ($a['user_id'] === null)); // globals first, own overwrite
        $out = [];
        foreach ($rows as $r) {
            $headers = is_string($r['headers'] ?? null) ? (json_decode($r['headers'], true) ?: []) : [];
            $out[CodeNodeEmit::slug((string) $r['name'])] = ['url' => McpEndpoint::internal((string) $r['url']), 'headers' => (object) $headers];
        }
        return $out;
    }

    /** Node's path.resolve: absolute (from the current folder), `.`, `..` and repeated or trailing `/` removed. */
    private static function resolvePath(string $p): string
    {
        if (!str_starts_with($p, '/')) {
            $p = (getcwd() ?: '/') . '/' . $p;
        }
        $parts = [];
        foreach (explode('/', $p) as $seg) {
            if ($seg === '' || $seg === '.') {
                continue;
            }
            if ($seg === '..') {
                array_pop($parts);
            } else {
                $parts[] = $seg;
            }
        }
        return '/' . implode('/', $parts);
    }

    /** The real path of $p (macOS /tmp -> /private/tmp); $p resolved when it does not exist. */
    private static function real(string $p): string
    {
        $r = realpath($p);
        return $r !== false ? $r : self::resolvePath($p);
    }

    /**
     * The node flags for one launch, exactly as code_node_run.mjs nodeFlags() builds them: permission mode, a worker
     * (the MCP worker), no code generation from strings, and read access only to the two scripts, the harness
     * folder, the Pyodide folder (real paths) and each input file as given and by its real path (Node checks the path
     * string it is given). Never fs write, never child process.
     */
    public static function nodeFlags(string $scriptDir, string $harnessDir, string $pyodideDir, array $inputPaths): array
    {
        $paths = [];
        foreach (self::SCRIPTS as $script) {
            $paths[] = self::real($scriptDir) . '/' . $script;
        }
        $paths[] = self::real($harnessDir);
        $paths[] = self::real($pyodideDir);
        foreach ($inputPaths as $p) {
            $abs = self::resolvePath((string) $p);
            $paths[] = $abs;
            $paths[] = self::real($abs);
        }
        $flags = ['--permission', '--allow-worker', '--disallow-code-generation-from-strings'];
        foreach (array_values(array_unique($paths)) as $p) {
            $flags[] = '--allow-fs-read=' . $p;
        }
        return $flags;
    }

    /** The host path of every parent file the launcher stages (code_node_run.mjs stageFiles: a string `path`). */
    private static function inputPaths(array $parents): array
    {
        $out = [];
        foreach ($parents as $p) {
            foreach ((is_array($p) && is_array($p['files'] ?? null)) ? $p['files'] : [] as $f) {
                if (is_array($f) && is_string($f['path'] ?? null)) {
                    $out[] = $f['path'];
                }
            }
        }
        return $out;
    }

    private static function errorResult(string $error): array
    {
        return ['ok' => false, 'error' => $error, 'stdout' => '', 'tool_calls' => []];
    }

    private function spawn(array $request, int $killAfterS): array
    {
        $node = (string) ($this->config['code_nodes']['node'] ?? 'node');
        $scripts = realpath(self::SCRIPTS_DIR);
        $harness = realpath(self::HARNESS_DIR);
        $pyodide = realpath(self::PYODIDE_DIR);
        if ($scripts === false || !is_file($scripts . '/' . self::SCRIPTS[0]) || $harness === false
            || $pyodide === false || !is_file($pyodide . '/pyodide.mjs')) {
            throw new \RuntimeException('code node runner files are missing (backend/scripts/code_node_run.mjs, frontend/assets/py, '
                . 'frontend/vendor/pyodide/v0.27.7: run scripts/vendor-pyodide.sh)');
        }
        $flags = self::nodeFlags($scripts, $harness, $pyodide, self::inputPaths($request['parents'] ?? []));
        foreach ($flags as $flag) {
            // Node splits --allow-fs-read on commas: such a path cannot be allowed as one file.
            if (str_contains($flag, ',')) {
                $path = substr($flag, strlen('--allow-fs-read='));
                return self::errorResult("code node cannot read {$path}: a file path with a comma is not supported on the server");
            }
        }
        $env = [];
        foreach (self::CHILD_ENV as $k) {
            if (($v = getenv($k)) !== false) {
                $env[$k] = $v;
            }
        }
        $cmd = [$node, ...$flags, $scripts . '/' . self::SCRIPTS[0], $harness, $pyodide];
        // A missing binary fails here (posix_spawn): the warning is not an error, the result below reports it.
        $proc = @proc_open($cmd, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, null, $env);
        if (!is_resource($proc)) {
            return self::errorResult(self::OLD_NODE_ERROR);
        }
        // A child that died early closes the pipe: the warning is not an error here, the empty stdout below reports it.
        @fwrite($pipes[0], json_encode($request, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        fclose($pipes[0]);
        stream_set_blocking($pipes[1], false);
        stream_set_blocking($pipes[2], false);
        $stdout = $stderr = '';
        $deadline = microtime(true) + $killAfterS;
        while (true) {
            $stdout .= stream_get_contents($pipes[1]);
            $stderr .= stream_get_contents($pipes[2]);
            if (!proc_get_status($proc)['running']) {
                break;
            }
            if (microtime(true) > $deadline) {
                proc_terminate($proc, 9);
                fclose($pipes[1]);
                fclose($pipes[2]);
                proc_close($proc);
                return ['ok' => false, 'error' => "code node timed out after {$killAfterS}s (process killed)", 'stdout' => '', 'tool_calls' => []];
            }
            usleep(20000);
        }
        $stdout .= stream_get_contents($pipes[1]);
        $stderr .= stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        $code = proc_close($proc);
        $result = json_decode($stdout, true);
        if (!is_array($result)) {
            // Node before 22.13 stops at the flags ("bad option: --permission") before the launcher runs.
            if (str_contains($stderr, 'bad option')) {
                return self::errorResult(self::OLD_NODE_ERROR);
            }
            // stderr always carries Node's SecurityWarning about --allow-worker: it is only read when there is no result.
            return self::errorResult('code node runner failed: ' . (trim($stderr) ?: trim($stdout) ?: "exit code {$code}"));
        }
        return $result;
    }
}
