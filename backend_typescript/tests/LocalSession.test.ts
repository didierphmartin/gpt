import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { installSqliteDb, SqliteDb } from './support/sqliteDb';
import { AuthController } from '../src/Controllers/AuthController';
import { AuthMiddleware } from '../src/Middleware/AuthMiddleware';
import { config } from '../src/config/env';
import type { Ctx } from '../src/Support/Http';

/**
 * Twin of backend/tests/Unit/Controllers/LocalSessionTest.php. The individual edition signs its one user in
 * without a password in the page: POST /auth/local-session hands out the admin's session to a page served from
 * this machine, and to nobody else.
 */
let d: SqliteDb;

beforeEach(() => {
  d = installSqliteDb();
  d.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT, password TEXT, role TEXT,
          kind TEXT, first_name TEXT, last_name TEXT, plan TEXT, provider TEXT, created_at TEXT,
          app_key_prefix TEXT, app_key_created_at TEXT, last_login TEXT)`);
  d.exec("INSERT INTO users (email, password, role, kind) VALUES ('robot@localhost', 'x', 'admin', 'service')");
  d.exec("INSERT INTO users (email, password, role, kind) VALUES ('admin@localhost', 'x', 'admin', 'person')");
  d.exec("INSERT INTO users (email, password, role, kind) VALUES ('later@localhost', 'x', 'admin', 'person')");
});

function controller(edition = 'individual', autoSignin = true): AuthController {
  return new AuthController({ edition, autoSignin, auth: {} });
}

function request(headers: Record<string, string>): Ctx {
  return { method: 'POST', uri: '/api/v1/auth/local-session', headers, query: {}, body: {}, user_id: null, auth_type: null, params: {}, remote_addr: '127.0.0.1' };
}

test('a page on this machine gets the admin session', async () => {
  for (const host of ['localhost:8080', '127.0.0.1:8080', '[::1]:8080', 'LOCALHOST']) {
    const r = await controller().localSession(request({ Host: host, 'Sec-Fetch-Site': 'same-origin', Origin: 'http://' + host }));
    assert.equal(r.status_code ?? 200, 200, host);
    assert.equal(r.data.user.email, 'admin@localhost', host); // the first person, not the robot
    assert.ok(r.data.access_token);
    assert.ok(r.data.refresh_token);
    assert.equal(AuthMiddleware.accessTokenSubject(r.data.access_token, config.auth.jwtSecret), 2);
  }
  const row = d.prepare("SELECT last_login FROM users WHERE email = 'admin@localhost'").get() as any;
  assert.ok(row.last_login, 'the sign-in is recorded');
});

test('header names are case insensitive', async () => {
  const r = await controller().localSession(request({ host: 'localhost:8080', 'sec-fetch-site': 'same-origin' }));
  assert.equal(r.status_code ?? 200, 200);
});

test('foreign host is refused (DNS rebinding)', async () => {
  for (const host of ['evil.example:8080', 'localhost.evil.example', '10.0.0.5:8080', '']) {
    const r = await controller().localSession(request({ Host: host, 'Sec-Fetch-Site': 'same-origin' }));
    assert.equal(r.status_code, 403, host);
    assert.equal(r.data, undefined, host);
  }
});

test('cross-site request is refused', async () => {
  for (const site of ['cross-site', 'same-site', 'none']) {
    const r = await controller().localSession(request({ Host: 'localhost:8080', 'Sec-Fetch-Site': site }));
    assert.equal(r.status_code, 403, site);
  }
});

test('foreign origin is refused', async () => {
  for (const origin of ['https://evil.example', 'null', 'http://localhost:9999', 'ftp://localhost:8080', '']) {
    const r = await controller().localSession(request({ Host: 'localhost:8080', Origin: origin }));
    assert.equal(r.status_code, 403, origin);
  }
});

test('only the individual edition with automatic sign-in on', async () => {
  const local = { Host: 'localhost:8080', 'Sec-Fetch-Site': 'same-origin' };
  for (const [edition, auto] of [['', true], ['corporate', true], ['individual', false]] as const) {
    const r = await controller(edition, auto).localSession(request(local));
    assert.equal(r.status_code, 404, `${edition}/${auto}`);
    assert.equal(r.data, undefined);
  }
});

test('no person with the admin role yet → 503', async () => {
  d.exec("DELETE FROM users WHERE kind = 'person'");
  const r = await controller().localSession(request({ Host: 'localhost:8080' }));
  assert.equal(r.status_code, 503);
  assert.equal(r.message, 'No account to sign in yet');
});

test('the session is a regular gpt access token', async () => {
  const r = await controller().localSession(request({ Host: '127.0.0.1:8080' }));
  const claims = jwt.verify(r.data.access_token, config.auth.jwtSecret) as any;
  assert.equal(claims.iss, 'gpt-chat');
  assert.equal(claims.type, 'access');
  assert.equal(r.data.expires_in, config.auth.jwtExpiry);
});
