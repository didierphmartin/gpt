import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import { installFakeDb, queries } from './support/fakeDb';
import { installCopilotDb, COPILOT_SCHEMA, CopilotSqlite } from './support/copilotDb';
import { fakeServer, fixed, closedPortUrl, closeAll, chatAnswer } from './support/fakeHttp';
import { CopilotAccess, CopilotRefusedError } from '../src/Services/CopilotAccess';
import { GraphWorkflowRunner } from '../src/AgentTeam/GraphWorkflowRunner';
import { AgentRunner } from '../src/AgentTeam/AgentRunner';
import { DispatchController } from '../src/Controllers/DispatchController';
import { VoiceController } from '../src/Controllers/VoiceController';
import { IngestionController } from '../src/Controllers/IngestionController';
import { VectorMcpStore } from '../src/AgentTeam/VectorMcpStore';
import { GeminiVoiceKey } from '../src/Services/GeminiVoiceKey';
import { ChatController } from '../src/Controllers/ChatController';
import { MemoryAutoUpdater } from '../src/AgentTeam/MemoryAutoUpdater';
import { MemoryExtractor } from '../src/AgentTeam/MemoryExtractor';
import { UserProviderOverlay } from '../src/Services/UserProviderOverlay';
import { WorkflowLlmClient } from '../src/Playbook/Adapters/WorkflowLlmClient';
import { PlaybookNodeRunner } from '../src/AgentTeam/PlaybookNodeRunner';
import { config } from '../src/config/env';

/**
 * Twin of backend/tests/Unit/CopilotRoutingTest.php: every call path follows the user's Copilot choice.
 * Dispatchers route with their own model (no decision provider), agent rounds (sequential and parallel:
 * both through AgentRunner here) and playbook rounds go to the bridge, embeddings and live voice are
 * refused, the memory updater goes through Copilot.
 */

const USER = 7;
const OTHER = 8;
const ROBOT = 99;
const saved = { url: (config as any).copilot_bridge_url, dev: config.copilot_dev_shared_signin, edition: config.edition };
const NOT_IN_PLAN = '{"error":{"message":"model \\"claude-sonnet-4-5\\" is not in this Copilot plan","type":"invalid_request_error"}}';

let d: CopilotSqlite;

beforeEach(() => {
  (config as any).copilot_dev_shared_signin = true;
  (config as any).edition = '';
  (config as any).copilot_bridge_url = 'http://127.0.0.1:9';
});

afterEach(() => {
  (config as any).copilot_bridge_url = saved.url;
  (config as any).copilot_dev_shared_signin = saved.dev;
  (config as any).edition = saved.edition;
});

after(closeAll);

/** users 7 (chose Copilot) and 8 (provider keys); named providers claude/gemini/glm pointing at providerUrl. */
async function copilotDb(providerUrl = 'http://127.0.0.1:9'): Promise<void> {
  d = installCopilotDb(COPILOT_SCHEMA + `
    CREATE TABLE system_llm_settings (provider_key TEXT, display_name TEXT, api_key TEXT, model TEXT, base_url TEXT,
      chat_endpoint TEXT, api_format TEXT, protocol TEXT, max_tokens INTEGER, temperature REAL, system_prompt TEXT,
      streaming INTEGER, supports_tools INTEGER, enabled INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0);`);
  d.exec(`INSERT INTO users (id, email, role, kind) VALUES (${USER}, 'me@x', 'user', 'user'), (${OTHER}, 'you@x', 'user', 'user'), (${ROBOT}, 'r@x', 'robot', 'service')`);
  const ins = d.prepare('INSERT INTO system_llm_settings (provider_key, api_key, model, base_url, chat_endpoint, api_format) VALUES (?, ?, ?, ?, ?, ?)');
  ins.run('claude', 'sk-ant-real', 'claude-sonnet-5.5', providerUrl, '', 'anthropic');
  ins.run('gemini', 'g-real', 'gemini-4-hydrogen', providerUrl, '', 'gemini');
  ins.run('glm', 'z-real', 'glm-5.2', providerUrl, '/v1/chat/completions', 'openai');
  await CopilotAccess.choose(USER, true);
}

function ctx(userId: number | null, body: Record<string, any> = {}, extra: Record<string, any> = {}): any {
  return { method: 'POST', uri: '/', headers: {}, query: {}, body, user_id: userId, auth_type: 'jwt', params: {}, remote_addr: '', ...extra };
}

// ── Dispatchers ──────────────────────────────────────────────────────────

