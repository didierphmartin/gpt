<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\AIPortfolioAssistant;
use Quantis\AIPortfolioAssistant\Config\Configuration;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotChoiceUnknownException;
use Quantis\AIPortfolioAssistant\Exceptions\ProviderException;
use Quantis\AIPortfolioAssistant\Providers\CustomProvider;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Services\LLMManager;
use Quantis\AIPortfolioAssistant\Services\LLMProviderResolver;

/**
 * The per-user choice "GitHub Copilot": an enabled user_api_keys row with
 * provider 'copilot'. With it, every chat provider resolves to the copilot
 * bridge, the model stays the one the caller would have used, and nothing
 * can fall back to a provider key.
 */
final class CopilotAccessTest extends TestCase
{
    private const USER = 7;
    private const ROBOT = 99;

    private function db(): PDO
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE user_api_keys (
            user_id INTEGER NOT NULL,
            provider TEXT NOT NULL,
            api_key TEXT NOT NULL,
            model TEXT NULL,
            base_url TEXT NULL,
            max_tokens INTEGER NULL,
            temperature REAL NULL,
            chat_endpoint TEXT NULL,
            streaming INTEGER NULL,
            supports_tools INTEGER NULL,
            system_prompt TEXT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (user_id, provider)
        )");
        $db->exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, kind TEXT)");
        $db->exec("INSERT INTO users (id, email, kind) VALUES (" . self::USER . ", 'me@x', 'user')");
        $db->exec("INSERT INTO users (id, email, kind) VALUES (" . self::ROBOT . ", 'robot@synergyai.invalid', 'service')");
        return $db;
    }

    private function rows(PDO $db, int $userId): array
    {
        $s = $db->prepare("SELECT provider, api_key, enabled FROM user_api_keys WHERE user_id = ?");
        $s->execute([$userId]);
        return $s->fetchAll(PDO::FETCH_ASSOC);
    }

    private function baseConfig(): array
    {
        return [
            'copilot_bridge_url' => 'http://127.0.0.1:8792',
            'claude' => ['api_key' => 'sk-ant-x', 'model' => 'claude-sonnet-5.5'],
            'providers' => [
                'gemini' => ['base_url' => 'https://g.example', 'api_key' => 'g', 'model' => 'gemini-4-hydrogen'],
                'glm' => ['base_url' => 'https://glm.example', 'api_key' => 'z', 'model' => 'glm-5.2'],
            ],
        ];
    }

    public function testNotChosenLeavesConfigAlone(): void
    {
        $db = $this->db();
        $config = $this->baseConfig();

        $this->assertFalse(CopilotAccess::isChosen($db, self::USER));
        $this->assertSame($config, CopilotAccess::apply($db, $config, self::USER));
        $this->assertSame($config, CopilotAccess::apply($db, $config, null));
        $this->assertFalse(CopilotAccess::isActive($config));
    }

    public function testChosenAddsCopilotProviderAndAccess(): void
    {
        $db = $this->db();
        CopilotAccess::choose($db, self::USER, true);

        $this->assertTrue(CopilotAccess::isChosen($db, self::USER));
        $out = CopilotAccess::apply($db, $this->baseConfig(), self::USER);

        $this->assertSame('copilot', $out['llm_access']);
        $this->assertSame([
            'name' => 'GitHub Copilot',
            'base_url' => 'http://127.0.0.1:8792/v1',
            'api_key' => 'copilot',
            'api_format' => 'openai',
            'supports_tools' => true,
            'streaming' => true,
        ], $out['providers']['copilot']);
        $this->assertTrue(CopilotAccess::isActive($out));
        // Another user is not affected.
        $this->assertSame($this->baseConfig(), CopilotAccess::apply($db, $this->baseConfig(), 8));
    }

    public function testDisabledRowIsNotAChoice(): void
    {
        $db = $this->db();
        $db->exec("INSERT INTO user_api_keys (user_id, provider, api_key, enabled) VALUES (" . self::USER . ", 'copilot', '', 0)");
        $this->assertFalse(CopilotAccess::isChosen($db, self::USER));
    }

    public function testApplyDbSettingsCallsApplyLast(): void
    {
        $db = $this->db();
        // No system_llm_settings table: the resolver logs and keeps the input;
        // the Copilot choice is still applied.
        CopilotAccess::choose($db, self::USER, true);
        $out = LLMProviderResolver::applyDbSettings($db, $this->baseConfig(), self::USER);
        $this->assertSame('copilot', $out['llm_access']);
        $this->assertArrayHasKey('copilot', $out['providers']);

        // Without a user id (callers not yet wired): Copilot stays off.
        $this->assertArrayNotHasKey('llm_access', LLMProviderResolver::applyDbSettings($db, $this->baseConfig()));
    }

    public function testBridgeUrlPrefersConfigThenEnvThenDefault(): void
    {
        $this->assertSame('http://copilot:8792', CopilotAccess::bridgeUrl(['copilot_bridge_url' => 'http://copilot:8792']));
        $prev = getenv('COPILOT_BRIDGE_URL');
        putenv('COPILOT_BRIDGE_URL=http://env:1');
        try {
            $this->assertSame('http://env:1', CopilotAccess::bridgeUrl([]));
        } finally {
            putenv($prev === false ? 'COPILOT_BRIDGE_URL' : "COPILOT_BRIDGE_URL={$prev}");
        }
        putenv('COPILOT_BRIDGE_URL');
        try {
            $this->assertSame('http://127.0.0.1:8792', CopilotAccess::bridgeUrl([]));
        } finally {
            if ($prev !== false) {
                putenv("COPILOT_BRIDGE_URL={$prev}");
            }
        }
    }

    public function testChooseWritesOnlyThatUsersRow(): void
    {
        foreach (['', 'individual', 'corporate'] as $edition) {
            $db = $this->db();
            CopilotAccess::choose($db, self::USER, true);
            $this->assertSame([['provider' => 'copilot', 'api_key' => '', 'enabled' => 1]], $this->rows($db, self::USER), $edition);
            $this->assertSame([], $this->rows($db, self::ROBOT), $edition);
            // Choosing again is harmless; switching off removes the row.
            CopilotAccess::choose($db, self::USER, true);
            CopilotAccess::choose($db, self::USER, false);
            $this->assertSame([], $this->rows($db, self::USER), $edition);
        }
    }

    /** A database with the person but no robot yet, and what RobotAccount::ensure() writes. */
    private function dbWithoutRobot(): PDO
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE user_api_keys (user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, provider))");
        $db->exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, first_name TEXT, last_name TEXT,
            password TEXT, provider TEXT, role TEXT, kind TEXT, email_verified INTEGER)");
        $db->exec("CREATE TABLE packages (role TEXT, name TEXT, builtin INTEGER, capabilities TEXT)");
        $db->exec("INSERT INTO users (id, email, kind) VALUES (" . self::USER . ", 'me@x', 'user')");
        return $db;
    }

    public function testRobotCreatedAfterTheChoiceFollowsThePersonOnIndividual(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        $individual = ['edition' => 'individual'];
        $db = $this->dbWithoutRobot();
        CopilotAccess::choose($db, self::USER, true);
        $robot = \Quantis\AIPortfolioAssistant\Services\RobotAccount::ensure($db);

        $this->assertTrue(CopilotAccess::isRouted($db, $individual, $robot));
        $this->assertSame([], $this->rows($db, $robot));   // derived, never copied
        $this->assertSame('copilot', CopilotAccess::apply($db, $individual, $robot)['llm_access'] ?? null);

        CopilotAccess::choose($db, self::USER, false);
        $this->assertFalse(CopilotAccess::isRouted($db, $individual, $robot));
    }

    public function testRobotNeverDerivesOutsideIndividual(): void
    {
        $db = $this->dbWithoutRobot();
        CopilotAccess::choose($db, self::USER, true);
        $robot = \Quantis\AIPortfolioAssistant\Services\RobotAccount::ensure($db);
        // Developer opt-in (setUp): Copilot is offered, but the robot has no choice of its own.
        foreach ([['edition' => ''], ['edition' => 'corporate']] as $config) {
            $this->assertFalse(CopilotAccess::isRouted($db, $config, $robot));
        }
        $this->assertTrue(CopilotAccess::isRouted($db, ['edition' => 'corporate'], self::USER));
    }

    /** A sqlite database whose reads of the Copilot choice fail (user_api_keys); everything else works. */
    private function failingDb(): PDO
    {
        $db = new class ('sqlite::memory:') extends PDO {
            public int $calls = 0;

            public function prepare(string $query, array $options = []): \PDOStatement|false
            {
                $this->calls++;
                if (str_contains($query, 'user_api_keys')) {
                    throw new \PDOException('SQLSTATE[HY000] [2002] Connection refused');
                }
                return parent::prepare($query, $options);
            }

            public function query(string $query, ?int $fetchMode = null, mixed ...$fetchModeArgs): \PDOStatement|false
            {
                $this->calls++;
                return $fetchMode === null ? parent::query($query) : parent::query($query, $fetchMode, ...$fetchModeArgs);
            }
        };
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, kind TEXT, storage_folder TEXT)");
        $db->exec("INSERT INTO users (id, email, kind) VALUES (" . self::USER . ", 'me@x', 'user')");
        $db->exec("CREATE TABLE agent_workflows (id INTEGER PRIMARY KEY, user_id INTEGER)");
        $db->exec("INSERT INTO agent_workflows (id, user_id) VALUES (5, " . self::USER . ")");
        $db->calls = 0;
        return $db;
    }

    private function assertChoiceUnknown(callable $call): void
    {
        try {
            $call();
            $this->fail('expected CopilotChoiceUnknownException');
        } catch (CopilotChoiceUnknownException $e) {
            $this->assertSame("Couldn't read your AI-model choice (GitHub Copilot or provider keys). Try again in a moment.", $e->getMessage());
            $this->assertSame(['success' => false, 'error' => $e->getMessage(), 'code' => 'COPILOT_CHOICE_UNKNOWN', 'status_code' => 503], $e->response());
        }
    }

    public function testUnreadableChoiceFailsClosed(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        $db = $this->failingDb();
        $individual = ['edition' => 'individual'] + $this->baseConfig();
        $this->assertChoiceUnknown(fn() => CopilotAccess::isRouted($db, $individual, self::USER));
        $this->assertChoiceUnknown(fn() => CopilotAccess::apply($db, $individual, self::USER));
        $this->assertChoiceUnknown(fn() => LLMProviderResolver::applyDbSettings($db, $individual, self::USER));
        $this->assertChoiceUnknown(fn() => CopilotAccess::refuseIfChosen($db, $individual, self::USER, CopilotAccess::NO_VOICE));
        $this->assertChoiceUnknown(fn() => \AgentTeam\Services\CopilotCompile::mode($db, $individual, 5, self::USER));
        // A guest has no choice to read.
        $this->assertSame($individual, CopilotAccess::apply($db, $individual, null));
    }

    public function testUnreadableChoiceNeverTouchesTheDbWhereCopilotIsNotOffered(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        $db = $this->failingDb();
        foreach ([['edition' => ''], ['edition' => 'corporate']] as $edition) {
            $config = $edition + $this->baseConfig();
            $this->assertSame($config, CopilotAccess::apply($db, $config, self::USER));
            $this->assertFalse(CopilotAccess::isRouted($db, $config, self::USER));
            CopilotAccess::refuseIfChosen($db, $config, self::USER, CopilotAccess::NO_VOICE);
            $this->assertSame('keys', \AgentTeam\Services\CopilotCompile::mode($db, $config, 5, self::USER));
        }
        $this->assertSame(0, $db->calls);
    }

    public function testConfigWithoutEditionReadsGptEditionFromTheEnvironment(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        $db = $this->db();
        CopilotAccess::choose($db, self::USER, true);
        $config = $this->baseConfig();   // no 'edition' key
        $prevEnv = $_ENV['GPT_EDITION'] ?? null;
        $prev = getenv('GPT_EDITION');
        try {
            unset($_ENV['GPT_EDITION']);
            putenv('GPT_EDITION');
            $this->assertFalse(CopilotAccess::isRouted($db, $config, self::USER));
            putenv('GPT_EDITION=individual');
            $this->assertTrue(CopilotAccess::isRouted($db, $config, self::USER));
            $this->assertSame('copilot', CopilotAccess::apply($db, $config, self::USER)['llm_access']);
            // An explicit edition still wins.
            $this->assertFalse(CopilotAccess::isRouted($db, ['edition' => ''] + $config, self::USER));
        } finally {
            putenv($prev === false ? 'GPT_EDITION' : "GPT_EDITION={$prev}");
            if ($prevEnv !== null) {
                $_ENV['GPT_EDITION'] = $prevEnv;
            }
        }
    }

    public function testCompileWithAnUnreadableChoiceIs503AndWritesNoPackage(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        $db = $this->failingDb();
        $out = sys_get_temp_dir() . '/copilot-compile-' . bin2hex(random_bytes(4));
        $controller = new \AgentTeam\Controllers\WorkflowController($db, ['edition' => 'individual', 'storage_path' => $out]);
        foreach (['generatePython', 'generateAdk', 'generateMaf', 'generateNooa'] as $route) {
            $r = $controller->$route(['user_id' => self::USER, 'params' => ['id' => 5], 'query' => [], 'body' => []]);
            $this->assertSame(503, $r['status_code'], $route);
            $this->assertSame('COPILOT_CHOICE_UNKNOWN', $r['code'], $route);
            $this->assertSame(CopilotChoiceUnknownException::MESSAGE, $r['error'], $route);
            $this->assertArrayNotHasKey('data', $r, $route);
        }
        $this->assertDirectoryDoesNotExist($out);
    }

    public function testChatWithAnUnreadableChoiceBuildsNoProvider(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        $db = $this->failingDb();
        // A provider nothing listens on: reaching it would fail with a connection error, not the choice error.
        $config = ['edition' => 'individual', 'copilot_bridge_url' => $this->closedPortUrl(),
            'claude' => ['api_key' => 'sk-ant-x', 'model' => 'claude-sonnet-5.5', 'base_url' => $this->closedPortUrl()]];
        $controller = new \Quantis\AIPortfolioAssistant\Controllers\ChatController($db, $config);
        $this->assertChoiceUnknown(fn() => $controller->chat([
            'user_id' => (string) self::USER,
            'body' => ['message' => 'hi', 'provider' => 'claude', 'stream' => false],
        ]));
    }

    public function testChooseKeepsTheUsersOtherKeys(): void
    {
        $db = $this->db();
        $db->exec("INSERT INTO user_api_keys (user_id, provider, api_key) VALUES (" . self::USER . ", 'claude', 'sk-x')");
        CopilotAccess::choose($db, self::USER, true);
        CopilotAccess::choose($db, self::USER, false);
        $this->assertSame([['provider' => 'claude', 'api_key' => 'sk-x', 'enabled' => 1]], $this->rows($db, self::USER));
    }

    private function copilotAssistant(): AIPortfolioAssistant
    {
        $db = $this->db();
        CopilotAccess::choose($db, self::USER, true);
        return new AIPortfolioAssistant(CopilotAccess::apply($db, $this->baseConfig(), self::USER));
    }

    private function assertIsCopilot($p): void
    {
        $this->assertInstanceOf(CustomProvider::class, $p);
        $this->assertSame('copilot', $p->getName());
        $this->assertSame('GitHub Copilot', $p->getDisplayName());
        $baseUrl = (new \ReflectionProperty(CustomProvider::class, 'baseUrl'))->getValue($p);
        $this->assertSame('http://127.0.0.1:8792/v1', $baseUrl);
    }

    public function testRouteAllToReturnsCopilotForAnyName(): void
    {
        $llm = $this->copilotAssistant()->getLLMManager();
        foreach (['copilot', 'claude', 'gemini', 'anthropic', 'openai', 'never-configured'] as $name) {
            $this->assertIsCopilot($llm->getProvider($name));
        }
        $this->assertIsCopilot($llm->getDefaultProvider());
        $this->assertSame(['copilot'], $llm->getAvailableProviders());
        $this->assertTrue($llm->isProviderAvailable('openai'));
        $this->assertSame(['copilot'], array_keys($llm->getProviderInfo()));
        $this->assertSame('copilot', $llm->getProviderInfo('claude')['name']);

        // One copy per name: the same name gives the same object, another name another one.
        $this->assertSame($llm->getProvider('claude'), $llm->getProvider('claude'));
        $this->assertNotSame($llm->getProvider('claude'), $llm->getProvider('gemini'));
    }

    public function testRoutedProviderKeepsTheNamedProvidersModel(): void
    {
        $llm = $this->copilotAssistant()->getLLMManager();

        $this->assertSame('claude-sonnet-5.5', $llm->getProvider('claude')->getModel());
        $this->assertSame('gemini-4-hydrogen', $llm->getProvider('gemini')->getModel());
        $this->assertSame('glm-5.2', $llm->getProvider('glm')->getModel());
        // No model of its own: never a copilot default.
        $this->assertSame('', $llm->getProvider('copilot')->getModel());

        // A caller's own setModel after getProvider (AgentRunner, ChatController) stands.
        $llm->getProvider('claude')->setModel('gpt-6.1-terra');
        $this->assertSame('gpt-6.1-terra', $llm->getProvider('claude')->getModel());
    }

    public function testNoRoutingWithoutCopilot(): void
    {
        $llm = (new AIPortfolioAssistant($this->baseConfig()))->getLLMManager();
        $this->assertNull($llm->getProvider('copilot'));
        $this->assertNotSame($llm->getProvider('claude'), $llm->getProvider('gemini'));
    }

    /** A copilot bridge whose port is closed: nothing listens there. */
    private function closedPortUrl(): string
    {
        $sock = stream_socket_server('tcp://127.0.0.1:0');
        $name = stream_socket_get_name($sock, false);
        fclose($sock);
        return 'http://' . $name;
    }

    public function testBridgeDownGivesNotConnectedMessage(): void
    {
        $config = ['copilot_bridge_url' => $this->closedPortUrl()];
        $db = $this->db();
        CopilotAccess::choose($db, self::USER, true);
        $config = CopilotAccess::apply($db, $config, self::USER);
        $provider = new CustomProvider(new Configuration($config), 'copilot');
        $provider->setModel('claude-sonnet-5.5');

        try {
            $provider->chat('hi', [], ['tools' => []]);
            $this->fail('expected a ProviderException');
        } catch (ProviderException $e) {
            $this->assertSame(CopilotAccess::NOT_CONNECTED, $e->getMessage());
        }
    }

    public function testBridgeDownThroughLLMManagerGivesNotConnectedMessage(): void
    {
        $db = $this->db();
        CopilotAccess::choose($db, self::USER, true);
        $config = CopilotAccess::apply($db, ['copilot_bridge_url' => $this->closedPortUrl()] + $this->baseConfig(), self::USER);
        $assistant = new AIPortfolioAssistant($config);

        try {
            $assistant->getLLMManager()->chat('hi', [], ['provider' => 'claude', 'tools' => []]);
            $this->fail('expected a ProviderException');
        } catch (ProviderException $e) {
            $this->assertSame(CopilotAccess::NOT_CONNECTED, $e->getMessage());
        }
    }

    /** @var resource|null */
    private $server = null;

    /**
     * A stand-in bridge (php -S) that answers every request with $status and
     * $body, and records the last request body in a file.
     */
    private function fakeBridge(int $status, string $body): array
    {
        $dir = sys_get_temp_dir() . '/copilot-fake-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $log = $dir . '/last.json';
        file_put_contents($dir . '/router.php', '<?php file_put_contents(' . var_export($log, true)
            . ', file_get_contents("php://input")); http_response_code(' . $status . ');'
            . ' header("Content-Type: application/json"); echo ' . var_export($body, true) . ';');
        $url = $this->closedPortUrl();
        $hostPort = substr($url, strlen('http://'));
        $this->server = proc_open(
            [PHP_BINARY, '-S', $hostPort, $dir . '/router.php'],
            [['pipe', 'r'], ['file', '/dev/null', 'w'], ['file', '/dev/null', 'w']],
            $pipes
        );
        for ($i = 0; $i < 100; $i++) {
            $c = @fsockopen('127.0.0.1', (int) explode(':', $hostPort)[1]);
            if ($c) { fclose($c); break; }
            usleep(50000);
        }
        return [$url, $log];
    }

    /** These tests exercise routing: Copilot is offered (developer opt-in; editions are covered by CopilotSettingsRoutesTest). */
    protected function setUp(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN=1');
    }

    protected function tearDown(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        if ($this->server) {
            proc_terminate($this->server);
            proc_close($this->server);
            $this->server = null;
        }
    }

    private function routedAssistant(string $url): AIPortfolioAssistant
    {
        $db = $this->db();
        CopilotAccess::choose($db, self::USER, true);
        return new AIPortfolioAssistant(CopilotAccess::apply($db, ['copilot_bridge_url' => $url] + $this->baseConfig(), self::USER));
    }

    public function testBridgeSignedOutGivesNotConnectedMessage(): void
    {
        [$url] = $this->fakeBridge(401, '{"error":{"message":"not signed in"}}');
        try {
            $this->routedAssistant($url)->getLLMManager()->chat('hi', [], ['provider' => 'gemini', 'tools' => []]);
            $this->fail('expected a ProviderException');
        } catch (ProviderException $e) {
            $this->assertSame(CopilotAccess::NOT_CONNECTED, $e->getMessage());
        }
    }

    public function testModelNotInPlanPassesThroughWithItsText(): void
    {
        [$url] = $this->fakeBridge(400, '{"error":{"message":"model \"claude-sonnet-4-5\" is not in this Copilot plan","type":"invalid_request_error"}}');
        try {
            $this->routedAssistant($url)->getLLMManager()->chat('hi', [], ['provider' => 'claude', 'model' => 'claude-sonnet-4-5', 'tools' => []]);
            $this->fail('expected a ProviderException');
        } catch (ProviderException $e) {
            $this->assertSame('model "claude-sonnet-4-5" is not in this Copilot plan', $e->getMessage());
            $this->assertSame(400, $e->getHttpStatusCode());
        }
    }

    public function testRoutedChatSendsTheCallersModelVerbatim(): void
    {
        $ok = '{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}]}';
        [$url, $log] = $this->fakeBridge(200, $ok);
        $llm = $this->routedAssistant($url)->getLLMManager();

        // The named provider's configured model when the caller names none.
        $r = $llm->chat('hi', [], ['provider' => 'gemini', 'tools' => []]);
        $this->assertSame('hello', $r['text']);
        $this->assertSame('gemini-4-hydrogen', json_decode(file_get_contents($log), true)['model']);

        // options['model'] wins.
        $llm->chat('hi', [], ['provider' => 'claude', 'model' => 'kimi-k3', 'tools' => []]);
        $this->assertSame('kimi-k3', json_decode(file_get_contents($log), true)['model']);

        // Not a leftover from the previous call: back to claude's own model.
        $llm->chat('hi', [], ['provider' => 'claude', 'tools' => []]);
        $this->assertSame('claude-sonnet-5.5', json_decode(file_get_contents($log), true)['model']);

        // A caller that did getProvider()+setModel() keeps its model.
        $llm->getProvider('glm')->setModel('grok-4.7');
        $llm->chat('hi', [], ['provider' => 'glm', 'tools' => []]);
        $this->assertSame('grok-4.7', json_decode(file_get_contents($log), true)['model']);
    }

    public function testRoutedStreamChatGoesToCopilotWithTheNamedModel(): void
    {
        $ok = '{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"streamed"},"finish_reason":"stop"}]}';
        [$url, $log] = $this->fakeBridge(200, $ok);
        $chunks = [];
        $r = $this->routedAssistant($url)->getLLMManager()->streamChat(
            'hi',
            function ($c) use (&$chunks) { $chunks[] = $c; },
            [],
            ['provider' => 'gemini', 'tools' => []]
        );
        $this->assertSame(['streamed'], $chunks);
        $this->assertSame('copilot', $r['provider_used']);
        $this->assertSame('gemini-4-hydrogen', json_decode(file_get_contents($log), true)['model']);
    }

    public function testDelegationKeepsEachNamesModelAndExecutor(): void
    {
        $ok = '{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}';
        [$url, $log] = $this->fakeBridge(200, $ok);
        $llm = $this->routedAssistant($url)->getLLMManager();

        // Manager (claude) set up, then a worker (gemini) is looked up and set up
        // in the middle of the manager's turn (AgentRunner delegation).
        $manager = $llm->getProvider('claude');
        $manager->setModel('claude-opus-6');
        $managerExec = $this->createMock(\Quantis\AIPortfolioAssistant\Contracts\FunctionExecutorInterface::class);
        $manager->setFunctionExecutor($managerExec);

        $worker = $llm->getProvider('gemini');
        $worker->setModel('gemini-4-hydrogen');
        $worker->setFunctionExecutor($this->createMock(\Quantis\AIPortfolioAssistant\Contracts\FunctionExecutorInterface::class));

        $manager->chat('continue', [], ['tools' => []]);
        $this->assertSame('claude-opus-6', json_decode(file_get_contents($log), true)['model']);
        $this->assertSame($managerExec, (new \ReflectionProperty(CustomProvider::class, 'functionExecutor'))->getValue($manager));
    }

    public function testCopilotByNameSendsNoLeftoverModel(): void
    {
        $ok = '{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}';
        [$url, $log] = $this->fakeBridge(200, $ok);
        $llm = $this->routedAssistant($url)->getLLMManager();

        // ChatController loops getProvider() over every enabled key first.
        foreach (['claude', 'gemini', 'glm'] as $name) {
            $llm->getProvider($name);
        }
        try {
            $llm->chat('hi', [], ['provider' => 'copilot', 'tools' => []]);
            $this->fail('expected a refusal');
        } catch (ProviderException $e) {
            $this->assertStringContainsString("'copilot'", $e->getMessage());
        }
        $this->assertFileDoesNotExist($log);

        // With a model, it goes verbatim.
        $llm->chat('hi', [], ['provider' => 'copilot', 'model' => 'grok-4.7', 'tools' => []]);
        $this->assertSame('grok-4.7', json_decode(file_get_contents($log), true)['model']);
        // options['model'] counts for that call only.
        $this->assertSame('', $llm->getProvider('copilot')->getModel());
    }

    /** Review I3: the bridge streams the role, then an error frame (no [DONE]): a provider error with its text. */
    public function testStreamErrorFrameIsAProviderErrorWithTheBridgesMessage(): void
    {
        $role = '{"id":"c","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}';
        $sse = "data: {$role}\n\n" . 'data: {"error":{"message":"You have exceeded your premium request allowance","type":"api_error"}}' . "\n\n";
        [$url] = $this->fakeBridge(200, $sse);
        $llm = $this->routedAssistant($url)->getLLMManager();
        $provider = $llm->getProvider('claude');
        $provider->setSSEClient($this->createMock(\Quantis\AIPortfolioAssistant\Contracts\StreamingClientInterface::class));
        try {
            $provider->streamChat('hi', function () {}, [], ['tools' => []]);
            $this->fail('expected a ProviderException');
        } catch (ProviderException $e) {
            $this->assertSame('You have exceeded your premium request allowance', $e->getMessage());
            $this->assertSame(502, $e->getHttpStatusCode());
            $this->assertTrue($e->isExplained());
        }

        // A request error keeps its 400.
        $this->tearDown();
        $this->setUp();
        [$url] = $this->fakeBridge(200, "data: {$role}\n\n" . 'data: {"error":{"message":"bad tool schema","type":"invalid_request_error"}}' . "\n\n");
        $provider = $this->routedAssistant($url)->getLLMManager()->getProvider('claude');
        $provider->setSSEClient($this->createMock(\Quantis\AIPortfolioAssistant\Contracts\StreamingClientInterface::class));
        try {
            $provider->streamChat('hi', function () {}, [], ['tools' => []]);
            $this->fail('expected a ProviderException');
        } catch (ProviderException $e) {
            $this->assertSame('bad tool schema', $e->getMessage());
            $this->assertSame(400, $e->getHttpStatusCode());
        }
    }

    private function contentFrame(string $text): string
    {
        return 'data: ' . json_encode(['id' => 'c', 'object' => 'chat.completion.chunk',
            'choices' => [['index' => 0, 'delta' => ['content' => $text], 'finish_reason' => null]]]) . "\n\n";
    }

    /** Acceptance: the bridge restarts mid-reply (EOF, no [DONE]): an error, not a finished reply. */
    public function testCopilotStreamCutBeforeDoneIsAnError(): void
    {
        [$url] = $this->fakeBridge(200, $this->contentFrame('Once upon a ') . $this->contentFrame('time, the'));
        $provider = $this->routedAssistant($url)->getLLMManager()->getProvider('claude');
        $provider->setSSEClient($this->createMock(\Quantis\AIPortfolioAssistant\Contracts\StreamingClientInterface::class));
        try {
            $provider->streamChat('hi', function () {}, [], ['tools' => []]);
            $this->fail('expected a ProviderException');
        } catch (ProviderException $e) {
            $this->assertSame('The GitHub Copilot connection ended before the reply finished. Try again.', $e->getMessage());
            $this->assertSame(502, $e->getHttpStatusCode());
            $this->assertTrue($e->isExplained());
        }
    }

    public function testCopilotStreamWithDoneIsAReply(): void
    {
        [$url] = $this->fakeBridge(200, $this->contentFrame('Once upon a time') . "data: [DONE]\n\n");
        $provider = $this->routedAssistant($url)->getLLMManager()->getProvider('claude');
        $provider->setSSEClient($this->createMock(\Quantis\AIPortfolioAssistant\Contracts\StreamingClientInterface::class));
        $r = $provider->streamChat('hi', function () {}, [], ['tools' => []]);
        $this->assertSame('Once upon a time', $r['text']);
    }

    public function testOtherProvidersStreamWithoutDoneIsUnchanged(): void
    {
        [$url] = $this->fakeBridge(200, $this->contentFrame('Once upon a time'));
        $provider = new CustomProvider(new Configuration(['providers' => ['glm' => ['api_key' => 'K', 'base_url' => $url, 'model' => 'glm-5.2', 'max_tokens' => 100, 'streaming' => true]]]), 'glm');
        $provider->setSSEClient($this->createMock(\Quantis\AIPortfolioAssistant\Contracts\StreamingClientInterface::class));
        $r = $provider->streamChat('hi', function () {}, [], ['tools' => []]);
        $this->assertSame('Once upon a time', $r['text']);
    }

    public function testRoutedChatWithNoKnownModelRefusesRatherThanGuess(): void
    {
        $llm = $this->copilotAssistant()->getLLMManager();
        $this->expectException(ProviderException::class);
        $this->expectExceptionMessage("never-configured");
        $llm->chat('hi', [], ['provider' => 'never-configured', 'tools' => []]);
    }

    public function testMessagesAreTheGlobalConstraintTexts(): void
    {
        $this->assertSame("GitHub Copilot isn't connected. Connect it in Settings → AI models.", CopilotAccess::NOT_CONNECTED);
        $this->assertSame('Not available with GitHub Copilot: Copilot does not offer embeddings.', CopilotAccess::NO_EMBEDDINGS);
        $this->assertSame('Not available with GitHub Copilot: Copilot does not offer live voice.', CopilotAccess::NO_VOICE);
    }
}
