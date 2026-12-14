<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Controllers\IngestionController;
use AgentTeam\Controllers\WorkflowController;
use AgentTeam\Models\Agent;
use AgentTeam\Services\AgentRunner;
use AgentTeam\Services\DecisionRouter;
use AgentTeam\Services\GraphWorkflowRunner;
use AgentTeam\Services\ParallelAgentExecutor;
use AgentTeam\Services\ScheduleTick;
use AgentTeam\Services\VectorMcpStore;
use Mockery;
use Mockery\Adapter\Phpunit\MockeryPHPUnitIntegration;
use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\AIPortfolioAssistant;
use Quantis\AIPortfolioAssistant\Contracts\FunctionExecutorInterface;
use Quantis\AIPortfolioAssistant\Controllers\ChatController;
use Quantis\AIPortfolioAssistant\Controllers\DispatchController;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotRefusedException;
use Quantis\AIPortfolioAssistant\Playbook\Adapters\WorkflowLlmClient;
use Quantis\AIPortfolioAssistant\Providers\CustomProvider;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Services\VoiceKeys;

/**
 * Task 7: every call path follows the user's Copilot choice. Dispatchers
 * route with their own model (no decision provider), parallel branches and
 * playbook rounds go to the bridge, embeddings and live voice are refused,
 * and a model outside the plan is reported with the node's name.
 */
final class CopilotRoutingTest extends TestCase
{
    use MockeryPHPUnitIntegration;

    private const USER = 7;
    private const OTHER = 8;

    /** @var resource[] */
    private array $servers = [];

    /** These tests exercise routing: Copilot is offered (developer opt-in; editions are covered by CopilotSettingsRoutesTest). */
    protected function setUp(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN=1');
    }

    protected function tearDown(): void
    {
        putenv('COPILOT_DEV_SHARED_SIGNIN');
        foreach ($this->servers as $s) {
            proc_terminate($s);
            proc_close($s);
        }
        $this->servers = [];
        Mockery::close();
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
        return $db;
    }

