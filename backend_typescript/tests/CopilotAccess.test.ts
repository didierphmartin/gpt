import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { installCopilotDb, COPILOT_SCHEMA, CopilotSqlite } from './support/copilotDb';
import { fakeServer, fixed, closedPortUrl, closeAll, chatAnswer } from './support/fakeHttp';
import { CopilotAccess, CopilotNoModelError } from '../src/Services/CopilotAccess';
import { UserProviderOverlay } from '../src/Services/UserProviderOverlay';
import { ProviderFactory } from '../src/Providers/ProviderFactory';
import { CustomProvider } from '../src/Providers/CustomProvider';
import { ProviderError } from '../src/Providers/OpenAICompatibleProvider';
import { config } from '../src/config/env';

/**
 * Twin of backend/tests/Unit/CopilotAccessTest.php. The per-user choice "GitHub Copilot": an enabled
 * user_api_keys row with provider 'copilot'. With it, every chat provider resolves to the copilot bridge,
 * the model stays the one the caller would have used, and nothing can fall back to a provider key.
 *
 * PHP routes inside LLMManager (routeAllTo); TS resolves one config per call (CopilotAccess.route,
 * UserProviderOverlay.resolveRouted): the same cases, asked of that seam.
 */

const USER = 7;
const ROBOT = 99;
let d: CopilotSqlite;
const saved = { url: (config as any).copilot_bridge_url, dev: config.copilot_dev_shared_signin, edition: config.edition };

/** The named providers (system_llm_settings rows the overlay reads), pointing at providerUrl. */
function seed(providerUrl = 'https://provider.example'): void {
  d.exec(`CREATE TABLE system_llm_settings (provider_key TEXT, display_name TEXT, api_key TEXT, model TEXT, base_url TEXT,
    chat_endpoint TEXT, api_format TEXT, protocol TEXT, max_tokens INTEGER, temperature REAL, system_prompt TEXT,
    streaming INTEGER, supports_tools INTEGER, enabled INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0)`);
  const ins = d.prepare(`INSERT INTO system_llm_settings (provider_key, api_key, model, base_url, api_format) VALUES (?, ?, ?, ?, ?)`);
  ins.run('claude', 'sk-ant-x', 'claude-sonnet-5.5', providerUrl, 'anthropic');
  ins.run('gemini', 'g', 'gemini-4-hydrogen', providerUrl, 'gemini');
  ins.run('glm', 'z', 'glm-5.2', providerUrl, 'openai');
}

beforeEach(() => {
  d = installCopilotDb(COPILOT_SCHEMA);
  d.exec(`INSERT INTO users (id, email, kind) VALUES (${USER}, 'me@x', 'user'), (${ROBOT}, 'robot@synergyai.invalid', 'service')`);
  // These tests exercise routing: Copilot is offered (developer opt-in; editions: CopilotSettingsRoutes).
  (config as any).copilot_dev_shared_signin = true;
  (config as any).edition = '';
  (config as any).copilot_bridge_url = 'http://127.0.0.1:8792';
});

afterEach(() => {
  (config as any).copilot_bridge_url = saved.url;
  (config as any).copilot_dev_shared_signin = saved.dev;
  (config as any).edition = saved.edition;
});

after(closeAll);

function rows(userId: number): any[] {
  return d.prepare('SELECT provider, api_key, enabled FROM user_api_keys WHERE user_id = ?').all(userId).map((r: any) => ({ ...r }));
}

test('not chosen leaves the call alone', async () => {
  assert.equal(await CopilotAccess.isChosen(USER), false);
  assert.equal(await CopilotAccess.route(USER, 'claude', null, 'x'), null);
  assert.equal(await CopilotAccess.route(null, 'claude', null, 'x'), null);
});

test('chosen gives the copilot provider config', async () => {
  await CopilotAccess.choose(USER, true);
  assert.equal(await CopilotAccess.isChosen(USER), true);
  const cfg = await CopilotAccess.route(USER, 'claude', null, 'claude-sonnet-5.5');
  assert.deepEqual(cfg, {
    provider_key: 'copilot', api_key: '', model: 'claude-sonnet-5.5', base_url: 'http://127.0.0.1:8792/v1',
    chat_endpoint: '/chat/completions', api_format: 'openai', max_tokens: 4096, temperature: 0.7, system_prompt: null,
    display_name: 'GitHub Copilot', streaming: true, supports_tools: true,
  });
  // Another user is not affected.
  assert.equal(await CopilotAccess.route(8, 'claude', null, 'x'), null);
});

test('a disabled row is not a choice', async () => {
  d.exec(`INSERT INTO user_api_keys (user_id, provider, api_key, enabled) VALUES (${USER}, 'copilot', '', 0)`);
  assert.equal(await CopilotAccess.isChosen(USER), false);
});

