<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Services;

use PDO;
use Quantis\AIPortfolioAssistant\Exceptions\CopilotRefusedException;
use Quantis\AIPortfolioAssistant\Providers\CustomProvider;
use Throwable;

/**
 * The per-user choice "reach the models through GitHub Copilot".
 *
 * Stored as an enabled `user_api_keys` row with provider 'copilot' and an
 * empty api_key (no schema change: dev runs on the production database).
 * When chosen, the config gets a `copilot` provider pointing at the copilot
 * bridge (OpenAI-compatible, `/v1`) and `llm_access = 'copilot'`;
 * AIPortfolioAssistant then routes every chat provider to it
 * (LLMManager::routeAllTo). Strict: no fallback to any provider key.
 */
final class CopilotAccess
{
    public const PROVIDER = 'copilot';

    public const NOT_CONNECTED = "GitHub Copilot isn't connected. Connect it in Settings → AI models.";
    public const NO_EMBEDDINGS = 'Not available with GitHub Copilot: Copilot does not offer embeddings.';
    public const NO_VOICE = 'Not available with GitHub Copilot: Copilot does not offer live voice.';
    public const NOT_AVAILABLE = 'GitHub Copilot is available in the individual edition.';
    public const NO_DECISION_PROVIDERS = 'Not available with GitHub Copilot: dispatchers route with their own model through Copilot.';

    private const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8792';
    private const MODELS_TTL = 600;

    /** @var array<string, array{at: int, models: list<string>}> the bridge's model ids per bridge URL */
    private static array $models = [];

    /**
     * Whether this install offers GitHub Copilot. The bridge holds ONE sign-in
     * for the whole install, so only the individual edition (one person) has
     * it; a developer can opt in on another edition with
     * COPILOT_DEV_SHARED_SIGNIN=1 (config copilot_dev_shared_signin), knowing
     * every user then shares that one GitHub account.
     */
    public static function isAvailable(array $config): bool
    {
        if (Edition::isIndividual($config) || ($config['copilot_dev_shared_signin'] ?? false) === true) {
            return true;
        }
        return getenv('COPILOT_DEV_SHARED_SIGNIN') === '1';
    }

    /** Whether $userId's calls go through Copilot: chosen, on an install that offers it. */
    public static function isRouted(PDO $db, array $config, ?int $userId): bool
    {
        return self::isAvailable($config) && self::isChosen($db, $userId);
    }

    /** Whether $userId chose GitHub Copilot (an enabled 'copilot' row). */
    public static function isChosen(PDO $db, ?int $userId): bool
    {
        if ($userId === null) {
            return false;
        }
        try {
            $stmt = $db->prepare("SELECT 1 FROM user_api_keys WHERE user_id = ? AND provider = ? AND enabled = 1 LIMIT 1");
            $stmt->execute([$userId, self::PROVIDER]);
            return $stmt->fetchColumn() !== false;
        } catch (Throwable $e) {
            error_log('[CopilotAccess] isChosen failed: ' . $e->getMessage());
            return false;
        }
    }

    /**
     * Turn the choice on or off for $userId. On the individual edition (one
     * person per install) the robot account follows, so scheduled and robot
     * runs go through the same Copilot; never on any other edition.
     */
    public static function choose(PDO $db, int $userId, bool $on, array $config): void
    {
        $users = [$userId];
        if (Edition::isIndividual($config)) {
            $robot = RobotAccount::id($db);
            if ($robot !== null && $robot !== $userId) {
                $users[] = $robot;
            }
        }
        $delete = $db->prepare("DELETE FROM user_api_keys WHERE user_id = ? AND provider = ?");
        $insert = $db->prepare("INSERT INTO user_api_keys (user_id, provider, api_key, enabled) VALUES (?, ?, '', 1)");
        foreach ($users as $id) {
            $delete->execute([$id, self::PROVIDER]);
            if ($on) {
                $insert->execute([$id, self::PROVIDER]);
            }
        }
    }

    /** The app's copilot bridge, without the /v1 suffix. */
    public static function bridgeUrl(array $config): string
    {
        return rtrim((string) ($config['copilot_bridge_url'] ?? getenv('COPILOT_BRIDGE_URL') ?: self::DEFAULT_BRIDGE_URL), '/');
    }

    /** $config with the copilot provider and `llm_access = copilot` when $userId chose Copilot and the install offers it; unchanged otherwise. */
    public static function apply(PDO $db, array $config, ?int $userId): array
    {
        if (!self::isRouted($db, $config, $userId)) {
            return $config;
        }
        $config['llm_access'] = self::PROVIDER;
        $config['providers'][self::PROVIDER] = [
            'name' => 'GitHub Copilot',
            'base_url' => self::bridgeUrl($config) . '/v1',
            'api_key' => 'copilot',
            'api_format' => 'openai',
            'supports_tools' => true,
            'streaming' => true,
        ];
        return $config;
    }

