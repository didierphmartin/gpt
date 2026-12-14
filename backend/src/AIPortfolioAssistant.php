<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant;

use PDO;
use Quantis\AIPortfolioAssistant\Config\Configuration;
use Quantis\AIPortfolioAssistant\Contracts\AIProviderInterface;
use Quantis\AIPortfolioAssistant\Contracts\StreamingClientInterface;
use Quantis\AIPortfolioAssistant\Functions\AnalysisFunctions;
use Quantis\AIPortfolioAssistant\Functions\PortfolioFunctions;
use Quantis\AIPortfolioAssistant\Functions\SearchFunctions;
use Quantis\AIPortfolioAssistant\Functions\WatchlistFunctions;
use Quantis\AIPortfolioAssistant\Models\Conversation;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;
use Quantis\AIPortfolioAssistant\Providers\OpenAIProvider;
use Quantis\AIPortfolioAssistant\Providers\CustomProvider;
use Quantis\AIPortfolioAssistant\Providers\GeminiProvider;
use Quantis\AIPortfolioAssistant\Providers\GrokProvider;
use Quantis\AIPortfolioAssistant\Providers\DeepSeekProvider;
use Quantis\AIPortfolioAssistant\Providers\KimiProvider;
use Quantis\AIPortfolioAssistant\Services\CopilotAccess;
use Quantis\AIPortfolioAssistant\Services\DebugLogger;
use Quantis\AIPortfolioAssistant\Services\LLMManager;
use Quantis\AIPortfolioAssistant\Services\ProviderKinds;
use Quantis\AIPortfolioAssistant\Services\SSEHubClient;
use Quantis\AIPortfolioAssistant\Services\ToolsManager;
use Quantis\AIPortfolioAssistant\Services\UsageTracker;

/**
 * AI Portfolio Assistant - Main entry point
 *
 * A reusable Composer package for AI-powered portfolio analysis
 * with Claude integration, streaming support, and extensible functions.
 *
 * @example
 * ```php
 * $assistant = new AIPortfolioAssistant([
 *     'claude' => ['api_key' => 'your-api-key'],
 * ]);
 *
 * $response = $assistant->chat("What's in my portfolio?", $userId);
 * ```
 */
class AIPortfolioAssistant
{
    private Configuration $config;
    private LLMManager $llmManager;
    private ToolsManager $toolsManager;
    private ?UsageTracker $usageTracker = null;
    private ?DebugLogger $logger = null;
    private ?PDO $pdo = null;

    /**
     * @param array|Configuration $config Configuration array or Configuration instance
     */
    public function __construct(array|Configuration $config = [])
    {
        $this->config = $config instanceof Configuration ? $config : new Configuration($config);
        $this->toolsManager = new ToolsManager();
        $this->llmManager = new LLMManager($this->config);

        if ($this->config->isDebugEnabled()) {
            $this->logger = new DebugLogger(true);
        }

        $this->initializeDefaultProvider();
    }

    /**
     * Create instance from environment variables
     */
    public static function fromEnvironment(): self
    {
        return new self(Configuration::fromEnvironment());
    }

    /**
     * Create instance from config file
     */
    public static function fromConfigFile(string $path): self
    {
        return new self(Configuration::fromFile($path));
    }

    /**
     * Set database connection for portfolio functions
     */
    public function setDatabase(PDO $pdo): self
    {
        $this->pdo = $pdo;
        $this->registerDatabaseFunctions();

        // Enable usage tracking with database
        if ($this->config->get('tracking.enabled', true)) {
            $this->usageTracker = new UsageTracker($pdo, true);

            // Set usage tracker on all registered providers
            $this->propagateUsageTrackerToProviders();
        }

        return $this;
    }

    /**
     * Propagate usage tracker to all registered providers
     */
    private function propagateUsageTrackerToProviders(): void
    {
        if (!$this->usageTracker) {
            return;
        }

        // Get all registered providers and set usage tracker on each
        $providerInfo = $this->llmManager->getProviderInfo();
        foreach (array_keys($providerInfo) as $providerName) {
            $provider = $this->llmManager->getProvider($providerName);
            if ($provider && method_exists($provider, 'setUsageTracker')) {
                $provider->setUsageTracker($this->usageTracker);
            }
        }
    }

