"""Port of backend/tests/Unit/CopilotRoutingTest.php.

Every call path follows the user's Copilot choice. Dispatchers route with their own model (no decision provider),
parallel branches and playbook rounds go to the bridge, embeddings and live voice are refused.

Not ported: testModelNotInPlanNamesTheNode and testParallelModelNotInPlanNamesTheNode assert on PHP's
GraphWorkflowRunner::failureOf, which has no Python twin. testVoiceRefusedForCopilotUserEvenWithKey covers PHP's
VoiceKeys::resolve; Python has only GeminiVoiceKey (and the grok branch in VoiceController), so the refusal is
asserted on those.
"""
from __future__ import annotations

import json

import pytest

from app.agent_team.controllers.ingestion_controller import IngestionController
from app.agent_team.controllers.workflow_controller import WorkflowController
from app.agent_team.models.agent import Agent
from app.agent_team.models.workflow import Workflow
from app.agent_team.services import graph_workflow_runner as _gwr_module
from app.agent_team.services.agent_runner import AgentRunner
from app.agent_team.services.graph_workflow_runner import GraphWorkflowRunner
from app.agent_team.services.memory_auto_updater import MemoryAutoUpdater
from app.agent_team.services.memory_extractor import MemoryExtractor
from app.agent_team.services.parallel_agent_executor import ParallelAgentExecutor
from app.agent_team.services.playbook_node_runner import PlaybookNodeRunner
from app.agent_team.services.schedule_tick import ScheduleTick
from app.agent_team.services.vector_mcp_store import VectorMcpStore
from app.ai_portfolio_assistant import AIPortfolioAssistant
from app.controllers.chat_controller import ChatController
from app.controllers.dispatch_controller import DispatchController
from app.controllers.voice_controller import VoiceController
from app.exceptions import CopilotRefusedException
from app.playbook.adapters.workflow_llm_client import WorkflowLlmClient
from app.services.copilot_access import CopilotAccess
from app.services.gemini_voice_key import GeminiVoiceKey
from tests.unit.copilot_support import OK, FakeServer, closed_port_url, mysqlish_db
from tests.unit.playbook.fakes import FakeMcpExecutor, FakeNodeRunnerBridge

USER = 7
OTHER = 8


@pytest.fixture(autouse=True)
def _offered(monkeypatch, tmp_path):
    """These tests exercise routing: Copilot is offered (developer opt-in; editions are covered by
    test_copilot_settings_routes)."""
    monkeypatch.setenv('COPILOT_DEV_SHARED_SIGNIN', '1')
    monkeypatch.setattr(_gwr_module, '_sleep', lambda s: None)
    from app.agent_team.services import workflow_run_log
    monkeypatch.setattr(workflow_run_log, '_DEFAULT_BASE_DIR', str(tmp_path / 'runs'))
    CopilotAccess.forgetModels()


@pytest.fixture
def servers():
    made = []

    def make(status, body):
        s = FakeServer.fixed(status, body)
        made.append(s)
        return s
    yield make
    for s in made:
        s.close()


def plain_db(*ddl):
    db = mysqlish_db(
        'CREATE TABLE user_api_keys (id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, provider TEXT NOT NULL,'
        ' api_key TEXT NOT NULL, base_url TEXT NULL, chat_endpoint TEXT NULL, model TEXT NULL,'
        ' system_prompt TEXT NULL, enabled INTEGER NOT NULL DEFAULT 1)',
        'CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, role TEXT, kind TEXT)', *ddl)
    db.execute(f"INSERT INTO users (id, email, role, kind) VALUES ({USER}, 'me@x', 'user', 'user'),"
               f" ({OTHER}, 'you@x', 'user', 'user')")
    return db


def copilot_db(*ddl):
    db = plain_db(*ddl)
    CopilotAccess.choose(db, USER, True)
    return db


def make_config(bridgeUrl, providerUrl='http://127.0.0.1:9'):
    """A config whose claude/gemini providers point at providerUrl with real-looking keys."""
    return {
        'copilot_bridge_url': bridgeUrl,
        'claude': {'api_key': 'sk-ant-real', 'model': 'claude-sonnet-5.5', 'base_url': providerUrl},
        'providers': {
            'gemini': {'api_key': 'g-real', 'model': 'gemini-4-hydrogen', 'base_url': providerUrl},
            'glm': {'api_key': 'z-real', 'model': 'glm-5.2', 'base_url': providerUrl,
                    'chat_endpoint': '/v1/chat/completions'},
        },
    }


