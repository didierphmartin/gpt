<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Services\ApiKeyCrypto;
use Quantis\AIPortfolioAssistant\Services\ApiKeyRekey;

class ApiKeyRekeyTest extends TestCase
{
    private const KEYS = ['current' => 'keys-secret', 'legacy' => 'jwt-secret'];

    private function db(): PDO
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        // the real primary keys (chatbot.sql): user_api_keys has no id
        $db->exec("CREATE TABLE system_llm_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, api_key TEXT)");
        $db->exec("CREATE TABLE user_api_keys (user_id INTEGER, provider TEXT, api_key TEXT, PRIMARY KEY (user_id, provider))");
        $db->exec("CREATE TABLE user_provider_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, api_key TEXT)");
        return $db;
    }

    private function stored(PDO $db, string $table): array
    {
        $order = implode(', ', ApiKeyRekey::TABLES[$table]);
        return $db->query("SELECT api_key FROM $table ORDER BY $order")->fetchAll(PDO::FETCH_COLUMN);
    }

    public function test_every_kind_of_stored_key_ends_up_sealed_and_still_reveals(): void
    {
        $db = $this->db();
        $legacy = ApiKeyCrypto::encrypt('sk-user-legacy', 'jwt-secret');
        $db->exec("INSERT INTO system_llm_settings (api_key) VALUES ('sk-ant-admin-clear'), (''), (NULL)");
        $db->prepare("INSERT INTO user_api_keys (user_id, provider, api_key) VALUES (1, 'a', ?), (1, 'b', ?)")->execute([$legacy, 'sk-user-clear']);
        $db->exec("INSERT INTO user_provider_settings (api_key) VALUES ('hume-clear')");

        $counts = ApiKeyRekey::run($db, self::KEYS);

        $this->assertSame(['system_llm_settings' => 1, 'user_api_keys' => 2, 'user_provider_settings' => 1], $counts['sealed']);
        $sys = $this->stored($db, 'system_llm_settings');
        $this->assertStringStartsWith('v2:', $sys[0]);
        $this->assertSame(['', null], [$sys[1], $sys[2]]);   // nothing to seal stays as it was
        $this->assertSame('sk-ant-admin-clear', ApiKeyCrypto::reveal($sys[0], self::KEYS));
        $this->assertSame(['sk-user-legacy', 'sk-user-clear'],
            array_map(fn($v) => ApiKeyCrypto::reveal($v, self::KEYS), $this->stored($db, 'user_api_keys')));
        $this->assertSame('hume-clear', ApiKeyCrypto::reveal($this->stored($db, 'user_provider_settings')[0], self::KEYS));
    }

    public function test_idempotent(): void
    {
        $db = $this->db();
        $db->exec("INSERT INTO system_llm_settings (api_key) VALUES ('sk-ant-admin-clear')");
        ApiKeyRekey::run($db, self::KEYS);
        $after = $this->stored($db, 'system_llm_settings');
        $counts = ApiKeyRekey::run($db, self::KEYS);
        $this->assertSame(0, array_sum($counts['sealed']));
        $this->assertSame($after, $this->stored($db, 'system_llm_settings'));
    }

    /** A legacy blob that will not open (JWT_SECRET changed since) is left as it is and counted, never destroyed. */
    public function test_an_unopenable_legacy_blob_is_left_alone(): void
    {
        $db = $this->db();
        $blob = ApiKeyCrypto::encrypt('sk-lost', 'some-older-jwt-secret');
        $db->prepare("INSERT INTO user_api_keys (user_id, provider, api_key) VALUES (1, 'a', ?)")->execute([$blob]);
        $counts = ApiKeyRekey::run($db, self::KEYS);
        $this->assertSame(1, $counts['unreadable']['user_api_keys']);
        $this->assertSame([$blob], $this->stored($db, 'user_api_keys'));
    }

    public function test_without_a_keys_secret_nothing_changes(): void
    {
        $db = $this->db();
        $db->exec("INSERT INTO system_llm_settings (api_key) VALUES ('sk-ant-admin-clear')");
        $counts = ApiKeyRekey::run($db, ['current' => null, 'legacy' => 'jwt-secret']);
        $this->assertSame(0, array_sum($counts['sealed']));
        $this->assertSame(['sk-ant-admin-clear'], $this->stored($db, 'system_llm_settings'));
    }

    /** A real failure (not a missing table) is not swallowed: the startup script logs it. */
    public function test_a_query_failure_on_an_existing_table_is_raised(): void
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE system_llm_settings (provider_key TEXT, api_key TEXT)");   // no id
        $db->exec("INSERT INTO system_llm_settings VALUES ('x', 'sk-x')");
        $this->expectException(\PDOException::class);
        ApiKeyRekey::run($db, self::KEYS);
    }

    public function test_a_missing_table_is_skipped(): void
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE system_llm_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, api_key TEXT)");
        $db->exec("INSERT INTO system_llm_settings (api_key) VALUES ('sk-x')");
        $counts = ApiKeyRekey::run($db, self::KEYS);
        $this->assertSame(1, $counts['sealed']['system_llm_settings']);
        $this->assertArrayNotHasKey('user_api_keys', $counts['sealed']);
    }
}