/** A database that only knows user 7 chose Copilot; every query is recorded (spy PDO twin). */
function spyDb(): void {
  installFakeDb((sql, params) => (sql.includes('user_api_keys') && params.includes(USER) && params.includes('copilot') ? [{ one: 1 }] : []));
}

function dispatcher(): { runner: any; made: () => number; recorded: any[] } {
  const runner: any = new GraphWorkflowRunner({ workflow_runs_dir: os.tmpdir() });
  let made = 0;
  const recorded: any[] = [];
  runner.makeDecisionRouter = () => (made++, null);
  runner.recordDecisionUsage = async (...a: any[]) => void recorded.push(a);
  return { runner, made: () => made, recorded };
}

const ROUTER = (settings: Record<string, any>) => ({ name: 'Router', description: '', settings });
const TARGETS = [{ id: 2, name: 'Billing' }, { id: 3, name: 'Sales' }];

test('a dispatcher routes with its model under Copilot (routing_mode kept, no decision provider)', async () => {
  spyDb();
  const { runner, made, recorded } = dispatcher();
  const agent = ROUTER({ routing_mode: 'jev' });
  const out = await runner.routeWithDecisionModel({ id: 1 }, agent, null, USER, 'I was charged twice.', TARGETS);
  assert.equal(out, null, 'the model routes');
  assert.equal(made(), 0, 'no decision router is made');
  assert.deepEqual(recorded, [], 'no decision usage');
  assert.equal(agent.settings.routing_mode, 'jev', 'the stored setting is kept');
  for (const q of queries) {
    assert.ok(!q.sql.includes('packages') && !q.sql.includes('api_format') && !q.sql.includes('system_llm_settings'), q.sql);
  }
});

test('an unset dispatcher routes with its model under Copilot', async () => {
  spyDb();
  const { runner, made } = dispatcher();
  assert.equal(await runner.routeWithDecisionModel({ id: 1 }, ROUTER({}), null, USER, 'x', TARGETS), null);
  assert.equal(made(), 0);
  assert.deepEqual(queries.filter((q) => q.sql.includes('packages') || q.sql.includes('api_format')), []);
});

test('decision keys untouched for a keys user', async () => {
  spyDb();
  const { runner } = dispatcher();
  const out = await runner.routeWithDecisionModel({ id: 1 }, ROUTER({ routing_mode: 'jev' }), null, OTHER, 'x', TARGETS);
  // Today's behaviour: the decision provider decides (here: no key, so it stops).
  assert.equal(out.provider, 'jev');
  assert.equal(out.halt_branches, true);
});

test('the dispatch route endpoint refuses a Copilot user', async () => {
  await copilotDb();
  const r = await new DispatchController().route(ctx(USER, { provider: 'jev', request: 'hi', targets: [{ id: 1, name: 'A' }], question: 'q' }));
  assert.equal(r.success, false);
  assert.equal(r.error, CopilotAccess.NO_DECISION_PROVIDERS);
  assert.equal(r.code, 'COPILOT_NO_DECISION_PROVIDERS');
  assert.equal(r.status_code, 403);
});

// ── Voice and embeddings ─────────────────────────────────────────────────

test('voice is refused for a Copilot user, key or not', async () => {
  await copilotDb();
  await assert.rejects(GeminiVoiceKey.resolve(USER), (e: any) => e instanceof CopilotRefusedError && e.message === CopilotAccess.NO_VOICE);
  // Another user (keys) is not affected; the user-less lookups neither (here: the admin's Gemini key).
  assert.equal(await GeminiVoiceKey.resolve(OTHER), 'g-real');
  assert.equal(await GeminiVoiceKey.resolve(null), 'g-real');
});

test('the voice controller says why for a Copilot user', async () => {
  await copilotDb();
  const c = new VoiceController({ ...config, gemini_voice: { ...config.gemini_voice, api_key: 'env' }, grok_voice: { ...config.grok_voice, api_key: 'env' } });
  for (const provider of ['gemini', 'grok']) {
    const cfg = await c.getConfig(ctx(USER, {}, { query: { provider } }));
    assert.equal(cfg.config.available, false, provider);
    assert.equal(cfg.config.unavailable_reason, CopilotAccess.NO_VOICE, provider);
    const tok = await c.getEphemeralToken(ctx(USER, { provider }));
    assert.equal(tok.success, false, provider);
    assert.equal(tok.error, CopilotAccess.NO_VOICE, provider);
    assert.equal(tok.code, 'COPILOT_NO_VOICE');
    assert.equal(tok.status_code, 403);
  }
  // A keys user still sees the server's grok key.
  assert.equal((await c.getConfig(ctx(OTHER, {}, { query: { provider: 'grok' } }))).config.available, true);
});

