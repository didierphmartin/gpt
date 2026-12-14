<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\GraphWorkflowRunner;
use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\ProviderController;
use Quantis\AIPortfolioAssistant\Exceptions\PricingUnavailableException;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Services\PricingResolver;

/**
 * Model pickers and cost under GitHub Copilot: /providers offers a Copilot
 * user one provider, "GitHub Copilot", with the bridge's models; Copilot has
 * no per-token price (the plan pays), so a workflow node shows no price (the Copilot plan pays).
 */
final class CopilotProvidersTest extends TestCase
{
    private const USER = 7;
    private const OTHER = 8;
    private const MODELS = '{"object":"list","data":[{"id":"auto","object":"model","owned_by":"github-copilot"},{"id":"claude-sonnet-5.5","object":"model","owned_by":"github-copilot"}]}';

    /** @var resource[] */
    private array $servers = [];

    /** These tests exercise routing: Copilot is offered (developer opt-in; editions are covered by CopilotSettingsRoutesTest). */
    protected function setUp(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN=1');
        CopilotAccess::forgetModels();
    }

    protected function tearDown(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        foreach ($this->servers as $s) {
            proc_terminate($s);
            proc_close($s);
        }
        $this->servers = [];
        CopilotAccess::forgetModels();
    }

    private function db(): PDO
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE user_api_keys (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, provider TEXT NOT NULL,
            api_key TEXT NOT NULL, base_url TEXT NULL, chat_endpoint TEXT NULL, model TEXT NULL, system_prompt TEXT NULL,
            enabled INTEGER NOT NULL DEFAULT 1)");
        $db->exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)");
        $db->exec("INSERT INTO users (id, email, role, kind) VALUES (" . self::USER . ", 'me@x', 'user', 'user'), ("
            . self::OTHER . ", 'you@x', 'user', 'user')");
        $db->exec("CREATE TABLE system_llm_settings (provider_key TEXT, display_name TEXT, model TEXT, supported_models TEXT,
            max_tokens INTEGER, api_format TEXT, enabled INTEGER, sort_order INTEGER,
            price_input_per_1m REAL NULL, price_output_per_1m REAL NULL)");
        $db->exec("INSERT INTO system_llm_settings VALUES ('claude', 'Anthropic Claude', 'claude-sonnet-5.5', '[\"claude-sonnet-5.5\"]', 8192, 'anthropic', 1, 1, 3, 15)");
        $db->exec("CREATE TABLE user_model_selections (user_id INTEGER, provider TEXT, model TEXT, updated_at TEXT)");
        CopilotAccess::choose($db, self::USER, true);
        return $db;
    }

    private function freePort(): string
    {
        $sock = stream_socket_server('tcp://127.0.0.1:0');
        $name = stream_socket_get_name($sock, false);
        fclose($sock);
        return $name;
    }

    /** @return array{0: string, 1: string} url, request log path */
    private function bridge(int $status, string $body): array
    {
        $dir = sys_get_temp_dir() . '/copilot-providers-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $log = $dir . '/requests.log';
        file_put_contents($dir . '/router.php', '<?php file_put_contents(' . var_export($log, true)
            . ', $_SERVER["REQUEST_URI"] . "\n", FILE_APPEND);'
            . ' http_response_code(' . $status . '); header("Content-Type: application/json"); echo ' . var_export($body, true) . ';');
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

    private static function requests(string $log): array
    {
        return is_file($log) ? array_values(array_filter(explode("\n", (string) file_get_contents($log)))) : [];
    }

    private function list(PDO $db, string $bridgeUrl, int $userId): array
    {
        $out = (new ProviderController($db, ['copilot_bridge_url' => $bridgeUrl]))->list(['user_id' => $userId]);
        $this->assertTrue($out['success'], (string) ($out['error'] ?? ''));
        return $out;
    }

    public function testProvidersListOnlyCopilotForCopilotUser(): void
    {
        [$url, $log] = $this->bridge(200, self::MODELS);
        $out = $this->list($this->db(), $url, self::USER);

        $this->assertCount(1, $out['providers']);
        $p = $out['providers'][0];
        $this->assertSame('copilot', $p['name']);
        $this->assertSame('GitHub Copilot', $p['display_name']);
        $this->assertSame(['auto', 'claude-sonnet-5.5'], $p['supported_models']);
        $this->assertTrue($p['available']);
        // No pick stored: the first model the plan lists, which the picker shows.
        $this->assertSame('auto', $p['model']);
        $this->assertSame(['/v1/models'], self::requests($log));

        // Cached per process: a second list does not ask the bridge again.
        $this->list($this->db(), $url, self::USER);
        $this->assertCount(1, self::requests($log));
    }

    public function testProvidersCopilotModelIsTheUsersPick(): void
    {
        [$url] = $this->bridge(200, self::MODELS);
        $db = $this->db();
        $db->exec("INSERT INTO user_model_selections VALUES (" . self::USER . ", 'copilot', 'claude-sonnet-5.5', NULL)");

        $p = $this->list($db, $url, self::USER)['providers'][0];
        $this->assertSame('copilot', $p['name']);
        $this->assertSame('claude-sonnet-5.5', $p['model']);
    }

    public function testProvidersBridgeDownIsNotConnectedAndNotCached(): void
    {
        [$url, $log] = $this->bridge(401, '{"error":{"message":"not signed in"}}');
        $out = $this->list($this->db(), $url, self::USER);

        $this->assertCount(1, $out['providers']);
        $p = $out['providers'][0];
        $this->assertSame('copilot', $p['name']);
        $this->assertSame([], $p['supported_models']);
        $this->assertFalse($p['available']);
        $this->assertSame(CopilotAccess::NOT_CONNECTED, $p['error']);

        $this->list($this->db(), $url, self::USER);
        $this->assertCount(2, self::requests($log), 'a failure is never cached');
    }

    public function testProvidersUnchangedForKeysUser(): void
    {
        [$url, $log] = $this->bridge(200, self::MODELS);
        $out = $this->list($this->db(), $url, self::OTHER);

        $this->assertSame(['claude'], array_column($out['providers'], 'name'));
        $this->assertSame([], self::requests($log));
    }

    public function testChatModelGoesToTheCopilotProviderOnly(): void
    {
        $config = CopilotAccess::apply($this->db(), ['copilot_bridge_url' => 'http://127.0.0.1:9'], self::USER);

        $this->assertSame('gpt-5.2', CopilotAccess::withRequestModel($config, 'copilot', 'gpt-5.2')['providers']['copilot']['model']);
        // Another provider's request, a missing model, or a keys user: unchanged.
        $this->assertSame($config, CopilotAccess::withRequestModel($config, 'claude', 'gpt-5.2'));
        $this->assertSame($config, CopilotAccess::withRequestModel($config, 'copilot', ''));
        $keys = ['providers' => ['glm' => ['model' => 'glm-5.2']]];
        $this->assertSame($keys, CopilotAccess::withRequestModel($keys, 'copilot', 'gpt-5.2'));
    }

    public function testCopilotVerifierWithAnotherModelIsAnotherLlm(): void
    {
        $other = new \ReflectionMethod(\Quantis\AIPortfolioAssistant\Controllers\ChatController::class, 'isOtherLlm');
        // GitHub Copilot: one provider, the model tells the verifier from the primary.
        $this->assertTrue($other->invoke(null, 'copilot', 'auto', 'copilot', 'gpt-5.2'));
        $this->assertFalse($other->invoke(null, 'copilot', 'auto', 'copilot', 'auto'));
        $this->assertFalse($other->invoke(null, 'copilot', 'auto', 'copilot', null));
        // Keys users: the provider alone, as before.
        $this->assertTrue($other->invoke(null, 'claude', null, 'gemini', null));
        $this->assertFalse($other->invoke(null, 'claude', null, 'claude', 'x'));
    }

    public function testCopilotHasNoPrice(): void
    {
        $db = $this->db();
        // Even a stray catalog row does not give Copilot a price.
        $db->exec("INSERT INTO system_llm_settings (provider_key, display_name, enabled, price_input_per_1m, price_output_per_1m) VALUES ('copilot', 'x', 0, 1, 1)");
        try {
            (new PricingResolver($db))->resolve('copilot');
            $this->fail('copilot must have no price');
        } catch (PricingUnavailableException $e) {
            $this->assertStringContainsString('Copilot', $e->getMessage());
        }

        // A node through Copilot shows no price at all (null, not "$0.00"), whatever provider it names
        // (AgentTeam/CopilotNodeCostTest covers the events and the trace).
        $ref = new \ReflectionClass(GraphWorkflowRunner::class);
        $runner = $ref->newInstanceWithoutConstructor();
        $ref->getProperty('db')->setValue($runner, $db);
        $ref->getProperty('pricingCache')->setValue($runner, []);
        $cost = new \ReflectionMethod(GraphWorkflowRunner::class, 'computeNodeCost');
        $ref->getProperty('config')->setValue($runner, ['llm_access' => 'copilot', 'providers' => ['copilot' => ['base_url' => 'http://b/v1']]]);
        $this->assertNull($cost->invoke($runner, 'copilot', 1200, 300));
        $this->assertNull($cost->invoke($runner, 'claude', 1200, 300));
        $ref->getProperty('config')->setValue($runner, []);
        $this->assertNull($cost->invoke($runner, 'copilot', 1200, 300));
    }
}