    /**
     * Send a chat message and get a response
     *
     * @param string $message User message
     * @param mixed $userId User ID for context
     * @param array $conversationHistory Previous messages
     * @param array $options Additional options (provider, system_prompt, etc.)
     * @return array Response with 'text', 'usage', and metadata
     */
    /**
     * The tool list handed to the provider (providers prefer options['tools']
     * over their executor, so this is where a filter must be enforced):
     *  - default (conversation): base tools + caller tools (e.g. MCP);
     *  - skill turn (skill_metadata set): caller tools only — see the note in
     *    git history about Gemini dropping required fields when diluted;
     *  - tools_filter array (workflow node): EXACTLY the named tools from both
     *    sets, [] meaning no tools at all — plus a bound skill's own tools
     *    (run_skill_script, Task) when skill_metadata is set, and the
     *    catalogue's tools (discover_skill, run_skill_script) when
     *    available_skills is set.
     */
    public static function resolveToolsForRequest(array $baseTools, array $callerTools, array $options): array
    {
        if (isset($options['tools_filter']) && is_array($options['tools_filter'])) {
            $allow = array_flip(array_map('strval', $options['tools_filter']));
            // The node's filter selects its MCP and built-in tools; a bound skill's own tools always pass,
            // or a script skill on a node with no MCP tools gets no way to run its scripts.
            if (!empty($options['skill_metadata'])) {
                $allow += ['run_skill_script' => true, 'Task' => true];
            }
            // A node's checked skills (a catalogue): the model reaches them through discover_skill + run_skill_script.
            if (!empty($options['available_skills'])) {
                $allow += ['discover_skill' => true, 'run_skill_script' => true];
            }
            return array_values(array_filter(
                array_merge($baseTools, $callerTools),
                fn($t) => isset($allow[(string)($t['name'] ?? '')])
            ));
        }
        if (!empty($options['skill_metadata'])) {
            return $callerTools;
        }
        return array_merge($baseTools, $callerTools);
    }

    public function chat(
        string $message,
        mixed $userId = null,
        array $conversationHistory = [],
        array $options = []
    ): array {
        $options['user_id'] = $userId;

        // Merge base tools with any additional tools passed in options (e.g., MCP tools).
        // EXCEPTION: when the caller has set skill_metadata (a folder-backed skill
        // is the active turn target), it has already narrowed options['tools'] to
        // exactly the run_skill_script tool with the correct script enum and the
        // intent is "MCP and base tools are suppressed". Merging base tools here
        // unconditionally has the effect of (a) re-introducing 9+ unrelated tools
        // (search/finance/SEC), inflating prompt tokens by ~6-12K, and (b) diluting
        // the schema attention so Gemini sometimes drops required fields like
        // `script` from the run_skill_script call — observed empirically as
        // "Tool execution failed: runSkillScript: script is required" when the
        // model attached the rest of the call (argv, input_files, read_outputs)
        // but omitted the script enum value.
        $options['tools'] = self::resolveToolsForRequest(
            $this->toolsManager->getToolDefinitions(),
            $options['tools'] ?? [],
            $options
        );

        return $this->llmManager->chat($message, $conversationHistory, $options);
    }

    /**
     * Send a chat message with streaming response
     *
     * @param string $message User message
     * @param string $sessionId SSE session ID
     * @param mixed $userId User ID
     * @param array $conversationHistory Previous messages
     * @param array $options Additional options
     * @return array Final response
     */
    public function streamChat(
        string $message,
        string $sessionId,
        mixed $userId = null,
        array $conversationHistory = [],
        array $options = []
    ): array {
        $sseClient = SSEHubClient::create(
            $sessionId,
            $this->config->get('sse.hub_url'),
            $this->config->isDebugEnabled()
        );

        // Mark headers as initialized (chat.php already sent SSE headers)
        $sseClient->markHeadersInitialized();

        // Provider MUST be explicit. A missing provider is a caller bug.
        if (empty($options['provider'])) {
            throw new \InvalidArgumentException(
                "AIPortfolioAssistant::streamChat requires \$options['provider']. " .
                "Silent fallback to a default provider has been removed."
            );
        }
        $providerName = $options['provider'];
        error_log("[AIPortfolioAssistant] streamChat - provider: {$providerName}");
        $provider = $this->llmManager->getProvider($providerName);

        if ($provider && method_exists($provider, 'setSSEClient')) {
            $provider->setSSEClient($sseClient);
        }

        $options['user_id'] = $userId;

        // Merge base tools with any additional tools passed in options (e.g., MCP tools).
        // EXCEPTION: when the caller has set skill_metadata (a folder-backed skill
        // is the active turn target), it has already narrowed options['tools'] to
        // exactly the run_skill_script tool with the correct script enum and the
        // intent is "MCP and base tools are suppressed". Merging base tools here
        // unconditionally has the effect of (a) re-introducing 9+ unrelated tools
        // (search/finance/SEC), inflating prompt tokens by ~6-12K, and (b) diluting
        // the schema attention so Gemini sometimes drops required fields like
        // `script` from the run_skill_script call — observed empirically as
        // "Tool execution failed: runSkillScript: script is required" when the
        // model attached the rest of the call (argv, input_files, read_outputs)
        // but omitted the script enum value.
        $options['tools'] = self::resolveToolsForRequest(
            $this->toolsManager->getToolDefinitions(),
            $options['tools'] ?? [],
            $options
        );

        try {
            // Use streamChat instead of chat
            $response = $this->llmManager->streamChat(
                $message,
                function($chunk) use ($sseClient) {
                    // This callback is for providers that don't support native streaming
                    $sseClient->sendChunk($chunk);
                },
                $conversationHistory,
                $options
            );

            // Send final response with usage stats
            $sseClient->sendResponse($response);
            $sseClient->complete();

            return $response;
        } catch (\Throwable $e) {
            $sseClient->sendError($e->getMessage());
            throw $e;
        }
    }

