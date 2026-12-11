"""Port of Services/ApiKeyCrypto.php.

The one encryption for stored provider keys: system_llm_settings, user_api_keys and user_provider_settings.

Two formats, told apart by their prefix:
- v2 (current): "v2:" + base64(nonce12 + AES-256-GCM(plaintext) + tag16), key = sha256(API_KEYS_SECRET), no AAD.
  Its own secret, so JWT_SECRET can be rotated without losing the keys; GCM refuses a value encrypted under
  another secret or altered, instead of returning garbage.
- legacy: base64(iv16 + AES-256-CBC(plaintext)), key = sha256(JWT_SECRET). Read always; written only when no
  API_KEYS_SECRET is configured (the hosted install), which keeps that install exactly as it was.
A stored value in neither format is a key kept in the clear.

`keys` is ApiKeyCrypto.keys(config): {'current': str | None, 'legacy': str}. A plain string is read as the
legacy secret alone, for callers that predate v2. Byte-compatible with the PHP and TypeScript backends, which
share the same database.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from app.support.crypto import aes256cbc_decrypt, aes256cbc_encrypt
from app.support.phpcompat import php_strval, php_trim

# What the controllers have always used when auth.jwt_secret is unset.
FALLBACK_SECRET = 'default-encryption-key-change-this'
PREFIX = 'v2:'


def _auth(config) -> dict:
    auth = config.get('auth') if isinstance(config, dict) else None
    return auth if isinstance(auth, dict) else {}


class ApiKeyCrypto:
    FALLBACK_SECRET = FALLBACK_SECRET
    PREFIX = PREFIX

    @staticmethod
    def keys(config: dict | None = None) -> dict:
        """{'current': API_KEYS_SECRET or None, 'legacy': the JWT secret}. API_KEYS_SECRET comes from the
        environment when `config` does not say (callers that hold no config); the legacy secret exactly as
        secret() has always given it."""
        current = _auth(config).get('api_keys_secret')
        if current is None:
            current = os.environ.get('API_KEYS_SECRET', '')
        current = php_strval(current)
        return {'current': current if current != '' else None, 'legacy': ApiKeyCrypto.secret(config)}

    @staticmethod
    def openRow(row: dict, keys) -> dict:
        """`row` (a copy) with its api_key revealed -- a stored row from any of the key tables, for code
        that uses the key."""
        row = dict(row)
        if isinstance(row.get('api_key'), str):
            row['api_key'] = ApiKeyCrypto.reveal(row['api_key'], keys)
        return row

    @staticmethod
    def secret(config: dict | None) -> str:
        """The legacy secret: `$config['auth']['jwt_secret'] ?? FALLBACK_SECRET`."""
        s = _auth(config).get('jwt_secret')
        return php_strval(s) if s is not None else FALLBACK_SECRET

    @staticmethod
    def seal(plain, keys) -> str:
        """`plain` as it is to be stored: v2 under the keys secret, else the legacy format. '' stays ''; a
        value that is already v2 is kept, so a form posting back what it was given does not wrap it twice."""
        plain = php_trim(plain)
        if plain == '' or ApiKeyCrypto.isSealed(plain):
            return plain
        keys = ApiKeyCrypto._normalize(keys)
        if keys['current'] is None:
            return ApiKeyCrypto.encrypt(plain, keys['legacy'])
        nonce = os.urandom(12)
        ct_and_tag = AESGCM(ApiKeyCrypto._key(keys['current'])).encrypt(nonce, plain.encode('utf-8'), None)
        return PREFIX + base64.b64encode(nonce + ct_and_tag).decode('ascii')

    @staticmethod
    def sealSystem(plain, keys) -> str:
        """system_llm_settings only: seal() under the keys secret; without one (a hosted install) the key in
        the clear, as that table always stored it -- sealing admin keys under JWT_SECRET would lose them when
        the install rotates JWT_SECRET."""
        k = ApiKeyCrypto._normalize(keys)
        return ApiKeyCrypto.seal(plain, k) if k['current'] is not None else php_trim(plain)

    @staticmethod
    def isSealed(value) -> bool:
        """Whether value is in the v2 format (not whether it opens)."""
        return isinstance(value, str) and value.startswith(PREFIX)

    @staticmethod
    def encrypt(apiKey: str, secret: str) -> str:
        """Legacy format."""
        iv = os.urandom(16)
        encrypted = aes256cbc_encrypt(apiKey.encode('utf-8'), ApiKeyCrypto._key(secret), iv)
        return base64.b64encode(iv + encrypted).decode('ascii')

    @staticmethod
    def decrypt(blob: str, secret: str) -> str | None:
        """Legacy format: the plaintext, or None when the blob is malformed or was encrypted under another secret."""
        try:
            try:
                data = base64.b64decode(blob, validate=False)
            except Exception:  # noqa: BLE001 — base64_decode() === false
                return None
            if len(data) < 17:
                return None

            decrypted = aes256cbc_decrypt(data[16:], ApiKeyCrypto._key(secret), data[:16])
            if decrypted is None:
                return None
            try:
                return decrypted.decode('utf-8')
            except Exception:  # noqa: BLE001
                return None
        except Exception:  # noqa: BLE001
            return None

    @staticmethod
    def reveal(stored, keys) -> str:
        """The usable key in a stored api_key value, or '' when there is none: v2 opened with the keys secret,
        a legacy blob opened with the legacy secret, a clear key as it is. A value in either encrypted format
        that will not open (another secret, altered) is unusable: ''."""
        stored = php_trim(stored)
        if stored == '':
            return ''
        keys = ApiKeyCrypto._normalize(keys)
        if ApiKeyCrypto.isSealed(stored):
            if keys['current'] is None:
                return ''
            plain = ApiKeyCrypto._open(stored[len(PREFIX):], keys['current'])
            return php_trim(plain) if plain is not None else ''
        if not ApiKeyCrypto.looksEncrypted(stored):
            return stored   # kept in the clear; never fed to the legacy decryption, which could garble it
        plain = ApiKeyCrypto.decrypt(stored, keys['legacy'])
        return php_trim(plain) if plain is not None else ''

    @staticmethod
    def looksEncrypted(value: str) -> bool:
        """Whether value has the exact shape encrypt() produces: canonical base64
        of a 16-byte IV followed by whole AES blocks. Used to tell an encrypted
        key we cannot open (wrong secret) from a key that was stored in the clear."""
        try:
            data = base64.b64decode(value, validate=True)
        except (binascii.Error, ValueError):
            return False
        if base64.b64encode(data).decode('ascii') != value:
            return False
        length = len(data)
        return length >= 32 and (length - 16) % 16 == 0

    # ─── internals ─────────────────────────────────────────────────────────

    @staticmethod
    def _key(secret: str) -> bytes:
        return hashlib.sha256(secret.encode('utf-8')).digest()

    @staticmethod
    def _open(b64: str, secret: str) -> str | None:
        try:
            data = base64.b64decode(b64, validate=True)
        except (binascii.Error, ValueError):
            return None
        if len(data) < 12 + 16:
            return None
        try:
            plain = AESGCM(ApiKeyCrypto._key(secret)).decrypt(data[:12], data[12:], None)
            return plain.decode('utf-8')
        except Exception:  # noqa: BLE001 — InvalidTag, or not UTF-8: openssl_decrypt() === false
            return None

    @staticmethod
    def _normalize(keys) -> dict:
        if isinstance(keys, str):
            return {'current': None, 'legacy': keys}
        keys = keys if isinstance(keys, dict) else {}
        current = keys.get('current')
        legacy = keys.get('legacy')
        return {'current': None if current is None or current == '' else php_strval(current),
                'legacy': php_strval(legacy) if legacy is not None else FALLBACK_SECRET}


# Python-style names for the same functions.
keys = ApiKeyCrypto.keys
seal = ApiKeyCrypto.seal
seal_system = ApiKeyCrypto.sealSystem
reveal = ApiKeyCrypto.reveal
is_sealed = ApiKeyCrypto.isSealed
open_row = ApiKeyCrypto.openRow
