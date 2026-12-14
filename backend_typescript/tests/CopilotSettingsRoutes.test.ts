import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { installCopilotDb, COPILOT_SCHEMA, CopilotSqlite } from './support/copilotDb';
import { fakeServer, closedPortUrl, closeAll, FakeServer, Recorded, Answer } from './support/fakeHttp';
import { CopilotAccess } from '../src/Services/CopilotAccess';
import { SettingsController } from '../src/Controllers/SettingsController';
import { AdminController } from '../src/Controllers/AdminController';
import { DispatchController } from '../src/Controllers/DispatchController';
import { MiddlewareProcessor } from '../src/Middleware/MiddlewareProcessor';
import { router } from '../src/routes';
import { routeMiss } from '../src/Support/RouteMiss';
import { config } from '../src/config/env';

/**
 * Twin of backend/tests/Unit/CopilotSettingsRoutesTest.php. Settings → AI models and the wizard's keys
 * step: the signed-in user chooses provider keys or GitHub Copilot and signs the copilot bridge in. The
 * routes relay the bridge's sign-in (code + link, status, a pasted token, sign out) and never return the
 * token itself.
 */

const USER = 2;
const ADMIN = 1;
const TOKEN = 'gho_SECRETSECRETSECRET';
const saved = { url: (config as any).copilot_bridge_url, dev: config.copilot_dev_shared_signin, edition: config.edition };
let d: CopilotSqlite;

beforeEach(() => {
  CopilotAccess.forgetModels();
  (config as any).copilot_dev_shared_signin = false;
  d = installCopilotDb(COPILOT_SCHEMA + `
    CREATE TABLE system_llm_settings (id INTEGER PRIMARY KEY AUTOINCREMENT, provider_key TEXT UNIQUE, display_name TEXT, api_key TEXT,
      model TEXT, base_url TEXT, chat_endpoint TEXT, api_format TEXT, protocol TEXT, max_tokens INTEGER, temperature REAL,
      system_prompt TEXT, streaming INTEGER, supports_tools INTEGER, supported_models TEXT,
      enabled INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0, price_input_per_1m REAL, price_output_per_1m REAL);
    CREATE TABLE packages (role TEXT PRIMARY KEY, name TEXT, builtin INTEGER, capabilities TEXT, updated_at TEXT);`);
  d.exec(`INSERT INTO users (id, email, role, kind) VALUES (1, 'admin@test', 'admin', 'user'), (2, 'user@test', 'user', 'user')`);
  d.exec(`INSERT INTO system_llm_settings (provider_key, display_name, api_key, model, api_format, protocol, sort_order)
    VALUES ('claude', 'Claude', 'sk', 'c', 'anthropic', NULL, 0), ('jev', 'Jev', 'jev-global', 'jev-latest', 'router', 'typesafe', 100)`);
  d.prepare('INSERT INTO packages (role, capabilities) VALUES (?, ?)').run('user', JSON.stringify({ providers: { jev: { enabled: true } } }));
});

afterEach(() => {
  (config as any).copilot_bridge_url = saved.url;
  (config as any).copilot_dev_shared_signin = saved.dev;
  (config as any).edition = saved.edition;
  CopilotAccess.forgetModels();
});

after(closeAll);

/** A stand-in copilot bridge: every answer carries a stray token field, so a route that relayed the bridge's body as-is would leak it. */
function bridge(): Promise<FakeServer> {
  const connected = { state: 'connected', login: 'jdoe', models: 2, token: TOKEN };
  return fakeServer((r: Recorded): Answer => {
    const path = r.path.split('?')[0];
    switch (`${r.method} ${path}`) {
      case 'GET /health': return { body: JSON.stringify({ signed_in: true, login: 'jdoe', models: 2, token: TOKEN }) };
      case 'GET /v1/models': return { body: JSON.stringify({ object: 'list', data: [{ id: 'auto' }, { id: 'gpt-5.2' }] }) };
      case 'POST /auth/device/start': return { body: JSON.stringify({ user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, token: TOKEN }) };
      case 'GET /auth/device/status': return { body: JSON.stringify(connected) };
      case 'POST /auth/token': return { body: JSON.stringify(connected) };
      case 'GET /auth/token': return { body: JSON.stringify({ token: TOKEN }) };
      case 'POST /auth/logout': return { body: JSON.stringify({ state: 'failed', reason: 'Signed out.' }) };
      default: return { status: 404, body: '{}' };
    }
  });
}

