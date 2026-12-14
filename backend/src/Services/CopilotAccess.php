<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Services;

use PDO;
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

    private const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8792';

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

    /** $config with the copilot provider and `llm_access = copilot` when $userId chose Copilot; unchanged otherwise. */
    public static function apply(PDO $db, array $config, ?int $userId): array
    {
        if (!self::isChosen($db, $userId)) {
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
}