test('the overlay applies the choice last (applyDbSettings twin)', async () => {
  seed();
  await CopilotAccess.choose(USER, true);
  const routed = await UserProviderOverlay.resolveRouted('claude', USER);
  assert.equal(routed?.provider_key, 'copilot');
  assert.equal(routed?.model, 'claude-sonnet-5.5');
  // Without a user id: Copilot stays off.
  assert.equal((await UserProviderOverlay.resolveRouted('claude', null))?.provider_key, 'claude');
});

test('bridgeUrl prefers config, then env, then the default', () => {
  assert.equal(CopilotAccess.bridgeUrl({ copilot_bridge_url: 'http://copilot:8792/' }), 'http://copilot:8792');
  const prev = process.env.COPILOT_BRIDGE_URL;
  try {
    process.env.COPILOT_BRIDGE_URL = 'http://env:1';
    assert.equal(CopilotAccess.bridgeUrl({}), 'http://env:1');
    delete process.env.COPILOT_BRIDGE_URL;
    assert.equal(CopilotAccess.bridgeUrl({}), 'http://127.0.0.1:8792');
  } finally {
    if (prev === undefined) delete process.env.COPILOT_BRIDGE_URL;
    else process.env.COPILOT_BRIDGE_URL = prev;
  }
});

test('choose writes only that user outside individual; the robot follows in individual', async () => {
  await CopilotAccess.choose(USER, true, { edition: '' });
  assert.deepEqual(rows(USER), [{ provider: 'copilot', api_key: '', enabled: 1 }]);
  assert.deepEqual(rows(ROBOT), []);

  d.exec('DELETE FROM user_api_keys');
  await CopilotAccess.choose(USER, true, { edition: 'individual' });
  assert.equal(await CopilotAccess.isChosen(USER), true);
  assert.equal(await CopilotAccess.isChosen(ROBOT), true);

  // Choosing again is harmless; switching off removes both rows.
  await CopilotAccess.choose(USER, true, { edition: 'individual' });
  await CopilotAccess.choose(USER, false, { edition: 'individual' });
  assert.deepEqual(rows(USER), []);
  assert.deepEqual(rows(ROBOT), []);
});

test('choose off outside individual leaves the robot alone', async () => {
  await CopilotAccess.choose(USER, true, { edition: 'individual' });
  await CopilotAccess.choose(USER, false, { edition: 'corporate' });
  assert.equal(await CopilotAccess.isChosen(USER), false);
  assert.equal(await CopilotAccess.isChosen(ROBOT), true);
});

test('choose keeps the user\'s other keys', async () => {
  d.exec(`INSERT INTO user_api_keys (user_id, provider, api_key) VALUES (${USER}, 'claude', 'sk-x')`);
  await CopilotAccess.choose(USER, true);
  await CopilotAccess.choose(USER, false);
  assert.deepEqual(rows(USER), [{ provider: 'claude', api_key: 'sk-x', enabled: 1 }]);
});

test('every name routes to copilot and keeps the named provider\'s model', async () => {
  seed();
  await CopilotAccess.choose(USER, true);
  for (const [name, model] of [['claude', 'claude-sonnet-5.5'], ['gemini', 'gemini-4-hydrogen'], ['glm', 'glm-5.2']]) {
    const cfg = await UserProviderOverlay.resolveRouted(name, USER);
    assert.equal(cfg?.provider_key, 'copilot', name);
    assert.equal(cfg?.model, model, name);
    const impl = ProviderFactory.create(cfg!);
    assert.ok(impl instanceof CustomProvider);
    assert.equal((impl as any).baseUrl, 'http://127.0.0.1:8792/v1');
    assert.equal((impl as any).displayName, 'GitHub Copilot');
  }
  // The call's own model wins (AgentRunner / ChatController::agent setModel).
  assert.equal((await UserProviderOverlay.resolveRouted('claude', USER, 'gpt-6.1-terra'))?.model, 'gpt-6.1-terra');
});

test('no routing without copilot', async () => {
  seed();
  assert.equal((await UserProviderOverlay.resolveRouted('claude', USER))?.provider_key, 'claude');
  assert.equal(await UserProviderOverlay.resolveRouted('copilot', USER), null);
});

test('bridge down gives the not-connected message', async () => {
  (config as any).copilot_bridge_url = await closedPortUrl();
  await CopilotAccess.choose(USER, true);
  const p = ProviderFactory.create((await CopilotAccess.route(USER, 'claude', null, 'claude-sonnet-5.5'))!);
  await assert.rejects(p.chat({ message: 'hi', conversation_history: [] }), (e: any) => {
    assert.ok(e instanceof ProviderError);
    assert.equal(e.message, CopilotAccess.NOT_CONNECTED);
    return true;
  });
});

test('bridge signed out gives the not-connected message', async () => {
  const bridge = await fakeServer(fixed(401, '{"error":{"message":"not signed in"}}'));
  (config as any).copilot_bridge_url = bridge.url;
  seed();
  await CopilotAccess.choose(USER, true);
  const p = ProviderFactory.create((await UserProviderOverlay.resolveRouted('gemini', USER))!);
  await assert.rejects(p.chat({ message: 'hi', conversation_history: [] }), { message: CopilotAccess.NOT_CONNECTED });
});

