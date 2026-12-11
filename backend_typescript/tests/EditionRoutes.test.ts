import { test } from 'node:test';
import assert from 'node:assert/strict';
import './support/fakeDb';
import { MiddlewareProcessor, RoutesConfig, RouteRequest } from '../src/Middleware/MiddlewareProcessor';
import { autoSigninFrom } from '../src/config/env';

// Twin of backend/tests/Unit/Middleware/EditionRoutesTest.php: the individual edition has no sign-in,
// its credential routes do not exist and only a few stay open.
const INDIVIDUAL: RoutesConfig = { edition: 'individual', autoSignin: true };
const OTHERS: RoutesConfig[] = [{}, { edition: '' }, { edition: 'corporate' }, { edition: 'individual', autoSignin: false }];

/** The literal paths the public routes open (each pattern is an anchored literal). */
function opened(cfg: RoutesConfig, candidates: string[]): string[] {
  const routes = MiddlewareProcessor.publicRoutesFor(cfg);
  return candidates.filter((p) => routes.some((r) => r.pattern.test(p)));
}

const ALL = [
  '/api/v1/auth', '/api/v1/auth/login', '/api/v1/auth/local-session', '/api/v1/auth/register', '/api/v1/auth/firebase',
  '/api/v1/auth/verify', '/api/v1/auth/logout', '/api/v1/models/catalog', '/api/v1/mcp/app', '/api/mcp-app.php',
  '/api/v1/webauthn/challenge', '/api/v1/webauthn/authenticate', '/api/v1/scheduler/run', '/api/v1/evi/webhook',
  '/api/v1/setup/status', '/api/v1/setup/admin', '/',
];

test('individual keeps only the browser\'s way in and token callers open', () => {
  assert.deepEqual(opened(INDIVIDUAL, ALL).sort(), [
    '/api/v1/auth/local-session', '/api/v1/evi/webhook', '/api/v1/mcp/app', '/api/mcp-app.php', '/api/v1/scheduler/run', '/',
  ].sort());
  assert.equal(MiddlewareProcessor.publicRoutesFor(INDIVIDUAL).length, 6);
});

test('other editions keep sign-in open', () => {
  for (const cfg of OTHERS) {
    const p = opened(cfg, ALL);
    for (const route of ['/api/v1/auth', '/api/v1/auth/login', '/api/v1/auth/register', '/api/v1/models/catalog',
      '/api/v1/webauthn/challenge', '/api/v1/setup/status', '/api/v1/auth/local-session']) {
      assert.ok(p.includes(route), `${route} on ${JSON.stringify(cfg)}`);
    }
    assert.equal(MiddlewareProcessor.publicRoutesFor(cfg), MiddlewareProcessor.PUBLIC_ROUTES);
  }
});

const post = (uri: string, body: Record<string, unknown> = {}): RouteRequest => ({ method: 'POST', uri, body });
const CLOSED: Record<string, RouteRequest> = {
  login: post('/api/v1/auth/login'),
  register: post('/api/v1/auth/register'),
  'register, trailing slash': post('/api/v1/auth/register/'),
  firebase: post('/api/v1/auth/firebase'),
  'webauthn challenge': post('/api/v1/webauthn/challenge'),
  'webauthn authenticate': post('/api/v1/webauthn/authenticate'),
  'setup admin': post('/api/v1/setup/admin'),
  'setup status': { method: 'GET', uri: '/api/v1/setup/status', body: {} },
  'legacy login': post('/api/v1/auth', { action: 'login' }),
  'legacy register': post('/api/v1/auth', { action: 'register' }),
  'legacy firebase': post('/api/v1/auth', { action: 'firebase' }),
  'legacy sso': post('/api/v1/auth', { action: 'sso_exchange' }),
};

for (const [name, request] of Object.entries(CLOSED)) {
  test(`credential sign-in is closed in individual: ${name}`, () => {
    assert.equal(MiddlewareProcessor.isClosedFor(INDIVIDUAL, request), true);
    for (const cfg of OTHERS.slice(1)) assert.equal(MiddlewareProcessor.isClosedFor(cfg, request), false, JSON.stringify(cfg));
  });
}

test('what stays in individual', () => {
  for (const request of [
    post('/api/v1/auth/local-session'),
    post('/api/v1/auth', { action: 'verify' }),
    post('/api/v1/auth', { action: 'generate_app_key' }),
    post('/api/v1/auth/logout'),
    { method: 'GET', uri: '/api/v1/models/catalog', body: {} },
    { method: 'GET', uri: '/api/v1/auth/login', body: {} },
  ]) {
    assert.equal(MiddlewareProcessor.isClosedFor(INDIVIDUAL, request), false, request.uri);
  }
});

/** Runs closed + auth for a credential-less request: 'next', or the status and body it answered with. */
function run(cfg: RoutesConfig, method: string, path: string, body: unknown = {}): Promise<'next' | { status: number; body: any }> {
  const mw = new MiddlewareProcessor(cfg);
  return new Promise((resolve) => {
    const req: any = { method, path, headers: {}, body };
    const res: any = { status: (status: number) => ({ json: (b: any) => resolve({ status, body: b }) }) };
    mw.closed(req, res, () => mw.auth.handle(req, res, () => resolve('next')));
  });
}

test('the pipeline answers 404 before auth on a closed route, 401 on a non-public one', async () => {
  assert.deepEqual(await run(INDIVIDUAL, 'POST', '/api/v1/auth/login'), { status: 404, body: { success: false, message: 'Not found' } });
  assert.deepEqual(await run(INDIVIDUAL, 'POST', '/api/v1/auth', { action: 'login' }), { status: 404, body: { success: false, message: 'Not found' } });
  assert.equal(((await run(INDIVIDUAL, 'POST', '/api/v1/auth', { action: 'verify' })) as any).status, 401);
  assert.equal(((await run(INDIVIDUAL, 'GET', '/api/v1/models/catalog')) as any).status, 401);
  assert.equal(await run(INDIVIDUAL, 'POST', '/api/v1/auth/local-session'), 'next');
  assert.equal(await run(INDIVIDUAL, 'GET', '/api/v1/mcp/app'), 'next');
  assert.equal(await run({ edition: '' }, 'POST', '/api/v1/auth/login'), 'next');
  assert.equal(await run({ edition: '' }, 'GET', '/api/v1/models/catalog'), 'next');
  assert.equal(await run({ edition: 'individual', autoSignin: false }, 'POST', '/api/v1/auth/login'), 'next');
});

test('autoSignin: GPT_AUTO_SIGNIN when set, else a loopback GPT_BIND (default 127.0.0.1)', () => {
  assert.equal(autoSigninFrom({}), false);
  assert.equal(autoSigninFrom({ GPT_BIND: '' }), false);
  for (const bind of ['127.0.0.1', 'localhost', '::1', '[::1]']) assert.equal(autoSigninFrom({ GPT_BIND: bind }), true, bind);
  for (const bind of ['0.0.0.0', '192.168.1.10', '::']) assert.equal(autoSigninFrom({ GPT_BIND: bind }), false, bind);
  assert.equal(autoSigninFrom({ GPT_AUTO_SIGNIN: '1', GPT_BIND: '0.0.0.0' }), true);
  assert.equal(autoSigninFrom({ GPT_AUTO_SIGNIN: '0', GPT_BIND: '127.0.0.1' }), false);
  assert.equal(autoSigninFrom({ GPT_AUTO_SIGNIN: '', GPT_BIND: '0.0.0.0' }), false);
});
