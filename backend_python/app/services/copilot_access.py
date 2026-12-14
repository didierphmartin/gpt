"""Port of Services/CopilotAccess.php.

The per-user choice "reach the models through GitHub Copilot".

Stored as an enabled `user_api_keys` row with provider 'copilot' and an
empty api_key (no schema change: dev runs on the production database).
When chosen, the config gets a `copilot` provider pointing at the copilot
bridge (OpenAI-compatible, `/v1`) and `llm_access = 'copilot'`;
AIPortfolioAssistant then routes every chat provider to it
(LLMManager.routeAllTo). Strict: no fallback to any provider key.
"""
from __future__ import annotations

import os
import time

import httpx

from app.exceptions import CopilotChoiceUnknownException, CopilotRefusedException
from app.services import edition
from app.services.robot_account import RobotAccount
from app.support.logger import error_log
from app.support.phpcompat import is_numeric, php_intval


class CopilotAccess:
    PROVIDER = 'copilot'

    NOT_CONNECTED = "GitHub Copilot isn't connected. Connect it in Settings → AI models."
    NO_EMBEDDINGS = 'Not available with GitHub Copilot: Copilot does not offer embeddings.'
    NO_VOICE = 'Not available with GitHub Copilot: Copilot does not offer live voice.'
    NOT_AVAILABLE = 'GitHub Copilot is available in the individual edition.'
    NO_DECISION_PROVIDERS = 'Not available with GitHub Copilot: dispatchers route with their own model through Copilot.'

    DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8792'
    MODELS_TTL = 600

    # the bridge's model ids per bridge URL: {url: {'at': int, 'models': list[str]}}
    _models: dict = {}

    @staticmethod
    def _withEdition(config: dict) -> dict:
        """config with `edition` from GPT_EDITION when it has none: a config stripped
        of its edition must not read as "not individual" (that would send a Copilot
        user to provider keys)."""
        if 'edition' in config:
            return config
        return {**config, 'edition': os.environ.get('GPT_EDITION', '')}

    @classmethod
    def isAvailable(cls, config: dict) -> bool:
        """Whether this install offers GitHub Copilot. The bridge holds ONE sign-in
        for the whole install, so only the individual edition (one person) has
        it; a developer can opt in on another edition with
        COPILOT_DEV_SHARED_SIGNIN=1 (config copilot_dev_shared_signin), knowing
        every user then shares that one GitHub account."""
        if edition.is_individual(cls._withEdition(config)) or config.get('copilot_dev_shared_signin', False) is True:
            return True
        return os.environ.get('COPILOT_DEV_SHARED_SIGNIN') == '1'

    @classmethod
    def isRouted(cls, db, config: dict, userId: int | None) -> bool:
        """Whether userId's calls go through Copilot: chosen, on an install that offers it.
        Raises CopilotChoiceUnknownException when the choice could not be read (never "keys" by default)."""
        return cls.isAvailable(config) and cls.isChosen(db, userId, config)

    @classmethod
    def isChosen(cls, db, userId: int | None, config: dict | None = None) -> bool:
        """Whether userId chose GitHub Copilot (an enabled 'copilot' row). On the
        individual edition (one person per install) the robot has no choice of its
        own: it follows the person, read here, so a robot created after the choice
        is routed too. Raises CopilotChoiceUnknownException when the database could
        not answer: fail closed, never keys."""
        if userId is None:
            return False
        try:
            if edition.is_individual(cls._withEdition(config or {})) and userId == RobotAccount.id(db):
                row = db.fetch_one(
                    'SELECT 1 FROM user_api_keys WHERE provider = ? AND enabled = 1 AND user_id <> ? LIMIT 1',
                    [cls.PROVIDER, userId])
            else:
                row = db.fetch_one(
                    'SELECT 1 FROM user_api_keys WHERE user_id = ? AND provider = ? AND enabled = 1 LIMIT 1',
                    [userId, cls.PROVIDER])
            return row is not None
        except Exception as e:  # noqa: BLE001 — PHP catches Throwable and refuses
            error_log('[CopilotAccess] isChosen failed: ' + str(e))
            raise CopilotChoiceUnknownException(e) from e

    @classmethod
    def choose(cls, db, userId: int, on: bool) -> None:
        """Turn the choice on or off for userId: that user's row only. The robot
        follows the person on the individual edition when the choice is read
        (isChosen), never by a copied row."""
        db.execute('DELETE FROM user_api_keys WHERE user_id = ? AND provider = ?', [userId, cls.PROVIDER])
        if on:
            db.execute("INSERT INTO user_api_keys (user_id, provider, api_key, enabled) VALUES (?, ?, '', 1)",
                       [userId, cls.PROVIDER])

    @classmethod
    def bridgeUrl(cls, config: dict) -> str:
        """The app's copilot bridge, without the /v1 suffix."""
        url = config.get('copilot_bridge_url')
        if url is None:
            url = os.environ.get('COPILOT_BRIDGE_URL')
        return str(url or cls.DEFAULT_BRIDGE_URL).rstrip('/')

    @classmethod
    def apply(cls, db, config: dict, userId: int | None) -> dict:
        """config with the copilot provider and `llm_access = copilot` when userId
        chose Copilot and the install offers it; the same dict otherwise."""
        if not cls.isRouted(db, config, userId):
            return config
        out = dict(config)
        out['llm_access'] = cls.PROVIDER
        providers = out.get('providers')
        out['providers'] = dict(providers) if isinstance(providers, dict) else {}
        out['providers'][cls.PROVIDER] = {
            'name': 'GitHub Copilot',
            'base_url': cls.bridgeUrl(config) + '/v1',
            'api_key': 'copilot',
            'api_format': 'openai',
            'supports_tools': True,
            'streaming': True,
        }
        return out

    @classmethod
    def isActive(cls, config: dict) -> bool:
        if config.get('llm_access') != cls.PROVIDER:
            return False
        providers = config.get('providers')
        block = providers.get(cls.PROVIDER) if isinstance(providers, dict) else None
        return isinstance(block, dict) and bool(block.get('base_url'))

    @staticmethod
    def userId(raw) -> int | None:
        """A request's user id as the choice is stored (an int), or None for guests and 'demo-user'."""
        if not is_numeric(raw):
            return None
        value = php_intval(raw)
        return value if value > 0 else None

    @classmethod
    def refuseIfChosen(cls, db, config: dict, userId: int | None, message: str) -> None:
        """Raises message (NO_EMBEDDINGS / NO_VOICE) when userId's calls go
        through Copilot, which cannot serve that call."""
        if cls.isRouted(db, config, userId):
            raise CopilotRefusedException(message)

    @classmethod
    def httpRequest(cls, config: dict, model: str, messages: list, tools: list, maxTokens: int,
                    temperature: float) -> dict:
        """The HTTP request for one OpenAI-compatible chat call to the bridge, for
        callers that send their own requests (ParallelAgentExecutor's concurrent
        round): model verbatim, no key. Shaped like ProviderRequestFactory.buildRequest."""
        from app.providers.custom_provider import CustomProvider
        request = CustomProvider.buildHttpRequest(model, messages, tools, {
            'base_url': str(config['providers'][cls.PROVIDER]['base_url']),
            'chat_endpoint': '/chat/completions',
            'supports_tools': True,
        }, maxTokens, temperature)
        request['provider'] = cls.PROVIDER
        return request

    @staticmethod
    def modelFor(config: dict, provider: str, nodeModel: str | None) -> str | None:
        """The model a call names provider with, the way LLMManager.routeAllTo
        picks it: the node's own, else the named provider's configured model.
        None when neither is known: refused, never guessed."""
        if nodeModel is not None and nodeModel != '':
            return nodeModel
        root = config.get(provider)
        model = root.get('model') if isinstance(root, dict) else None
        if model is None:
            providers = config.get('providers')
            block = providers.get(provider) if isinstance(providers, dict) else None
            model = block.get('model') if isinstance(block, dict) else None
        return model if isinstance(model, str) and model != '' else None

    @classmethod
    def models(cls, config: dict) -> list | None:
        """The Copilot plan's model ids, in the bridge's order (GET /v1/models),
        cached per process for 10 minutes per bridge URL. None when the bridge
        is down or not signed in; a failure is never cached."""
        base = cls.bridgeUrl(config)
        hit = cls._models.get(base)
        if hit is not None and time.time() - hit['at'] < cls.MODELS_TTL:
            return list(hit['models'])
        try:
            response = httpx.get(base + '/v1/models', headers={'Accept': 'application/json'},
                                 timeout=httpx.Timeout(10, connect=3))
            data = response.json().get('data') if response.status_code == 200 else None
        except (httpx.HTTPError, ValueError, AttributeError):
            data = None
        if not isinstance(data, list):
            return None
        ids = [m['id'] for m in data if isinstance(m, dict) and isinstance(m.get('id'), str) and m['id'] != '']
        cls._models[base] = {'at': time.time(), 'models': ids}
        return list(ids)

    @classmethod
    def forgetModels(cls) -> None:
        """Drop the cached model lists (tests)."""
        cls._models = {}

    @classmethod
    def selectedModel(cls, db, userId: int | None) -> str | None:
        """The Copilot model userId picked in Settings (user_model_selections), or None."""
        if userId is None:
            return None
        try:
            row = db.fetch_one('SELECT model FROM user_model_selections WHERE user_id = ? AND provider = ? LIMIT 1',
                               [userId, cls.PROVIDER])
        except Exception:  # noqa: BLE001 — PHP catches Throwable and answers null
            return None
        model = row.get('model') if row else None
        return model if isinstance(model, str) and model != '' else None

    @classmethod
    def withRequestModel(cls, config: dict, provider: str | None, model: str | None) -> dict:
        """config with the model a request names for provider 'copilot' (the
        user's pick in the model picker), for this call. Any other provider,
        an empty model, or Copilot not active: unchanged."""
        model = str(model if model is not None else '').strip()
        if provider != cls.PROVIDER or model == '' or not cls.isActive(config):
            return config
        out = dict(config)
        out['providers'] = dict(config['providers'])
        out['providers'][cls.PROVIDER] = {**config['providers'][cls.PROVIDER], 'model': model}
        return out
