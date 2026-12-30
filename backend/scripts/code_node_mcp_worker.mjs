/**
 * MCP client for code_node_run.mjs, in a worker thread: the only place the servers' URLs and headers live.
 *
 * A port of the former Python runner's McpTransport: handshake once per server (the /mcp-normalised URL first, then the URL
 * as registered), Mcp-Session-Id, plain JSON-RPC or SSE `data:` answers, tools/call, the same error texts.
 *
 * workerData: {servers: {slug: {url, headers}}, timeout_s, flag: Int32Array on a SharedArrayBuffer, port: MessagePort}
 * Each message {id, server, tool, args (JSON text)} gets {id, answer (JSON text)} on the port, then flag[0] = 1 and a
 * notify: the main thread waits on the flag with Atomics.wait. answer is {"result": <tool result>} or
 * {"error": <message>} (a transport failure, as a raised exception in McpTransport).
 *
 * Header values are never printed or logged, and are cut out of every error text.
 */
import { workerData } from 'node:worker_threads';

const { servers, timeout_s: timeoutS, flag, port } = workerData;
const BASE_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const endpoints = {};   // slug -> {url, headers incl. session id}
// Header values, longest first: cut out of every error text (fetch names an invalid header value in its message).
// Values under 4 characters are left alone: they hide nothing and would garble the text ("v" in "Server").
const HEADER_VALUES = Object.values(servers || {}).flatMap((s) => Object.values((s && s.headers) || {}).map(String))
    .filter((v) => v.length >= 4).sort((a, b) => b.length - a.length);

function redact(text) {
    let out = String(text);
    for (const v of HEADER_VALUES) out = out.split(v).join('***');
    return out;
}

/** Plain JSON-RPC, or SSE lines 'data: {...}'. */
function parse(text) {
    try { return JSON.parse(text); } catch (_) { /* SSE below */ }
    for (const line of text.split(/\r\n|\r|\n/)) {
        if (!line.startsWith('data:')) continue;
        try { return JSON.parse(line.slice(5).trim()); } catch (_) { /* next line */ }
    }
    return null;
}

/** POST body; [session id, text]. A non-2xx status fails, as urllib's HTTPError does. */
async function post(url, headers, body) {
    const r = await fetch(url, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutS * 1000),
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`HTTP Error ${r.status}: ${r.statusText}`);
    return [r.headers.get('Mcp-Session-Id'), text];
}

function message(e) {
    const cause = e && e.cause && e.cause.message ? ` (${e.cause.message})` : '';
    return `${e && e.message ? e.message : e}${cause}`;
}

async function connect(slug) {
    if (endpoints[slug]) return endpoints[slug];
    const srv = servers[slug];
    const base = String(srv.url || '').replace(/\/+$/, '');
    const candidates = base.endsWith('/mcp') || base.endsWith('.php') ? [base] : [`${base}/mcp`, base];
    const headers = { ...BASE_HEADERS };
    for (const [k, v] of Object.entries(srv.headers || {})) headers[String(k)] = String(v);
    const init = { jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {},
            clientInfo: { name: 'synergyai-code-node', version: '1.0' } } };
    let last = null;
    for (const url of candidates) {
        let sid, text;
        try {
            [sid, text] = await post(url, headers, init);
        } catch (e) {
            last = message(e);
            continue;
        }
        const data = parse(text);
        if (!data || typeof data !== 'object' || Array.isArray(data) || 'error' in data) {
            last = data && typeof data === 'object' && !Array.isArray(data) ? JSON.stringify(data.error) : 'invalid response';
            continue;
        }
        const session = { ...headers, ...(sid ? { 'Mcp-Session-Id': sid } : {}) };
        await post(url, session, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
        endpoints[slug] = { url, headers: session };
        return endpoints[slug];
    }
    throw new Error(`MCP server '${slug}' did not accept the handshake: ${last}`);
}

const isError = (text) => ({ isError: true, content: [{ type: 'text', text }] });

/** McpTransport.__call__: the tool result, or an isError result; a transport failure throws. */
async function callTool(server, tool, args) {
    if (!Object.prototype.hasOwnProperty.call(servers, server)) return isError(`MCP server '${server}' is not in this workflow`);
    const { url, headers } = await connect(server);
    const [, text] = await post(url, headers, { jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: tool, arguments: args || {} } });
    const data = parse(text);
    if (data && typeof data === 'object' && data.error && typeof data.error === 'object' && 'message' in data.error) {
        return isError(String(data.error.message));
    }
    if (data && typeof data === 'object' && data.result && typeof data.result === 'object' && !Array.isArray(data.result)) {
        return data.result;
    }
    return isError('invalid response');
}

port.on('message', async ({ id, server, tool, args }) => {
    let answer;
    try {
        answer = { result: await callTool(server, tool, JSON.parse(args)) };
    } catch (e) {
        answer = { error: redact(message(e)) };
    }
    port.postMessage({ id, answer: JSON.stringify(answer) });
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
});
