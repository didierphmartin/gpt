<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use FastRoute\Dispatcher;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\SettingsController;
use Quantis\AIPortfolioAssistant\Middleware\MiddlewareProcessor;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;

require_once __DIR__ . '/JevKeyStorageTest.php';
require_once __DIR__ . '/../../src/routes.php';

/**
 * GET /settings/copilot/package-token: the editor writes the bridge's sign-in into a compiled Copilot program's
 * own .env (COPILOT_GITHUB_TOKEN). Only the signed-in user whose calls go through Copilot gets it; it is never
 * logged, and the bridge's body is never relayed.
 */
final class CopilotPackageTokenTest extends TestCase
{
    private const USER = 2;
    private const TOKEN = 'gho_PACKAGETOKENSECRET';

    private MysqlishSqlitePdo $db;
    /** @var resource[] */
    private array $servers = [];
    private string $errorLog;
    private string|false $previousErrorLog;

    protected function setUp(): void
    {
        $this->db = new MysqlishSqlitePdo();
        $this->db->exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)');
        $this->db->exec("INSERT INTO users (id, email, role, kind) VALUES (1, 'admin@test', 'admin', 'user'), (2, 'user@test', 'user', 'user')");
        $this->db->exec('CREATE TABLE user_api_keys (
            user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,
            model TEXT, base_url TEXT, max_tokens INTEGER, temperature REAL,
            chat_endpoint TEXT, streaming INTEGER, supports_tools INTEGER, system_prompt TEXT,
            enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT,
            PRIMARY KEY (user_id, provider))');
        $this->errorLog = tempnam(sys_get_temp_dir(), 'copilot-pt-log');
        $this->previousErrorLog = ini_set('error_log', $this->errorLog);
    }

    protected function tearDown(): void
    {
        ini_set('error_log', (string) $this->previousErrorLog);
        @unlink($this->errorLog);
        foreach ($this->servers as $s) {
            proc_terminate($s);
            proc_close($s);
        }
        $this->servers = [];
    }

    private function freePort(): string
    {
        $sock = stream_socket_server('tcp://127.0.0.1:0');
        $name = stream_socket_get_name($sock, false);
        fclose($sock);
        return $name;
    }

    /**
     * A stand-in bridge answering GET /auth/token with $tokenAnswer (status $status), with a stray field carrying
     * the token so a route that relayed the body would leak it twice.
     *
     * @return array{0: string, 1: string} url, request log path
     */
    private function bridge(?string $tokenAnswer, int $status = 200): array
    {
        $dir = sys_get_temp_dir() . '/copilot-pt-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $log = $dir . '/requests.log';
        $answer = var_export($tokenAnswer, true);
        $leak = var_export(self::TOKEN, true);
        $logPath = var_export($log, true);
        file_put_contents($dir . '/router.php', <<<PHP
<?php
file_put_contents({$logPath}, \$_SERVER['REQUEST_METHOD'] . ' ' . parse_url(\$_SERVER['REQUEST_URI'], PHP_URL_PATH) . "\\n", FILE_APPEND);
header('Content-Type: application/json');
http_response_code({$status});
echo json_encode(['token' => {$answer}, 'debug' => {$leak}, 'error' => ['message' => 'bad ' . {$leak}]]);
PHP);
        $hostPort = $this->freePort();
        $this->servers[] = proc_open(
            [PHP_BINARY, '-S', $hostPort, $dir . '/router.php'],
            [['pipe', 'r'], ['file', '/dev/null', 'w'], ['file', '/dev/null', 'w']],
            $pipes
        );
        for ($i = 0; $i < 100; $i++) {
            $c = @fsockopen('127.0.0.1', (int) explode(':', $hostPort)[1]);
            if ($c) { fclose($c); break; }
            usleep(50000);
        }
        return ['http://' . $hostPort, $log];
    }

    private function settings(string $bridgeUrl, array $config = ['edition' => 'individual']): SettingsController
    {
        return new SettingsController($this->db, $config + ['auth' => ['jwt_secret' => 's'], 'copilot_bridge_url' => $bridgeUrl]);
    }

    private static function requests(string $log): array
    {
        return is_file($log) ? array_values(array_filter(explode("\n", (string) file_get_contents($log)))) : [];
    }

    public function testPackageTokenOnlyForCopilotUser(): void
    {
        [$url, $log] = $this->bridge(self::TOKEN);
        $c = $this->settings($url);

        // A keys user: refused, and the bridge is never asked.
        $out = $c->copilotPackageToken(['user_id' => self::USER]);
        $this->assertFalse($out['success']);
        $this->assertSame(403, $out['status_code']);
        $this->assertArrayNotHasKey('token', $out);
        $this->assertSame([], self::requests($log));

        // No signed-in user.
        foreach ([null, 'demo-user', 0] as $who) {
            $this->assertSame(401, $c->copilotPackageToken(['user_id' => $who])['status_code']);
        }

        // The Copilot user gets the token, and only the token.
        CopilotAccess::choose($this->db, self::USER, true, []);
        $out = $c->copilotPackageToken(['user_id' => self::USER]);
        $this->assertTrue($out['success']);
        $this->assertSame(self::TOKEN, $out['token']);
        $this->assertSame(['success', 'token', 'status_code', 'http_headers'], array_keys($out), 'never the bridge body');
        $this->assertSame(['Cache-Control' => 'no-store'], $out['http_headers'], 'no copy of the token in any cache');
        $this->assertSame(['GET /auth/token'], self::requests($log));

        // Chosen, but this install does not offer Copilot: behaves as keys.
        foreach ([['edition' => ''], ['edition' => 'corporate']] as $config) {
            $out = $this->settings($url, $config)->copilotPackageToken(['user_id' => self::USER]);
            $this->assertSame(403, $out['status_code']);
            $this->assertArrayNotHasKey('token', $out);
        }
        $this->assertCount(1, self::requests($log));

        // The route exists, needs a session, and is GET only.
        $routes = createRouteDispatcher();
        $found = $routes->dispatch('GET', '/api/v1/settings/copilot/package-token');
        $this->assertSame(Dispatcher::FOUND, $found[0]);
        $this->assertSame(['SettingsController', 'copilotPackageToken'], $found[1]);
        $this->assertNotContains('/api/v1/settings/copilot/package-token', array_column(MiddlewareProcessor::publicRoutesFor([]), 'pattern'));
    }

    public function testNoTokenIsNull(): void
    {
        [$url] = $this->bridge(null);
        CopilotAccess::choose($this->db, self::USER, true, []);
        $out = $this->settings($url)->copilotPackageToken(['user_id' => self::USER]);
        $this->assertTrue($out['success']);
        $this->assertNull($out['token'], 'not signed in, or a device login whose token file was not found');
    }

    public function testBridgeFailureNeverRelaysItsBody(): void
    {
        CopilotAccess::choose($this->db, self::USER, true, []);
        [$url] = $this->bridge(self::TOKEN, 500);
        $failed = $this->settings($url)->copilotPackageToken(['user_id' => self::USER]);
        $down = $this->settings('http://' . $this->freePort())->copilotPackageToken(['user_id' => self::USER]);
        foreach ([$failed, $down] as $out) {
            $this->assertFalse($out['success']);
            $this->assertSame(502, $out['status_code']);
            $this->assertStringNotContainsString(self::TOKEN, json_encode($out));
        }
    }

    /** error_log (where DebugLogger writes without a file) never sees the token, on success or failure. */
    public function testPackageTokenNotLogged(): void
    {
        CopilotAccess::choose($this->db, self::USER, true, []);
        [$url] = $this->bridge(self::TOKEN);
        $ok = $this->settings($url, ['edition' => 'individual', 'debug' => true])->copilotPackageToken(['user_id' => self::USER]);
        $this->assertSame(self::TOKEN, $ok['token']);
        [$bad] = $this->bridge(self::TOKEN, 500);
        $this->settings($bad)->copilotPackageToken(['user_id' => self::USER]);
        $this->settings('http://' . $this->freePort())->copilotPackageToken(['user_id' => self::USER]);
        $this->assertStringNotContainsString(self::TOKEN, (string) file_get_contents($this->errorLog));
    }
}
