<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Services\ApiKeyCrypto;

class ApiKeyCryptoTest extends TestCase
{
    private const JWT = 'jwt-secret-0123456789';
    private const KEYS = 'keys-secret-abcdef';

    private function keys(?string $current = self::KEYS): array
    {
        return ['current' => $current, 'legacy' => self::JWT];
    }

    public function test_keys_from_config(): void
    {
        $this->assertSame(['current' => 'k', 'legacy' => 'j'],
            ApiKeyCrypto::keys(['auth' => ['jwt_secret' => 'j', 'api_keys_secret' => 'k']]));
        // hosted: no keys secret, so nothing changes
        $this->assertSame(['current' => null, 'legacy' => 'j'], ApiKeyCrypto::keys(['auth' => ['jwt_secret' => 'j']]));
        $this->assertSame(['current' => null, 'legacy' => 'j'],
            ApiKeyCrypto::keys(['auth' => ['jwt_secret' => 'j', 'api_keys_secret' => '']]));
    }

    public function test_seal_with_the_keys_secret_is_v2_and_reveals(): void
    {
        $sealed = ApiKeyCrypto::seal('sk-ant-123', $this->keys());
        $this->assertStringStartsWith('v2:', $sealed);
        $this->assertStringNotContainsString('sk-ant', $sealed);
        $this->assertSame('sk-ant-123', ApiKeyCrypto::reveal($sealed, $this->keys()));
        $this->assertNotSame($sealed, ApiKeyCrypto::seal('sk-ant-123', $this->keys()));   // a fresh nonce each time
    }

    public function test_v2_does_not_open_under_another_secret_or_when_altered(): void
    {
        $sealed = ApiKeyCrypto::seal('sk-ant-123', $this->keys());
        $this->assertSame('', ApiKeyCrypto::reveal($sealed, $this->keys('other-secret')));
        $this->assertSame('', ApiKeyCrypto::reveal($sealed, $this->keys(null)));
        $raw = base64_decode(substr($sealed, 3));
        $raw[15] = chr(ord($raw[15]) ^ 1);
        $this->assertSame('', ApiKeyCrypto::reveal('v2:' . base64_encode($raw), $this->keys()));
    }

    /** Hosted, or before the keys secret exists: the legacy format, exactly as before. */
    public function test_without_the_keys_secret_seal_is_the_legacy_format(): void
    {
        $sealed = ApiKeyCrypto::seal('sk-ant-123', $this->keys(null));
        $this->assertStringStartsNotWith('v2:', $sealed);
        $this->assertSame('sk-ant-123', ApiKeyCrypto::decrypt($sealed, self::JWT));
    }

    public function test_legacy_blobs_and_clear_keys_still_reveal(): void
    {
        $legacy = ApiKeyCrypto::encrypt('sk-old-456', self::JWT);
        $this->assertSame('sk-old-456', ApiKeyCrypto::reveal($legacy, $this->keys()));
        $this->assertSame('sk-clear-789', ApiKeyCrypto::reveal('  sk-clear-789 ', $this->keys()));
        $this->assertSame('', ApiKeyCrypto::reveal('', $this->keys()));
        // the old string-secret call still works (callers not yet given the keys)
        $this->assertSame('sk-old-456', ApiKeyCrypto::reveal($legacy, self::JWT));
    }

    /** A clear key is never fed to the legacy decryption, which could turn it into garbage. */
    public function test_a_clear_key_is_returned_as_is_not_decrypted(): void
    {
        foreach (['sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', 'AIzaSyD-abcdefghijklmnopqrstuvwxyz01234', 'xai-' . str_repeat('A', 80)] as $clear) {
            $this->assertSame($clear, ApiKeyCrypto::reveal($clear, $this->keys()), $clear);
        }
    }

    /** Sealing an already-sealed value must not wrap it twice (a form that echoes the stored value back). */
    public function test_seal_is_idempotent(): void
    {
        $sealed = ApiKeyCrypto::seal('sk-ant-123', $this->keys());
        $this->assertSame($sealed, ApiKeyCrypto::seal($sealed, $this->keys()));
        $this->assertSame('', ApiKeyCrypto::seal('  ', $this->keys()));
    }

    /** The format other backends (TypeScript, Python) implement: AES-256-GCM, key sha256(secret), nonce . ct . tag. */
    public function test_known_vector(): void
    {
        $key = hash('sha256', self::KEYS, true);
        $nonce = str_repeat("\x01", 12);
        $tag = '';
        $ct = openssl_encrypt('sk-vector', 'aes-256-gcm', $key, OPENSSL_RAW_DATA, $nonce, $tag, '', 16);
        $vector = 'v2:' . base64_encode($nonce . $ct . $tag);
        $this->assertSame('sk-vector', ApiKeyCrypto::reveal($vector, $this->keys()));
    }

    public function test_keys_fall_back_to_the_environment(): void
    {
        $saved = $_ENV['API_KEYS_SECRET'] ?? null;
        $_ENV['API_KEYS_SECRET'] = 'from-env';
        try {
            $this->assertSame('from-env', ApiKeyCrypto::keys([])['current']);
            $this->assertSame('cfg', ApiKeyCrypto::keys(['auth' => ['api_keys_secret' => 'cfg']])['current']);
        } finally {
            if ($saved === null) { unset($_ENV['API_KEYS_SECRET']); } else { $_ENV['API_KEYS_SECRET'] = $saved; }
        }
    }

    public function test_seal_system_keeps_the_clear_key_without_a_keys_secret(): void
    {
        $this->assertSame('sk-admin', ApiKeyCrypto::sealSystem(' sk-admin ', ['current' => null, 'legacy' => 'jwt']));
        $sealed = ApiKeyCrypto::sealSystem('sk-admin', $this->keys());
        $this->assertStringStartsWith('v2:', $sealed);
        $this->assertSame('sk-admin', ApiKeyCrypto::reveal($sealed, $this->keys()));
    }

    /** The admin re-saves without retyping the key: a legacy blob is opened first, never wrapped as if it were the key. */
    public function test_a_kept_legacy_blob_is_resealed_as_its_key(): void
    {
        $blob = ApiKeyCrypto::encrypt('sk-old', 'jwt-secret');
        $keys = ['current' => 'keys-secret', 'legacy' => 'jwt-secret'];
        $resaved = ApiKeyCrypto::sealSystem(ApiKeyCrypto::reveal($blob, $keys), $keys);
        $this->assertSame('sk-old', ApiKeyCrypto::reveal($resaved, $keys));
    }

    public function test_open_row(): void
    {
        $row = ['provider_key' => 'claude', 'api_key' => ApiKeyCrypto::seal('sk-row', $this->keys())];
        $this->assertSame(['provider_key' => 'claude', 'api_key' => 'sk-row'], ApiKeyCrypto::openRow($row, $this->keys()));
        $this->assertSame(['api_key' => null], ApiKeyCrypto::openRow(['api_key' => null], $this->keys()));
    }

    public function test_is_sealed(): void
    {
        $this->assertTrue(ApiKeyCrypto::isSealed(ApiKeyCrypto::seal('x', $this->keys())));
        $this->assertFalse(ApiKeyCrypto::isSealed('sk-ant-123'));
        $this->assertFalse(ApiKeyCrypto::isSealed(ApiKeyCrypto::encrypt('x', self::JWT)));
    }
}