# ── Dispatchers ────────────────────────────────────────────────────────


class SpyDb:
    """Records every SQL text it is asked for; nothing answers."""

    def __init__(self):
        self.sql: list = []

    def fetch_one(self, sql, params=None):
        self.sql.append(sql)
        return None

    def fetch_all(self, sql, params=None):
        self.sql.append(sql)
        return []

    def fetch_column(self, sql, params=None):
        self.sql.append(sql)
        return []

    def execute(self, sql, params=None):
        self.sql.append(sql)
        return 0

    def insert(self, sql, params=None):
        self.sql.append(sql)
        return 1


class CopilotRoutingTestRunner(GraphWorkflowRunner):
    """Counts decision routers instead of making them; records no usage."""

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.made = 0
        self.recorded: list = []

    def _makeDecisionRouter(self, resolved, floor):
        self.made += 1
        return None

    def _recordDecisionUsage(self, userId, providerKey, model, out):
        self.recorded.append(providerKey)


class _Graph:
    def findStartNode(self, wid):
        return None

    def getGraph(self, wid):
        return {'nodes': [], 'edges': []}


def dispatcher_runner(db, config, agentRunner):
    runner = CopilotRoutingTestRunner(db, object(), agentRunner, _Graph(), config)
    runner.workflowName = 'Support desk'
    runner.graphNodes = {
        1: {'id': 1, 'node_type': 'agent', 'config': {}},
        2: {'id': 2, 'node_type': 'agent', 'config': {'agent_name': 'Billing'}},
        3: {'id': 3, 'node_type': 'agent', 'config': {'agent_name': 'Sales'}},
    }
    return runner


def dispatch(runner, settings):
    node = {'id': 1, 'node_type': 'agent', 'agent_id': None, 'config': {
        'agent_name': 'Router', 'agent_type': 'dispatcher', 'provider': 'openai', 'model': 'gpt-6.1-terra',
        'instructions': 'Send the request to the right team.', 'tools': [], 'settings': settings,
    }}
    edges = [{'from_node_id': 1, 'to_node_id': 2}, {'from_node_id': 1, 'to_node_id': 3}]
    return runner._executeAgentNode(node, USER, 'I was charged twice.', edges, [])


class ModelRoutes:
    """An AgentRunner whose model answers route_to(target), called once (or never)."""

    def __init__(self, target='Sales', expectSettings=None, expectCall=True):
        self.target, self.expectSettings, self.expectCall = target, expectSettings, expectCall
        self.calls = 0

    def run(self, agent, *a, **k):
        self.calls += 1
        assert self.expectCall, 'the model must not be called'
        assert self.calls == 1, 'the model is called once'
        if self.expectSettings is not None:
            # The node's settings reach the run untouched (routing_mode is not rewritten).
            assert agent.getSettings().get('routing_mode') == self.expectSettings
        return {'success': True, 'pending_client_tool_call': True,
                'pending_tool_calls': [{'name': 'route_to', 'input': {'target': self.target, 'notes': 'model chose'}}],
                'usage': {'input_tokens': 10, 'output_tokens': 2}}


def test_dispatcher_routes_llm_under_copilot():
    spy = SpyDb()
    config = CopilotAccess.apply(copilot_db(), make_config('http://127.0.0.1:9'), USER)
    model = ModelRoutes('Sales', expectSettings='jev')
    runner = dispatcher_runner(spy, config, model)

    out = dispatch(runner, {'routing_mode': 'jev'})

    assert out['success'] is True
    assert out['route']['name'] == 'Sales'
    assert model.calls == 1
    assert runner.made == 0, 'no decision router is made'
    assert runner.recorded == [], 'no decision usage'
    # DecisionKeyResolver never ran: none of its tables were read.
    for q in spy.sql:
        assert 'packages' not in q
        assert 'api_format' not in q
        assert 'user_api_keys' not in q


