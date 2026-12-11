"""ApiKeyCrypto unit tests — PHP source: backend/src/Services/ApiKeyCrypto.php."""
import base64

from app.services.api_key_crypto import ApiKeyCrypto

# openssl_encrypt('sk-differential-1234', 'AES-256-CBC', hash('sha256','test-jwt-secret',true),
# OPENSSL_RAW_DATA, str_repeat("\x01", 16)) prefixed by the IV, base64'd (live PHP output;
# same fixture as test_settings_controller).
PHP_CIPHERTEXT = 'AQEBAQEBAQEBAQEBAQEBAS6d1m13WSupDdCkNQG1HaiD6z7+lv4ZqQir1rWyurev'
SECRET = 'test-jwt-secret'


def test_decrypt_php_ciphertext_and_rejects_garbage():
    assert ApiKeyCrypto.decrypt(PHP_CIPHERTEXT, SECRET) == 'sk-differential-1234'
    assert ApiKeyCrypto.decrypt('', SECRET) is None
    assert ApiKeyCrypto.decrypt(base64.b64encode(b'x' * 16).decode(), SECRET) is None


def test_looks_encrypted_is_the_exact_encrypt_shape():
    assert ApiKeyCrypto.looksEncrypted(PHP_CIPHERTEXT)
    assert not ApiKeyCrypto.looksEncrypted('sk-ant-api03-plain')
    assert not ApiKeyCrypto.looksEncrypted(base64.b64encode(b'x' * 16).decode())   # IV only, no block
    assert not ApiKeyCrypto.looksEncrypted(base64.b64encode(b'x' * 40).decode())   # not whole blocks
    assert not ApiKeyCrypto.looksEncrypted(PHP_CIPHERTEXT.rstrip('v') + '!')       # not canonical base64


def test_reveal():
    # Encrypted (user Settings) -> plaintext.
    assert ApiKeyCrypto.reveal(PHP_CIPHERTEXT, SECRET) == 'sk-differential-1234'
    assert ApiKeyCrypto.reveal('  ' + PHP_CIPHERTEXT + '\n', SECRET) == 'sk-differential-1234'
    # Nothing stored -> ''.
    assert ApiKeyCrypto.reveal('', SECRET) == ''
    assert ApiKeyCrypto.reveal(' \t ', SECRET) == ''
    # Stored in the clear (gpt_admin) -> the trimmed value itself.
    assert ApiKeyCrypto.reveal(' sk-clear-key ', SECRET) == 'sk-clear-key'
    # Shaped like a blob but will not open (rotated secret) -> unusable.
    assert ApiKeyCrypto.reveal(PHP_CIPHERTEXT, 'rotated-secret') == ''
    # PHP trim() semantics: NBSP is not whitespace to PHP.
    assert ApiKeyCrypto.reveal(' sk ', SECRET) == ' sk '


# ─── v2 (AES-256-GCM under API_KEYS_SECRET) — ApiKeyCryptoTest.php ─────────

JWT = 'jwt-secret-0123456789'
KEYS_SECRET = 'keys-secret-abcdef'
# Produced by PHP: plaintext 'sk-vector', key sha256(KEYS_SECRET), nonce twelve 0x01 bytes.
PHP_V2_VECTOR = 'v2:AQEBAQEBAQEBAQEBmabMU2L4i7pFPQMOMpiQVOuUlFYf9LP7cA=='


def _keys(current=KEYS_SECRET):
    return {'current': current, 'legacy': JWT}


def test_keys_from_config(monkeypatch):
    monkeypatch.delenv('API_KEYS_SECRET', raising=False)
    assert ApiKeyCrypto.keys({'auth': {'jwt_secret': 'j', 'api_keys_secret': 'k'}}) == {'current': 'k', 'legacy': 'j'}
    assert ApiKeyCrypto.keys({'auth': {'jwt_secret': 'j'}}) == {'current': None, 'legacy': 'j'}
    assert ApiKeyCrypto.keys({'auth': {'jwt_secret': 'j', 'api_keys_secret': ''}}) == {'current': None, 'legacy': 'j'}
    assert ApiKeyCrypto.keys({}) == {'current': None, 'legacy': 'default-encryption-key-change-this'}
    # No config value: the environment's, like PHP's $_ENV fallback.
    monkeypatch.setenv('API_KEYS_SECRET', 'from-env')
    assert ApiKeyCrypto.keys({'auth': {'jwt_secret': 'j'}}) == {'current': 'from-env', 'legacy': 'j'}


def test_known_php_vector():
    assert ApiKeyCrypto.reveal(PHP_V2_VECTOR, _keys()) == 'sk-vector'


def test_seal_matches_the_php_vector_byte_for_byte(monkeypatch):
    monkeypatch.setattr('app.services.api_key_crypto.os.urandom', lambda n: b'\x01' * n)
    assert ApiKeyCrypto.seal('sk-vector', _keys()) == PHP_V2_VECTOR