    /**
     * Chat using a Conversation object
     */
    public function chatWithConversation(
        string $message,
        Conversation $conversation,
        array $options = []
    ): array {
        $response = $this->chat(
            $message,
            $conversation->getUserId(),
            $conversation->getHistory(),
            $options
        );

        // Update conversation
        $conversation->addUserMessage($message);
        $conversation->addAssistantMessage($response['text'], [
            'usage' => $response['usage'] ?? [],
            'provider' => $response['provider_used'] ?? 'claude',
        ]);

        return $response;
    }

    /**
     * Register a custom function
     */
    public function registerFunction(string $name, callable $handler, array $schema): self
    {
        $this->toolsManager->registerFunction($name, $handler, $schema);
        return $this;
    }

    /**
     * Register multiple functions
     */
    public function registerFunctions(array $functions): self
    {
        $this->toolsManager->registerFunctions($functions);
        return $this;
    }

    /**
     * Load tool definitions from JSON file
     */
    public function loadToolsFromJson(string $path): self
    {
        $this->toolsManager->loadFromJson($path);
        return $this;
    }

    /**
     * Get the configuration
     */
    public function getConfig(): Configuration
    {
        return $this->config;
    }

    /**
     * Get the LLM manager
     */
    public function getLLMManager(): LLMManager
    {
        return $this->llmManager;
    }

    /**
     * Get the tools manager
     */
    public function getToolsManager(): ToolsManager
    {
        return $this->toolsManager;
    }

    /**
     * Get available providers
     */
    public function getAvailableProviders(): array
    {
        return $this->llmManager->getAvailableProviders();
    }

    /**
     * Get provider information
     */
    public function getProviderInfo(?string $provider = null): array
    {
        return $this->llmManager->getProviderInfo($provider);
    }

    /**
     * Set the model for a specific provider
     */
    public function setModel(string $model, string $provider): self
    {
        $providerInstance = $this->llmManager->getProvider($provider);
        if ($providerInstance) {
            $providerInstance->setModel($model);
        }
        return $this;
    }

    /**
     * Set the active provider
     */
    public function setProvider(string $provider): self
    {
        if (!$this->llmManager->isProviderAvailable($provider)) {
            throw new \InvalidArgumentException("Provider '{$provider}' is not available");
        }
        $this->config->set('default_provider', $provider);
        return $this;
    }

    /**
     * Get the current active provider name
     */
    public function getCurrentProvider(): string
    {
        return $this->config->getDefaultProvider();
    }

    /**
     * Get all registered providers with their info
     */
    public function getAllProviders(): array
    {
        $providers = [];
        $registeredProviders = $this->llmManager->getProviderInfo();

        foreach ($registeredProviders as $name => $info) {
            // Check providers array first, then root level config (for claude/openai)
            $providerConfig = $this->config->get("providers.{$name}", []);
            if (empty($providerConfig)) {
                $providerConfig = $this->config->get($name, []);
            }
            $providers[] = [
                'name' => $name,
                'display_name' => $providerConfig['display_name'] ?? ucfirst($name),
                'model' => $info['model'],
                'available' => $info['available'],
            ];
        }

        return $providers;
    }

    /**
     * Create a new conversation
     */
    public function createConversation(?string $userId = null, array $metadata = []): Conversation
    {
        return new Conversation(null, $userId, $metadata);
    }