def test_unset_dispatcher_routes_llm_under_copilot():
    spy = SpyDb()
    config = CopilotAccess.apply(copilot_db(), make_config('http://127.0.0.1:9'), USER)
    runner = dispatcher_runner(spy, config, ModelRoutes('Billing'))

    out = dispatch(runner, {})

    assert out['route']['name'] == 'Billing'
    assert runner.made == 0
    assert [q for q in spy.sql if 'packages' in q or 'api_format' in q] == []


def test_decision_keys_untouched_for_keys_user():
    spy = SpyDb()
    runner = dispatcher_runner(spy, make_config('http://127.0.0.1:9'), ModelRoutes(expectCall=False))

    out = dispatch(runner, {'routing_mode': 'jev'})

    # Today's behaviour: the decision provider decides (here: no key, so it stops), the model never runs.
    assert out['provider'] == 'jev'
    assert out['halt_branches'] is True
    assert [q for q in spy.sql if 'api_format' in q] != [], 'DecisionKeyResolver ran'


def test_dispatch_route_endpoint_refuses_copilot_user():
    c = DispatchController(copilot_db(), {})
    r = c.route({'user_id': USER, 'body': {
        'provider': 'jev', 'request': 'hi', 'targets': [{'id': 1, 'name': 'A'}], 'question': 'q',
    }})
    assert r['success'] is False
    assert r['error'] == CopilotAccess.NO_DECISION_PROVIDERS


# ── Voice and embeddings ───────────────────────────────────────────────

def voice_db():
    db = copilot_db('CREATE TABLE user_provider_settings (user_id INTEGER, category TEXT, provider TEXT,'
                    ' api_key TEXT, settings TEXT, is_active INTEGER DEFAULT 0, enabled INTEGER DEFAULT 1)')
    db.execute(f"INSERT INTO user_provider_settings (user_id, category, provider, api_key, enabled)"
               f" VALUES ({USER}, 'voice', 'gemini', 'my-voice-key', 1), ({USER}, 'voice', 'hume', 'my-hume-key', 1)")
    return db


def test_voice_key_refused_for_copilot_user_even_with_key():
    db = voice_db()
    with pytest.raises(CopilotRefusedException) as e:
        GeminiVoiceKey.resolve(db, {'gemini_voice': {'api_key': 'env'}}, USER)
    assert str(e.value) == CopilotAccess.NO_VOICE
    # Another user (keys) is not affected; the user-less admin lookups neither.
    assert GeminiVoiceKey.resolve(db, {'gemini_voice': {'api_key': 'env'}}, OTHER) != ''
    assert GeminiVoiceKey.resolve(db, {'gemini_voice': {'api_key': 'env'}}, None) == 'env'


def test_voice_controller_says_why_for_copilot_user():
    for provider in ('gemini', 'grok'):
        c = VoiceController(voice_db(), {'gemini_voice': {'api_key': 'env'}, 'grok': {'api_key': 'xai-env'}})
        cfg = c.getConfig({'user_id': USER, 'query': {'provider': provider}})
        assert cfg['config']['available'] is False, provider
        assert cfg['config']['unavailable_reason'] == CopilotAccess.NO_VOICE, provider

        tok = c.getEphemeralToken({'user_id': USER, 'body': {'provider': provider}, 'query': {'provider': provider}})
        assert tok['success'] is False, provider
        assert tok['error'] == CopilotAccess.NO_VOICE, provider


def test_ingestion_refused_for_copilot_user():
    c = IngestionController(copilot_db(), {})
    store = {'store': 'mcp:1', 'collection': 'c', 'provider': 'qdrant'}

    r = c.storeFind({'user_id': USER, 'params': {'id': 5}, 'body': {'vectorstore': store, 'query': 'q'}})
    assert r['success'] is False
    assert r['error'] == CopilotAccess.NO_EMBEDDINGS

    r = c.storeChunks({'user_id': USER, 'params': {'id': 5}, 'body': {'vectorstore': store, 'loader': {'path': '/x'}}})
    assert r['error'] == CopilotAccess.NO_EMBEDDINGS

    r = c.runStart({'user_id': USER, 'params': {'id': 5}, 'body': {'vectorstore': store, 'loader': {'path': '/x'}}})
    assert r['error'] == CopilotAccess.NO_EMBEDDINGS

    # The compiled ingestion program embeds too: refused before any script is written.
    r = c.compile({'user_id': USER, 'params': {'id': 5}, 'body': {'vectorstore': store, 'loader': {'path': '/x'}}})
    assert r['success'] is False
    assert r['error'] == CopilotAccess.NO_EMBEDDINGS