test('a model not in the plan passes through with its text', async () => {
  const bridge = await fakeServer(fixed(400, '{"error":{"message":"model \\"claude-sonnet-4-5\\" is not in this Copilot plan","type":"invalid_request_error"}}'));
  (config as any).copilot_bridge_url = bridge.url;
  seed();
  await CopilotAccess.choose(USER, true);
  const p = ProviderFactory.create((await UserProviderOverlay.resolveRouted('claude', USER, 'claude-sonnet-4-5'))!);
  await assert.rejects(p.chat({ message: 'hi', conversation_history: [] }), (e: any) => {
    assert.equal(e.message, 'model "claude-sonnet-4-5" is not in this Copilot plan');
    assert.equal(e.code, 400);
    return true;
  });
});

test('a routed chat sends the caller\'s model verbatim, no key', async () => {
  const bridge = await fakeServer(chatAnswer('hello'));
  const provider = await fakeServer(chatAnswer('provider'));
  (config as any).copilot_bridge_url = bridge.url;
  seed(provider.url);
  await CopilotAccess.choose(USER, true);

  const last = () => bridge.requests[bridge.requests.length - 1];
  const r = await ProviderFactory.create((await UserProviderOverlay.resolveRouted('gemini', USER))!).chat({ message: 'hi', conversation_history: [] });
  assert.equal(r.text, 'hello');
  assert.equal(last().body.model, 'gemini-4-hydrogen');
  assert.equal(last().path, '/v1/chat/completions');
  assert.equal(last().auth, null, 'no key is sent to the bridge');

  await ProviderFactory.create((await UserProviderOverlay.resolveRouted('claude', USER, 'kimi-k3'))!).chat({ message: 'hi', conversation_history: [] });
  assert.equal(last().body.model, 'kimi-k3');
  // Not a leftover from the previous call.
  await ProviderFactory.create((await UserProviderOverlay.resolveRouted('claude', USER))!).chat({ message: 'hi', conversation_history: [] });
  assert.equal(last().body.model, 'claude-sonnet-5.5');
  assert.deepEqual(provider.requests, [], 'no request reached a provider');
});

test('a routed streamChat goes to copilot with the named model', async () => {
  const bridge = await fakeServer(chatAnswer('streamed'));
  (config as any).copilot_bridge_url = bridge.url;
  seed();
  await CopilotAccess.choose(USER, true);
  const chunks: string[] = [];
  const sse: any = { send: (ev: string, data: any) => { if (ev === 'chunk') chunks.push(data); }, isAborted: false };
  const r = await ProviderFactory.create((await UserProviderOverlay.resolveRouted('gemini', USER))!).streamChat({ message: 'hi', conversation_history: [] }, sse);
  assert.deepEqual(chunks, ['streamed']);
  assert.equal(r.provider, 'copilot');
  assert.equal(bridge.requests[0].body.model, 'gemini-4-hydrogen');
});

test('copilot by name without a model is refused; with one it goes verbatim', async () => {
  const bridge = await fakeServer(chatAnswer('ok'));
  (config as any).copilot_bridge_url = bridge.url;
  seed();
  await CopilotAccess.choose(USER, true);
  await assert.rejects(UserProviderOverlay.resolveRouted('copilot', USER), (e: any) => {
    assert.ok(e instanceof CopilotNoModelError);
    assert.match(e.message, /'copilot'/);
    return true;
  });
  assert.deepEqual(bridge.requests, []);
  await ProviderFactory.create((await UserProviderOverlay.resolveRouted('copilot', USER, 'grok-4.7'))!).chat({ message: 'hi', conversation_history: [] });
  assert.equal(bridge.requests[0].body.model, 'grok-4.7');
});

test('a routed call with no known model refuses rather than guess', async () => {
  seed();
  await CopilotAccess.choose(USER, true);
  await assert.rejects(UserProviderOverlay.resolveRouted('never-configured', USER), /never-configured/);
});

test('the messages are the global constraint texts', () => {
  assert.equal(CopilotAccess.NOT_CONNECTED, "GitHub Copilot isn't connected. Connect it in Settings → AI models.");
  assert.equal(CopilotAccess.NO_EMBEDDINGS, 'Not available with GitHub Copilot: Copilot does not offer embeddings.');
  assert.equal(CopilotAccess.NO_VOICE, 'Not available with GitHub Copilot: Copilot does not offer live voice.');
  assert.equal(CopilotAccess.NOT_AVAILABLE, 'GitHub Copilot is available in the individual edition.');
  assert.equal(CopilotAccess.NO_DECISION_PROVIDERS, 'Not available with GitHub Copilot: dispatchers route with their own model through Copilot.');
});
