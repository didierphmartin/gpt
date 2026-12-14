/**
 * A stand-in HTTP server for the GitHub Copilot tests (the PHP tests run `php -S` with a router file):
 * every request is recorded, the answer comes from `answer`. Listens on 127.0.0.1, port chosen by the OS.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';

export type Recorded = { method: string; path: string; auth: string | null; x_api_key: string | null; raw: string; body: any };
export type Answer = { status?: number; body: string; type?: string };

export type FakeServer = { url: string; requests: Recorded[]; close(): Promise<void> };

const open: http.Server[] = [];

export async function fakeServer(answer: (r: Recorded) => Answer): Promise<FakeServer> {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any = null;
      try {
        body = raw === '' ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      const rec: Recorded = {
        method: req.method ?? '',
        path: req.url ?? '',
        auth: (req.headers.authorization as string | undefined) ?? null,
        x_api_key: (req.headers['x-api-key'] as string | undefined) ?? null,
        raw,
        body,
      };
      requests.push(rec);
      const a = answer(rec);
      res.writeHead(a.status ?? 200, { 'Content-Type': a.type ?? 'application/json' });
      res.end(a.body);
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  open.push(server);
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((ok) => server.close(() => ok())),
  };
}

/** Always the same answer. */
export function fixed(status: number, body: string): (r: Recorded) => Answer {
  return () => ({ status, body });
}

/** A URL nothing listens on. */
export async function closedPortUrl(): Promise<string> {
  const server = http.createServer();
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => ok()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((ok) => server.close(() => ok()));
  return `http://127.0.0.1:${port}`;
}

/** Close every server the tests opened (after()). */
export async function closeAll(): Promise<void> {
  await Promise.all(open.splice(0).map((s) => new Promise<void>((ok) => { s.closeAllConnections?.(); s.close(() => ok()); })));
}

/** An OpenAI chat.completion answering `text`; as SSE when the request asked to stream. */
export function chatAnswer(text: string): (r: Recorded) => Answer {
  return (r) => {
    if (r.body?.stream) {
      const chunk = JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
      const end = JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } });
      return { status: 200, type: 'text/event-stream', body: `data: ${chunk}\n\ndata: ${end}\n\ndata: [DONE]\n\n` };
    }
    return {
      status: 200,
      body: JSON.stringify({
        id: 'x', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      }),
    };
  };
}