def test_vector_store_refuses_for_copilot_user():
    called = []
    vs = VectorMcpStore(lambda *a: called.append(a) or {}, True)
    for call in (lambda: vs.store(1, ['text'], {}), lambda: vs.find(1, 'q', {})):
        with pytest.raises(CopilotRefusedException) as e:
            call()
        assert str(e.value) == CopilotAccess.NO_EMBEDDINGS
    assert called == [], 'the vector MCP is never called'


# ── Parallel branches and direct requests ──────────────────────────────

def agent(name, provider, model):
    return Agent({'id': None, 'user_id': USER, 'name': name, 'provider': provider, 'model': model,
                  'instructions': 'Write.', 'settings': {}})


def executor(config):
    return ParallelAgentExecutor(object(), plain_db(), config)


def state(a):
    return {'agent': a, 'input': 'go', 'messages': [{'role': 'user', 'content': 'go'}], 'tools': []}


def test_parallel_round_goes_to_the_bridge_only(servers):
    bridge = servers(200, OK)
    provider = servers(200, OK)
    config = CopilotAccess.apply(copilot_db(), make_config(bridge.url, provider.url), USER)

    out = executor(config).runConcurrentRound({
        'a': state(agent('Writer', 'claude', 'claude-opus-6')),
        'b': state(agent('Editor', 'gemini', None)),
        'c': state(agent('Checker', 'glm', 'kimi-k3')),
    })

    assert out['a']['success'] is True
    assert out['b']['parsed']['text'] == 'done'
    assert provider.requests == [], 'no request reached a provider'
    assert len(bridge.requests) == 3
    # The node's model verbatim; the named provider's own when the node has none.
    assert sorted(r['body']['model'] for r in bridge.requests) == ['claude-opus-6', 'gemini-4-hydrogen', 'kimi-k3']
    for r in bridge.requests:
        assert r['path'] == '/v1/chat/completions'
        assert r['auth'] is None, 'no key is sent to the bridge'


def test_parallel_round_without_a_model_refuses_rather_than_guess(servers):
    bridge = servers(200, OK)
    config = CopilotAccess.apply(copilot_db(), {'copilot_bridge_url': bridge.url}, USER)
    out = executor(config).runConcurrentRound({'a': state(agent('Writer', 'never-configured', None))})
    assert out['a']['success'] is False
    assert 'never-configured' in out['a']['error']
    assert bridge.requests == []


def test_parallel_round_bridge_down_is_not_connected():
    config = CopilotAccess.apply(copilot_db(), make_config(closed_port_url()), USER)
    out = executor(config).runConcurrentRound({'a': state(agent('Writer', 'claude', 'x'))})
    assert out['a']['error'] == CopilotAccess.NOT_CONNECTED


def test_parallel_round_for_keys_user_is_unchanged(servers):
    bridge = servers(200, OK)
    provider = servers(200, OK)
    out = executor(make_config(bridge.url, provider.url)).runConcurrentRound({
        'c': state(agent('Checker', 'glm', 'glm-5.2')),
    })
    assert out['c']['success'] is True
    assert bridge.requests == []
    assert provider.requests[0]['auth'] == 'Bearer z-real'


def test_runner_direct_request_goes_to_the_bridge():
    config = CopilotAccess.apply(copilot_db(), make_config('http://bridge:8792', 'https://provider.example'), USER)
    runner = dispatcher_runner(plain_db(), config, object())
    req = runner._buildAgentLLMRequest(agent('Writer', 'claude', 'claude-opus-6'), 'go')
    assert req['url'] == 'http://bridge:8792/v1/chat/completions'
    assert req['payload']['model'] == 'claude-opus-6'
    assert [h for h in req['headers'] if str(h).startswith('Authorization')] == []


# ── Callers pass the user ──────────────────────────────────────────────

