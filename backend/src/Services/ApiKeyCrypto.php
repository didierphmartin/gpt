<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Services;

/**
 * The one encryption for stored provider keys: system_llm_settings, user_api_keys and user_provider_settings.
 *
 * Two formats, told apart by their prefix:
 * - v2 (current): "v2:" . base64(nonce12 . AES-256-GCM(plaintext) . tag16), key = sha256(API_KEYS_SECRET). Its own
 *   secret, so JWT_SECRET can be rotated without losing the keys, and a leaked session secret opens none of them;
 *   GCM refuses a value encrypted under another secret or altered, instead of returning garbage.
 * - legacy: base64(iv16 . AES-256-CBC(plaintext)), key = sha256(JWT_SECRET). Read always; written only when no
 *   API_KEYS_SECRET is configured (the hosted install), which keeps that install exactly as it was.
 * A stored value in neither format is a key kept in the clear (AdminController did; system_llm_settings did).
 * docker/rekey-api-keys.php moves every stored key to v2 once API_KEYS_SECRET exists.
 *
 * $keys is ApiKeyCrypto::keys($config). A plain string is read as the legacy secret alone, for callers that
 * predate v2. The TypeScript and Python backends implement the same formats (ApiKeyCrypto.ts, api_key_crypto.py).
 */
final class ApiKeyCrypto
{
    /** What the controllers have always used when auth.jwt_secret is unset. */
    public const FALLBACK_SECRET = 'default-encryption-key-change-this';

    public const PREFIX = 'v2:';

    /**
     * The keys for $config. API_KEYS_SECRET from the environment when $config does not say (callers that hold no
     * config, such as DecisionProviders); the legacy secret exactly as secret() has always given it.
     *
     * @return array{current: ?string, legacy: string}
     */
    public static function keys(array $config = []): array
    {
        $current = (string) ($config['auth']['api_keys_secret'] ?? ($_ENV['API_KEYS_SECRET'] ?? ''));
        return ['current' => $current !== '' ? $current : null, 'legacy' => self::secret($config)];
    }

    /**
     * The stored form of an admin (system_llm_settings) key: v2 when there is a keys secret; without one the key
     * itself, as those keys were always kept. Sealing them under JWT_SECRET instead would lose them the day the
     * hosted install rotates it.
     */
    public static function sealSystem(string $plain, array|string $keys): string
    {
        $k = self::normalize($keys);
        return $k['current'] !== null ? self::seal($plain, $k) : trim($plain);
    }

    /** $row with its api_key revealed (a stored row from any of the key tables), for code that uses the key. */
    public static function openRow(array $row, array|string $keys): array
    {
        if (isset($row['api_key']) && is_string($row['api_key'])) {
            $row['api_key'] = self::reveal($row['api_key'], $keys);
        }
        return $row;
    }

    /** The legacy secret (JWT_SECRET). */
    public static function secret(array $config): string
    {
        return $config['auth']['jwt_secret'] ?? self::FALLBACK_SECRET;
    }

    /**
     * $plain as it is to be stored: v2 under the keys secret, else the legacy format. '' stays ''; a value that is
     * already v2 is kept, so a form posting back what it was given does not wrap it twice.
     */
    public static function seal(string $plain, array|string $keys): string
    {
        $plain = trim($plain);
        if ($plain === '' || self::isSealed($plain)) {
            return $plain;
        }
        $keys = self::normalize($keys);
        if ($keys['current'] === null) {
            return self::encrypt($plain, $keys['legacy']);
        }
        $nonce = random_bytes(12);
        $tag = '';
        $ct = openssl_encrypt($plain, 'aes-256-gcm', hash('sha256', $keys['current'], true), OPENSSL_RAW_DATA, $nonce, $tag, '', 16);
        return self::PREFIX . base64_encode($nonce . $ct . $tag);
    }

    /** Whether $value is in the v2 format (not whether it opens). */
    public static function isSealed(string $value): bool
    {
        return str_starts_with($value, self::PREFIX);
    }

    /** Legacy format. */
    public static function encrypt(string $apiKey, string $secret): string
    {
        $key = hash('sha256', $secret, true);
        $iv = openssl_random_pseudo_bytes(16);
        $encrypted = openssl_encrypt($apiKey, 'AES-256-CBC', $key, OPENSSL_RAW_DATA, $iv);
        return base64_encode($iv . $encrypted);
    }

    /** Legacy format: the plaintext, or null when the blob is malformed or was encrypted under another secret. */
    public static function decrypt(string $blob, string $secret): ?string
    {
        try {
            $data = base64_decode($blob);
            if ($data === false || strlen($data) < 17) {
                return null;
            }

            $key = hash('sha256', $secret, true);
            $iv = substr($data, 0, 16);
            $encrypted = substr($data, 16);

            $decrypted = openssl_decrypt($encrypted, 'AES-256-CBC', $key, OPENSSL_RAW_DATA, $iv);
            return $decrypted !== false ? $decrypted : null;
        } catch (\Exception $e) {
            return null;
        }
    }

    /**
     * The usable key in a stored api_key value, or '' when there is none: v2 opened with the keys secret, a
     * legacy blob opened with the legacy secret, a clear key as it is. A value in either encrypted format that
     * will not open (another secret, altered) is unusable: ''.
     */
    public static function reveal(string $stored, array|string $keys): string
    {
        $stored = trim($stored);
        if ($stored === '') {
            return '';
        }
        $keys = self::normalize($keys);
        if (self::isSealed($stored)) {
            return $keys['current'] === null ? '' : trim(self::open(substr($stored, strlen(self::PREFIX)), $keys['current']) ?? '');
        }
        if (!self::looksEncrypted($stored)) {
            return $stored;   // kept in the clear; never fed to the legacy decryption, which could garble it
        }
        $plain = self::decrypt($stored, $keys['legacy']);
        return $plain !== null ? trim($plain) : '';
    }

    /**
     * Whether $value has the exact shape encrypt() produces: canonical base64
     * of a 16-byte IV followed by whole AES blocks. Used to tell an encrypted
     * key we cannot open (wrong secret) from a key that was stored in the clear.
     */
    public static function looksEncrypted(string $value): bool
    {
        $data = base64_decode($value, true);
        if ($data === false || base64_encode($data) !== $value) {
            return false;
        }
        $len = strlen($data);
        return $len >= 32 && ($len - 16) % 16 === 0;
    }

    private static function open(string $b64, string $secret): ?string
    {
        $data = base64_decode($b64, true);
        if ($data === false || strlen($data) < 12 + 16) {
            return null;
        }
        $plain = openssl_decrypt(substr($data, 12, -16), 'aes-256-gcm', hash('sha256', $secret, true),
            OPENSSL_RAW_DATA, substr($data, 0, 12), substr($data, -16));
        return $plain === false ? null : $plain;
    }

    /** @return array{current: ?string, legacy: string} */
    private static function normalize(array|string $keys): array
    {
        if (is_string($keys)) {
            return ['current' => null, 'legacy' => $keys];
        }
        $current = $keys['current'] ?? null;
        return ['current' => ($current === null || $current === '') ? null : (string) $current,
                'legacy' => (string) ($keys['legacy'] ?? self::FALLBACK_SECRET)];
    }
}