    /**
     * Providers with a dedicated handler class. Any other provider that
     * appears in config['providers'] with a base_url is OpenAI-compatible
     * and served by the generic CustomProvider (glm, gamma4, future
     * providers added through system_llm_settings). Keep this map in sync
     * with ProviderRequestFactory::$providerClasses.
     */
    private const DEDICATED_PROVIDERS = [
        'claude'   => ClaudeProvider::class,
        'deepseek' => DeepSeekProvider::class,
        'gemini'   => GeminiProvider::class,
        'grok'     => GrokProvider::class,
        'kimi'     => KimiProvider::class,
        'openai'   => OpenAIProvider::class,
    ];

    /**
     * Instantiate a provider (dedicated class when one exists, generic
     * CustomProvider otherwise) and wire the shared collaborators.
     */
    private function makeProvider(string $name): AIProviderInterface
    {
        $class = self::DEDICATED_PROVIDERS[$name] ?? null;
        $provider = $class !== null
            ? new $class($this->config)
            : new CustomProvider($this->config, $name);
        $provider->setFunctionExecutor($this->toolsManager);
        if ($this->logger) {
            $provider->setLogger($this->logger);
        }
        return $provider;
    }

    /**
     * Initialize all configured providers
     */
    private function initializeDefaultProvider(): void
    {
        // Claude is the baseline provider — always registered.
        $claude = $this->makeProvider('claude');
        $this->llmManager->registerProvider('claude', $claude);
        // Alias: the workflow compiler (and saved workflow DSL) name this
        // provider 'anthropic', while chat names it 'claude'. Register the
        // same instance under both keys so getProvider() resolves either
        // name. Without this, workflow agents with provider 'anthropic'
        // fail with "Provider 'anthropic' not found" and emit empty output.
        $this->llmManager->registerProvider('anthropic', $claude);

        // OpenAI when configured (its config lives outside config['providers']).
        if ($this->config->isProviderConfigured('openai')) {
            $this->llmManager->registerProvider('openai', $this->makeProvider('openai'));
        }

        // Everything declared in config['providers'] (DB-driven via
        // system_llm_settings): deepseek/gemini/grok/kimi resolve to their
        // dedicated classes through the map; the rest get CustomProvider.
        // Router rows (Jev) and voice rows (Hume) never land here
        // (LLMProviderResolver files them under config['routers'] and
        // config['voice_providers']); filtered again so a hand-built config
        // cannot turn one into a chat provider or a fallback.
        $customProviders = array_filter(
            $this->config->get('providers', []),
            fn($providerConfig) => !is_array($providerConfig) || ProviderKinds::isChatRow($providerConfig)
        );
        foreach ($customProviders as $name => $providerConfig) {
            if (empty($providerConfig['base_url'])) {
                continue;
            }
            $this->llmManager->registerProvider($name, $this->makeProvider($name));
        }

        // Update fallback order to include custom providers
        $fallbackOrder = ['claude', 'openai'];
        foreach (array_keys($customProviders) as $name) {
            $fallbackOrder[] = $name;
        }
        $this->llmManager->setFallbackOrder($fallbackOrder);

        // GitHub Copilot chosen (CopilotAccess::apply): every provider name
        // resolves to the copilot bridge; no provider key is ever reached.
        // (Registered as a CustomProvider by the loop above: it has a base_url.)
        if (CopilotAccess::isActive($this->config->toArray())) {
            $this->llmManager->routeAllTo(CopilotAccess::PROVIDER);
        }

        // Register search functions (don't need database)
        $this->registerSearchFunctions();
    }

    /**
     * Register database-dependent functions
     */
    private function registerDatabaseFunctions(): void
    {
        if (!$this->pdo) {
            return;
        }

        // Portfolio functions
        $portfolioFunctions = new PortfolioFunctions($this->pdo);
        $this->toolsManager->registerFunctions($portfolioFunctions->getAllFunctions());

        // Watchlist functions
        $watchlistFunctions = new WatchlistFunctions($this->pdo);
        $this->toolsManager->registerFunctions($watchlistFunctions->getAllFunctions());

        // Analysis functions
        $analysisFunctions = new AnalysisFunctions($this->config);
        $this->toolsManager->registerFunctions($analysisFunctions->getAllFunctions());
    }

    /**
     * Register search functions (no database needed)
     */
    private function registerSearchFunctions(): void
    {
        $searchFunctions = new SearchFunctions($this->config);
        $this->toolsManager->registerFunctions($searchFunctions->getAllFunctions());
    }
}