def test_chat_config_follows_the_user():
    c = ChatController(copilot_db(), make_config('http://bridge:8792'))
    apply = c._applyDatabaseProviderSettings
    assert CopilotAccess.isActive(apply(make_config('http://bridge:8792'), str(USER))) is True
    assert CopilotAccess.isActive(apply(make_config('http://bridge:8792'), str(OTHER))) is False
    assert CopilotAccess.isActive(apply(make_config('http://bridge:8792'), 'demo-user')) is False


def test_memory_extraction_goes_through_copilot(servers):
    reply = json.dumps({'id': 'x', 'object': 'chat.completion', 'choices': [{'index': 0, 'message': {
        'role': 'assistant',
        'content': '{"memory_additions":["Works on SynergyAI"],"user_additions":[],"reason":"project"}',
    }, 'finish_reason': 'stop'}]})
    bridge = servers(200, reply)
    anthropic = servers(200, '{"content":[{"text":"{}"}]}')
    db = copilot_db()
    keys = make_config(bridge.url, anthropic.url)

    updater = ChatController._memoryUpdater(db, CopilotAccess.apply(db, keys, USER))
    out = updater.extractor().extract('claude-haiku-4-5-20251001', '', '', 'I work on SynergyAI every day.', 'Noted.')

    assert out['memory_additions'] == ['Works on SynergyAI']
    assert len(bridge.requests) == 1
    sent = bridge.requests[0]
    assert sent['path'] == '/v1/chat/completions'
    assert sent['body']['model'] == 'claude-haiku-4-5-20251001', 'the memory model verbatim'
    assert sent['auth'] is None
    assert sent['x_api_key'] is None
    assert anthropic.requests == [], 'nothing reaches Anthropic'

    # A keys user keeps Claude with its key.
    updater = ChatController._memoryUpdater(db, keys)
    updater.extractor().extract('claude-haiku-4-5-20251001', '', '', 'I work on SynergyAI every day.', 'Noted.')
    assert anthropic.requests[0]['x_api_key'] == 'sk-ant-real'
    assert anthropic.requests[0]['path'] == '/v1/messages'


def test_memory_update_without_a_model_is_skipped():
    class SettingsRowDb(SpyDb):
        """The settings row (MySQL DDL in the repository, so a fake Db): enabled, no model."""

        def fetch_one(self, sql, params=None):
            self.sql.append(sql)
            return {'auto_update_enabled': 1, 'auto_update_model': ''}

    class Updater(MemoryAutoUpdater):
        extracted = False

        def extractor(self):
            self.extracted = True
            return super().extractor()

    updater = Updater(SettingsRowDb(), '', 'http://127.0.0.1:9/v1', '/chat/completions', MemoryExtractor.FORMAT_OPENAI)
    assert updater.run(USER, 's', 'I work on SynergyAI every day.', 'Noted.') is None
    assert updater.extracted is False, 'no call with a guessed model'


def _recording_updater(copilot_model):
    class SettingsRowDb(SpyDb):
        """Enabled, with the Claude memory model."""

        def fetch_one(self, sql, params=None):
            self.sql.append(sql)
            return {'auto_update_enabled': 1, 'auto_update_model': 'claude-haiku-4-5-20251001'}

    class Recorder:
        def __init__(self):
            self.sent = []

        def extract(self, model, *rest):
            self.sent.append(model)
            return None

        def close(self):
            pass

    rec = Recorder()

    class Updater(MemoryAutoUpdater):
        extracted = False

        def extractor(self):
            self.extracted = True
            return rec

    updater = Updater(SettingsRowDb(), '', 'http://127.0.0.1:9/v1', '/chat/completions',
                      MemoryExtractor.FORMAT_OPENAI, copilot_model)
    return updater, rec


def test_copilot_memory_update_sends_the_users_copilot_model():
    updater, rec = _recording_updater('gpt-5-mini')
    updater.run(USER, 's', 'I work on SynergyAI every day.', 'Noted.')
    assert rec.sent == ['gpt-5-mini'], 'not the memory-settings Claude model'


def test_copilot_memory_update_without_a_selected_model_makes_no_call():
    for none in (None, ''):
        updater, rec = _recording_updater(none)
        assert updater.run(USER, 's', 'I work on SynergyAI every day.', 'Noted.') is None
        assert updater.extracted is False and rec.sent == []