/** The bridge's requests as the PHP test logs them: "METHOD /path body". */
function sent(b: FakeServer): string[] {
  return b.requests.map((r) => `${r.method} ${r.path.split('?')[0]} ${r.raw}`);
}

/** Copilot is available on the individual edition (one person, one sign-in) by default here. */
function settings(url: string, cfg: { edition?: string; copilot_dev_shared_signin?: boolean } = { edition: 'individual' }): SettingsController {
  (config as any).copilot_bridge_url = url;
  (config as any).edition = cfg.edition ?? '';
  (config as any).copilot_dev_shared_signin = cfg.copilot_dev_shared_signin ?? false;
  return new SettingsController();
}

function ctx(userId: any, body: Record<string, any> = {}): any {
  return { method: 'GET', uri: '/', headers: {}, query: {}, body, user_id: userId, auth_type: 'jwt', params: {}, remote_addr: '' };
}

test('the choice round trip', async () => {
  const b = await bridge();
  const c = settings(b.url);

  let out: any = await c.getCopilot(ctx(USER));
  assert.equal(out.success, true);
  assert.equal(out.available, true);
  assert.equal(out.chosen, false);
  // A keys user is not shown the bridge's account: /health is asked for Copilot users only.
  assert.equal(out.connected, false);
  assert.equal(out.login, null);
  assert.deepEqual(out.model_ids, []);
  assert.deepEqual(sent(b), []);

  const saved = await c.saveCopilot(ctx(USER, { chosen: true, model: 'gpt-5.2' }));
  assert.equal(saved.success, true, String(saved.error ?? ''));
  assert.equal(await CopilotAccess.isChosen(USER), true);
  assert.equal(await CopilotAccess.selectedModel(USER), 'gpt-5.2');
  out = await c.getCopilot(ctx(USER));
  assert.equal(out.chosen, true);
  assert.equal(out.connected, true);
  assert.equal(out.login, 'jdoe');
  assert.equal(out.models, 2);
  assert.deepEqual(out.model_ids, ['auto', 'gpt-5.2']);
  assert.equal(out.model, 'gpt-5.2');

  // Another user is untouched; switching back keeps the model pick for later.
  assert.equal(await CopilotAccess.isChosen(ADMIN), false);
  assert.equal((await c.saveCopilot(ctx(USER, { chosen: false }))).success, true);
  assert.equal((await c.getCopilot(ctx(USER))).chosen, false);

  assert.equal((await c.saveCopilot(ctx(USER, { chosen: 'yes' }))).status_code, 400);
  assert.equal((await c.saveCopilot(ctx(USER, { chosen: true, model: 5 }))).status_code, 400);
});

test('connect relays the code and the link', async () => {
  const b = await bridge();
  const c = settings(b.url);

  const start: any = await c.startCopilotConnect(ctx(USER));
  assert.equal(start.success, true);
  assert.equal(start.user_code, 'ABCD-1234');
  assert.equal(start.verification_uri, 'https://github.com/login/device');
  assert.equal(start.expires_in, 900);

  const status: any = await c.copilotConnectStatus(ctx(USER));
  assert.equal(status.state, 'connected');
  assert.equal(status.login, 'jdoe');
  assert.equal(status.models, 2);

  const pasted: any = await c.setCopilotToken(ctx(USER, { token: 'github_pat_PASTED' }));
  assert.equal(pasted.state, 'connected');
  assert.equal((await c.setCopilotToken(ctx(USER, { token: '  ' }))).status_code, 400);

  assert.equal((await c.disconnectCopilot(ctx(USER))).state, 'failed');

  const lines = sent(b);
  assert.ok(lines.includes('POST /auth/device/start {}'), lines.join('\n'));
  assert.ok(lines.includes('GET /auth/device/status '), lines.join('\n'));
  assert.ok(lines.includes('POST /auth/token {"token":"github_pat_PASTED"}'), lines.join('\n'));
  assert.ok(lines.includes('POST /auth/logout {}'), lines.join('\n'));
  for (const line of lines) assert.ok(!line.startsWith('GET /auth/token'), 'the routes never read the token');
});

