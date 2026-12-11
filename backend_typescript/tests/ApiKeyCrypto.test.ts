import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { ApiKeyCrypto, ApiKeyKeys } from '../src/Services/ApiKeyCrypto';

/**
 * Twin of backend/tests/Unit/ApiKeyCryptoTest.php: the v2 format must be byte-compatible with PHP's
 * (the three backends share one database).
 */
const KEYS: ApiKeyKeys = { current: 'keys-secret-abcdef', legacy: 'jwt-secret-xyz' };

test('opens the vector PHP produced (nonce = twelve 0x01 bytes)', () => {
  assert.equal(ApiKeyCrypto.reveal('v2:AQEBAQEBAQEBAQEBmabMU2L4i7pFPQMOMpiQVOuUlFYf9LP7cA==', KEYS), 'sk-vector');
});

test('seals the vector byte for byte with the same nonce', () => {
  const nonce = Buffer.alloc(12, 1);
  const cipher = crypto.createCipheriv('aes-256-gcm', crypto.createHash('sha256').update('keys-secret-abcdef').digest(), nonce);
  const ct = Buffer.concat([cipher.update('sk-vector', 'utf8'), cipher.final()]);
  const out = 'v2:' + Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
  assert.equal(out, 'v2:AQEBAQEBAQEBAQEBmabMU2L4i7pFPQMOMpiQVOuUlFYf9LP7cA==');
});

test('seal / reveal round trip, fresh nonce each time', () => {
  const a = ApiKeyCrypto.seal('  sk-ant-secret-123  ', KEYS);
  const b = ApiKeyCrypto.seal('sk-ant-secret-123', KEYS);
  assert.ok(a.startsWith('v2:'));
  assert.ok(ApiKeyCrypto.isSealed(a));
  assert.notEqual(a, b);
  assert.equal(ApiKeyCrypto.reveal(a, KEYS), 'sk-ant-secret-123');
  assert.equal(ApiKeyCrypto.reveal(b, KEYS), 'sk-ant-secret-123');
  // nonce12 + ciphertext + tag16
  assert.equal(Buffer.from(a.slice(3), 'base64').length, 12 + 'sk-ant-secret-123'.length + 16);
});

test('empty stays empty', () => {
  assert.equal(ApiKeyCrypto.seal('', KEYS), '');
  assert.equal(ApiKeyCrypto.seal('   ', KEYS), '');
  assert.equal(ApiKeyCrypto.reveal('', KEYS), '');
  assert.equal(ApiKeyCrypto.reveal('  ', KEYS), '');
});

test('seal is idempotent on a v2 value', () => {
  const sealed = ApiKeyCrypto.seal('sk-once', KEYS);
  assert.equal(ApiKeyCrypto.seal(sealed, KEYS), sealed);
  assert.equal(ApiKeyCrypto.seal(sealed, { current: null, legacy: 'x' }), sealed);
});

test('a v2 value under another secret reveals as empty', () => {
  const sealed = ApiKeyCrypto.seal('sk-other', KEYS);
  assert.equal(ApiKeyCrypto.reveal(sealed, { current: 'another-secret', legacy: KEYS.legacy }), '');
});

test('a v2 value with no current secret reveals as empty', () => {
  const sealed = ApiKeyCrypto.seal('sk-other', KEYS);
  assert.equal(ApiKeyCrypto.reveal(sealed, { current: null, legacy: KEYS.legacy }), '');
  assert.equal(ApiKeyCrypto.reveal(sealed, KEYS.legacy), '');
});

test('a tampered or malformed v2 value reveals as empty', () => {
  const sealed = ApiKeyCrypto.seal('sk-tamper', KEYS);
  const raw = Buffer.from(sealed.slice(3), 'base64');
  for (const i of [0, 12, raw.length - 1]) {
    const t = Buffer.from(raw);
    t[i] ^= 0x01;
    assert.equal(ApiKeyCrypto.reveal('v2:' + t.toString('base64'), KEYS), '', `byte ${i}`);
  }
  assert.equal(ApiKeyCrypto.reveal('v2:', KEYS), '');
  assert.equal(ApiKeyCrypto.reveal('v2:AAAA', KEYS), '');
  assert.equal(ApiKeyCrypto.reveal('v2:not base64 at all!!', KEYS), '');
});

