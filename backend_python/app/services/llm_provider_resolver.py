"""Port of Services/LLMProviderResolver.php.

LLM provider config resolver.

Loads enabled provider rows from `system_llm_settings` and overlays them on
the runtime config. As of the 2026-05 cutover, this is the *source* of LLM
provider config (the ai_config.php blocks were removed); per-user
overrides still apply on top in `ChatController::applyUserApiKeys`.

Placement of each provider matches what
`AIPortfolioAssistant::initializeDefaultProvider` reads:
  - `claude`, `openai`           -> at config root
  - everything else (`kimi`, `grok`, `gemini`, `deepseek`, ...) -> nested
    under `config['providers'][<key>]`
  - router rows (`api_format = 'router'`, e.g. `jev`) -> under
    `config['routers'][<key>]` and NEVER among the providers: a router answers
    closed questions only, so it must not become a chat provider or a fallback
    (see provider_kinds).
"""
from __future__ import annotations

import copy
import json

from app.services.api_key_crypto import ApiKeyCrypto
from app.services.copilot_access import CopilotAccess
from app.support.logger import error_log
from app.services.provider_kinds import is_router_row
from app.support.phpcompat import php_empty

ROOT_PROVIDERS = ('claude', 'openai')


def _php_bool(v) -> bool:
    """PHP (bool) cast: '' and '0' are false; any other string is true; 0/0.0 false."""
    if isinstance(v, str):
        return v not in ('', '0')
    return bool(v)


class LLMProviderResolver:
    @staticmethod
    def applyDbSettings(db, config: dict, keys: dict | None = None, userId: int | None = None) -> dict:
        """Return config with provider blocks built from `system_llm_settings`.
        Failures (table missing, permission denied) log and return the input
        unchanged so the caller doesn't crash on an environment that hasn't
        been seeded yet.

        PHP's signature is `applyDbSettings(PDO $db, array $config): array` —
        arrays are copy-on-write in PHP, so `$config` is never mutated by the
        caller's perspective. Python dicts are reference types, so we must
        deepcopy explicitly; without this, writes below land directly on the
        caller's dict (in production, `ChatController`'s shared, process-wide
        `self.config`, reused by every request across every worker thread).

        `keys` (ApiKeyCrypto.keys) opens the stored api_key; defaults to the
        keys from `config` itself.

        Last, the user's GitHub Copilot choice (CopilotAccess.apply; PHP's third
        parameter `?int $userId`, here `userId=`): with no user id, Copilot stays off.
        """
        return CopilotAccess.apply(db, LLMProviderResolver._applySystemRows(db, config, keys), userId)

    @staticmethod
    def _applySystemRows(db, config: dict, keys: dict | None) -> dict:
        if keys is None:
            keys = ApiKeyCrypto.keys(config)
        config = copy.deepcopy(config)
        try:
            rows = db.fetch_all("SHOW TABLES LIKE 'system_llm_settings'")
            if len(rows) == 0:
                return config

            rows = db.fetch_all("SELECT * FROM system_llm_settings WHERE enabled = 1")

            if not isinstance(config.get('providers'), (dict, list)):
                config['providers'] = {}

            for row in rows:
                key = row['provider_key']
                built = LLMProviderResolver.buildProviderFromDb(row, keys)

                if is_router_row(row):
                    routers = config.setdefault('routers', {})
                    routers[key] = {**routers.get(key, {}), **built}
                elif key in ROOT_PROVIDERS:
                    existing = config.get(key) if config.get(key) is not None else {}
                    config[key] = {**existing, **built}
                else:
                    existing = config['providers'].get(key) if config['providers'].get(key) is not None else {}
                    config['providers'][key] = {**existing, **built}
        except Exception as e:
            error_log(f"[LLMProviderResolver] applyDbSettings failed: {e}")

        return config

    @staticmethod
    def buildProviderFromDb(row: dict, keys: dict | str | None = None) -> dict:
        """Build a provider config block from one `system_llm_settings` row.
        Skips empty/null fields so a sparsely populated row doesn't clobber
        sensible defaults that downstream code may rely on. The stored api_key
        is opened with `keys` (ApiKeyCrypto.reveal); one that will not open is
        left out, like an empty one.
        """
        cfg: dict = {}
        if not php_empty(row.get('display_name')):
            cfg['display_name'] = row['display_name']
        if not php_empty(row.get('model')):
            cfg['model'] = row['model']
        if not php_empty(row.get('api_key')):
            apiKey = ApiKeyCrypto.reveal(row['api_key'], keys if keys is not None else ApiKeyCrypto.keys())
            if apiKey != '':
                cfg['api_key'] = apiKey
        if not php_empty(row.get('base_url')):
            cfg['base_url'] = row['base_url']
        if not php_empty(row.get('chat_endpoint')):
            cfg['chat_endpoint'] = row['chat_endpoint']
        if not php_empty(row.get('api_format')):
            cfg['api_format'] = row['api_format']
        if row.get('max_tokens') is not None and row.get('max_tokens') != '':
            cfg['max_tokens'] = int(row['max_tokens'])
        if row.get('temperature') is not None and row.get('temperature') != '':
            cfg['temperature'] = float(row['temperature'])
        if not php_empty(row.get('system_prompt')):
            cfg['system_prompt'] = row['system_prompt']
        if row.get('streaming') is not None:
            cfg['streaming'] = _php_bool(row['streaming'])
        if row.get('supports_tools') is not None:
            cfg['supports_tools'] = _php_bool(row['supports_tools'])
        if not php_empty(row.get('supported_models')):
            try:
                decoded = json.loads(row['supported_models'])
            except (ValueError, TypeError):
                decoded = None
            if isinstance(decoded, (dict, list)):
                cfg['supported_models'] = decoded
        return cfg