def test_memory_updater_for_a_copilot_user_carries_the_selected_model():
    db = copilot_db('CREATE TABLE user_model_selections (user_id INTEGER, provider TEXT, model TEXT)')
    db.execute(f"INSERT INTO user_model_selections VALUES ({USER}, 'copilot', 'gpt-5-mini')")
    cfg = CopilotAccess.apply(db, make_config('http://bridge:8792'), USER)
    assert ChatController._memoryUpdater(db, cfg, USER).model == 'gpt-5-mini'


def test_requested_copilot_provider_gets_the_executor():
    db = copilot_db('CREATE TABLE system_llm_settings (provider_key TEXT, api_format TEXT, enabled INTEGER,'
                    ' sort_order INTEGER)')
    db.execute("INSERT INTO system_llm_settings VALUES ('claude', 'anthropic', 1, 1)")
    c = ChatController(db, {})
    llm = AIPortfolioAssistant(CopilotAccess.apply(db, make_config('http://bridge:8792'), USER)).getLLMManager()
    executor_ = object()

    c._setExecutorOnProviders(llm, executor_, 'copilot')

    assert llm.getProvider('copilot').functionExecutor is executor_
    assert llm.getProvider('claude').functionExecutor is executor_, 'the enabled providers still get it'


def test_workflow_runners_follow_the_run_user():
    db = copilot_db()
    wf = WorkflowController(db, make_config('http://bridge:8792'))
    try:
        before = wf.graphWorkflowRunner
        assert CopilotAccess.isActive(before.config) is False, 'no user yet'

        wf._followRunUser(OTHER)
        assert wf.graphWorkflowRunner is before, 'a keys user keeps the runners'

        wf._followRunUser(USER)
        assert CopilotAccess.isActive(wf.graphWorkflowRunner.config) is True
        assert CopilotAccess.isActive(wf.graphWorkflowRunner.agentRunner.config) is True
        assert CopilotAccess.isActive(wf.workflowRunner.config) is True
    finally:
        wf.assistant.close()


def test_scheduled_runs_use_each_schedules_user():
    seen = []

    class Workflows:
        def findById(self, id_, includeGraph=False):
            w = Workflow({'id': id_, 'name': 'W', 'user_id': 1})
            return w

    class GraphRepo:
        def getNodes(self, id_):
            return []

    class Linear:
        def run(self, *a):
            return {'success': True}

    def runnersFor(userId):
        seen.append(userId)
        return object(), Linear()

    run = ScheduleTick.workflowRunnerPerUser(Workflows(), GraphRepo(), runnersFor)
    run({'workflow_id': 1, 'user_id': USER})
    run({'workflow_id': 2, 'user_id': OTHER})
    assert seen == [USER, OTHER]


def test_runners_per_user_build_on_each_users_config():
    """Python-only: the per-user factory applies each user's Copilot choice and reuses a user's pair."""
    db = copilot_db()
    runnersFor = ScheduleTick.runnersPerUser(db, make_config('http://bridge:8792'))
    try:
        graphMine, linearMine = runnersFor(USER)
        graphOther, _ = runnersFor(OTHER)
        assert CopilotAccess.isActive(graphMine.config) is True
        assert CopilotAccess.isActive(linearMine.config) is True
        assert CopilotAccess.isActive(graphOther.config) is False
        assert runnersFor(USER)[0] is graphMine
    finally:
        runnersFor.close()


def test_playbook_round_goes_to_the_bridge(servers):
    bridge = servers(200, OK)
    provider = servers(200, OK)
    db = copilot_db()
    client = WorkflowLlmClient({'agent_provider': 'claude', 'model': 'claude-opus-6'},
                               make_config(bridge.url, provider.url), db, USER)
    out = client([{'role': 'user', 'content': 'go'}], [])
    assert out['text'] == 'done'
    assert provider.requests == []
    assert bridge.requests[0]['body']['model'] == 'claude-opus-6'


