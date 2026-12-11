<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Controllers;

use PDO;
use Exception;
use AgentTeam\Services\PythonEmitHelpers;
use Quantis\AIPortfolioAssistant\Services\ApiKeyCrypto;
use Quantis\AIPortfolioAssistant\Services\DecisionProtocols;
use Quantis\AIPortfolioAssistant\Services\DecisionProviders;
use Quantis\AIPortfolioAssistant\Services\ProviderKinds;

/**
 * System Settings Controller
 *
 * Handles system-wide settings including:
 * - LLM provider configurations
 * - Default provider settings
 * - Migration from config file to database
 */
class SystemSettingsController
{
    use RequiresAdmin;

    private PDO $db;
    private array $config;

    // Allowed API formats for validation
    // 'router' (Jev) and 'voice' (Hume) mark non-chat rows: they only store a key; see ProviderKinds.
    private const ALLOWED_API_FORMATS = ['openai', 'anthropic', 'gemini', 'custom', ProviderKinds::ROUTER_FORMAT, ProviderKinds::VOICE_FORMAT];

    // Top-level provider keys that have dedicated config sections
    private const TOP_LEVEL_PROVIDERS = ['claude', 'openai', 'gemini', 'grok', 'deepseek', 'kimi', 'gamma4', 'glm'];

    private bool $priceColumnsEnsured = false;

    public function __construct(PDO $db, array $config)
    {
        $this->db = $db;
        $this->config = $config;
    }

    /**
     * Idempotently add the per-token price columns to system_llm_settings.
     * Runs once per request (cached on the instance).
     */
    private function ensurePriceColumnsExist(): void
    {
        if ($this->priceColumnsEnsured) {
            return;
        }
        $alters = [
            "ALTER TABLE `system_llm_settings` ADD COLUMN `price_input_per_1m` DECIMAL(10,4) DEFAULT NULL AFTER `temperature`",
            "ALTER TABLE `system_llm_settings` ADD COLUMN `price_output_per_1m` DECIMAL(10,4) DEFAULT NULL AFTER `price_input_per_1m`",
            "ALTER TABLE `system_llm_settings` ADD COLUMN `protocol` VARCHAR(64) NULL DEFAULT NULL AFTER `api_format`",
        ];
        foreach ($alters as $alter) {
            try { $this->db->exec($alter); } catch (\PDOException $e) { /* already exists */ }
        }
        // The backfill of migration 2026-10-07_decision_protocol.sql: adding the
        // protocol column here would otherwise leave the jev router row at NULL
        // (and the migration then stops on "Duplicate column" before its UPDATE).
        try {
            $this->db->exec("UPDATE system_llm_settings SET protocol = 'typesafe'"
                . " WHERE provider_key = 'jev' AND api_format = 'router' AND protocol IS NULL");
        } catch (\PDOException $e) { /* column missing: the ALTER above failed */ }
        $this->priceColumnsEnsured = true;
    }


