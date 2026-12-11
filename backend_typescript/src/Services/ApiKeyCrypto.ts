import crypto from 'crypto';

/** The secrets a stored key is sealed / revealed with: ApiKeyCrypto.keys(config). */
export interface ApiKeyKeys {
  /** API_KEYS_SECRET; null when none is configured (then keys are written in the legacy format). */
  current: string | null;
  /** The legacy secret (JWT_SECRET). */
  legacy: string;
}

/** The slice of the env config keys() reads. */
export interface ApiKeyCryptoConfig {
  auth: { jwtSecret?: string; apiKeysSecret?: string | null };
}

/**
 * Mirrors backend/src/Services/ApiKeyCrypto.php — the one encryption for stored provider keys:
 * system_llm_settings, user_api_keys and user_provider_settings.
 *
 * Two formats, told apart by their prefix:
 * - v2 (current): "v2:" + base64(nonce12 . AES-256-GCM(plaintext) . tag16), key = sha256(API_KEYS_SECRET).
 * - legacy: base64(iv16 . AES-256-CBC(plaintext)), key = sha256(JWT_SECRET). Read always; written only
 *   when no API_KEYS_SECRET is configured.
 * A stored value in neither format is a key kept in the clear.
 *
 * `keys` is ApiKeyCrypto.keys(config). A plain string is read as the legacy secret alone, as in PHP.
 */
export class ApiKeyCrypto {
  /** What PHP uses when auth.jwt_secret is unset. */
  static readonly FALLBACK_SECRET = 'default-encryption-key-change-this';

  static readonly PREFIX = 'v2:';

  static keys(cfg: ApiKeyCryptoConfig): ApiKeyKeys {
    const current = String(cfg.auth.apiKeysSecret ?? '');
    return { current: current !== '' ? current : null, legacy: cfg.auth.jwtSecret ?? ApiKeyCrypto.FALLBACK_SECRET };
  }

  /**
   * plain as it is to be stored: v2 under the keys secret, else the legacy format. '' stays ''; a value
   * that is already v2 is kept, so a form posting back what it was given does not wrap it twice.
   */
  static seal(plain: string, keys: ApiKeyKeys | string): string {
    plain = plain.trim();
    if (plain === '' || ApiKeyCrypto.isSealed(plain)) return plain;
    const k = ApiKeyCrypto.normalize(keys);
    if (k.current === null) return ApiKeyCrypto.encrypt(plain, k.legacy);
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', sha256(k.current), nonce, { authTagLength: 16 });
    const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ApiKeyCrypto.PREFIX + Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
  }

  /**
   * seal() for system_llm_settings only: with no API_KEYS_SECRET the key stays in the clear, as that
   * table always stored it — sealing admin keys under JWT_SECRET would lose them when it is rotated.
   */
  static sealSystem(plain: string, keys: ApiKeyKeys | string): string {
    return ApiKeyCrypto.normalize(keys).current === null ? plain.trim() : ApiKeyCrypto.seal(plain, keys);
  }

  /** Whether value is in the v2 format (not whether it opens). */
  static isSealed(value: string): boolean {
    return value.startsWith(ApiKeyCrypto.PREFIX);
  }

  /** Legacy format. */
  static encrypt(apiKey: string, secret: string): string {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv('aes-256-cbc', sha256(secret), iv);
    const enc = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, enc]).toString('base64');
  }

  /** Legacy format: the plaintext, or null when the blob is malformed or was encrypted under another secret. */
  static decrypt(blob: string, secret: string): string | null {
    try {
      const data = Buffer.from(blob, 'base64');
      if (data.length < 17) return null;
      const decipher = crypto.createDecipheriv('aes-256-cbc', sha256(secret), data.subarray(0, 16));
      return Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  /**
   * The usable key in a stored api_key value, or '' when there is none: v2 opened with the keys secret,
   * a legacy blob opened with the legacy secret, a clear key as it is. A value in either encrypted format
   * that will not open (another secret, altered) is unusable: ''.
   */
  static reveal(stored: string, keys: ApiKeyKeys | string): string {
    stored = stored.trim();
    if (stored === '') return '';
    const k = ApiKeyCrypto.normalize(keys);
    if (ApiKeyCrypto.isSealed(stored)) {
      return k.current === null ? '' : (ApiKeyCrypto.open(stored.slice(ApiKeyCrypto.PREFIX.length), k.current) ?? '').trim();
    }
    // Kept in the clear: never fed to the legacy decryption, which could garble it.
    if (!ApiKeyCrypto.looksEncrypted(stored)) return stored;
    const plain = ApiKeyCrypto.decrypt(stored, k.legacy);
    return plain !== null ? plain.trim() : '';
  }

  /**
   * Whether value has the exact shape encrypt() produces: canonical base64 of a 16-byte IV
   * followed by whole AES blocks. Tells an encrypted key we cannot open (wrong secret) from a key
   * that was stored in the clear.
   */
  static looksEncrypted(value: string): boolean {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
    const data = Buffer.from(value, 'base64');
    if (data.toString('base64') !== value) return false;
    return data.length >= 32 && (data.length - 16) % 16 === 0;
  }

  private static open(b64: string, secret: string): string | null {
    // PHP base64_decode($b64, true): only the base64 alphabet (with optional padding).
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return null;
    const data = Buffer.from(b64, 'base64');
    if (data.length < 12 + 16) return null;
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', sha256(secret), data.subarray(0, 12), { authTagLength: 16 });
      decipher.setAuthTag(data.subarray(data.length - 16));
      return Buffer.concat([decipher.update(data.subarray(12, data.length - 16)), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  private static normalize(keys: ApiKeyKeys | string): ApiKeyKeys {
    if (typeof keys === 'string') return { current: null, legacy: keys };
    const current = keys.current;
    return {
      current: current === null || current === undefined || current === '' ? null : String(current),
      legacy: String(keys.legacy ?? ApiKeyCrypto.FALLBACK_SECRET),
    };
  }
}

function sha256(s: string): Buffer {
  return crypto.createHash('sha256').update(s).digest();
}