test('the token is never in a settings response', async () => {
  const b = await bridge();
  const c = settings(b.url);
  await c.saveCopilot(ctx(USER, { chosen: true }));
  const bodies = [
    await c.getCopilot(ctx(USER)),
    await c.startCopilotConnect(ctx(USER)),
    await c.copilotConnectStatus(ctx(USER)),
    await c.setCopilotToken(ctx(USER, { token: 'github_pat_PASTED' })),
    await c.disconnectCopilot(ctx(USER)),
    await c.getCopilot(ctx(USER)),
  ];
  for (const body of bodies) {
    assert.doesNotMatch(JSON.stringify(body), /gho_|ghu_|github_pat_/);
    assert.equal('token' in body, false);
  }
});

test('the bridge down says so', async () => {
  const c = settings(await closedPortUrl());
  await CopilotAccess.choose(USER, true);
  const out: any = await c.getCopilot(ctx(USER));
  assert.equal(out.success, true, 'the choice still reads');
  assert.equal(out.connected, false);
  assert.deepEqual(out.model_ids, []);

  const start: any = await c.startCopilotConnect(ctx(USER));
  assert.equal(start.success, false);
  assert.equal(start.status_code, 502);
  assert.notEqual(String(start.error), '');
});

test('the routes require a signed-in user, need a session, and none reads the token', async () => {
  const c: any = settings('http://127.0.0.1:9');
  for (const who of [null, 'demo-user', 0]) {
    const r = ctx(who, { chosen: true, token: 'github_pat_x' });
    for (const m of ['getCopilot', 'saveCopilot', 'startCopilotConnect', 'copilotConnectStatus', 'setCopilotToken', 'disconnectCopilot']) {
      const out = await c[m](r);
      assert.equal(out.success, false, `${m} without a user`);
      assert.equal(out.status_code, 401, `${m} without a user`);
    }
  }
  assert.equal(d.prepare('SELECT COUNT(*) AS n FROM user_api_keys').get().n, 0);

  const expect: Array<[string, string]> = [
    ['get', '/api/v1/settings/copilot'],
    ['post', '/api/v1/settings/copilot'],
    ['post', '/api/v1/settings/copilot/connect'],
    ['get', '/api/v1/settings/copilot/connect'],
    ['post', '/api/v1/settings/copilot/token'],
    ['post', '/api/v1/settings/copilot/disconnect'],
  ];
  const routes = (router as any).stack.filter((l: any) => l.route).map((l: any) => l.route);
  const publicRoutes = MiddlewareProcessor.publicRoutesFor({});
  for (const [method, uri] of expect) {
    assert.ok(routes.some((r: any) => r.path === uri && r.methods[method]), `${method} ${uri}`);
    assert.ok(!publicRoutes.some((p) => p.pattern.test(uri)), `${uri} needs a session`);
  }
  // No route reads the token: GET /settings/copilot/token is "method not allowed".
  const out: any = {};
  const res: any = { status: (s: number) => ((out.status = s), { json: (b: any) => (out.body = b) }) };
  routeMiss(router)({ method: 'GET', path: '/api/v1/settings/copilot/token' } as any, res);
  assert.equal(out.status, 405);
});

test('the Copilot marker is not a provider key', async () => {
  const c = settings('http://127.0.0.1:9');
  await CopilotAccess.choose(USER, true);

  const keys: any = await c.getKeys(ctx(USER));
  assert.equal('copilot' in keys.keys, false);

  const admin: any = await new AdminController().getApiKeys({ ...ctx(ADMIN), params: { id: String(USER) } });
  assert.equal(admin.success, true, String(admin.error ?? ''));
  assert.equal('copilot' in admin.keys, false);

  // "Clear All" clears provider keys, not the way the user reaches models.
  await c.clearKeys(ctx(USER));
  assert.equal(await CopilotAccess.isChosen(USER), true);

  // The Copilot model pick is not a provider-key model either: saveKeys ignores it.
  await c.saveKeys(ctx(USER, { models: { copilot: 'gpt-5.2' } }));
  assert.equal(await CopilotAccess.selectedModel(USER), null);

  // A stored Copilot pick is not listed as a provider-key model, and Clear All keeps it.
  d.exec(`INSERT INTO user_model_selections VALUES (${USER}, 'copilot', 'auto', NULL)`);
  assert.equal('copilot' in (await c.getKeys(ctx(USER))).models, false);
  await c.clearKeys(ctx(USER));
  assert.equal(await CopilotAccess.selectedModel(USER), 'auto');
});