test('a legacy blob still reveals with the legacy secret', () => {
  const blob = ApiKeyCrypto.encrypt('sk-legacy-key', KEYS.legacy);
  assert.ok(ApiKeyCrypto.looksEncrypted(blob));
  assert.equal(ApiKeyCrypto.reveal(blob, KEYS), 'sk-legacy-key');
  assert.equal(ApiKeyCrypto.reveal(blob, { current: null, legacy: KEYS.legacy }), 'sk-legacy-key');
  assert.equal(ApiKeyCrypto.reveal(blob, KEYS.legacy), 'sk-legacy-key');
});

test('a legacy blob under another legacy secret reveals as empty', () => {
  const blob = ApiKeyCrypto.encrypt('sk-legacy-key', 'some-old-jwt-secret');
  assert.equal(ApiKeyCrypto.reveal(blob, KEYS), '');
});

test('a key stored in the clear is returned as it is', () => {
  for (const clear of ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', 'AIzaSyD-abcdefghijklmnopqrstuvwxyz01234', 'sk-short', 'xai-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh']) {
    assert.equal(ApiKeyCrypto.looksEncrypted(clear), false, clear);
    assert.equal(ApiKeyCrypto.reveal(clear, KEYS), clear);
    assert.equal(ApiKeyCrypto.reveal('  ' + clear + '  ', KEYS), clear);
  }
});

test('with no current secret, seal writes the legacy format', () => {
  const legacyOnly: ApiKeyKeys = { current: null, legacy: KEYS.legacy };
  for (const keys of [legacyOnly, { current: '', legacy: KEYS.legacy }, KEYS.legacy] as const) {
    const out = ApiKeyCrypto.seal('sk-legacy-write', keys as any);
    assert.equal(ApiKeyCrypto.isSealed(out), false);
    assert.ok(ApiKeyCrypto.looksEncrypted(out));
    assert.equal(ApiKeyCrypto.decrypt(out, KEYS.legacy), 'sk-legacy-write');
    assert.equal(ApiKeyCrypto.reveal(out, legacyOnly), 'sk-legacy-write');
  }
});

test('sealSystem: v2 with a keys secret, the key in the clear without', () => {
  const out = ApiKeyCrypto.sealSystem('  sk-admin  ', KEYS);
  assert.ok(ApiKeyCrypto.isSealed(out));
  assert.equal(ApiKeyCrypto.reveal(out, KEYS), 'sk-admin');
  assert.equal(ApiKeyCrypto.sealSystem(out, KEYS), out);
  for (const keys of [{ current: null, legacy: KEYS.legacy }, { current: '', legacy: KEYS.legacy }, KEYS.legacy]) {
    assert.equal(ApiKeyCrypto.sealSystem('  sk-admin  ', keys as any), 'sk-admin');
    assert.equal(ApiKeyCrypto.sealSystem('', keys as any), '');
  }
});

test('keys() reads API_KEYS_SECRET and JWT_SECRET from the config', () => {
  assert.deepEqual(ApiKeyCrypto.keys({ auth: { jwtSecret: 'j', apiKeysSecret: 'k' } }), { current: 'k', legacy: 'j' });
  assert.deepEqual(ApiKeyCrypto.keys({ auth: { jwtSecret: 'j', apiKeysSecret: '' } }), { current: null, legacy: 'j' });
  assert.deepEqual(ApiKeyCrypto.keys({ auth: { jwtSecret: 'j' } }), { current: null, legacy: 'j' });
  assert.deepEqual(ApiKeyCrypto.keys({ auth: {} }), { current: null, legacy: ApiKeyCrypto.FALLBACK_SECRET });
});
