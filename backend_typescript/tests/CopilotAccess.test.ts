import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { installCopilotDb, COPILOT_SCHEMA, CopilotSqlite, queries } from './support/copilotDb';
import { installFakeDb } from './support/fakeDb';
import { fakeServer, fixed, closedPortUrl, closeAll, chatAnswer } from './support/fakeHttp';
import { CopilotAccess, CopilotNoModelError, CopilotChoiceUnknownError } from '../src/Services/CopilotAccess';
import { RobotAccount } from '../src/Services/RobotAccount';
import { CopilotCompile } from '../src/AgentTeam/compiler/CopilotCompile';
import { handle } from '../src/Support/Http';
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

test('choose writes only that user\'s row', async () => {
  for (const edition of ['', 'individual', 'corporate']) {
    d.exec('DELETE FROM user_api_keys');
    (config as any).edition = edition;
    await CopilotAccess.choose(USER, true);
    assert.deepEqual(rows(USER), [{ provider: 'copilot', api_key: '', enabled: 1 }], edition);
    assert.deepEqual(rows(ROBOT), [], edition);
    // Choosing again is harmless; switching off removes the row.
    await CopilotAccess.choose(USER, true);
    await CopilotAccess.choose(USER, false);
    assert.deepEqual(rows(USER), [], edition);
  }
});

/** The person but no robot yet, and what RobotAccount.ensure() writes. */
function dbWithoutRobot(): void {
  d = installCopilotDb(`
    CREATE TABLE user_api_keys (user_id INTEGER NOT NULL, provider TEXT NOT NULL, api_key TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (user_id, provider));
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, first_name TEXT, last_name TEXT,
      password TEXT, provider TEXT, role TEXT, kind TEXT, email_verified INTEGER);
    CREATE TABLE packages (role TEXT, name TEXT, builtin INTEGER, capabilities TEXT);
    INSERT INTO users (id, email, kind) VALUES (${USER}, 'me@x', 'user');`);
}

test('a robot created after the choice follows the person on the individual edition', async () => {
  (config as any).copilot_dev_shared_signin = false;
  const individual = { edition: 'individual' };
  dbWithoutRobot();
  await CopilotAccess.choose(USER, true);
  const robot = await RobotAccount.ensure();

  assert.equal(await CopilotAccess.isRouted(robot, individual), true);
  assert.deepEqual(rows(robot), [], 'derived, never copied');
  assert.equal((await CopilotAccess.route(robot, 'claude', null, 'claude-opus-6', individual))?.provider_key, 'copilot');

  await CopilotAccess.choose(USER, false);
  assert.equal(await CopilotAccess.isRouted(robot, individual), false);
});

test('the robot never derives outside the individual edition', async () => {
  dbWithoutRobot();
  await CopilotAccess.choose(USER, true);
  const robot = await RobotAccount.ensure();
  // Developer opt-in: Copilot is offered, but the robot has no choice of its own.
  for (const edition of ['', 'corporate']) {
    assert.equal(await CopilotAccess.isRouted(robot, { edition, copilot_dev_shared_signin: true }), false, edition);
  }
  assert.equal(await CopilotAccess.isRouted(USER, { edition: 'corporate', copilot_dev_shared_signin: true }), true);
});

/** Every read of the Copilot choice (user_api_keys) fails; other queries answer nothing. */
function failingDb(): void {
  installFakeDb((text) => {
    if (/user_api_keys/.test(text)) throw new Error('connect ECONNREFUSED 127.0.0.1:3306');
    return [];
  });
}

async function assertChoiceUnknown(call: () => Promise<unknown>): Promise<void> {
  await assert.rejects(call, (e: any) => {
    assert.ok(e instanceof CopilotChoiceUnknownError);
    assert.equal(e.message, "Couldn't read your AI-model choice (GitHub Copilot or provider keys). Try again in a moment.");
    assert.deepEqual(e.response(), { success: false, error: e.message, code: 'COPILOT_CHOICE_UNKNOWN', status_code: 503 });
    return true;
  });
}

test('an unreadable choice fails closed', async () => {
  (config as any).copilot_dev_shared_signin = false;
  const individual = { edition: 'individual' };
  failingDb();
  await assertChoiceUnknown(() => CopilotAccess.isRouted(USER, individual));
  await assertChoiceUnknown(() => CopilotAccess.route(USER, 'claude', null, 'x', individual));
  await assertChoiceUnknown(() => CopilotAccess.refuseIfChosen(USER, CopilotAccess.NO_VOICE, individual));
  await assertChoiceUnknown(() => CopilotCompile.mode(5, USER, individual));
  (config as any).edition = 'individual';
  await assertChoiceUnknown(() => UserProviderOverlay.resolveRouted('copilot', USER, 'x'));
  // A guest has no choice to read.
  assert.equal(await CopilotAccess.route(null, 'claude', null, 'x', individual), null);
});