    /**
     * Get all LLM providers
     * Returns from database if available, falls back to config file
     */
    public function getLLMProviders(array $request): array
    {
        if ($error = $this->requireAdmin($request)) {
            return $error;
        }

        try {
            $this->ensurePriceColumnsExist();
            // Check if we have any providers in the database
            $sql = "SELECT * FROM system_llm_settings ORDER BY sort_order ASC, display_name ASC";
            $stmt = $this->db->query($sql);
            // stored encrypted (ApiKeyCrypto); the admin sees and edits the key itself
            $keys = ApiKeyCrypto::keys($this->config);
            $providers = array_map(fn(array $r) => ApiKeyCrypto::openRow($r, $keys), $stmt->fetchAll(PDO::FETCH_ASSOC));

            if (empty($providers)) {
                // Fall back to config file
                return $this->getProvidersFromConfig();
            }

            // Parse JSON fields and keep API key for admin editing
            foreach ($providers as &$provider) {
                $provider['api_key_masked'] = $this->maskApiKey($provider['api_key'] ?? '');
                // Keep actual api_key for admin editing (admin-only endpoint)
                $provider['supported_models'] = json_decode($provider['supported_models'] ?? '[]', true);
                $provider['streaming'] = (bool)$provider['streaming'];
                $provider['supports_tools'] = (bool)$provider['supports_tools'];
                $provider['enabled'] = (bool)$provider['enabled'];
                $provider['max_tokens'] = (int)$provider['max_tokens'];
                $provider['temperature'] = (float)$provider['temperature'];
                $provider['sort_order'] = (int)$provider['sort_order'];
                $defaults = [null, null];
                $provider['price_input_per_1m'] = isset($provider['price_input_per_1m']) && $provider['price_input_per_1m'] !== null
                    ? (float)$provider['price_input_per_1m'] : $defaults[0];
                $provider['price_output_per_1m'] = isset($provider['price_output_per_1m']) && $provider['price_output_per_1m'] !== null
                    ? (float)$provider['price_output_per_1m'] : $defaults[1];
            }

            return [
                'success' => true,
                'providers' => $providers,
                'source' => 'database',
                'status_code' => 200
            ];
        } catch (Exception $e) {
            return [
                'success' => false,
                'error' => 'Failed to fetch LLM providers: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * [input, output] price per 1M tokens for a model, from
     * backend/resources/model_catalog.json; [null, null] when the catalog
     * does not list the model (or cannot be read).
     */
    private function catalogPrices(string $providerKey, string $model): array
    {
        $path = __DIR__ . '/../../resources/model_catalog.json';
        $raw = is_readable($path) ? file_get_contents($path) : false;
        $data = $raw === false ? null : json_decode($raw, true);
        foreach ($data['providers'][$providerKey] ?? [] as $entry) {
            if (($entry['id'] ?? null) === $model) {
                return [
                    isset($entry['input']) ? (float)$entry['input'] : null,
                    isset($entry['output']) ? (float)$entry['output'] : null,
                ];
            }
        }
        return [null, null];
    }

    /**
     * Get providers from config file (fallback)
     */
    private function getProvidersFromConfig(): array
    {
        $providers = [];
        $sortOrder = 0;

        // Provider-specific defaults
        $providerDefaults = [
            'claude' => [
                'display_name' => 'Claude',
                'base_url' => 'https://api.anthropic.com',
                'model' => 'claude-sonnet-5',
                'price_input_per_1m' => 2.00,
                'price_output_per_1m' => 10.00,
                'max_tokens' => 64000,
                'api_format' => 'anthropic',
                'chat_endpoint' => '/v1/messages',
            ],
            'openai' => [
                'display_name' => 'OpenAI',
                'base_url' => 'https://api.openai.com',
                'model' => 'gpt-5.6-terra',
                'price_input_per_1m' => 2.00,
                'price_output_per_1m' => 12.00,
                'max_tokens' => 4096,
                'api_format' => 'openai',
                'chat_endpoint' => '/v1/chat/completions',
            ],
            'gemini' => [
                'display_name' => 'Gemini',
                'base_url' => 'https://generativelanguage.googleapis.com',
                'model' => 'gemini-3.6-flash',
                'price_input_per_1m' => 0.75,
                'price_output_per_1m' => 3.75,
                'max_tokens' => 8192,
                'api_format' => 'gemini',
                'chat_endpoint' => '/v1beta/models',
            ],
            'grok' => [
                'display_name' => 'Grok',
                'base_url' => 'https://api.x.ai',
                'model' => 'grok-4.6',
                'price_input_per_1m' => 2.00,
                'price_output_per_1m' => 6.00,
                'max_tokens' => 4096,
                'api_format' => 'openai',
                'chat_endpoint' => '/v1/chat/completions',
            ],
            'deepseek' => [
                'display_name' => 'DeepSeek',
                'base_url' => 'https://api.deepseek.com',
                'model' => 'deepseek-v4-pro',
                'price_input_per_1m' => 0.66,
                'price_output_per_1m' => 1.98,
                'max_tokens' => 4096,
                'api_format' => 'openai',
                'chat_endpoint' => '/v1/chat/completions',
            ],
            'kimi' => [
                'display_name' => 'Kimi',
                'base_url' => 'https://api.moonshot.ai',
                'model' => 'kimi-k2.6',
                'price_input_per_1m' => 0.95,
                'price_output_per_1m' => 4.00,
                'max_tokens' => 4096,
                'api_format' => 'openai',
                'chat_endpoint' => '/v1/chat/completions',
            ],
            'gamma4' => [
                'display_name' => 'Gamma4',
                'base_url' => 'https://g4eb.yellowbrickroad.info',
                'model' => 'Gemma-4-E4B-it',
                'price_input_per_1m' => 0.00,
                'price_output_per_1m' => 0.00,
                'max_tokens' => 4096,
                'api_format' => 'openai',
                'chat_endpoint' => '/v1/chat/completions',
            ],
            'glm' => [
                'display_name' => 'GLM 5.2',
                'base_url' => 'https://api.z.ai/api/paas/v4',
                'model' => 'glm-5.2',
                'price_input_per_1m' => 1.40,
                'price_output_per_1m' => 4.40,
                'max_tokens' => 4096,
                'api_format' => 'openai',
                'chat_endpoint' => '/chat/completions',
            ],
        ];

        // Add top-level providers
        foreach (self::TOP_LEVEL_PROVIDERS as $key) {
            if (isset($this->config[$key])) {
                $config = $this->config[$key];
                $defaults = $providerDefaults[$key] ?? [];

                // The default prices belong to the default model only; a model
                // set in config gets its own catalog price (or none).
                $model = $config['model'] ?? $defaults['model'] ?? '';
                $prices = $model === ($defaults['model'] ?? null)
                    ? [$defaults['price_input_per_1m'] ?? null, $defaults['price_output_per_1m'] ?? null]
                    : $this->catalogPrices($key, (string)$model);
                $providers[] = [
                    'id' => null,
                    'provider_key' => $key,
                    'display_name' => $config['display_name'] ?? $defaults['display_name'] ?? ucfirst($key),
                    'api_key' => $config['api_key'] ?? '',
                    'api_key_masked' => $this->maskApiKey($config['api_key'] ?? ''),
                    'model' => $model,
                    'base_url' => $config['base_url'] ?? $defaults['base_url'] ?? '',
                    'max_tokens' => (int)($config['max_tokens'] ?? $defaults['max_tokens'] ?? 4096),
                    'temperature' => (float)($config['temperature'] ?? 0.7),
                    'price_input_per_1m' => isset($config['price_input_per_1m']) ? (float)$config['price_input_per_1m'] : $prices[0],
                    'price_output_per_1m' => isset($config['price_output_per_1m']) ? (float)$config['price_output_per_1m'] : $prices[1],
                    'chat_endpoint' => $config['chat_endpoint'] ?? $defaults['chat_endpoint'] ?? '/v1/chat/completions',
                    'streaming' => (bool)($config['streaming'] ?? true),
                    'supports_tools' => (bool)($config['supports_tools'] ?? true),
                    'supported_models' => $config['supported_models'] ?? [],
                    'api_format' => $config['api_format'] ?? $defaults['api_format'] ?? 'openai',
                    'system_prompt' => $config['system_prompt'] ?? null,
                    'enabled' => true,
                    'sort_order' => $sortOrder++
                ];
            }
        }

        // Add custom providers from 'providers' array
        if (isset($this->config['providers']) && is_array($this->config['providers'])) {
            foreach ($this->config['providers'] as $key => $provider) {
                // Skip if already added as top-level provider
                if (in_array($key, self::TOP_LEVEL_PROVIDERS) && isset($this->config[$key])) {
                    continue;
                }

                $prices = [null, null];
                $providers[] = [
                    'id' => null,
                    'provider_key' => $key,
                    'display_name' => $provider['display_name'] ?? ucfirst($key),
                    'api_key' => $provider['api_key'] ?? '',
                    'api_key_masked' => $this->maskApiKey($provider['api_key'] ?? ''),
                    'model' => $provider['model'] ?? '',
                    'base_url' => $provider['base_url'] ?? '',
                    'max_tokens' => (int)($provider['max_tokens'] ?? 4096),
                    'temperature' => (float)($provider['temperature'] ?? 0.7),
                    'price_input_per_1m' => isset($provider['price_input_per_1m']) ? (float)$provider['price_input_per_1m'] : $prices[0],
                    'price_output_per_1m' => isset($provider['price_output_per_1m']) ? (float)$provider['price_output_per_1m'] : $prices[1],
                    'chat_endpoint' => $provider['chat_endpoint'] ?? '/v1/chat/completions',
                    'streaming' => (bool)($provider['streaming'] ?? true),
                    'supports_tools' => (bool)($provider['supports_tools'] ?? true),
                    'supported_models' => $provider['supported_models'] ?? [],
                    'api_format' => $provider['api_format'] ?? 'openai',
                    'system_prompt' => $provider['system_prompt'] ?? null,
                    'enabled' => true,
                    'sort_order' => $sortOrder++
                ];
            }
        }

        return [
            'success' => true,
            'providers' => $providers,
            'source' => 'config',
            'status_code' => 200
        ];
    }

    /**
     * Get a single LLM provider by key
     */
    public function getLLMProvider(array $request): array
    {
        if ($error = $this->requireAdmin($request)) {
            return $error;
        }

        $providerKey = $request['params']['key'] ?? null;

        if (!$providerKey) {
            return [
                'success' => false,
                'error' => 'Provider key is required',
                'status_code' => 400
            ];
        }

        try {
            $this->ensurePriceColumnsExist();
            $sql = "SELECT * FROM system_llm_settings WHERE provider_key = :key";
            $stmt = $this->db->prepare($sql);
            $stmt->execute([':key' => $providerKey]);
            $provider = $stmt->fetch(PDO::FETCH_ASSOC);

            if (!$provider) {
                return [
                    'success' => false,
                    'error' => 'Provider not found',
                    'status_code' => 404
                ];
            }

            $provider = ApiKeyCrypto::openRow($provider, ApiKeyCrypto::keys($this->config));
            $provider['api_key_masked'] = $this->maskApiKey($provider['api_key'] ?? '');
            // Keep actual api_key for admin editing (admin-only endpoint)
            $provider['supported_models'] = json_decode($provider['supported_models'] ?? '[]', true);
            $provider['streaming'] = (bool)$provider['streaming'];
            $provider['supports_tools'] = (bool)$provider['supports_tools'];
            $provider['enabled'] = (bool)$provider['enabled'];
            $defaults = [null, null];
            $provider['price_input_per_1m'] = isset($provider['price_input_per_1m']) && $provider['price_input_per_1m'] !== null
                ? (float)$provider['price_input_per_1m'] : $defaults[0];
            $provider['price_output_per_1m'] = isset($provider['price_output_per_1m']) && $provider['price_output_per_1m'] !== null
                ? (float)$provider['price_output_per_1m'] : $defaults[1];

            return [
                'success' => true,
                'provider' => $provider,
                'status_code' => 200
            ];
        } catch (Exception $e) {
            return [
                'success' => false,
                'error' => 'Failed to fetch provider: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * Save (create or update) an LLM provider
     */
    public function saveLLMProvider(array $request): array
    {
        if ($error = $this->requireAdmin($request)) {
            return $error;
        }

        $body = $request['body'] ?? [];

        $providerKey = $body['provider_key'] ?? null;
        if (!$providerKey) {
            return [
                'success' => false,
                'error' => 'Provider key is required',
                'status_code' => 400
            ];
        }

        $displayName = $body['display_name'] ?? ucfirst($providerKey);
        $model = $body['model'] ?? null;

        // Validate api_format
        $apiFormat = $body['api_format'] ?? 'openai';
        if (!in_array($apiFormat, self::ALLOWED_API_FORMATS)) {
            return [
                'success' => false,
                'error' => 'Invalid api_format. Allowed values: ' . implode(', ', self::ALLOWED_API_FORMATS),
                'status_code' => 400
            ];
        }

        // A decision provider (router row) names a registered protocol; a
        // row's kind (chat, decision, voice) is fixed at creation.
        $isRouter = $apiFormat === ProviderKinds::ROUTER_FORMAT;
        $existingFormat = $this->existingApiFormat($providerKey);
        if ($existingFormat !== null && self::kindOf($existingFormat) !== self::kindOf($apiFormat)) {
            $names = ['chat' => 'an LLM', 'router' => 'a decision provider', 'voice' => 'a voice provider'];
            return [
                'success' => false,
                'error' => "Provider '$providerKey' is {$names[self::kindOf($existingFormat)]}; it cannot become {$names[self::kindOf($apiFormat)]}",
                'status_code' => 400
            ];
        }
        if ($isRouter) {
            $protocol = DecisionProtocols::get(isset($body['protocol']) ? (string) $body['protocol'] : null);
            if ($protocol === null) {
                return [
                    'success' => false,
                    'error' => 'Decision provider needs a protocol: one of ' . implode(', ', array_keys(DecisionProtocols::all())),
                    'status_code' => 400
                ];
            }
            $stem = DecisionProviders::envStem($providerKey);
            // The runner .env already uses the LLM key names and each protocol's
            // legacy key name; a decision key must not land on one of them.
            $reserved = array_merge(
                array_values(PythonEmitHelpers::PROVIDER_KEY_ENV),
                array_values(array_filter(array_map(fn (array $p) => $p['legacy_env']['key'] ?? null, DecisionProtocols::all())))
            );
            if (in_array("{$stem}_API_KEY", $reserved, true)) {
                return [
                    'success' => false,
                    'error' => "'$providerKey' would use the env name {$stem}_API_KEY, which is reserved",
                    'status_code' => 400
                ];
            }
            foreach (DecisionProviders::keys($this->db) as $other) {
                if ($other !== $providerKey && DecisionProviders::envStem($other) === $stem) {
                    return [
                        'success' => false,
                        'error' => "'$other' and '$providerKey' would share the env name {$stem}_API_KEY",
                        'status_code' => 400
                    ];
                }
            }
            // No chat endpoint, no streaming, no tools. base_url is the full
            // vendor URL (a gateway), empty = the protocol default.
            $body['protocol'] = (string) $body['protocol'];
            $body['base_url'] = trim((string) ($body['base_url'] ?? '')) ?: null;
            $body['chat_endpoint'] = null;
            $body['streaming'] = 0;
            $body['supports_tools'] = 0;
            $model = $model ?: $protocol['model'];
        } else {
            $body['protocol'] = null;
        }
        if ($apiFormat === ProviderKinds::VOICE_FORMAT) {
            // Only the key is used: no endpoint, streaming or tools.
            $body['chat_endpoint'] = null;
            $body['streaming'] = 0;
            $body['supports_tools'] = 0;
            $model = $model ?: $providerKey;
        }

        if (!$model) {
            return [
                'success' => false,
                'error' => 'Model is required',
                'status_code' => 400
            ];
        }

        try {
            $this->ensurePriceColumnsExist();
            // Check if provider exists
            $sql = "SELECT id, api_key FROM system_llm_settings WHERE provider_key = :key";
            $stmt = $this->db->prepare($sql);
            $stmt->execute([':key' => $providerKey]);
            $existing = $stmt->fetch(PDO::FETCH_ASSOC);

            // Handle API key - only update if a new one is provided
            $apiKey = $body['api_key'] ?? null;
            if ($existing && (!$apiKey || $apiKey === '' || strpos($apiKey, '***') !== false)) {
                // Keep existing API key: opened first, so a legacy blob is not sealed as if it were the key;
                // one that will not open is kept exactly as stored
                $kept = (string) ($existing['api_key'] ?? '');
                $plain = ApiKeyCrypto::reveal($kept, ApiKeyCrypto::keys($this->config));
                $apiKey = $plain !== '' ? ApiKeyCrypto::sealSystem($plain, ApiKeyCrypto::keys($this->config)) : $kept;
            } elseif ($apiKey !== null) {
                $apiKey = ApiKeyCrypto::sealSystem((string) $apiKey, ApiKeyCrypto::keys($this->config));
            }

            $supportedModels = $body['supported_models'] ?? [];
            if (is_array($supportedModels)) {
                $supportedModels = json_encode($supportedModels);
            }

            $priceInput = array_key_exists('price_input_per_1m', $body) && $body['price_input_per_1m'] !== '' && $body['price_input_per_1m'] !== null
                ? (float)$body['price_input_per_1m'] : null;
            $priceOutput = array_key_exists('price_output_per_1m', $body) && $body['price_output_per_1m'] !== '' && $body['price_output_per_1m'] !== null
                ? (float)$body['price_output_per_1m'] : null;

            if ($existing) {
                // Update existing provider
                $sql = "UPDATE system_llm_settings SET
                            display_name = :display_name,
                            api_key = :api_key,
                            model = :model,
                            base_url = :base_url,
                            max_tokens = :max_tokens,
                            temperature = :temperature,
                            price_input_per_1m = :price_input_per_1m,
                            price_output_per_1m = :price_output_per_1m,
                            chat_endpoint = :chat_endpoint,
                            streaming = :streaming,
                            supports_tools = :supports_tools,
                            supported_models = :supported_models,
                            api_format = :api_format,
                            protocol = :protocol,
                            system_prompt = :system_prompt,
                            enabled = :enabled,
                            sort_order = :sort_order,
                            updated_at = NOW()
                        WHERE provider_key = :provider_key";
            } else {
                // Create new provider
                $sql = "INSERT INTO system_llm_settings
                        (provider_key, display_name, api_key, model, base_url, max_tokens, temperature,
                         price_input_per_1m, price_output_per_1m,
                         chat_endpoint, streaming, supports_tools, supported_models, api_format, protocol,
                         system_prompt, enabled, sort_order, created_at, updated_at)
                        VALUES
                        (:provider_key, :display_name, :api_key, :model, :base_url, :max_tokens, :temperature,
                         :price_input_per_1m, :price_output_per_1m,
                         :chat_endpoint, :streaming, :supports_tools, :supported_models, :api_format, :protocol,
                         :system_prompt, :enabled, :sort_order, NOW(), NOW())";
            }

            $stmt = $this->db->prepare($sql);
            $stmt->execute([
                ':provider_key' => $providerKey,
                ':display_name' => $displayName,
                ':api_key' => $apiKey,
                ':model' => $model,
                ':base_url' => $body['base_url'] ?? null,
                ':max_tokens' => (int)($body['max_tokens'] ?? 4096),
                ':temperature' => (float)($body['temperature'] ?? 0.7),
                ':price_input_per_1m' => $priceInput,
                ':price_output_per_1m' => $priceOutput,
                ':chat_endpoint' => $body['chat_endpoint'] ?? null,
                ':streaming' => (int)($body['streaming'] ?? 1),
                ':supports_tools' => (int)($body['supports_tools'] ?? 1),
                ':supported_models' => $supportedModels,
                ':api_format' => $body['api_format'] ?? 'openai',
                ':protocol' => $body['protocol'],
                ':system_prompt' => $body['system_prompt'] ?? null,
                ':enabled' => (int)($body['enabled'] ?? 1),
                ':sort_order' => (int)($body['sort_order'] ?? 0)
            ]);

            return [
                'success' => true,
                'message' => $existing ? 'Provider updated' : 'Provider created',
                'provider_key' => $providerKey,
                'status_code' => $existing ? 200 : 201
            ];
        } catch (Exception $e) {
            return [
                'success' => false,
                'error' => 'Failed to save provider: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /** 'router', 'voice' or 'chat': the kind of row an api_format makes. */
    private static function kindOf(string $apiFormat): string
    {
        return in_array($apiFormat, ProviderKinds::NON_CHAT_FORMATS, true) ? $apiFormat : 'chat';
    }

    /** api_format of an existing row, null when the key is new. */
    private function existingApiFormat(string $providerKey): ?string
    {
        $stmt = $this->db->prepare("SELECT api_format FROM system_llm_settings WHERE provider_key = :k");
        $stmt->execute([':k' => $providerKey]);
        $v = $stmt->fetchColumn();
        return $v === false ? null : (string) $v;
    }

    /** GET /admin/decision-protocols: the protocols a decision provider row may name. */
    public function decisionProtocols(array $request): array
    {
        if ($error = $this->requireAdmin($request)) {
            return $error;
        }
        return ['success' => true, 'protocols' => DecisionProtocols::catalog(), 'status_code' => 200];
    }

    /**
     * Delete an LLM provider
     */
    public function deleteLLMProvider(array $request): array
    {
        if ($error = $this->requireAdmin($request)) {
            return $error;
        }

        $providerKey = $request['params']['key'] ?? null;

        if (!$providerKey) {
            return [
                'success' => false,
                'error' => 'Provider key is required',
                'status_code' => 400
            ];
        }

        try {
            $sql = "SELECT id FROM system_llm_settings WHERE provider_key = :key";
            $stmt = $this->db->prepare($sql);
            $stmt->execute([':key' => $providerKey]);
            if (!$stmt->fetch()) {
                return [
                    'success' => false,
                    'error' => 'Provider not found',
                    'status_code' => 404
                ];
            }

            $sql = "DELETE FROM system_llm_settings WHERE provider_key = :key";
            $stmt = $this->db->prepare($sql);
            $stmt->execute([':key' => $providerKey]);

            return [
                'success' => true,
                'message' => 'Provider deleted',
                'status_code' => 200
            ];
        } catch (Exception $e) {
            return [
                'success' => false,
                'error' => 'Failed to delete provider: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * Seed database with providers from config file
     * This is a one-time migration utility
     */
    public function seedFromConfig(array $request): array
    {
        if ($error = $this->requireAdmin($request)) {
            return $error;
        }

        try {
            // Use transaction to ensure atomicity
            $this->db->beginTransaction();

            $seeded = [];
            $sortOrder = 0;

            // Seed all top-level providers
            foreach (self::TOP_LEVEL_PROVIDERS as $key) {
                if (isset($this->config[$key])) {
                    $apiFormat = $key === 'claude' ? 'anthropic' : ($key === 'gemini' ? 'gemini' : 'openai');
                    $this->seedProvider($key, $this->config[$key], $apiFormat, $sortOrder++);
                    $seeded[] = $key;
                }
            }

            // Seed custom providers from 'providers' array
            if (isset($this->config['providers']) && is_array($this->config['providers'])) {
                foreach ($this->config['providers'] as $key => $provider) {
                    // Skip if already seeded as top-level provider
                    if (in_array($key, $seeded)) {
                        continue;
                    }
                    $apiFormat = $provider['api_format'] ?? 'openai';
                    $this->seedProvider($key, $provider, $apiFormat, $sortOrder++);
                    $seeded[] = $key;
                }
            }

            // Set default provider
            $this->db->commit();

            return [
                'success' => true,
                'message' => 'Providers seeded from config',
                'seeded' => $seeded,
                'status_code' => 200
            ];
        } catch (Exception $e) {
            $this->db->rollBack();
            return [
                'success' => false,
                'error' => 'Failed to seed providers: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }

    /**
     * Seed a single provider (helper method)
     */
    private function seedProvider(string $key, array $config, string $apiFormat, int $sortOrder): void
    {
        $this->ensurePriceColumnsExist();

        $supportedModels = $config['supported_models'] ?? [];
        if (is_array($supportedModels)) {
            $supportedModels = json_encode($supportedModels);
        }

        $priceDefaults = [null, null];
        $priceInput = isset($config['price_input_per_1m']) ? (float)$config['price_input_per_1m'] : $priceDefaults[0];
        $priceOutput = isset($config['price_output_per_1m']) ? (float)$config['price_output_per_1m'] : $priceDefaults[1];

        $sql = "INSERT INTO system_llm_settings
                (provider_key, display_name, api_key, model, base_url, max_tokens, temperature,
                 price_input_per_1m, price_output_per_1m,
                 chat_endpoint, streaming, supports_tools, supported_models, api_format,
                 system_prompt, enabled, sort_order, created_at, updated_at)
                VALUES
                (:provider_key, :display_name, :api_key, :model, :base_url, :max_tokens, :temperature,
                 :price_input_per_1m, :price_output_per_1m,
                 :chat_endpoint, :streaming, :supports_tools, :supported_models, :api_format,
                 :system_prompt, :enabled, :sort_order, NOW(), NOW())
                ON DUPLICATE KEY UPDATE
                    display_name = VALUES(display_name),
                    api_key = VALUES(api_key),
                    model = VALUES(model),
                    base_url = VALUES(base_url),
                    max_tokens = VALUES(max_tokens),
                    temperature = VALUES(temperature),
                    price_input_per_1m = VALUES(price_input_per_1m),
                    price_output_per_1m = VALUES(price_output_per_1m),
                    chat_endpoint = VALUES(chat_endpoint),
                    streaming = VALUES(streaming),
                    supports_tools = VALUES(supports_tools),
                    supported_models = VALUES(supported_models),
                    api_format = VALUES(api_format),
                    system_prompt = VALUES(system_prompt),
                    sort_order = VALUES(sort_order),
                    updated_at = NOW()";

        $stmt = $this->db->prepare($sql);
        $stmt->execute([
            ':provider_key' => $key,
            ':display_name' => $config['display_name'] ?? ucfirst($key),
            ':api_key' => isset($config['api_key']) ? ApiKeyCrypto::sealSystem((string) $config['api_key'], ApiKeyCrypto::keys($this->config)) : null,
            ':model' => $config['model'] ?? '',
            ':base_url' => $config['base_url'] ?? null,
            ':max_tokens' => (int)($config['max_tokens'] ?? 4096),
            ':temperature' => (float)($config['temperature'] ?? 0.7),
            ':price_input_per_1m' => $priceInput,
            ':price_output_per_1m' => $priceOutput,
            ':chat_endpoint' => $config['chat_endpoint'] ?? null,
            ':streaming' => (int)($config['streaming'] ?? 1),
            ':supports_tools' => (int)($config['supports_tools'] ?? 1),
            ':supported_models' => $supportedModels,
            ':api_format' => $apiFormat,
            ':system_prompt' => $config['system_prompt'] ?? null,
            ':enabled' => 1,
            ':sort_order' => $sortOrder
        ]);
    }

    /**
     * Mask API key for display (show first 4 and last 4 chars)
     */
    private function maskApiKey(?string $apiKey): string
    {
        if (!$apiKey || strlen($apiKey) < 12) {
            return '***';
        }
        return substr($apiKey, 0, 4) . '***' . substr($apiKey, -4);
    }

    /**
     * Toggle provider enabled status
     */
    public function toggleProvider(array $request): array
    {
        if ($error = $this->requireAdmin($request)) {
            return $error;
        }

        $body = $request['body'] ?? [];
        $providerKey = $body['provider_key'] ?? null;
        $enabled = isset($body['enabled']) ? (bool)$body['enabled'] : null;

        if (!$providerKey) {
            return [
                'success' => false,
                'error' => 'Provider key is required',
                'status_code' => 400
            ];
        }

        try {
            if ($enabled === null) {
                // Toggle current value
                $sql = "UPDATE system_llm_settings SET enabled = NOT enabled, updated_at = NOW() WHERE provider_key = :key";
            } else {
                $sql = "UPDATE system_llm_settings SET enabled = :enabled, updated_at = NOW() WHERE provider_key = :key";
            }

            $stmt = $this->db->prepare($sql);
            $params = [':key' => $providerKey];
            if ($enabled !== null) {
                $params[':enabled'] = (int)$enabled;
            }
            $stmt->execute($params);

            if ($stmt->rowCount() === 0) {
                return [
                    'success' => false,
                    'error' => 'Provider not found',
                    'status_code' => 404
                ];
            }

            return [
                'success' => true,
                'message' => 'Provider toggled',
                'status_code' => 200
            ];
        } catch (Exception $e) {
            return [
                'success' => false,
                'error' => 'Failed to toggle provider: ' . $e->getMessage(),
                'status_code' => 500
            ];
        }
    }
}