    private function copilotDb(): PDO
    {
        $db = $this->db();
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

    /**
     * A stand-in HTTP server (php -S) answering every request with $status and
     * $body; each request's path and body are appended to the returned log file.
     *
     * @return array{0: string, 1: string} url, log path
     */
    private function server(int $status, string $body): array
    {
        $dir = sys_get_temp_dir() . '/copilot-routing-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $log = $dir . '/requests.log';
        file_put_contents($dir . '/router.php', '<?php file_put_contents(' . var_export($log, true)
            . ', json_encode(["path" => $_SERVER["REQUEST_URI"], "auth" => $_SERVER["HTTP_AUTHORIZATION"] ?? null, "x_api_key" => $_SERVER["HTTP_X_API_KEY"] ?? null,'
            . ' "body" => json_decode(file_get_contents("php://input"), true)]) . "\n", FILE_APPEND);'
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

    /** @return list<array{path: string, auth: ?string, body: mixed}> */
    private static function requests(string $log): array
    {
        if (!is_file($log)) {
            return [];
        }
        return array_map(fn($l) => json_decode($l, true), array_filter(explode("\n", (string) file_get_contents($log))));
    }

    private const OK = '{"id":"x","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"done"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":1}}';
    private const NOT_IN_PLAN = '{"error":{"message":"model \"claude-sonnet-4-5\" is not in this Copilot plan","type":"invalid_request_error"}}';

    /** A config whose claude/gemini providers point at $providerUrl with real-looking keys. */
    private function config(string $bridgeUrl, string $providerUrl = 'http://127.0.0.1:9'): array
    {
        return [
            'copilot_bridge_url' => $bridgeUrl,
            'claude' => ['api_key' => 'sk-ant-real', 'model' => 'claude-sonnet-5.5', 'base_url' => $providerUrl],
            'providers' => [
                'gemini' => ['api_key' => 'g-real', 'model' => 'gemini-4-hydrogen', 'base_url' => $providerUrl],
                'glm' => ['api_key' => 'z-real', 'model' => 'glm-5.2', 'base_url' => $providerUrl, 'chat_endpoint' => '/v1/chat/completions'],
            ],
        ];
    }

    // ── Dispatchers ────────────────────────────────────────────────────────

    /** A PDO that records every SQL text it is asked for; nothing answers. */
    private function spyPdo(array &$sql): PDO
    {
        $pdo = Mockery::mock(PDO::class);
        $pdo->shouldReceive('query')->andReturnUsing(function (string $q) use (&$sql) {
            $sql[] = $q;
            return Mockery::mock(\PDOStatement::class);
        });
        $pdo->shouldReceive('prepare')->andReturnUsing(function (string $q) use (&$sql) {
            $sql[] = $q;
            $stmt = Mockery::mock(\PDOStatement::class);
            $stmt->shouldReceive('execute')->andReturn(true);
            $stmt->shouldReceive('fetch')->andReturn(false);
            $stmt->shouldReceive('fetchAll')->andReturn([]);
            $stmt->shouldReceive('fetchColumn')->andReturn(false);
            return $stmt;
        });
        return $pdo;
    }

    private function dispatcherRunner(PDO $db, array $config, AgentRunner $agentRunner): CopilotRoutingTestRunner
    {
        $ref = new \ReflectionClass(GraphWorkflowRunner::class);
        $runner = (new \ReflectionClass(CopilotRoutingTestRunner::class))->newInstanceWithoutConstructor();
        foreach (['db' => $db, 'config' => $config, 'agentRunner' => $agentRunner, 'workflowName' => 'Support desk',
                  'graphNodes' => [
                      1 => ['id' => 1, 'node_type' => 'agent', 'config' => []],
                      2 => ['id' => 2, 'node_type' => 'agent', 'config' => ['agent_name' => 'Billing']],
                      3 => ['id' => 3, 'node_type' => 'agent', 'config' => ['agent_name' => 'Sales']],
                  ]] as $prop => $value) {
            $p = $ref->getProperty($prop);
            $p->setAccessible(true);
            $p->setValue($runner, $value);
        }
        return $runner;
    }

    private function dispatch(GraphWorkflowRunner $runner, array $settings): array
    {
        $node = ['id' => 1, 'node_type' => 'agent', 'agent_id' => null, 'config' => [
            'agent_name' => 'Router', 'agent_type' => 'dispatcher', 'provider' => 'openai', 'model' => 'gpt-6.1-terra',
            'instructions' => 'Send the request to the right team.', 'tools' => [], 'settings' => $settings,
        ]];
        $edges = [['from_node_id' => 1, 'to_node_id' => 2], ['from_node_id' => 1, 'to_node_id' => 3]];
        $m = new \ReflectionMethod(GraphWorkflowRunner::class, 'executeAgentNode');
        $m->setAccessible(true);
        return $m->invoke($runner, $node, self::USER, 'I was charged twice.', $edges, []);
    }

    private function modelRoutes(?AgentRunner &$runner = null): AgentRunner
    {
        $runner = Mockery::mock(AgentRunner::class);
        $runner->shouldReceive('run')->once()->andReturnUsing(function (Agent $agent) {
            // The node's settings reach the run untouched (routing_mode is not rewritten).
            TestCase::assertSame('jev', $agent->getSettings()['routing_mode'] ?? null);
            return [
                'success' => true,
                'pending_client_tool_call' => true,
                'pending_tool_calls' => [['name' => 'route_to', 'input' => ['target' => 'Sales', 'notes' => 'model chose']]],
                'usage' => ['input_tokens' => 10, 'output_tokens' => 2],
            ];
        });
        return $runner;
    }

    public function testDispatcherRoutesLlmUnderCopilot(): void
    {
        $sql = [];
        $config = CopilotAccess::apply($this->copilotDb(), $this->config('http://127.0.0.1:9'), self::USER);
        $runner = $this->dispatcherRunner($this->spyPdo($sql), $config, $this->modelRoutes());

        $out = $this->dispatch($runner, ['routing_mode' => 'jev']);

        $this->assertTrue($out['success']);
        $this->assertSame('Sales', $out['route']['name']);
        $this->assertSame(0, $runner->made, 'no decision router is made');
        $this->assertSame([], $runner->recorded, 'no decision usage');
        // DecisionKeyResolver never ran: none of its tables were read.
        foreach ($sql as $q) {
            $this->assertStringNotContainsString('packages', $q);
            $this->assertStringNotContainsString('api_format', $q);
            $this->assertStringNotContainsString('user_api_keys', $q);
        }
    }

    public function testUnsetDispatcherRoutesLlmUnderCopilot(): void
    {
        $sql = [];
        $config = CopilotAccess::apply($this->copilotDb(), $this->config('http://127.0.0.1:9'), self::USER);
        $agentRunner = Mockery::mock(AgentRunner::class);
        $agentRunner->shouldReceive('run')->once()->andReturn([
            'success' => true, 'pending_client_tool_call' => true,
            'pending_tool_calls' => [['name' => 'route_to', 'input' => ['target' => 'Billing']]],
        ]);
        $runner = $this->dispatcherRunner($this->spyPdo($sql), $config, $agentRunner);

        $out = $this->dispatch($runner, []);

        $this->assertSame('Billing', $out['route']['name']);
        $this->assertSame(0, $runner->made);
        $this->assertSame([], array_filter($sql, fn($q) => str_contains($q, 'packages') || str_contains($q, 'api_format')));
    }

    public function testDecisionKeysUntouchedForKeysUser(): void
    {
        $sql = [];
        $agentRunner = Mockery::mock(AgentRunner::class);
        $agentRunner->shouldNotReceive('run');
        $runner = $this->dispatcherRunner($this->spyPdo($sql), $this->config('http://127.0.0.1:9'), $agentRunner);

        $out = $this->dispatch($runner, ['routing_mode' => 'jev']);

        // Today's behaviour: the decision provider decides (here: no key, so it stops), the model never runs.
        $this->assertSame('jev', $out['provider']);
        $this->assertTrue($out['halt_branches']);
        $this->assertNotSame([], array_filter($sql, fn($q) => str_contains($q, 'api_format')), 'DecisionKeyResolver ran');
    }

    public function testDispatchRouteEndpointRefusesCopilotUser(): void
    {
        $db = $this->copilotDb();
        $c = new DispatchController($db, []);
        $r = $c->route(['user_id' => self::USER, 'body' => [
            'provider' => 'jev', 'request' => 'hi', 'targets' => [['id' => 1, 'name' => 'A']], 'question' => 'q',
        ]]);
        $this->assertFalse($r['success']);
        $this->assertSame(CopilotAccess::NO_DECISION_PROVIDERS, $r['error']);
    }

    // ── Voice and embeddings ───────────────────────────────────────────────

    private function voiceDb(): PDO
    {
        $db = $this->copilotDb();
        $db->exec("CREATE TABLE user_provider_settings (user_id INTEGER, category TEXT, provider TEXT, api_key TEXT, enabled INTEGER DEFAULT 1)");
        $db->exec("INSERT INTO user_provider_settings VALUES (" . self::USER . ", 'voice', 'gemini', 'my-voice-key', 1)");
        $db->exec("INSERT INTO user_provider_settings VALUES (" . self::USER . ", 'voice', 'hume', 'my-hume-key', 1)");
        return $db;
    }

    public function testVoiceRefusedForCopilotUserEvenWithKey(): void
    {
        $db = $this->voiceDb();
        foreach (['gemini', 'grok', 'hume'] as $provider) {
            try {
                VoiceKeys::resolve($db, ['hume_evi' => ['api_key' => 'env-hume']], self::USER, $provider);
                $this->fail("{$provider}: expected a refusal");
            } catch (CopilotRefusedException $e) {
                $this->assertSame(CopilotAccess::NO_VOICE, $e->getMessage());
            }
        }
        // Another user (keys) is not affected; the user-less admin lookups neither.
        $this->assertSame('env-hume', VoiceKeys::resolve($db, ['hume_evi' => ['api_key' => 'env-hume']], null, 'hume'));
    }

    public function testVoiceControllerSaysWhyForCopilotUser(): void
    {
        $c = new \Quantis\AIPortfolioAssistant\Controllers\VoiceController($this->voiceDb(), ['gemini_voice' => ['api_key' => 'env']]);
        $cfg = $c->getConfig(['user_id' => self::USER, 'query' => ['provider' => 'gemini']]);
        $this->assertFalse($cfg['config']['available']);
        $this->assertSame(CopilotAccess::NO_VOICE, $cfg['config']['unavailable_reason']);

        $tok = $c->getEphemeralToken(['user_id' => self::USER, 'body' => ['provider' => 'gemini'], 'query' => ['provider' => 'gemini']]);
        $this->assertFalse($tok['success']);
        $this->assertSame(CopilotAccess::NO_VOICE, $tok['error']);
    }

    public function testIngestionRefusedForCopilotUser(): void
    {
        $c = new IngestionController($this->copilotDb(), []);
        $store = ['store' => 'mcp:1', 'collection' => 'c', 'provider' => 'qdrant'];

        $r = $c->storeFind(['user_id' => self::USER, 'params' => ['id' => 5], 'body' => ['vectorstore' => $store, 'query' => 'q']]);
        $this->assertFalse($r['success']);
        $this->assertSame(CopilotAccess::NO_EMBEDDINGS, $r['error']);

        $r = $c->storeChunks(['user_id' => self::USER, 'params' => ['id' => 5], 'body' => ['vectorstore' => $store, 'loader' => ['path' => '/x']]]);
        $this->assertSame(CopilotAccess::NO_EMBEDDINGS, $r['error']);

        $r = $c->runStart(['user_id' => self::USER, 'params' => ['id' => 5], 'body' => ['vectorstore' => $store, 'loader' => ['path' => '/x']]]);
        $this->assertSame(CopilotAccess::NO_EMBEDDINGS, $r['error']);

        // The compiled ingestion program embeds too: refused before any script is written.
        $r = $c->compile(['user_id' => self::USER, 'params' => ['id' => 5], 'body' => ['vectorstore' => $store, 'loader' => ['path' => '/x']]]);
        $this->assertFalse($r['success']);
        $this->assertSame(CopilotAccess::NO_EMBEDDINGS, $r['error']);
    }

    public function testVectorStoreRefusesForCopilotUser(): void
    {
        $called = false;
        $vs = new VectorMcpStore(function () use (&$called) { $called = true; return []; }, true);
        foreach ([fn() => $vs->store(1, ['text'], []), fn() => $vs->find(1, 'q', [])] as $call) {
            try {
                $call();
                $this->fail('expected a refusal');
            } catch (CopilotRefusedException $e) {
                $this->assertSame(CopilotAccess::NO_EMBEDDINGS, $e->getMessage());
            }
        }
        $this->assertFalse($called, 'the vector MCP is never called');
    }

    // ── Parallel branches and direct requests ──────────────────────────────

    private function agent(string $name, string $provider, ?string $model): Agent
    {
        return new Agent(['id' => null, 'user_id' => self::USER, 'name' => $name, 'provider' => $provider,
            'model' => $model, 'instructions' => 'Write.', 'settings' => []]);
    }

    private function executor(array $config): ParallelAgentExecutor
    {
        return new ParallelAgentExecutor(Mockery::mock(AgentRunner::class), $this->db(), $config);
    }

    private function state(Agent $agent): array
    {
        return ['agent' => $agent, 'input' => 'go', 'messages' => [['role' => 'user', 'content' => 'go']], 'tools' => []];
    }

    public function testParallelRoundGoesToTheBridgeOnly(): void
    {
        [$bridge, $bridgeLog] = $this->server(200, self::OK);
        [$provider, $providerLog] = $this->server(200, self::OK);
        $config = CopilotAccess::apply($this->copilotDb(), $this->config($bridge, $provider), self::USER);

        $out = $this->executor($config)->runConcurrentRound([
            'a' => $this->state($this->agent('Writer', 'claude', 'claude-opus-6')),
            'b' => $this->state($this->agent('Editor', 'gemini', null)),
            'c' => $this->state($this->agent('Checker', 'glm', 'kimi-k3')),
        ]);

        $this->assertTrue($out['a']['success']);
        $this->assertSame('done', $out['b']['parsed']['text']);
        $this->assertSame([], self::requests($providerLog), 'no request reached a provider');
        $sent = self::requests($bridgeLog);
        $this->assertCount(3, $sent);
        $models = array_map(fn($r) => $r['body']['model'], $sent);
        sort($models);
        // The node's model verbatim; the named provider's own when the node has none.
        $this->assertSame(['claude-opus-6', 'gemini-4-hydrogen', 'kimi-k3'], $models);
        foreach ($sent as $r) {
            $this->assertSame('/v1/chat/completions', $r['path']);
            $this->assertNull($r['auth'], 'no key is sent to the bridge');
        }
    }

    public function testParallelRoundWithoutAModelRefusesRatherThanGuess(): void
    {
        [$bridge, $bridgeLog] = $this->server(200, self::OK);
        $config = CopilotAccess::apply($this->copilotDb(), ['copilot_bridge_url' => $bridge], self::USER);
        $out = $this->executor($config)->runConcurrentRound(['a' => $this->state($this->agent('Writer', 'never-configured', null))]);
        $this->assertFalse($out['a']['success']);
        $this->assertStringContainsString('never-configured', $out['a']['error']);
        $this->assertSame([], self::requests($bridgeLog));
    }

    public function testParallelRoundBridgeDownIsNotConnected(): void
    {
        $config = CopilotAccess::apply($this->copilotDb(), $this->config('http://' . $this->freePort()), self::USER);
        $out = $this->executor($config)->runConcurrentRound(['a' => $this->state($this->agent('Writer', 'claude', 'x'))]);
        $this->assertSame(CopilotAccess::NOT_CONNECTED, $out['a']['error']);
    }

    public function testParallelRoundForKeysUserIsUnchanged(): void
    {
        [$bridge, $bridgeLog] = $this->server(200, self::OK);
        [$provider, $providerLog] = $this->server(200, self::OK);
        $out = $this->executor($this->config($bridge, $provider))->runConcurrentRound([
            'c' => $this->state($this->agent('Checker', 'glm', 'glm-5.2')),
        ]);
        $this->assertTrue($out['c']['success']);
        $this->assertSame([], self::requests($bridgeLog));
        $this->assertSame('Bearer z-real', self::requests($providerLog)[0]['auth']);
    }

    public function testRunnerDirectRequestGoesToTheBridge(): void
    {
        $config = CopilotAccess::apply($this->copilotDb(), $this->config('http://bridge:8792', 'https://provider.example'), self::USER);
        $runner = $this->dispatcherRunner($this->db(), $config, Mockery::mock(AgentRunner::class));
        $m = new \ReflectionMethod(GraphWorkflowRunner::class, 'buildAgentLLMRequest');
        $m->setAccessible(true);
        $req = $m->invoke($runner, $this->agent('Writer', 'claude', 'claude-opus-6'), 'go');
        $this->assertSame('http://bridge:8792/v1/chat/completions', $req['url']);
        $this->assertSame('claude-opus-6', $req['payload']['model']);
        $this->assertSame([], array_filter($req['headers'], fn($h) => str_starts_with($h, 'Authorization')));
    }

    // ── Model not in the plan ──────────────────────────────────────────────

    public function testModelNotInPlanNamesTheNode(): void
    {
        [$bridge] = $this->server(400, self::NOT_IN_PLAN);
        $db = $this->copilotDb();
        $config = CopilotAccess::apply($db, $this->config($bridge), self::USER);
        $assistant = new AIPortfolioAssistant($config);
        $agentRunner = new AgentRunner($assistant->getLLMManager(), $assistant->getToolsManager(), null, $db, $config);
        $runner = $this->dispatcherRunner($db, $config, $agentRunner);

        $node = ['id' => 4, 'node_type' => 'agent', 'agent_id' => null, 'config' => [
            'name' => 'Writer', 'agent_name' => 'Writer', 'provider' => 'claude', 'model' => 'claude-sonnet-4-5',
            'instructions' => 'Write.', 'tools' => [], 'settings' => [],
        ]];
        $m = new \ReflectionMethod(GraphWorkflowRunner::class, 'executeAgentNode');
        $m->setAccessible(true);
        $out = $m->invoke($runner, $node, self::USER, 'Write it.', [], []);

        $f = new \ReflectionMethod(GraphWorkflowRunner::class, 'failureOf');
        $f->setAccessible(true);
        $failure = $f->invoke($runner, $node, $out);
        $this->assertStringContainsString('Writer', $failure);
        $this->assertStringContainsString('claude-sonnet-4-5', $failure);
    }

    public function testParallelModelNotInPlanNamesTheNode(): void
    {
        [$bridge] = $this->server(400, self::NOT_IN_PLAN);
        $config = CopilotAccess::apply($this->copilotDb(), $this->config($bridge), self::USER);
        $out = $this->executor($config)->run([
            ['key' => 4] + $this->state($this->agent('Writer', 'claude', 'claude-sonnet-4-5')),
        ]);
        $runner = $this->dispatcherRunner($this->db(), $config, Mockery::mock(AgentRunner::class));
        $f = new \ReflectionMethod(GraphWorkflowRunner::class, 'failureOf');
        $f->setAccessible(true);
        $failure = $f->invoke($runner, ['node_type' => 'agent', 'config' => ['name' => 'Writer']], $out[4]);
        $this->assertStringContainsString('Writer', $failure);
        $this->assertStringContainsString('claude-sonnet-4-5', $failure);
    }

    // ── Callers pass the user ──────────────────────────────────────────────

    public function testChatConfigFollowsTheUser(): void
    {
        $c = new ChatController($this->copilotDb(), $this->config('http://bridge:8792'));
        $m = new \ReflectionMethod(ChatController::class, 'applyDatabaseProviderSettings');
        $m->setAccessible(true);
        $this->assertTrue(CopilotAccess::isActive($m->invoke($c, $this->config('http://bridge:8792'), (string) self::USER)));
        $this->assertFalse(CopilotAccess::isActive($m->invoke($c, $this->config('http://bridge:8792'), (string) self::OTHER)));
        $this->assertFalse(CopilotAccess::isActive($m->invoke($c, $this->config('http://bridge:8792'), 'demo-user')));
    }

    public function testMemoryExtractionGoesThroughCopilot(): void
    {
        $reply = json_encode(['id' => 'x', 'object' => 'chat.completion', 'choices' => [['index' => 0, 'message' => [
            'role' => 'assistant',
            'content' => '{"memory_additions":["Works on SynergyAI"],"user_additions":[],"reason":"project"}',
        ], 'finish_reason' => 'stop']]]);
        [$bridge, $bridgeLog] = $this->server(200, $reply);
        [$anthropic, $anthropicLog] = $this->server(200, '{"content":[{"text":"{}"}]}');
        $m = new \ReflectionMethod(ChatController::class, 'memoryUpdater');
        $m->setAccessible(true);
        $db = $this->copilotDb();
        $keys = $this->config($bridge, $anthropic);

        $updater = $m->invoke(null, $db, CopilotAccess::apply($db, $keys, self::USER));
        $out = $updater->extractor()->extract('claude-haiku-4-5-20251001', '', '', 'I work on SynergyAI every day.', 'Noted.');

        $this->assertSame(['Works on SynergyAI'], $out['memory_additions']);
        $sent = self::requests($bridgeLog);
        $this->assertCount(1, $sent);
        $this->assertSame('/v1/chat/completions', $sent[0]['path']);
        $this->assertSame('claude-haiku-4-5-20251001', $sent[0]['body']['model'], 'the memory model verbatim');
        $this->assertNull($sent[0]['auth']);
        $this->assertNull($sent[0]['x_api_key']);
        $this->assertSame([], self::requests($anthropicLog), 'nothing reaches Anthropic');

        // A keys user keeps Claude with its key.
        $updater = $m->invoke(null, $db, $keys);
        $updater->extractor()->extract('claude-haiku-4-5-20251001', '', '', 'I work on SynergyAI every day.', 'Noted.');
        $this->assertSame('sk-ant-real', self::requests($anthropicLog)[0]['x_api_key']);
        $this->assertSame('/v1/messages', self::requests($anthropicLog)[0]['path']);
    }

    public function testMemoryUpdateWithoutAModelIsSkipped(): void
    {
        // The settings row (MySQL DDL in the repository, so a fake PDO): enabled, no model.
        $db = Mockery::mock(PDO::class);
        $db->shouldReceive('exec')->andReturn(0);
        $stmt = Mockery::mock(\PDOStatement::class);
        $stmt->shouldReceive('execute')->andReturn(true);
        $stmt->shouldReceive('fetch')->andReturn(['auto_update_enabled' => 1, 'auto_update_model' => '']);
        $db->shouldReceive('prepare')->andReturn($stmt);
        $updater = new class ($db, '', 'http://127.0.0.1:9/v1', '/chat/completions', \AgentTeam\Services\MemoryExtractor::FORMAT_OPENAI)
            extends \AgentTeam\Services\MemoryAutoUpdater {
            public bool $extracted = false;
            public function extractor(): \AgentTeam\Services\MemoryExtractor
            {
                $this->extracted = true;
                return parent::extractor();
            }
        };
        $this->assertNull($updater->run(self::USER, 's', 'I work on SynergyAI every day.', 'Noted.'));
        $this->assertFalse($updater->extracted, 'no call with a guessed model');
    }

    /** A memory updater on a fake settings row (Claude memory model), whose extractor records the model it is given. */
    private function recordingUpdater(?string $copilotModel): object
    {
        $db = Mockery::mock(PDO::class);
        $db->shouldReceive('exec')->andReturn(0);
        $stmt = Mockery::mock(\PDOStatement::class);
        $stmt->shouldReceive('execute')->andReturn(true);
        $stmt->shouldReceive('fetch')->andReturn(['auto_update_enabled' => 1, 'auto_update_model' => 'claude-haiku-4-5-20251001']);
        $stmt->shouldReceive('fetchAll')->andReturn([]);
        $db->shouldReceive('prepare')->andReturn($stmt);
        return new class ($db, '', 'http://127.0.0.1:9/v1', '/chat/completions', \AgentTeam\Services\MemoryExtractor::FORMAT_OPENAI, $copilotModel)
            extends \AgentTeam\Services\MemoryAutoUpdater {
            public ?string $sent = null;
            public bool $extracted = false;
            public function extractor(): \AgentTeam\Services\MemoryExtractor
            {
                $this->extracted = true;
                $self = $this;
                return new class ($self) extends \AgentTeam\Services\MemoryExtractor {
                    public function __construct(private object $owner) {}
                    public function extract(string $model, string $m, string $u, string $a, string $b): ?array
                    {
                        $this->owner->sent = $model;
                        return null;
                    }
                };
            }
        };
    }

    public function testCopilotMemoryUpdateSendsTheUsersCopilotModel(): void
    {
        $updater = $this->recordingUpdater('gpt-5-mini');
        $updater->run(self::USER, 's', 'I work on SynergyAI every day.', 'Noted.');
        $this->assertSame('gpt-5-mini', $updater->sent, 'not the memory-settings Claude model');
    }

    public function testCopilotMemoryUpdateWithoutASelectedModelMakesNoCall(): void
    {
        foreach ([null, ''] as $none) {
            $updater = $this->recordingUpdater($none);
            $this->assertNull($updater->run(self::USER, 's', 'I work on SynergyAI every day.', 'Noted.'));
            $this->assertFalse($updater->extracted);
        }
    }

    public function testMemoryUpdaterForACopilotUserCarriesTheSelectedModel(): void
    {
        $db = $this->copilotDb();
        $db->exec("CREATE TABLE user_model_selections (user_id INTEGER, provider TEXT, model TEXT)");
        $db->exec("INSERT INTO user_model_selections VALUES (" . self::USER . ", 'copilot', 'gpt-5-mini')");
        $m = new \ReflectionMethod(ChatController::class, 'memoryUpdater');
        $m->setAccessible(true);
        $cfg = CopilotAccess::apply($db, $this->config('http://bridge:8792', 'http://anthropic:1'), self::USER);
        $updater = $m->invoke(null, $db, $cfg, self::USER);
        $prop = new \ReflectionProperty(\AgentTeam\Services\MemoryAutoUpdater::class, 'model');
        $prop->setAccessible(true);
        $this->assertSame('gpt-5-mini', $prop->getValue($updater));
    }

    public function testCopilotChatWithoutAModelUsesTheSavedModel(): void
    {
        $db = $this->copilotDb();
        $db->exec("CREATE TABLE user_model_selections (user_id INTEGER, provider TEXT, model TEXT)");
        $db->exec("INSERT INTO user_model_selections VALUES (" . self::USER . ", 'copilot', 'gpt-5-mini')");
        $c = new ChatController($db, $this->config('http://bridge:8792'));
        $m = new \ReflectionMethod(ChatController::class, 'savedCopilotModel');
        $m->setAccessible(true);
        $this->assertSame('gpt-5-mini', $m->invoke($c, 'copilot', (string) self::USER));
        $this->assertNull($m->invoke($c, 'claude', (string) self::USER), 'other providers keep their own model');
        $this->assertNull($m->invoke($c, 'copilot', (string) self::OTHER), 'no saved model: still refused later, never guessed');
    }

    public function testNodeOutputsNameCopilotAsTheProvider(): void
    {
        $config = CopilotAccess::apply($this->copilotDb(), $this->config('http://bridge:8792'), self::USER);
        $runner = $this->dispatcherRunner($this->db(), $config, Mockery::mock(AgentRunner::class));
        $m = new \ReflectionMethod(GraphWorkflowRunner::class, 'answeredBy');
        $m->setAccessible(true);
        $this->assertSame('copilot', $m->invoke($runner, ['type' => 'agent', 'provider' => 'claude'])['provider']);
        $this->assertArrayNotHasKey('provider', $m->invoke($runner, ['type' => 'start']));
        $keys = $this->dispatcherRunner($this->db(), $this->config('http://bridge:8792'), Mockery::mock(AgentRunner::class));
        $this->assertSame('claude', $m->invoke($keys, ['type' => 'agent', 'provider' => 'claude'])['provider'], 'keys runs unchanged');
    }

    public function testChatWithoutAProviderGetsAnExplainedError(): void
    {
        $src = (string) file_get_contents(__DIR__ . '/../../src/Controllers/ChatController.php');
        $this->assertMatchesRegularExpression('/empty\(\$options\[\'provider\'\]\)\) \{\s*throw ProviderException::explained\(\'\', self::NO_PROVIDER_MESSAGE/', $src);
        $this->assertSame(2, preg_match_all('/empty\(\$options\[\'provider\'\]\)\) \{\s*throw ProviderException::explained\(\'\', self::NO_PROVIDER_MESSAGE/', $src), 'streaming and non-streaming chat');
        $this->assertStringContainsString('choose GitHub Copilot', ChatController::NO_PROVIDER_MESSAGE);
        $this->assertStringNotContainsString('.env', ChatController::NO_PROVIDER_MESSAGE);
        $assistant = (string) file_get_contents(__DIR__ . '/../../src/AIPortfolioAssistant.php');
        $this->assertStringNotContainsString('sendError(', $assistant, 'one error event per failed chat: the controller sends it');
    }

    public function testRequestedCopilotProviderGetsTheExecutor(): void
    {
        $db = $this->copilotDb();
        $c = new ChatController($db, []);
        $llm = (new AIPortfolioAssistant(CopilotAccess::apply($db, $this->config('http://bridge:8792'), self::USER)))->getLLMManager();
        $executor = $this->createMock(FunctionExecutorInterface::class);

        $m = new \ReflectionMethod(ChatController::class, 'setExecutorOnProviders');
        $m->setAccessible(true);
        $m->invoke($c, $llm, $executor, 'copilot');

        $exec = new \ReflectionProperty(CustomProvider::class, 'functionExecutor');
        $this->assertSame($executor, $exec->getValue($llm->getProvider('copilot')));
        $this->assertSame($executor, $exec->getValue($llm->getProvider('claude')), 'the enabled providers still get it');
    }

    public function testWorkflowRunnersFollowTheRunUser(): void
    {
        $db = $this->copilotDb();
        $wf = new WorkflowController($db, $this->config('http://bridge:8792'));
        $graph = new \ReflectionProperty(WorkflowController::class, 'graphWorkflowRunner');
        $cfg = new \ReflectionProperty(GraphWorkflowRunner::class, 'config');

        $before = $graph->getValue($wf);
        $this->assertFalse(CopilotAccess::isActive($cfg->getValue($before)), 'no user yet');

        $follow = new \ReflectionMethod(WorkflowController::class, 'followRunUser');
        $follow->setAccessible(true);
        $follow->invoke($wf, self::OTHER);
        $this->assertSame($before, $graph->getValue($wf), 'a keys user keeps the runners');

        $follow->invoke($wf, self::USER);
        $this->assertTrue(CopilotAccess::isActive($cfg->getValue($graph->getValue($wf))));
        $agentRunner = (new \ReflectionProperty(GraphWorkflowRunner::class, 'agentRunner'))->getValue($graph->getValue($wf));
        $this->assertTrue(CopilotAccess::isActive((new \ReflectionProperty(AgentRunner::class, 'config'))->getValue($agentRunner)));
    }

    public function testScheduledRunsUseEachSchedulesUser(): void
    {
        $seen = [];
        $run = ScheduleTick::workflowRunnerPerUser(
            new class ($this->db()) extends \AgentTeam\Services\WorkflowRepository {
                public function findById(int $id, bool $includeGraph = false): ?\AgentTeam\Models\Workflow
                {
                    return new \AgentTeam\Models\Workflow(['id' => $id, 'name' => 'W', 'user_id' => 1]);
                }
            },
            new class { public function getNodes(int $id): array { return []; } },
            function (int $userId) use (&$seen) {
                $seen[] = $userId;
                $linear = Mockery::mock(\AgentTeam\Services\WorkflowRunner::class);
                $linear->shouldReceive('run')->andReturn(['success' => true]);
                return [Mockery::mock(GraphWorkflowRunner::class), $linear];
            }
        );
        $run(['workflow_id' => 1, 'user_id' => self::USER]);
        $run(['workflow_id' => 2, 'user_id' => self::OTHER]);
        $this->assertSame([self::USER, self::OTHER], $seen);
    }

    public function testPlaybookRoundGoesToTheBridge(): void
    {
        [$bridge, $bridgeLog] = $this->server(200, self::OK);
        [$provider, $providerLog] = $this->server(200, self::OK);
        $db = $this->copilotDb();
        $client = new WorkflowLlmClient(['agent_provider' => 'claude', 'model' => 'claude-opus-6'], $this->config($bridge, $provider), $db, self::USER);
        $out = $client([['role' => 'user', 'content' => 'go']], []);
        $this->assertSame('done', $out['text']);
        $this->assertSame([], self::requests($providerLog));
        $this->assertSame('claude-opus-6', self::requests($bridgeLog)[0]['body']['model']);
    }

    public function testPlaybookNodeModelCallsFollowTheRunUser(): void
    {
        [$bridge, $bridgeLog] = $this->server(200, self::OK);
        [$provider, $providerLog] = $this->server(200, self::OK);
        $robot = 99;
        $pdo = $this->db();
        CopilotAccess::choose($pdo, $robot, true);   // the robot chose Copilot, the caller did not
        foreach ([
            "CREATE TABLE playbook_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INT, playbook_title TEXT, document TEXT, status TEXT DEFAULT 'pending', requester TEXT, variables TEXT, pending_gate TEXT, current_leg INT DEFAULT 0, coverage TEXT, created_at TEXT, updated_at TEXT, resolved_at TEXT)",
            "CREATE TABLE playbook_run_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT, direction TEXT, audience TEXT, text TEXT, sensitive INT DEFAULT 0, created_at TEXT)",
            "CREATE TABLE playbook_run_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT, author TEXT DEFAULT 'agent', text TEXT, created_at TEXT)",
            "CREATE TABLE playbook_run_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT, leg INT DEFAULT 0, seq INT, action_name TEXT, tool TEXT, args TEXT, outcome TEXT, result_summary TEXT, returned_ids TEXT, sensitive INT DEFAULT 0, duration_ms INT, created_at TEXT)",
            "CREATE TABLE playbook_run_gates (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT, leg INT DEFAULT 0, kind TEXT, args TEXT, asked_of TEXT, opened_at TEXT, closed_at TEXT, decision TEXT, actor TEXT)",
        ] as $sql) {
            $pdo->exec($sql);
        }
        $runner = new \AgentTeam\Services\PlaybookNodeRunner(
            config: $this->config($bridge, $provider) + ['workflow_runs_dir' => sys_get_temp_dir()],
            mcpFactory: fn(PDO $p, int $u) => new \Quantis\AIPortfolioAssistant\Tests\Unit\Playbook\FakeMcpExecutor(),
            bridgeFactory: fn(\Closure $emit) => new \Quantis\AIPortfolioAssistant\Tests\Unit\Playbook\FakeNodeRunnerBridge($emit),
            pdoFactory: fn() => $pdo,
        );
        $playbook = ['title' => 'T', 'trigger' => ['kind' => 'request', 'description' => 't'],
            'instructions' => '#Resolve Request.', 'actions_used' => ['#Resolve Request'], 'policy' => ['writes_enabled' => true]];

        // The caller (keys) runs the robot's workflow node: the model calls follow the robot.
        $runner->run(self::USER, ['playbook' => $playbook, 'agent_provider' => 'claude', 'model' => 'claude-opus-6'],
            'Please help.', fn(array $e) => null, false, $robot);

        $this->assertSame([], self::requests($providerLog), 'no provider call');
        $this->assertNotSame([], self::requests($bridgeLog));
        $this->assertSame('claude-opus-6', self::requests($bridgeLog)[0]['body']['model']);
    }
}

/** Counts decision routers instead of making them; records no usage. */
class CopilotRoutingTestRunner extends GraphWorkflowRunner
{
    public int $made = 0;
    public array $recorded = [];

    protected function makeDecisionRouter(array $resolved, float $floor): ?DecisionRouter
    {
        $this->made++;
        return null;
    }

    protected function recordDecisionUsage(int $userId, string $providerKey, string $model, array $out): void
    {
        $this->recorded[] = $providerKey;
    }
}
