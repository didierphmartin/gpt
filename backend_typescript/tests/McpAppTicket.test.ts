import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpAppTicket } from '../src/Services/McpAppTicket';

// Twin of backend/tests/Unit/McpAppTicketTest.php. The format is PHP's byte for byte: a ticket minted
// by either backend opens the app on the other.
const S = 'jwt-secret';
const b64 = (s: string) => Buffer.from(s).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

test("PHP's vector", () => {
  assert.equal(
    McpAppTicket.mint(7, 'http://mcps:8790/m/', 'ui://map', S, 1000),
    'eyJ1Ijo3LCJlIjoxMTIwfQ.RYPVeCQ-xLUYLOFRqK8g-Ttmik3bv4Ig_4pUsGCgfDo',
  );
  assert.equal(McpAppTicket.TTL, 120);
});

test('a ticket opens its own app for its user', () => {
  const t = McpAppTicket.mint(7, 'http://mcps:8790/m/', 'ui://map', S, 1000);
  assert.equal(McpAppTicket.check(t, 'http://mcps:8790/m/', 'ui://map', S, 1000 + 60), 7);
  assert.equal(McpAppTicket.check(t, 'http://mcps:8790/m', 'ui://map', S, 1000 + 60), 7); // trailing slash ignored
});

test('it expires', () => {
  const t = McpAppTicket.mint(7, 'http://s', 'ui://r', S, 1000);
  assert.equal(McpAppTicket.check(t, 'http://s', 'ui://r', S, 1000 + McpAppTicket.TTL), 7);
  assert.equal(McpAppTicket.check(t, 'http://s', 'ui://r', S, 1000 + McpAppTicket.TTL + 1), null);
});

test('it opens no other server or resource', () => {
  const t = McpAppTicket.mint(7, 'http://s', 'ui://r', S, 1000);
  assert.equal(McpAppTicket.check(t, 'http://other', 'ui://r', S, 1000), null);
  assert.equal(McpAppTicket.check(t, 'http://s', 'ui://other', S, 1000), null);
});

test('a forged or foreign ticket is refused', () => {
  const t = McpAppTicket.mint(7, 'http://s', 'ui://r', S, 1000);
  assert.equal(McpAppTicket.check(t, 'http://s', 'ui://r', 'another-secret', 1000), null);
  assert.equal(McpAppTicket.check(t, 'http://s', 'ui://r', '', 1000), null);
  const [payload, mac] = t.split('.');
  const other = b64(JSON.stringify({ u: 1, e: 999999 }));
  assert.equal(McpAppTicket.check(`${other}.${mac}`, 'http://s', 'ui://r', S, 1000), null);
  for (const bad of ['', 'x', 'a.b.c', '.', `${payload}.`, `${payload}.${mac}x`]) {
    assert.equal(McpAppTicket.check(bad, 'http://s', 'ui://r', S, 1000), null, bad);
  }
});