test('ingestion is refused for a Copilot user', async () => {
  await copilotDb();
  const c = new IngestionController();
  const store = { store: 'mcp:1', collection: 'c', provider: 'qdrant' };
  const p = { params: { id: '5' } };
  for (const r of [
    await c.storeFind(ctx(USER, { vectorstore: store, query: 'q' }, p)),
    await c.storeChunks(ctx(USER, { vectorstore: store, loader: { path: '/x' } }, p)),
    await c.runStart(ctx(USER, { vectorstore: store, loader: { path: '/x' } }, p)),
    // The compiled ingestion program embeds too: refused before any script is written.
    await c.compile(ctx(USER, { vectorstore: store, loader: { path: '/x' } }, p)),
  ]) {
    assert.equal(r.success, false);
    assert.equal(r.error, CopilotAccess.NO_EMBEDDINGS);
    assert.equal(r.code, 'COPILOT_NO_EMBEDDINGS');
    assert.equal(r.status_code, 403);
  }
});

test('the vector store refuses for a Copilot user', async () => {
  let called = false;
  const vs = new VectorMcpStore(async () => ((called = true), {}), true);
  for (const call of [() => vs.store(1, ['text'], {}), () => vs.find(1, 'q', {})]) {
    await assert.rejects(call(), (e: any) => e instanceof CopilotRefusedError && e.message === CopilotAccess.NO_EMBEDDINGS);
  }
  assert.equal(called, false, 'the vector MCP is never called');
});

// ── Agent rounds (sequential and parallel go through AgentRunner) ────────

function agent(name: string, provider: string, model: string | null): any {
  return { id: null, user_id: USER, name, provider, model, instructions: 'Write.', settings: {} };
}

test('agent rounds go to the bridge only, with the node\'s model', async () => {
  const bridge = await fakeServer(chatAnswer('done'));
  const provider = await fakeServer(chatAnswer('done'));
  await copilotDb(provider.url);
  (config as any).copilot_bridge_url = bridge.url;
  const runner: any = new AgentRunner();
  const outs = await Promise.all([
    agent('Writer', 'claude', 'claude-opus-6'), agent('Editor', 'gemini', null), agent('Checker', 'glm', 'kimi-k3'),
  ].map(async (a) => (await runner.resolveProvider(a, USER)).chat({ message: 'go', conversation_history: [] })));
  assert.deepEqual(outs.map((o) => o.text), ['done', 'done', 'done']);
  assert.deepEqual(provider.requests, [], 'no request reached a provider');
  assert.deepEqual(bridge.requests.map((r) => r.body.model).sort(), ['claude-opus-6', 'gemini-4-hydrogen', 'kimi-k3']);
  for (const r of bridge.requests) {
    assert.equal(r.path, '/v1/chat/completions');
    assert.equal(r.auth, null, 'no key is sent to the bridge');
  }
});

test('an agent round with an output schema through Copilot is refused, naming Copilot', async () => {
  const bridge = await fakeServer(chatAnswer('done'));
  await copilotDb();
  (config as any).copilot_bridge_url = bridge.url;
  const runner: any = new AgentRunner();
  runner.createExecution = async () => 1;
  runner.completeExecution = async () => {};
  runner.failExecution = async () => {};
  runner.setupFunctionExecutor = async () => [];
  const out = await runner.run(agent('Writer', 'claude', 'claude-opus-6'), 'go', [], USER,
    { output_schema: { name: 'memo', description: '', strict: true, schema: { type: 'object', properties: {} } } });
  assert.equal(out.success, false);
  assert.equal(out.error, "Claude runs through GitHub Copilot here, which can't apply an output schema. "
    + "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.");
  assert.deepEqual(bridge.requests, [], 'the bridge is never asked');
});

test('an agent round without a model refuses rather than guess', async () => {
  await copilotDb();
  await assert.rejects((new AgentRunner() as any).resolveProvider(agent('Writer', 'never-configured', null), USER), /never-configured/);
});

test('an agent round with the bridge down is not connected', async () => {
  await copilotDb();
  (config as any).copilot_bridge_url = await closedPortUrl();
  const p = await (new AgentRunner() as any).resolveProvider(agent('Writer', 'claude', 'x'), USER);
  await assert.rejects(p.chat({ message: 'go', conversation_history: [] }), { message: CopilotAccess.NOT_CONNECTED });
});

