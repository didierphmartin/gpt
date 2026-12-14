<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use FastRoute\Dispatcher;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\AdminController;
use Quantis\AIPortfolioAssistant\Controllers\DispatchController;
use Quantis\AIPortfolioAssistant\Controllers\SettingsController;
use Quantis\AIPortfolioAssistant\Middleware\MiddlewareProcessor;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;

require_once __DIR__ . '/JevKeyStorageTest.php';
require_once __DIR__ . '/../../src/routes.php';

/**
 * Settings → AI models and the wizard's keys step: the signed-in user chooses
 * provider keys or GitHub Copilot and signs the copilot bridge in. The routes
 * relay the bridge's sign-in (code + link, status, a pasted token, sign out)
 * and never return the token itself.
 */
final class CopilotSettingsRoutesTest extends TestCase
{
    private const USER = 2;
    private const ADMIN = 1;
    private const TOKEN = 'gho_SECRETSECRETSECRET';

    private MysqlishSqlitePdo $db;
    /** @var resource[] */
    private array $servers = [];

    protected function setUp(): void
    {
        CopilotAccess::forgetModels();
        $this->db = new MysqlishSqlitePdo();
        $this->db->exec('CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)');
        $this->db->exec("INSERT INTO users (id, email, role, kind) VALUES (1, 'admin@test', 'admin', 'user'), (2, 'user@test', 'user', 'user')");
        $this->db->exec('CREATE TABLE user_api_keys (
            user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,
            model TEXT, base_url TEXT, max_tokens INTEGER, temperature REAL,
            chat_endpoint TEXT, streaming INTEGER, supports_tools INTEGER, system_prompt TEXT,
            enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT, updated_at TEXT,
            PRIMARY KEY (user_id, provider))');
        $this->db->exec('CREATE TABLE user_model_selections (
            user_id INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, updated_at TEXT,
            PRIMARY KEY (user_id, provider))');
        $this->db->exec('CREATE TABLE system_llm_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_key TEXT UNIQUE,
            display_name TEXT, api_key TEXT, model TEXT, base_url TEXT, api_format TEXT, protocol TEXT,
            enabled INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, price_input_per_1m REAL, price_output_per_1m REAL)');
        $this->db->exec("INSERT INTO system_llm_settings (provider_key, display_name, api_key, model, api_format, protocol, sort_order)
            VALUES ('claude', 'Claude', 'sk', 'c', 'anthropic', NULL, 0), ('jev', 'Jev', 'jev-global', 'jev-latest', 'router', 'typesafe', 100)");
        $this->db->exec('CREATE TABLE packages (role TEXT PRIMARY KEY, capabilities TEXT, updated_at TEXT)');
        $this->db->prepare('INSERT INTO packages (role, capabilities) VALUES (?, ?)')
            ->execute(['user', json_encode(['providers' => ['jev' => ['enabled' => true]]])]);
    }

    protected function tearDown(): void
    {
        foreach ($this->servers as $s) {
            proc_terminate($s);
            proc_close($s);
        }
        $this->servers = [];
        CopilotAccess::forgetModels();
    }

    private function freePort(): string
    {
        $sock = stream_socket_server('tcp://127.0.0.1:0');
        $name = stream_socket_get_name($sock, false);
        fclose($sock);
        return $name;
    }

    /**
     * A stand-in copilot bridge: every answer carries a stray token field, so a
     * route that relayed the bridge's body as-is would leak it.
     *
     * @return array{0: string, 1: string} url, request log path
     */
    private function bridge(): array
    {
        $dir = sys_get_temp_dir() . '/copilot-settings-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $log = $dir . '/requests.log';
        $token = var_export(self::TOKEN, true);
        $router = <<<PHP
<?php
\$uri = parse_url(\$_SERVER['REQUEST_URI'], PHP_URL_PATH);
\$method = \$_SERVER['REQUEST_METHOD'];
file_put_contents({$this->export($log)}, \$method . ' ' . \$uri . ' ' . file_get_contents('php://input') . "\\n", FILE_APPEND);
header('Content-Type: application/json');
\$connected = ['state' => 'connected', 'login' => 'jdoe', 'models' => 2, 'token' => {$token}];
switch (\$method . ' ' . \$uri) {
    case 'GET /health': echo json_encode(['signed_in' => true, 'login' => 'jdoe', 'models' => 2, 'token' => {$token}]); break;
    case 'GET /v1/models': echo json_encode(['object' => 'list', 'data' => [['id' => 'auto'], ['id' => 'gpt-5.2']]]); break;
    case 'POST /auth/device/start': echo json_encode(['user_code' => 'ABCD-1234', 'verification_uri' => 'https://github.com/login/device', 'expires_in' => 900, 'token' => {$token}]); break;
    case 'GET /auth/device/status': echo json_encode(\$connected); break;
    case 'POST /auth/token': echo json_encode(\$connected); break;
    case 'GET /auth/token': echo json_encode(['token' => {$token}]); break;
    case 'POST /auth/logout': echo json_encode(['state' => 'failed', 'reason' => 'Signed out.']); break;
    default: http_response_code(404); echo '{}';
}
PHP;
        file_put_contents($dir . '/router.php', $router);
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

    private function export(string $v): string
    {
        return var_export($v, true);
    }

    private static function requests(string $log): array
    {
        return is_file($log) ? array_values(array_filter(explode("\n", (string) file_get_contents($log)))) : [];
    }

    /** Copilot is available on the individual edition (one person, one sign-in) by default here. */
    private function settings(string $bridgeUrl, array $config = ['edition' => 'individual']): SettingsController
    {
        return new SettingsController($this->db, $config + ['auth' => ['jwt_secret' => 's'], 'copilot_bridge_url' => $bridgeUrl]);
    }

    public function testChoiceRoundTrip(): void
    {
        [$url, $log] = $this->bridge();
        $c = $this->settings($url);

        $out = $c->getCopilot(['user_id' => self::USER]);
        $this->assertTrue($out['success']);
        $this->assertTrue($out['available']);
        $this->assertFalse($out['chosen']);
        // A keys user is not shown the bridge's account: /health is asked for Copilot users only.
        $this->assertFalse($out['connected']);
        $this->assertNull($out['login']);
        $this->assertSame([], $out['model_ids']);
        $this->assertSame([], self::requests($log));

        $saved = $c->saveCopilot(['user_id' => self::USER, 'body' => ['chosen' => true, 'model' => 'gpt-5.2']]);
        $this->assertTrue($saved['success'], (string) ($saved['error'] ?? ''));
        $this->assertTrue(CopilotAccess::isChosen($this->db, self::USER));
        $this->assertSame('gpt-5.2', CopilotAccess::selectedModel($this->db, self::USER));
        $out = $c->getCopilot(['user_id' => self::USER]);
        $this->assertTrue($out['chosen']);
        $this->assertTrue($out['connected']);
        $this->assertSame('jdoe', $out['login']);
        $this->assertSame(2, $out['models']);
        $this->assertSame(['auto', 'gpt-5.2'], $out['model_ids']);
        $this->assertSame('gpt-5.2', $out['model']);

        // Another user is untouched; switching back keeps the model pick for later.
        $this->assertFalse(CopilotAccess::isChosen($this->db, self::ADMIN));
        $this->assertTrue($c->saveCopilot(['user_id' => self::USER, 'body' => ['chosen' => false]])['success']);
        $this->assertFalse($c->getCopilot(['user_id' => self::USER])['chosen']);

        $bad = $c->saveCopilot(['user_id' => self::USER, 'body' => ['chosen' => 'yes']]);
        $this->assertSame(400, $bad['status_code']);
    }

    public function testConnectRelaysCodeAndLink(): void
    {
        [$url, $log] = $this->bridge();
        $c = $this->settings($url);

        $start = $c->startCopilotConnect(['user_id' => self::USER]);
        $this->assertTrue($start['success']);
        $this->assertSame('ABCD-1234', $start['user_code']);
        $this->assertSame('https://github.com/login/device', $start['verification_uri']);
        $this->assertSame(900, $start['expires_in']);

        $status = $c->copilotConnectStatus(['user_id' => self::USER]);
        $this->assertSame('connected', $status['state']);
        $this->assertSame('jdoe', $status['login']);
        $this->assertSame(2, $status['models']);

        $pasted = $c->setCopilotToken(['user_id' => self::USER, 'body' => ['token' => 'github_pat_PASTED']]);
        $this->assertSame('connected', $pasted['state']);
        $this->assertSame(400, $c->setCopilotToken(['user_id' => self::USER, 'body' => ['token' => '  ']])['status_code']);

        $out = $c->disconnectCopilot(['user_id' => self::USER]);
        $this->assertSame('failed', $out['state']);

        $sent = self::requests($log);
        $this->assertContains('POST /auth/device/start {}', $sent);
        $this->assertContains('GET /auth/device/status ', $sent);
        $this->assertContains('POST /auth/token {"token":"github_pat_PASTED"}', $sent);
        $this->assertContains('POST /auth/logout {}', $sent);
        foreach ($sent as $line) {
            $this->assertStringNotContainsString('GET /auth/token', $line, 'the routes never read the token');
        }
    }

    public function testTokenNeverInSettingsResponse(): void
    {
        [$url] = $this->bridge();
        $c = $this->settings($url);
        $u = ['user_id' => self::USER];
        $c->saveCopilot($u + ['body' => ['chosen' => true]]);

        $bodies = [
            $c->getCopilot($u),
            $c->startCopilotConnect($u),
            $c->copilotConnectStatus($u),
            $c->setCopilotToken($u + ['body' => ['token' => 'github_pat_PASTED']]),
            $c->disconnectCopilot($u),
            $c->getCopilot($u),
        ];
        foreach ($bodies as $body) {
            $json = json_encode($body);
            $this->assertDoesNotMatchRegularExpression('/gho_|ghu_|github_pat_/', $json);
            $this->assertArrayNotHasKey('token', $body);
        }
    }

    public function testBridgeDownSaysSo(): void
    {
        $c = $this->settings('http://' . $this->freePort());
        CopilotAccess::choose($this->db, self::USER, true, []);

        $out = $c->getCopilot(['user_id' => self::USER]);
        $this->assertTrue($out['success'], 'the choice still reads');
        $this->assertFalse($out['connected']);
        $this->assertSame([], $out['model_ids']);

        $start = $c->startCopilotConnect(['user_id' => self::USER]);
        $this->assertFalse($start['success']);
        $this->assertSame(502, $start['status_code']);
        $this->assertNotSame('', (string) $start['error']);
    }

    public function testRoutesRequireSignedInUser(): void
    {
        $c = $this->settings('http://127.0.0.1:9');
        foreach ([null, 'demo-user', 0] as $who) {
            $r = ['user_id' => $who, 'body' => ['chosen' => true, 'token' => 'github_pat_x']];
            foreach (['getCopilot', 'saveCopilot', 'startCopilotConnect', 'copilotConnectStatus', 'setCopilotToken', 'disconnectCopilot'] as $m) {
                $out = $c->$m($r);
                $this->assertFalse($out['success'], "$m without a user");
                $this->assertSame(401, $out['status_code'], "$m without a user");
            }
        }
        $this->assertSame(0, (int) $this->db->query("SELECT COUNT(*) FROM user_api_keys")->fetchColumn());

        $routes = createRouteDispatcher();
        $expect = [
            ['GET', '/api/v1/settings/copilot', 'getCopilot'],
            ['POST', '/api/v1/settings/copilot', 'saveCopilot'],
            ['POST', '/api/v1/settings/copilot/connect', 'startCopilotConnect'],
            ['GET', '/api/v1/settings/copilot/connect', 'copilotConnectStatus'],
            ['POST', '/api/v1/settings/copilot/token', 'setCopilotToken'],
            ['POST', '/api/v1/settings/copilot/disconnect', 'disconnectCopilot'],
        ];
        $public = array_column(MiddlewareProcessor::publicRoutesFor([]), 'pattern');
        foreach ($expect as [$method, $uri, $handler]) {
            $found = $routes->dispatch($method, $uri);
            $this->assertSame(Dispatcher::FOUND, $found[0], "$method $uri");
            $this->assertSame(['SettingsController', $handler], $found[1]);
            $this->assertNotContains($uri, $public, "$uri needs a session");
        }
        $this->assertSame(Dispatcher::METHOD_NOT_ALLOWED, $routes->dispatch('GET', '/api/v1/settings/copilot/token')[0],
            'no route reads the token');
    }

    public function testCopilotMarkerIsNotAProviderKey(): void
    {
        $c = $this->settings('http://127.0.0.1:9');
        CopilotAccess::choose($this->db, self::USER, true, []);

        $keys = $c->getKeys(['user_id' => self::USER]);
        $this->assertArrayNotHasKey('copilot', $keys['keys']);

        $admin = (new AdminController($this->db, ['auth' => ['jwt_secret' => 's']]))->getApiKeys(['user_id' => self::ADMIN], self::USER);
        $this->assertTrue($admin['success'], (string) ($admin['error'] ?? ''));
        $this->assertArrayNotHasKey('copilot', $admin['keys']);

        // "Clear All" clears provider keys, not the way the user reaches models.
        $c->clearKeys(['user_id' => self::USER]);
        $this->assertTrue(CopilotAccess::isChosen($this->db, self::USER));

        // The Copilot model pick is not a provider-key model either: saveKeys ignores it.
        $c->saveKeys(['user_id' => self::USER, 'body' => ['models' => ['copilot' => 'gpt-5.2']]]);
        $this->assertNull(CopilotAccess::selectedModel($this->db, self::USER));
    }

    public function testCopilotUserGetsNoDecisionProviders(): void
    {
        $dispatch = new DispatchController($this->db, ['auth' => ['jwt_secret' => 's'], 'edition' => 'individual']);
        $before = $dispatch->providers(['user_id' => self::USER]);
        $this->assertSame(['jev'], array_column($before['providers'], 'key'));
        $this->assertFalse($before['model_only']);

        CopilotAccess::choose($this->db, self::USER, true, []);
        $out = $dispatch->providers(['user_id' => self::USER]);
        $this->assertTrue($out['success']);
        $this->assertSame([], $out['providers']);
        $this->assertNull($out['default']);
        $this->assertTrue($out['model_only'], 'every dispatcher routes with its model, whatever it stores');
    }

    /** @return list<array> hosted and corporate: one shared bridge sign-in would serve several people */
    public static function editionsWithoutCopilot(): array
    {
        return ['hosted' => [['edition' => '']], 'corporate' => [['edition' => 'corporate']]];
    }

    /** @dataProvider editionsWithoutCopilot */
    public function testCopilotIsNotAvailableOnSharedEditions(array $config): void
    {
        [$url, $log] = $this->bridge();
        $c = $this->settings($url, $config);
        $u = ['user_id' => self::USER];

        $out = $c->getCopilot($u);
        $this->assertTrue($out['success']);
        $this->assertFalse($out['available']);
        $this->assertFalse($out['chosen']);
        $this->assertArrayNotHasKey('login', $out);

        foreach ([
            fn() => $c->saveCopilot($u + ['body' => ['chosen' => true]]),
            fn() => $c->startCopilotConnect($u),
            fn() => $c->copilotConnectStatus($u),
            fn() => $c->setCopilotToken($u + ['body' => ['token' => 'github_pat_x']]),
            fn() => $c->disconnectCopilot($u),
        ] as $i => $call) {
            $r = $call();
            $this->assertFalse($r['success'], "call $i");
            $this->assertSame(403, $r['status_code'], "call $i");
            $this->assertSame(CopilotAccess::NOT_AVAILABLE, $r['error']);
        }
        $this->assertFalse(CopilotAccess::isChosen($this->db, self::USER));

        // Someone switched before (or a stray row): GET says so, switching back is always allowed.
        CopilotAccess::choose($this->db, self::USER, true, []);
        $out = $c->getCopilot($u);
        $this->assertTrue($out['chosen']);
        $this->assertFalse($out['available']);
        $this->assertTrue($c->saveCopilot($u + ['body' => ['chosen' => false]])['success']);
        $this->assertFalse(CopilotAccess::isChosen($this->db, self::USER));

        $this->assertSame([], self::requests($log), 'the shared bridge is never called');
    }

    /** @dataProvider editionsWithoutCopilot */
    public function testChosenRowDoesNotRouteWhenNotAvailable(array $config): void
    {
        CopilotAccess::choose($this->db, self::USER, true, []);
        $this->assertSame($config, CopilotAccess::apply($this->db, $config, self::USER), 'behaves as keys');
        $this->assertFalse(CopilotAccess::isRouted($this->db, $config, self::USER));

        $dispatch = (new DispatchController($this->db, $config + ['auth' => ['jwt_secret' => 's']]))->providers(['user_id' => self::USER]);
        $this->assertFalse($dispatch['model_only']);
        $this->assertSame(['jev'], array_column($dispatch['providers'], 'key'));

        $routed = CopilotAccess::apply($this->db, ['edition' => 'individual'], self::USER);
        $this->assertSame('copilot', $routed['llm_access']);
    }

    public function testDeveloperOptInMakesItAvailable(): void
    {
        $this->assertFalse(CopilotAccess::isAvailable(['edition' => '']));
        $this->assertTrue(CopilotAccess::isAvailable(['edition' => 'individual']));
        $this->assertTrue(CopilotAccess::isAvailable(['edition' => '', 'copilot_dev_shared_signin' => true]));
        $this->assertTrue(CopilotAccess::isAvailable(['edition' => 'corporate', 'copilot_dev_shared_signin' => true]));
        $this->assertFalse(CopilotAccess::isAvailable(['edition' => '', 'copilot_dev_shared_signin' => false]));

        putenv('COPILOT_DEV_SHARED_SIGNIN=1');
        try {
            $this->assertTrue(CopilotAccess::isAvailable(['edition' => '']));
        } finally {
            putenv('COPILOT_DEV_SHARED_SIGNIN');
        }
        $this->assertFalse(CopilotAccess::isAvailable(['edition' => '']));

        [$url] = $this->bridge();
        $c = $this->settings($url, ['edition' => '', 'copilot_dev_shared_signin' => true]);
        $this->assertTrue($c->getCopilot(['user_id' => self::USER])['available']);
        $this->assertTrue($c->saveCopilot(['user_id' => self::USER, 'body' => ['chosen' => true]])['success']);
        $this->assertSame('ABCD-1234', $c->startCopilotConnect(['user_id' => self::USER])['user_code']);
    }
}
