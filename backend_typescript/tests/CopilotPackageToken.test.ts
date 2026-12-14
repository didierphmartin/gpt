import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { installCopilotDb, COPILOT_SCHEMA } from './support/copilotDb';
import { fakeServer, closedPortUrl, closeAll, FakeServer } from './support/fakeHttp';
import { CopilotAccess } from '../src/Services/CopilotAccess';
import { SettingsController } from '../src/Controllers/SettingsController';
import { MiddlewareProcessor } from '../src/Middleware/MiddlewareProcessor';
import { handle } from '../src/Support/Http';
import { router } from '../src/routes';
import { config } from '../src/config/env';

/**
 * Twin of backend/tests/Unit/CopilotPackageTokenTest.php. GET /settings/copilot/package-token: the editor
 * writes the bridge's sign-in into a compiled Copilot program's own .env (COPILOT_GITHUB_TOKEN). Only the
 * signed-in user whose calls go through Copilot gets it; it is never logged (Logger.ts mirrors console.*
 * into logs/backend.log), and the bridge's body is never relayed.
 */

const USER = 2;
const TOKEN = 'gho_PACKAGETOKENSECRET';
const saved = { url: (config as any).copilot_bridge_url, dev: config.copilot_dev_shared_signin, edition: config.edition };

beforeEach(() => {
  (config as any).copilot_dev_shared_signin = false;
  const d = installCopilotDb(COPILOT_SCHEMA);
  d.exec(`INSERT INTO users (id, email, role, kind) VALUES (1, 'admin@test', 'admin', 'user'), (2, 'user@test', 'user', 'user')`);
});

afterEach(() => {
  (config as any).copilot_bridge_url = saved.url;
  (config as any).copilot_dev_shared_signin = saved.dev;
  (config as any).edition = saved.edition;
});

after(closeAll);

/** A stand-in bridge answering with tokenAnswer (status), with stray fields carrying the token so a relayed body would leak it. */
function bridge(tokenAnswer: string | null, status = 200): Promise<FakeServer> {
  return fakeServer(() => ({ status, body: JSON.stringify({ token: tokenAnswer, debug: TOKEN, error: { message: 'bad ' + TOKEN } }) }));
}

function settings(url: string, edition = 'individual'): SettingsController {
  (config as any).copilot_bridge_url = url;
  (config as any).edition = edition;
  return new SettingsController();
}

function ctx(userId: any): any {
  return { method: 'GET', uri: '/', headers: {}, query: {}, body: {}, user_id: userId, auth_type: 'jwt', params: {}, remote_addr: '' };
}

test('the package token is only for a Copilot user', async () => {
  const b = await bridge(TOKEN);
  const c = settings(b.url);

  // A keys user: refused, and the bridge is never asked.
  let out: any = await c.copilotPackageToken(ctx(USER));
  assert.equal(out.success, false);
  assert.equal(out.status_code, 403);
  assert.equal('token' in out, false);
  assert.deepEqual(b.requests, []);

  // No signed-in user.
  for (const who of [null, 'demo-user', 0]) assert.equal((await c.copilotPackageToken(ctx(who))).status_code, 401);

  // The Copilot user gets the token, and only the token.
  await CopilotAccess.choose(USER, true);
  out = await c.copilotPackageToken(ctx(USER));
  assert.equal(out.success, true);
  assert.equal(out.token, TOKEN);
  assert.deepEqual(Object.keys(out), ['success', 'token', 'status_code', 'http_headers'], 'never the bridge body');
  assert.deepEqual(out.http_headers, { 'Cache-Control': 'no-store' }, 'no copy of the token in any cache');
  assert.deepEqual(b.requests.map((r) => `${r.method} ${r.path}`), ['GET /auth/token']);

  // Chosen, but this install does not offer Copilot: behaves as keys.
  for (const edition of ['', 'corporate']) {
    out = await settings(b.url, edition).copilotPackageToken(ctx(USER));
    assert.equal(out.status_code, 403);
    assert.equal('token' in out, false);
  }
  assert.equal(b.requests.length, 1);

  // The route exists, needs a session, and is GET only.
  const route = (router as any).stack.filter((l: any) => l.route).map((l: any) => l.route)
    .find((r: any) => r.path === '/api/v1/settings/copilot/package-token');
  assert.ok(route, 'GET /api/v1/settings/copilot/package-token');
  assert.deepEqual(Object.keys(route.methods), ['get']);
  assert.ok(!MiddlewareProcessor.publicRoutesFor({}).some((p) => p.pattern.test('/api/v1/settings/copilot/package-token')));
});

test('the response sends Cache-Control: no-store and no http_headers field', async () => {
  const b = await bridge(TOKEN);
  const c = settings(b.url);
  await CopilotAccess.choose(USER, true);
  const sent: any = { headers: {} };
  const res: any = {
    status: (s: number) => ((sent.status = s), res),
    setHeader: (k: string, v: string) => (sent.headers[k] = v),
    json: (body: any) => (sent.body = body),
  };
  const req: any = { method: 'GET', path: '/api/v1/settings/copilot/package-token', headers: {}, query: {}, body: {}, params: {}, socket: {}, user_id: USER };
  await handle((x) => c.copilotPackageToken(x))(req, res);
  assert.equal(sent.status, 200);
  assert.equal(sent.headers['Cache-Control'], 'no-store');
  assert.deepEqual(sent.body, { success: true, token: TOKEN });
});

test('no token is null', async () => {
  const b = await bridge(null);
  await CopilotAccess.choose(USER, true);
  const out: any = await settings(b.url).copilotPackageToken(ctx(USER));
  assert.equal(out.success, true);
  assert.equal(out.token, null, 'not signed in, or a device login whose token file was not found');
});

test('a bridge failure never relays its body', async () => {
  await CopilotAccess.choose(USER, true);
  const b = await bridge(TOKEN, 500);
  const failed: any = await settings(b.url).copilotPackageToken(ctx(USER));
  const down: any = await settings(await closedPortUrl()).copilotPackageToken(ctx(USER));
  for (const out of [failed, down]) {
    assert.equal(out.success, false);
    assert.equal(out.status_code, 502);
    assert.ok(!JSON.stringify(out).includes(TOKEN));
  }
});

test('the package token is never logged', async () => {
  await CopilotAccess.choose(USER, true);
  const logged: string[] = [];
  const methods = ['log', 'error', 'warn', 'info', 'debug'] as const;
  const originals = methods.map((m) => console[m]);
  methods.forEach((m) => ((console as any)[m] = (...a: any[]) => logged.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))));
  try {
    const ok: any = await settings((await bridge(TOKEN)).url).copilotPackageToken(ctx(USER));
    assert.equal(ok.token, TOKEN);
    await settings((await bridge(TOKEN, 500)).url).copilotPackageToken(ctx(USER));
    await settings(await closedPortUrl()).copilotPackageToken(ctx(USER));
  } finally {
    methods.forEach((m, i) => ((console as any)[m] = originals[i]));
  }
  assert.ok(!logged.join('\n').includes(TOKEN));
});