test('agent rounds for a keys user are unchanged', async () => {
  const bridge = await fakeServer(chatAnswer('done'));
  const provider = await fakeServer(chatAnswer('done'));
  await copilotDb(provider.url);
  (config as any).copilot_bridge_url = bridge.url;
  const p = await (new AgentRunner() as any).resolveProvider(agent('Checker', 'glm', 'glm-5.2'), OTHER);
  await p.chat({ message: 'go', conversation_history: [] });
  assert.deepEqual(bridge.requests, []);
  assert.equal(provider.requests[0].auth, 'Bearer z-real');
});

test('a model not in the plan names the model', async () => {
  const bridge = await fakeServer(fixed(400, NOT_IN_PLAN));
  await copilotDb();
  (config as any).copilot_bridge_url = bridge.url;
  const p = await (new AgentRunner() as any).resolveProvider(agent('Writer', 'claude', 'claude-sonnet-4-5'), USER);
  await assert.rejects(p.chat({ message: 'go', conversation_history: [] }), /claude-sonnet-4-5/);
});

// ── Callers pass the user ────────────────────────────────────────────────

test('the chat config follows the user', async () => {
  await copilotDb();
  assert.equal((await UserProviderOverlay.resolveRouted('claude', USER))?.provider_key, 'copilot');
  assert.equal((await UserProviderOverlay.resolveRouted('claude', OTHER))?.provider_key, 'claude');
  assert.equal((await UserProviderOverlay.resolveRouted('claude', CopilotAccess.userId('demo-user')))?.provider_key, 'claude');
});

test('memory extraction goes through Copilot', async () => {
  const reply = JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: {
    role: 'assistant', content: '{"memory_additions":["Works on SynergyAI"],"user_additions":[],"reason":"project"}',
  }, finish_reason: 'stop' }] });
  const bridge = await fakeServer(fixed(200, reply));
  const anthropic = await fakeServer(fixed(200, '{"content":[{"text":"{}"}]}'));
  await copilotDb(anthropic.url);
  (config as any).copilot_bridge_url = bridge.url;

  const updater = await ChatController.memoryUpdater(USER);
  const out = await updater!.extractor().extract('claude-haiku-4-5-20251001', '', '', 'I work on SynergyAI every day.', 'Noted.');
  assert.deepEqual(out?.memory_additions, ['Works on SynergyAI']);
  assert.equal(bridge.requests.length, 1);
  assert.equal(bridge.requests[0].path, '/v1/chat/completions');
  assert.equal(bridge.requests[0].body.model, 'claude-haiku-4-5-20251001', 'the memory model verbatim');
  assert.equal(bridge.requests[0].auth, null);
  assert.equal(bridge.requests[0].x_api_key, null);
  assert.deepEqual(anthropic.requests, [], 'nothing reaches Anthropic');

  // A keys user keeps Claude with its key.
  const keys = await ChatController.memoryUpdater(OTHER);
  await keys!.extractor().extract('claude-haiku-4-5-20251001', '', '', 'I work on SynergyAI every day.', 'Noted.');
  assert.equal(anthropic.requests[0].x_api_key, 'sk-ant-real');
  assert.equal(anthropic.requests[0].path, '/v1/messages');
});

test('a memory update without a model is skipped', async () => {
  let extracted = false;
  const store: any = { getSettings: async () => ({ enabled: true, model: '' }), getBoth: async () => ({}), setScope: async () => {}, logEvent: async () => {} };
  const extractor: any = { extract: async () => ((extracted = true), null) };
  const updater = new MemoryAutoUpdater('', 'http://127.0.0.1:9/v1', '/chat/completions', store, extractor, MemoryExtractor.FORMAT_OPENAI);
  assert.equal(await updater.run(USER, 's', 'I work on SynergyAI every day.', 'Noted.'), null);
  assert.equal(extracted, false, 'no call with a guessed model');
});

function recordingUpdater(copilotModel: string | null) {
  const sent: string[] = [];
  const store: any = { getSettings: async () => ({ enabled: true, model: 'claude-haiku-4-5-20251001' }), getBoth: async () => ({}), setScope: async () => {}, logEvent: async () => {} };
  const extractor: any = { extract: async (model: string) => (sent.push(model), null) };
  const updater = new MemoryAutoUpdater('', 'http://127.0.0.1:9/v1', '/chat/completions', store, extractor, MemoryExtractor.FORMAT_OPENAI, copilotModel);
  return { updater, sent };
}