test('where Copilot is not offered the choice is never read', async () => {
  (config as any).copilot_dev_shared_signin = false;
  failingDb();
  for (const edition of ['', 'corporate']) {
    assert.equal(await CopilotAccess.route(USER, 'claude', null, 'x', { edition }), null);
    assert.equal(await CopilotAccess.isRouted(USER, { edition }), false);
    await CopilotAccess.refuseIfChosen(USER, CopilotAccess.NO_VOICE, { edition });
    assert.equal(await CopilotCompile.mode(5, USER, { edition }), 'keys');
  }
  assert.deepEqual(queries, []);
});

test('a config without edition reads GPT_EDITION from the environment', async () => {
  (config as any).copilot_dev_shared_signin = false;
  await CopilotAccess.choose(USER, true);
  const prev = process.env.GPT_EDITION;
  try {
    delete process.env.GPT_EDITION;
    assert.equal(await CopilotAccess.isRouted(USER, {}), false);
    process.env.GPT_EDITION = 'individual';
    assert.equal(await CopilotAccess.isRouted(USER, {}), true);
    // An explicit edition still wins.
    assert.equal(await CopilotAccess.isRouted(USER, { edition: '' }), false);
  } finally {
    if (prev === undefined) delete process.env.GPT_EDITION;
    else process.env.GPT_EDITION = prev;
  }
});

test('Http.handle answers an unreadable choice with a 503 and the message', async () => {
  let status = 0;
  let body: any = null;
  const res: any = { status(c: number) { status = c; return res; }, json(b: any) { body = b; return res; }, setHeader() {} };
  const req: any = { method: 'GET', path: '/', headers: {}, query: {}, body: {}, params: {}, socket: {} };
  await handle(async () => { throw new CopilotChoiceUnknownError(new Error('db gone')); })(req, res);
  assert.equal(status, 503);
  assert.deepEqual(body, { success: false, error: CopilotChoiceUnknownError.MESSAGE, code: 'COPILOT_CHOICE_UNKNOWN' });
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

test('a bridge error frame mid-stream is a provider error with the bridge message (review I3)', async () => {
  const role = JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
  const frames = (err: any) => () => ({ status: 200, type: 'text/event-stream', body: `data: ${role}\n\ndata: ${JSON.stringify({ error: err })}\n\n` });
  const sse: any = { send: () => {}, isAborted: false };
  seed();
  await CopilotAccess.choose(USER, true);

  let bridge = await fakeServer(frames({ message: 'You have exceeded your premium request allowance', type: 'api_error' }));
  (config as any).copilot_bridge_url = bridge.url;
  await assert.rejects(
    ProviderFactory.create((await UserProviderOverlay.resolveRouted('gemini', USER))!).streamChat({ message: 'hi', conversation_history: [] }, sse),
    (e: any) => e.message === 'You have exceeded your premium request allowance' && e.code === 502 && e.provider === 'copilot',
  );

  // A request error keeps its 400.
  bridge = await fakeServer(frames({ message: 'bad tool schema', type: 'invalid_request_error' }));
  (config as any).copilot_bridge_url = bridge.url;
  await assert.rejects(
    ProviderFactory.create((await UserProviderOverlay.resolveRouted('gemini', USER))!).streamChat({ message: 'hi', conversation_history: [] }, sse),
    (e: any) => e.message === 'bad tool schema' && e.code === 400,
  );
});

test('a copilot stream cut before [DONE] is an error, with [DONE] a reply', async () => {
  const frame = (t: string) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: t }, finish_reason: null }] })}\n\n`;
  const sse: any = { send: () => {}, isAborted: false };
  seed();
  await CopilotAccess.choose(USER, true);
  let bridge = await fakeServer(() => ({ status: 200, type: 'text/event-stream', body: frame('Once upon a ') + frame('time, the') }));
  (config as any).copilot_bridge_url = bridge.url;
  await assert.rejects(
    ProviderFactory.create((await UserProviderOverlay.resolveRouted('gemini', USER))!).streamChat({ message: 'hi', conversation_history: [] }, sse),
    (e: any) => e.message === 'The GitHub Copilot connection ended before the reply finished. Try again.' && e.code === 502 && e.provider === 'copilot',
  );
  bridge = await fakeServer(() => ({ status: 200, type: 'text/event-stream', body: frame('Once upon a time') + 'data: [DONE]\n\n' }));
  (config as any).copilot_bridge_url = bridge.url;
  const r = await ProviderFactory.create((await UserProviderOverlay.resolveRouted('gemini', USER))!).streamChat({ message: 'hi', conversation_history: [] }, sse);
  assert.equal(r.text, 'Once upon a time');
});

test('a non-copilot stream without [DONE] is unchanged', async () => {
  seed();
  const impl: any = ProviderFactory.create((await UserProviderOverlay.resolveRouted('glm', USER))!);
  assert.equal(impl.name, 'glm');
  const body = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'cut' }, finish_reason: null }] })}\n\n`;
  const res = await impl.handleStreamingResponse(new Response(body));
  const r = { text: res.choices[0].message.content };
  assert.equal(r.text, 'cut');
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
