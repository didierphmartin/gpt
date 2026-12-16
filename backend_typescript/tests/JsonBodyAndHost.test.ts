/**
 * The request body is read before sign-in, in the one process every request shares: it is capped (PHP's post_max_size,
 * 60M), so one anonymous request cannot fill the memory. And `npm run dev` listens on this machine only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { jsonBody, MAX_BODY_BYTES } from '../src/Support/JsonBody';
import { listenHostFrom } from '../src/config/env';

type Outcome = { next: boolean; status?: number; json?: any; body?: any; raw?: string };

/** Runs the middleware on a fake request carrying `chunks`; resolves when it calls next() or answers. */
function run(chunks: Buffer[], headers: Record<string, string> = {}, max = 16): Promise<Outcome> {
  return new Promise((resolve) => {
    const req: any = new PassThrough();
    req.headers = { 'content-type': 'application/json', ...headers };
    const res: any = {
      statusCode: 200,
      status(c: number) { this.statusCode = c; return this; },
      set() { return this; },
      json(b: any) { resolve({ next: false, status: this.statusCode, json: b }); return this; },
    };
    jsonBody(max)(req, res, () => resolve({ next: true, body: req.body, raw: req.raw_body }));
    for (const c of chunks) req.write(c);
    req.end();
  });
}

test('a body within the cap is parsed as before', async () => {
  const r = await run([Buffer.from('{"a":'), Buffer.from('1}')]);
  assert.deepEqual(r, { next: true, body: { a: 1 }, raw: '{"a":1}' });
});

test('empty or invalid JSON gives {}', async () => {
  assert.deepEqual((await run([])).body, {});
  assert.deepEqual((await run([Buffer.from('not json')])).body, {});
});

test('a multi-byte character split across chunks survives', async () => {
  const e = Buffer.from('{"t":"é"}');
  const r = await run([e.subarray(0, 7), e.subarray(7)]);
  assert.equal(r.body.t, 'é');
});

test('a body past the cap is refused with 413, by size or by Content-Length', async () => {
  const big = await run([Buffer.alloc(10, 'a'), Buffer.alloc(10, 'a')]);
  assert.equal(big.next, false);
  assert.equal(big.status, 413);
  const declared = await run([], { 'content-length': '17' });
  assert.equal(declared.status, 413);
});

test('multipart is left to multer', async () => {
  const r = await run([Buffer.alloc(100, 'a')], { 'content-type': 'multipart/form-data; boundary=x' });
  assert.equal(r.next, true);
  assert.equal(r.body, undefined);
});

test('the default cap is PHP post_max_size (60M)', () => {
  assert.equal(MAX_BODY_BYTES, 60 * 1024 * 1024);
});

test('listens on this machine only unless BACKEND_HOST is set', () => {
  assert.equal(listenHostFrom({}), '127.0.0.1');
  assert.equal(listenHostFrom({ BACKEND_HOST: '  ' }), '127.0.0.1');
  assert.equal(listenHostFrom({ BACKEND_HOST: '0.0.0.0' }), '0.0.0.0');
});