test('a Copilot memory update sends the user\'s Copilot model', async () => {
  const { updater, sent } = recordingUpdater('gpt-5-mini');
  await updater.run(USER, 's', 'I work on SynergyAI every day.', 'Noted.');
  assert.deepEqual(sent, ['gpt-5-mini'], 'not the memory-settings Claude model');
});

test('a Copilot memory update without a selected model makes no call', async () => {
  for (const none of [null, '']) {
    const { updater, sent } = recordingUpdater(none);
    assert.equal(await updater.run(USER, 's', 'I work on SynergyAI every day.', 'Noted.'), null);
    assert.deepEqual(sent, []);
  }
});

test('the memory updater for a Copilot user carries the selected model', async () => {
  await copilotDb();
  d.exec(`INSERT INTO user_model_selections VALUES (${USER}, 'copilot', 'gpt-5-mini', NULL)`);
  const updater = await ChatController.memoryUpdater(USER);
  assert.equal((updater as any).model, 'gpt-5-mini');
});

test('a playbook round goes to the bridge', async () => {
  const bridge = await fakeServer(chatAnswer('done'));
  const provider = await fakeServer(chatAnswer('done'));
  await copilotDb(provider.url);
  (config as any).copilot_bridge_url = bridge.url;
  const client = new WorkflowLlmClient({ agent_provider: 'claude', model: 'claude-opus-6' }, undefined, USER);
  const out = await client.invoke([{ role: 'user', content: 'go' }], []);
  assert.equal(out.text, 'done');
  assert.deepEqual(provider.requests, []);
  assert.equal(bridge.requests[0].body.model, 'claude-opus-6');
});

test('a playbook node\'s model calls follow the run\'s user', async () => {
  const bridge = await fakeServer(chatAnswer('done'));
  const provider = await fakeServer(chatAnswer('done'));
  await copilotDb(provider.url);
  await CopilotAccess.choose(USER, false);
  await CopilotAccess.choose(ROBOT, true); // the robot chose Copilot, the caller did not
  (config as any).copilot_bridge_url = bridge.url;
  const runner: any = new PlaybookNodeRunner({ workflow_runs_dir: os.tmpdir() });
  // The caller (keys) runs the robot's workflow node: the model calls follow the robot.
  const llm = runner.defaultLlm({ agent_provider: 'claude', model: 'claude-opus-6' }, ROBOT);
  await llm([{ role: 'user', content: 'go' }], []);
  assert.deepEqual(provider.requests, [], 'no provider call');
  assert.equal(bridge.requests[0].body.model, 'claude-opus-6');
});

test('a Copilot chat without a model uses the saved model', async () => {
  await copilotDb();
  d.exec(`INSERT INTO user_model_selections VALUES (${USER}, 'copilot', 'gpt-5-mini', NULL)`);
  const c: any = new ChatController();
  assert.equal(await c.savedCopilotModel('copilot', USER), 'gpt-5-mini');
  assert.equal(await c.savedCopilotModel('claude', USER), null, 'other providers keep their own model');
  assert.equal(await c.savedCopilotModel('copilot', OTHER), null, 'no saved model: still refused later, never guessed');
});

test('node outputs name copilot as the provider', async () => {
  const runner: any = new GraphWorkflowRunner({ workflow_runs_dir: os.tmpdir() });
  runner.copilot = true;
  assert.equal(runner.answeredBy({ type: 'agent', provider: 'claude' }).provider, 'copilot');
  assert.equal('provider' in runner.answeredBy({ type: 'start' }), false);
  const keys: any = new GraphWorkflowRunner({ workflow_runs_dir: os.tmpdir() });
  assert.equal(keys.answeredBy({ type: 'agent', provider: 'claude' }).provider, 'claude', 'keys runs unchanged');
});

test('a chat without a provider gets an explained error, sent once', async () => {
  const fs = await import('fs');
  const src = fs.readFileSync(new URL('../src/Controllers/ChatController.ts', import.meta.url), 'utf8');
  assert.equal((src.match(/if \(!provider\) throw new Error\(ChatController\.NO_PROVIDER_MESSAGE\)/g) ?? []).length, 2, 'streaming and non-streaming chat');
  assert.ok(ChatController.NO_PROVIDER_MESSAGE.includes('choose GitHub Copilot'));
  assert.ok(!ChatController.NO_PROVIDER_MESSAGE.includes('.env'));
  assert.equal((src.match(/sse\.send\('error'/g) ?? []).length, 1, 'one error event per failed chat');
});
