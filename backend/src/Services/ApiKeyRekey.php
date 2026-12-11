<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Services;

use PDO;
use Throwable;

/**
 * Moves every stored provider key to the current format (ApiKeyCrypto v2): admin keys kept in the clear, user
 * keys in the clear or in the legacy format. Run at each container start (docker/rekey-api-keys.php); a key
 * already in v2 is left alone, so a run with nothing to do changes nothing.
 *
 * A legacy blob that will not open (JWT_SECRET changed since it was written) is left as it is and counted:
 * it is unusable either way, and keeping it costs nothing.
 */
final class ApiKeyRekey
{
    /** table => its primary key columns (backend/schema/chatbot.sql) */
    public const TABLES = [
        'system_llm_settings' => ['id'],
        'user_api_keys' => ['user_id', 'provider'],
        'user_provider_settings' => ['id'],
    ];

    /**
     * @param array{current: ?string, legacy: string} $keys
     * @return array{sealed: array<string, int>, unreadable: array<string, int>}
     */
    public static function run(PDO $db, array $keys): array
    {
        $out = ['sealed' => [], 'unreadable' => []];
        if (($keys['current'] ?? null) === null) {
            return $out;   // no keys secret (the hosted install): the stored keys stay as they are
        }
        foreach (self::TABLES as $table => $pk) {
            if (!self::tableExists($db, $table)) {
                continue;   // an older install without it
            }
            $rows = $db->query('SELECT ' . implode(', ', $pk) . ", api_key FROM $table WHERE api_key IS NOT NULL AND api_key <> ''")
                ->fetchAll(PDO::FETCH_ASSOC);
            $out['sealed'][$table] = 0;
            $out['unreadable'][$table] = 0;
            $where = implode(' AND ', array_map(fn($c) => "$c = :pk_$c", $pk));
            $update = $db->prepare("UPDATE $table SET api_key = :k WHERE $where");
            $db->beginTransaction();
            try {
                foreach ($rows as $row) {
                    $stored = (string) $row['api_key'];
                    if (ApiKeyCrypto::isSealed(trim($stored))) {
                        continue;
                    }
                    $plain = ApiKeyCrypto::reveal($stored, $keys);
                    if ($plain === '') {
                        $out['unreadable'][$table]++;
                        continue;
                    }
                    $params = [':k' => ApiKeyCrypto::seal($plain, $keys)];
                    foreach ($pk as $c) {
                        $params[":pk_$c"] = $row[$c];
                    }
                    $update->execute($params);
                    $out['sealed'][$table]++;
                }
                $db->commit();
            } catch (Throwable $e) {
                $db->rollBack();
                throw $e;
            }
        }
        return $out;
    }

    private static function tableExists(PDO $db, string $table): bool
    {
        try {
            $db->query("SELECT 1 FROM $table LIMIT 1");
            return true;
        } catch (Throwable) {
            return false;
        }
    }
}
