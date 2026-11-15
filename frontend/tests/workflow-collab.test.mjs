import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../assets/js/workflow-collab.js', import.meta.url), 'utf8');

function load({ collabUrl, href = 'http://host.test:8080/gpt/' } = {}) {
    const sockets = [];
    const ctx = {
        console, URL, setTimeout, clearTimeout, setInterval, clearInterval,
        location: { href },
        sessionStorage: { getItem: () => null, setItem: () => {} },
        crypto: { randomUUID: () => '11111111-2222-3333-4444-555555555555' },
        document: { getElementById: () => null, addEventListener() {}, removeEventListener() {} },
        WebSocket: class { constructor(url) { this.url = url; sockets.push(this); } close() {} },
        APP_CONFIG: collabUrl === undefined ? {} : { COLLAB_URL: collabUrl },
        authManager: { token: 'tok', user: { first_name: 'Ada', last_name: 'Lovelace' } },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    return { api: ctx.WorkflowCollab, sockets };
}

const fakeEditor = () => ({
    currentWorkflowId: 42,
    container: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [] },
    editor: { on() {}, precanvas: null },
});

test('inert without COLLAB_URL: no socket is opened (the hosted service)', () => {
    const { api, sockets } = load();
    api.opened(fakeEditor());
    assert.equal(sockets.length, 0);
});

test('opens one socket per workflow, at <COLLAB_URL>ws?workflow=ID', () => {
    const { api, sockets } = load({ collabUrl: '/gpt/collab/' });
    const ed = fakeEditor();
    api.opened(ed);
    api.opened(ed);   // the reload after a Save: same socket
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].url, 'ws://host.test:8080/gpt/collab/ws?workflow=42');
});

test('socket URL: https becomes wss, absolute URLs are kept, a missing slash is added', () => {
    const { api } = load({ collabUrl: '/' });
    assert.equal(api._socketUrl('/gpt/collab', 7), 'ws://host.test:8080/gpt/collab/ws?workflow=7');
    assert.equal(api._socketUrl('https://abc.trycloudflare.com/', 7), 'wss://abc.trycloudflare.com/ws?workflow=7');
    assert.equal(api._socketUrl('http://localhost:8791/', 7), 'ws://localhost:8791/ws?workflow=7');
});

test('initials', () => {
    const { api } = load();
    assert.equal(api._initials('Ada Lovelace'), 'AL');
    assert.equal(api._initials('didier'), 'D');
    assert.equal(api._initials(''), '?');
});