    public static function isActive(array $config): bool
    {
        return ($config['llm_access'] ?? null) === self::PROVIDER
            && !empty($config['providers'][self::PROVIDER]['base_url']);
    }

    /** A request's user id as the choice is stored (an int), or null for guests and 'demo-user'. */
    public static function userId(mixed $raw): ?int
    {
        return is_numeric($raw) && (int) $raw > 0 ? (int) $raw : null;
    }

    /** Throws $message (NO_EMBEDDINGS / NO_VOICE) when $userId's calls go through Copilot, which cannot serve that call. */
    public static function refuseIfChosen(PDO $db, array $config, ?int $userId, string $message): void
    {
        if (self::isRouted($db, $config, $userId)) {
            throw new CopilotRefusedException($message);
        }
    }

    /**
     * The HTTP request for one OpenAI-compatible chat call to the bridge, for
     * callers that send their own requests (ParallelAgentExecutor's curl_multi
     * round): $model verbatim, no key. Shaped like ProviderRequestFactory::buildRequest.
     */
    public static function httpRequest(array $config, string $model, array $messages, array $tools, int $maxTokens, float $temperature): array
    {
        $request = CustomProvider::buildHttpRequest($model, $messages, $tools, [
            'base_url' => (string) $config['providers'][self::PROVIDER]['base_url'],
            'chat_endpoint' => '/chat/completions',
            'supports_tools' => true,
        ], $maxTokens, $temperature);
        $request['provider'] = self::PROVIDER;
        return $request;
    }

    /**
     * The model a call names $provider with, the way LLMManager::routeAllTo
     * picks it: the node's own, else the named provider's configured model.
     * Null when neither is known: refused, never guessed.
     */
    public static function modelFor(array $config, string $provider, ?string $nodeModel): ?string
    {
        if ($nodeModel !== null && $nodeModel !== '') {
            return $nodeModel;
        }
        $model = $config[$provider]['model'] ?? $config['providers'][$provider]['model'] ?? null;
        return is_string($model) && $model !== '' ? $model : null;
    }

    /**
     * The Copilot plan's model ids, in the bridge's order (GET /v1/models),
     * cached per process for 10 minutes per bridge URL. Null when the bridge
     * is down or not signed in; a failure is never cached.
     *
     * @return list<string>|null
     */
    public static function models(array $config): ?array
    {
        $base = self::bridgeUrl($config);
        $hit = self::$models[$base] ?? null;
        if ($hit !== null && time() - $hit['at'] < self::MODELS_TTL) {
            return $hit['models'];
        }
        $ch = curl_init($base . '/v1/models');
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CONNECTTIMEOUT => 3,
            CURLOPT_TIMEOUT => 10,
            CURLOPT_HTTPHEADER => ['Accept: application/json'],
        ]);
        $body = curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
        curl_close($ch);
        $data = is_string($body) && $status === 200 ? (json_decode($body, true)['data'] ?? null) : null;
        if (!is_array($data)) {
            return null;
        }
        $ids = [];
        foreach ($data as $m) {
            if (is_array($m) && is_string($m['id'] ?? null) && $m['id'] !== '') {
                $ids[] = $m['id'];
            }
        }
        self::$models[$base] = ['at' => time(), 'models' => $ids];
        return $ids;
    }

    /** Drop the cached model lists (tests). */
    public static function forgetModels(): void
    {
        self::$models = [];
    }

    /** The Copilot model $userId picked in Settings (user_model_selections), or null. */
    public static function selectedModel(PDO $db, ?int $userId): ?string
    {
        if ($userId === null) {
            return null;
        }
        try {
            $stmt = $db->prepare("SELECT model FROM user_model_selections WHERE user_id = ? AND provider = ? LIMIT 1");
            $stmt->execute([$userId, self::PROVIDER]);
            $model = $stmt->fetchColumn();
            return is_string($model) && $model !== '' ? $model : null;
        } catch (Throwable $e) {
            return null;
        }
    }

    /**
     * $config with the model a request names for provider 'copilot' (the
     * user's pick in the model picker), for this call. Any other provider,
     * an empty model, or Copilot not active: unchanged.
     */
    public static function withRequestModel(array $config, ?string $provider, ?string $model): array
    {
        $model = trim((string) $model);
        if ($provider !== self::PROVIDER || $model === '' || !self::isActive($config)) {
            return $config;
        }
        $config['providers'][self::PROVIDER]['model'] = $model;
        return $config;
    }
}