def test_seal_reveal_round_trip():
    sealed = ApiKeyCrypto.seal('sk-ant-123', _keys())
    assert sealed.startswith('v2:') and 'sk-ant' not in sealed
    assert ApiKeyCrypto.reveal(sealed, _keys()) == 'sk-ant-123'
    assert ApiKeyCrypto.seal('sk-ant-123', _keys()) != sealed   # a fresh nonce each time
    assert ApiKeyCrypto.reveal(ApiKeyCrypto.seal('  sk-pad \n', _keys()), _keys()) == 'sk-pad'


def test_seal_is_idempotent():
    sealed = ApiKeyCrypto.seal('sk-ant-123', _keys())
    assert ApiKeyCrypto.seal(sealed, _keys()) == sealed
    assert ApiKeyCrypto.seal('  ', _keys()) == ''
    assert ApiKeyCrypto.seal('', _keys()) == ''


def test_v2_does_not_open_under_another_secret_without_one_or_when_altered():
    sealed = ApiKeyCrypto.seal('sk-ant-123', _keys())
    assert ApiKeyCrypto.reveal(sealed, _keys('other-secret')) == ''
    assert ApiKeyCrypto.reveal(sealed, _keys(None)) == ''
    assert ApiKeyCrypto.reveal(sealed, JWT) == ''          # legacy secret alone
    raw = bytearray(base64.b64decode(sealed[3:]))
    raw[15] ^= 1
    assert ApiKeyCrypto.reveal('v2:' + base64.b64encode(bytes(raw)).decode(), _keys()) == ''
    raw = bytearray(base64.b64decode(sealed[3:]))
    raw[-1] ^= 1                                           # the tag
    assert ApiKeyCrypto.reveal('v2:' + base64.b64encode(bytes(raw)).decode(), _keys()) == ''
    assert ApiKeyCrypto.reveal('v2:not base64!!', _keys()) == ''
    assert ApiKeyCrypto.reveal('v2:' + base64.b64encode(b'short').decode(), _keys()) == ''


def test_without_the_keys_secret_seal_is_the_legacy_format():
    sealed = ApiKeyCrypto.seal('sk-ant-123', _keys(None))
    assert not sealed.startswith('v2:')
    assert ApiKeyCrypto.looksEncrypted(sealed)
    assert ApiKeyCrypto.decrypt(sealed, JWT) == 'sk-ant-123'
    assert ApiKeyCrypto.reveal(sealed, _keys(None)) == 'sk-ant-123'
    # A legacy string secret behaves the same.
    assert ApiKeyCrypto.decrypt(ApiKeyCrypto.seal('sk-x', JWT), JWT) == 'sk-x'


def test_legacy_blobs_and_clear_keys_still_reveal():
    legacy = ApiKeyCrypto.encrypt('sk-old-456', JWT)
    assert ApiKeyCrypto.reveal(legacy, _keys()) == 'sk-old-456'
    assert ApiKeyCrypto.reveal(legacy, JWT) == 'sk-old-456'
    assert ApiKeyCrypto.reveal(PHP_CIPHERTEXT, {'current': KEYS_SECRET, 'legacy': SECRET}) == 'sk-differential-1234'
    assert ApiKeyCrypto.reveal('  sk-clear-789 ', _keys()) == 'sk-clear-789'
    assert ApiKeyCrypto.reveal('', _keys()) == ''
    assert ApiKeyCrypto.reveal(None, _keys()) == ''


def test_a_clear_key_is_returned_as_is_not_decrypted():
    for clear in ('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789',
                  'AIzaSyD-abcdefghijklmnopqrstuvwxyz01234',
                  'xai-' + 'A' * 80):
        assert ApiKeyCrypto.reveal(clear, _keys()) == clear, clear
        assert ApiKeyCrypto.reveal(clear, _keys(None)) == clear, clear


def test_is_sealed_and_open_row():
    assert ApiKeyCrypto.isSealed(ApiKeyCrypto.seal('x', _keys()))
    assert not ApiKeyCrypto.isSealed('sk-ant-123')
    assert not ApiKeyCrypto.isSealed(ApiKeyCrypto.encrypt('x', JWT))
    row = {'provider_key': 'claude', 'api_key': ApiKeyCrypto.seal('sk-row', _keys())}
    assert ApiKeyCrypto.openRow(row, _keys()) == {'provider_key': 'claude', 'api_key': 'sk-row'}
    assert row['api_key'].startswith('v2:')                # the input row is not changed
    assert ApiKeyCrypto.openRow({'api_key': None}, _keys()) == {'api_key': None}


def test_python_style_aliases():
    from app.services import api_key_crypto as m
    sealed = m.seal('sk-a', _keys())
    assert m.is_sealed(sealed) and m.reveal(sealed, _keys()) == 'sk-a'
    assert m.keys({'auth': {'jwt_secret': 'j', 'api_keys_secret': 'k'}}) == {'current': 'k', 'legacy': 'j'}
