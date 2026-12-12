/**
 * Twin of backend/tests/Unit/Middleware/CorsMiddlewareTest.php for the Node backend, which runs on its own port:
 * a page on this computer may call it, and the origins listed in CORS_ALLOWED_ORIGINS; no other site.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
for (const k of ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_PASS', 'CTX_DB_HOST', 'CTX_DB_NAME', 'CTX_DB_USER', 'CTX_DB_PASS', 'JWT_SECRET']) {
  process.env[k] ||= 'x';
}
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { CorsMiddleware, corsOriginAllowed } = require('../src/Middleware/CorsMiddleware') as typeof import('../src/Middleware/CorsMiddleware');

function run(allowed: string[], method: string, headers: Record<string, string>) {
  const out: Record<string, string> = {};
  let status = 0;
  let nexted = false;
  const req = { method, headers } as any;
  const res = {
    setHeader: (k: string, v: string) => { out[k.toLowerCase()] = v; },
    status: (s: number) => { status = s; return { end: () => undefined }; },
  } as any;
  new CorsMiddleware(allowed).handle(req, res, () => { nexted = true; });
  return { out, status, nexted };
}

test('a page on this computer may call this backend on this computer', () => {
  assert.equal(corsOriginAllowed('http://127.0.0.1:8080', 'localhost:3001', []), true);
  assert.equal(corsOriginAllowed('http://localhost', 'localhost:3001', []), true);
  const r = run([], 'GET', { origin: 'http://127.0.0.1:8080', host: 'localhost:3001' });
  assert.equal(r.out['access-control-allow-origin'], 'http://127.0.0.1:8080');
  assert.equal(r.out['access-control-allow-credentials'], 'true');
  assert.equal(r.nexted, true);
});

test('another site gets no CORS header, and its preflight none either', () => {
  assert.equal(corsOriginAllowed('https://evil.example', 'localhost:3001', []), false);
  // A loopback name in the Origin is not enough when the backend is reached under another name.
  assert.equal(corsOriginAllowed('http://localhost:3000', 'api.example.com', []), false);
  const r = run([], 'OPTIONS', { origin: 'https://evil.example', host: 'localhost:3001' });
  assert.equal(r.out['access-control-allow-origin'], undefined);
  assert.equal(r.status, 204);
  assert.equal(r.nexted, false);
});

test('a listed origin is echoed, and * only when listed', () => {
  assert.equal(corsOriginAllowed('https://partner.example', 'api.example.com', ['https://partner.example']), true);
  assert.equal(corsOriginAllowed('https://evil.example', 'api.example.com', ['https://partner.example']), false);
  assert.equal(corsOriginAllowed('https://x.example', 'api.example.com', ['*']), true);
});

test('a request without an Origin gets no CORS header', () => {
  const r = run([], 'GET', { host: 'localhost:3001' });
  assert.equal(r.out['access-control-allow-origin'], undefined);
  assert.equal(r.nexted, true);
});