def test_playbook_node_model_calls_follow_the_run_user(servers, tmp_path):
    bridge = servers(200, OK)
    provider = servers(200, OK)
    robot = 99
    pdo = plain_db(
        "CREATE TABLE playbook_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INT, playbook_title TEXT,"
        " document TEXT, status TEXT DEFAULT 'pending', requester TEXT, variables TEXT, pending_gate TEXT,"
        " current_leg INT DEFAULT 0, coverage TEXT, created_at TEXT, updated_at TEXT, resolved_at TEXT)",
        "CREATE TABLE playbook_run_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT, direction TEXT,"
        " audience TEXT, text TEXT, sensitive INT DEFAULT 0, created_at TEXT)",
        "CREATE TABLE playbook_run_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT,"
        " author TEXT DEFAULT 'agent', text TEXT, created_at TEXT)",
        "CREATE TABLE playbook_run_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT, leg INT DEFAULT 0,"
        " seq INT, action_name TEXT, tool TEXT, args TEXT, outcome TEXT, result_summary TEXT, returned_ids TEXT,"
        " sensitive INT DEFAULT 0, duration_ms INT, created_at TEXT)",
        "CREATE TABLE playbook_run_gates (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INT, leg INT DEFAULT 0,"
        " kind TEXT, args TEXT, asked_of TEXT, opened_at TEXT, closed_at TEXT, decision TEXT, actor TEXT)",
    )
    CopilotAccess.choose(pdo, robot, True)   # the robot chose Copilot, the caller did not
    runner = PlaybookNodeRunner(
        config={**make_config(bridge.url, provider.url), 'workflow_runs_dir': str(tmp_path)},
        mcpFactory=lambda p, u: FakeMcpExecutor(),
        bridgeFactory=lambda emit: FakeNodeRunnerBridge(emit),
        pdoFactory=lambda: pdo,
    )
    playbook = {'title': 'T', 'trigger': {'kind': 'request', 'description': 't'},
                'instructions': '#Resolve Request.', 'actions_used': ['#Resolve Request'],
                'policy': {'writes_enabled': True}}

    # The caller (keys) runs the robot's workflow node: the model calls follow the robot.
    runner.run(USER, {'playbook': playbook, 'agent_provider': 'claude', 'model': 'claude-opus-6'},
               'Please help.', lambda e: None, False, robot)

    assert provider.requests == [], 'no provider call'
    assert bridge.requests != []
    assert bridge.requests[0]['body']['model'] == 'claude-opus-6'


def test_copilot_chat_without_a_model_uses_the_saved_model():
    db = copilot_db('CREATE TABLE user_model_selections (user_id INTEGER, provider TEXT, model TEXT)')
    db.execute(f"INSERT INTO user_model_selections VALUES ({USER}, 'copilot', 'gpt-5-mini')")
    c = ChatController(db, make_config('http://bridge:8792'))
    assert c._savedCopilotModel('copilot', str(USER)) == 'gpt-5-mini'
    assert c._savedCopilotModel('claude', str(USER)) is None, 'other providers keep their own model'
    assert c._savedCopilotModel('copilot', str(OTHER)) is None, 'no saved model: still refused later, never guessed'


def test_node_outputs_name_copilot_as_the_provider():
    config = CopilotAccess.apply(copilot_db(), make_config('http://127.0.0.1:9'), USER)
    runner = dispatcher_runner(SpyDb(), config, ModelRoutes('Sales'))
    assert runner._answeredBy({'type': 'agent', 'provider': 'claude'})['provider'] == 'copilot'
    assert 'provider' not in runner._answeredBy({'type': 'start'})
    keys = dispatcher_runner(SpyDb(), make_config('http://127.0.0.1:9'), ModelRoutes('Sales'))
    assert keys._answeredBy({'type': 'agent', 'provider': 'claude'})['provider'] == 'claude', 'keys runs unchanged'


def test_chat_without_a_provider_gets_an_explained_error():
    import inspect
    from app import ai_portfolio_assistant
    from app.controllers import chat_controller
    src = inspect.getsource(chat_controller)
    assert src.count("raise ProviderException.explained('', self.NO_PROVIDER_MESSAGE, 400)") == 2, 'streaming and non-streaming chat'
    assert 'choose GitHub Copilot' in ChatController.NO_PROVIDER_MESSAGE
    assert '.env' not in ChatController.NO_PROVIDER_MESSAGE
    assert 'sendError(' not in inspect.getsource(ai_portfolio_assistant), 'one error event per failed chat'
