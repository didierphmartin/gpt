import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDb, queries } from './support/fakeDb';
import { config } from '../src/config/env';
import { ApiKeyCrypto } from '../src/Services/ApiKeyCrypto';
import { SystemSettingsController } from '../src/Controllers/SystemSettingsController';

/**
 * system_llm_settings keys on the admin save path (SystemSettingsController::saveLLMProvider): written
 * with sealSystem (v2 with API_KEYS_SECRET, in the clear without), and a kept key (blank or masked in the
 * form) is revealed and re-sealed — never the stored blob itself.
 */
const LEGACY = config.auth.jwtSecret;
const originalKeysSecret = config.auth.apiKeysSecret;
afterEach(() => {
  config.auth.apiKeysSecret = originalKeysSecret;
});

/** Saves an existing 'openai' row whose api_key is `stored`; returns the api_key value written. */
async function save(stored: string | null, posted: string | undefined, keysSecret: string): Promise<unknown> {
  config.auth.apiKeysSecret = keysSecret;
  installFakeDb((q) => {
    if (/FROM users/i.test(q)) return [{ role: 'admin' }];
    if (/SELECT api_format FROM system_llm_settings/i.test(q)) return [{ api_format: 'openai' }];
    if (/SELECT provider_key FROM system_llm_settings/i.test(q)) return [];
    if (/SELECT id, api_key FROM system_llm_settings/i.test(q)) return [{ id: 1, api_key: stored }];
    return { numAffectedRows: 1 };
  });
  const body: Record<string, any> = { provider_key: 'openai', display_name: 'OpenAI', model: 'gpt-x', api_format: 'openai' };
  if (posted !== undefined) body.api_key = posted;
  const r = await new SystemSettingsController().saveLLMProvider({ user_id: 1, body } as any);
  assert.equal(r.success, true, JSON.stringify(r));
  const update = queries.find((q) => /UPDATE system_llm_settings SET/i.test(q.sql));
  assert.ok(update, 'an UPDATE was issued');
  return update!.parameters[1]; // display_name, api_key, ...
}

test('a new key is sealed v2 with API_KEYS_SECRET', async () => {
  const out = String(await save('old-clear-key', 'sk-new-admin-key', 'keys-secret'));
  assert.ok(ApiKeyCrypto.isSealed(out));
  assert.equal(ApiKeyCrypto.reveal(out, { current: 'keys-secret', legacy: LEGACY }), 'sk-new-admin-key');
});

test('a new key stays in the clear without API_KEYS_SECRET (never sealed under JWT_SECRET)', async () => {
  assert.equal(await save('old-clear-key', '  sk-new-admin-key  ', ''), 'sk-new-admin-key');
});

test('a masked or blank re-save keeps a clear key: sealed v2 with a keys secret, clear without', async () => {
  for (const posted of [undefined, '', 'sk-o***-key']) {
    const out = String(await save('sk-old-clear-key', posted, 'keys-secret'));
    assert.ok(ApiKeyCrypto.isSealed(out), `posted ${posted}`);
    assert.equal(ApiKeyCrypto.reveal(out, { current: 'keys-secret', legacy: LEGACY }), 'sk-old-clear-key');
    assert.equal(await save('sk-old-clear-key', posted, ''), 'sk-old-clear-key');
  }
});

test('a kept legacy blob is revealed first, never wrapped in v2', async () => {
  const blob = ApiKeyCrypto.encrypt('sk-legacy-admin', LEGACY);
  const out = String(await save(blob, 'sk-l***dmin', 'keys-secret'));
  assert.ok(ApiKeyCrypto.isSealed(out));
  assert.equal(ApiKeyCrypto.reveal(out, { current: 'keys-secret', legacy: LEGACY }), 'sk-legacy-admin');
  // Without a keys secret the revealed key goes back in the clear.
  assert.equal(await save(blob, '', ''), 'sk-legacy-admin');
});

test('a kept v2 value is re-sealed from its plaintext and still opens', async () => {
  const sealed = ApiKeyCrypto.seal('sk-v2-admin', { current: 'keys-secret', legacy: LEGACY });
  const out = String(await save(sealed, '', 'keys-secret'));
  assert.equal(ApiKeyCrypto.reveal(out, { current: 'keys-secret', legacy: LEGACY }), 'sk-v2-admin');
});

test('a kept value that will not open is kept exactly as stored', async () => {
  const foreignV2 = ApiKeyCrypto.seal('sk-x', { current: 'another-secret', legacy: LEGACY });
  assert.equal(await save(foreignV2, '', 'keys-secret'), foreignV2);
  assert.equal(await save(foreignV2, '', ''), foreignV2);
  const foreignLegacy = ApiKeyCrypto.encrypt('sk-y', 'some-old-jwt-secret');
  assert.equal(await save(foreignLegacy, '', 'keys-secret'), foreignLegacy);
});