test('a Copilot user gets no decision providers', async () => {
  (config as any).edition = 'individual';
  const dispatch = new DispatchController();
  const before: any = await dispatch.providers(ctx(USER));
  assert.deepEqual(before.providers.map((p: any) => p.key), ['jev']);
  assert.equal(before.model_only, false);

  await CopilotAccess.choose(USER, true);
  const out: any = await dispatch.providers(ctx(USER));
  assert.equal(out.success, true);
  assert.deepEqual(out.providers, []);
  assert.equal(out.default, null);
  assert.equal(out.model_only, true, 'every dispatcher routes with its model, whatever it stores');
});

for (const [name, edition] of [['hosted', ''], ['corporate', 'corporate']]) {
  test(`Copilot is not available on shared editions: ${name}`, async () => {
    const b = await bridge();
    const c = settings(b.url, { edition });

    let out: any = await c.getCopilot(ctx(USER));
    assert.equal(out.success, true);
    assert.equal(out.available, false);
    assert.equal(out.chosen, false);
    assert.equal('login' in out, false);

    const calls = [
      () => c.saveCopilot(ctx(USER, { chosen: true })),
      () => c.startCopilotConnect(ctx(USER)),
      () => c.copilotConnectStatus(ctx(USER)),
      () => c.setCopilotToken(ctx(USER, { token: 'github_pat_x' })),
      () => c.disconnectCopilot(ctx(USER)),
    ];
    for (const [i, call] of calls.entries()) {
      const r: any = await call();
      assert.equal(r.success, false, `call ${i}`);
      assert.equal(r.status_code, 403, `call ${i}`);
      assert.equal(r.error, CopilotAccess.NOT_AVAILABLE);
    }
    assert.equal(await CopilotAccess.isChosen(USER), false);

    // Someone switched before (or a stray row): GET says so, switching back is always allowed.
    await CopilotAccess.choose(USER, true, { edition });
    out = await c.getCopilot(ctx(USER));
    assert.equal(out.chosen, true);
    assert.equal(out.available, false);
    assert.equal((await c.saveCopilot(ctx(USER, { chosen: false }))).success, true);
    assert.equal(await CopilotAccess.isChosen(USER), false);

    assert.deepEqual(sent(b), [], 'the shared bridge is never called');
  });

  test(`a chosen row does not route when not available: ${name}`, async () => {
    await CopilotAccess.choose(USER, true, { edition });
    (config as any).edition = edition;
    assert.equal(await CopilotAccess.route(USER, 'claude', null, 'x', { edition }), null, 'behaves as keys');
    assert.equal(await CopilotAccess.isRouted(USER, { edition }), false);

    const dispatch: any = await new DispatchController().providers(ctx(USER));
    assert.equal(dispatch.model_only, false);
    assert.deepEqual(dispatch.providers.map((p: any) => p.key), ['jev']);

    assert.equal((await CopilotAccess.route(USER, 'claude', null, 'x', { edition: 'individual' }))?.provider_key, 'copilot');
  });
}

test('the developer opt-in makes it available', async () => {
  const prev = process.env.COPILOT_DEV_SHARED_SIGNIN;
  delete process.env.COPILOT_DEV_SHARED_SIGNIN;
  try {
    assert.equal(CopilotAccess.isAvailable({ edition: '' }), false);
    assert.equal(CopilotAccess.isAvailable({ edition: 'individual' }), true);
    assert.equal(CopilotAccess.isAvailable({ edition: '', copilot_dev_shared_signin: true }), true);
    assert.equal(CopilotAccess.isAvailable({ edition: 'corporate', copilot_dev_shared_signin: true }), true);
    assert.equal(CopilotAccess.isAvailable({ edition: '', copilot_dev_shared_signin: false }), false);
    process.env.COPILOT_DEV_SHARED_SIGNIN = '1';
    assert.equal(CopilotAccess.isAvailable({ edition: '' }), true);
    delete process.env.COPILOT_DEV_SHARED_SIGNIN;
    assert.equal(CopilotAccess.isAvailable({ edition: '' }), false);
  } finally {
    if (prev === undefined) delete process.env.COPILOT_DEV_SHARED_SIGNIN;
    else process.env.COPILOT_DEV_SHARED_SIGNIN = prev;
  }

  const b = await bridge();
  const c = settings(b.url, { edition: '', copilot_dev_shared_signin: true });
  assert.equal((await c.getCopilot(ctx(USER))).available, true);
  assert.equal((await c.saveCopilot(ctx(USER, { chosen: true }))).success, true);
  assert.equal((await c.startCopilotConnect(ctx(USER))).user_code, 'ABCD-1234');
});
