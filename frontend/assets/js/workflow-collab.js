/**
 * Workflow collaboration, phase 1: presence (spec 2026-11-14-workflow-collaboration-design.md).
 *
 * Shows who else has the same workflow open, their mouse on the canvas and the
 * nodes they have selected. Inert unless window.APP_CONFIG.COLLAB_URL is set,
 * which only the container's entrypoint does, so the hosted service never
 * opens a socket.
 *
 * The editor calls WorkflowCollab.opened(editor) when a workflow is loaded and
 * WorkflowCollab.closed(editor) when the canvas is cleared.
 */
(function () {
    'use strict';

    const CURSOR_EVERY_MS = 40;
    const PING_EVERY_MS = 20000;
    const CURSOR_HIDE_MS = 10000;

    function collabBase() {
        const url = window.APP_CONFIG && window.APP_CONFIG.COLLAB_URL;
        return url ? String(url) : '';
    }

    /** ws(s)://…/ws?workflow=ID from a relative or absolute COLLAB_URL. */
    function socketUrl(base, workflowId) {
        const u = new URL(base.replace(/\/?$/, '/') + 'ws', window.location.href);
        u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
        u.searchParams.set('workflow', String(workflowId));
        return u.toString();
    }

    function tabId() {
        try {
            let id = sessionStorage.getItem('collabClient');
            if (!id) {
                id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(16).slice(2));
                sessionStorage.setItem('collabClient', id);
            }
            return id;
        } catch (_) {
            return 'tab-' + Math.random().toString(16).slice(2, 14);
        }
    }

    function displayName() {
        const u = (window.authManager && window.authManager.user) || {};
        const full = [u.first_name, u.last_name].filter(Boolean).join(' ');
        return (full || u.name || u.username || u.email || '').slice(0, 40);
    }

    function initials(name) {
        const parts = String(name || '?').trim().split(/\s+/);
        return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
    }

    class Presence {
        constructor() {
            this.editor = null;
            this.workflowId = null;
            this.ws = null;
            this.client = tabId();
            this.peers = new Map();       // client -> {name, color, select, cursorEl, hideTimer}
            this.retry = 0;
            this.retryTimer = null;
            this.pingTimer = null;
            this.lastCursor = 0;
            this.lastSelect = '';
            this.stopped = false;
            this._onMove = (e) => this._sendCursor(e);
            this._onLeave = () => {
                clearTimeout(this.cursorTimer);
                this.cursorTimer = null;
                this.pendingCursor = null;
                this._send({ t: 'cursor', x: null, y: null });
            };
            this._onSelectMaybe = () => setTimeout(() => this._sendSelection(), 0);
        }

        // --- editor hooks ---------------------------------------------------

        opened(editor) {
            if (!collabBase() || !editor || !editor.currentWorkflowId) return;
            const id = Number(editor.currentWorkflowId);
            if (this.editor === editor && this.workflowId === id && this.ws) {
                // Same workflow re-rendered (the reload after a Save): the node
                // elements are new, so paint the peers' selections again.
                this._mountUi();
                this._paintAllSelections();
                return;
            }
            this.closed();
            this.editor = editor;
            this.workflowId = id;
            this.stopped = false;
            this._mountUi();
            this._connect();
        }

        closed() {
            this.stopped = true;
            clearTimeout(this.retryTimer);
            clearInterval(this.pingTimer);
            if (this.ws) { try { this.ws.close(1000); } catch (_) {} }
            this.ws = null;
            for (const client of [...this.peers.keys()]) this._removePeer(client);
            this._unmountUi();
            this.workflowId = null;
            this.retry = 0;
        }

        // --- socket ---------------------------------------------------------

        _connect() {
            const token = window.authManager && window.authManager.token;
            if (!token || this.stopped) return;
            let sock;
            try {
                sock = new WebSocket(socketUrl(collabBase(), this.workflowId));
            } catch (e) {
                console.warn('[collab] cannot open socket', e);
                return;
            }
            this.ws = sock;
            sock.onopen = () => {
                sock.send(JSON.stringify({ t: 'hello', token, client: this.client, name: displayName() }));
                clearInterval(this.pingTimer);
                this.pingTimer = setInterval(() => this._send({ t: 'ping' }), PING_EVERY_MS);
            };
            sock.onmessage = (ev) => {
                let msg;
                try { msg = JSON.parse(ev.data); } catch (_) { return; }
                this._onMessage(msg);
            };
            sock.onclose = (ev) => {
                if (this.ws !== sock) return;
                this.ws = null;
                clearInterval(this.pingTimer);
                for (const client of [...this.peers.keys()]) this._removePeer(client);
                this._renderAvatars();
                if (this.stopped) return;
                if (ev.code === 4401 || ev.code === 4403) {
                    console.warn('[collab] refused:', ev.code, ev.reason);
                    return;   // a new token or another workflow is needed, not a retry
                }
                const delay = Math.min(30000, 1000 * Math.pow(2, this.retry++));
                this.retryTimer = setTimeout(() => this._connect(), delay);
            };
        }

        _send(msg) {
            if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
        }

        _onMessage(msg) {
            if (window.COLLAB_DEBUG) console.debug('[collab]', JSON.stringify(msg));
            switch (msg.t) {
                case 'welcome':
                    this.retry = 0;
                    this.me = msg.you;
                    for (const p of msg.peers || []) this._addPeer(p);
                    this._renderAvatars();
                    this.lastSelect = '';
                    this._sendSelection();
                    break;
                case 'peer-join':
                    this._addPeer(msg);
                    this._renderAvatars();
                    break;
                case 'peer-leave':
                    this._removePeer(msg.client);
                    this._renderAvatars();
                    break;
                case 'cursor':
                    this._moveCursor(msg.by, msg.x, msg.y);
                    break;
                case 'select': {
                    const p = this.peers.get(msg.by);
                    if (p) { this._paintSelection(p, false); p.select = msg.nodes || []; this._paintSelection(p, true); }
                    break;
                }
            }
        }

        // --- peers ----------------------------------------------------------

        _addPeer(p) {
            const old = this.peers.get(p.client);
            if (old) this._removePeer(p.client);
            const peer = { client: p.client, name: p.name, color: p.color, select: p.select || [], cursorEl: null, hideTimer: null };
            this.peers.set(p.client, peer);
            this._paintSelection(peer, true);
        }

        _removePeer(client) {
            const p = this.peers.get(client);
            if (!p) return;
            this._paintSelection(p, false);
            if (p.cursorEl) p.cursorEl.remove();
            clearTimeout(p.hideTimer);
            this.peers.delete(client);
        }

        // --- cursors --------------------------------------------------------

        /** Canvas coordinates: independent of each viewer's pan and zoom. */
        _toCanvas(e) {
            const ed = this.editor && this.editor.editor;
            if (!ed || !ed.precanvas) return null;
            const r = ed.precanvas.getBoundingClientRect();
            const z = ed.zoom || 1;
            return { x: (e.clientX - r.left) / z, y: (e.clientY - r.top) / z };
        }

        _sendCursor(e) {
            const p = this._toCanvas(e);
            if (!p) return;
            this.pendingCursor = p;
            const wait = CURSOR_EVERY_MS - (Date.now() - this.lastCursor);
            if (wait <= 0) return this._flushCursor();
            // Trailing send: the last position of a quick move must arrive too.
            if (!this.cursorTimer) this.cursorTimer = setTimeout(() => this._flushCursor(), wait);
        }

        _flushCursor() {
            clearTimeout(this.cursorTimer);
            this.cursorTimer = null;
            if (!this.pendingCursor) return;
            this.lastCursor = Date.now();
            this._send({ t: 'cursor', x: this.pendingCursor.x, y: this.pendingCursor.y });
            this.pendingCursor = null;
        }

        _moveCursor(client, x, y) {
            const p = this.peers.get(client);
            const ed = this.editor && this.editor.editor;
            if (!p || !ed || !ed.precanvas) return;
            if (x === null || y === null) { if (p.cursorEl) p.cursorEl.style.display = 'none'; return; }
            if (!p.cursorEl || !p.cursorEl.isConnected) {
                p.cursorEl = document.createElement('div');
                p.cursorEl.className = 'collab-cursor';
                p.cursorEl.style.setProperty('--collab-color', p.color);
                const label = document.createElement('span');
                label.textContent = p.name;
                p.cursorEl.innerHTML = '<svg width="16" height="20" viewBox="0 0 16 20" aria-hidden="true"><path d="M1 1l13 9.5-6 .8-3.4 6.2z" fill="var(--collab-color)" stroke="#fff" stroke-width="1.2"/></svg>';
                p.cursorEl.appendChild(label);
                ed.precanvas.appendChild(p.cursorEl);
            }
            p.cursorEl.style.display = '';
            p.cursorEl.style.transform = `translate(${x}px, ${y}px) scale(${1 / (ed.zoom || 1)})`;
            clearTimeout(p.hideTimer);
            p.hideTimer = setTimeout(() => { if (p.cursorEl) p.cursorEl.style.display = 'none'; }, CURSOR_HIDE_MS);
        }

        _rescaleCursors() {
            const z = (this.editor && this.editor.editor && this.editor.editor.zoom) || 1;
            for (const p of this.peers.values()) {
                if (!p.cursorEl) continue;
                p.cursorEl.style.transform = p.cursorEl.style.transform.replace(/scale\([^)]*\)/, `scale(${1 / z})`);
            }
        }

        // --- selections -----------------------------------------------------
        // Nodes are named by their database id (node.data.db_node_id), which is
        // the same for everyone who loaded the workflow; Drawflow ids are not.
        // A node added since the last save has no database id and is not shown.

        /** Drawflow id -> database id, from the editor's own load map (code
         *  nodes don't carry db_node_id in their data). Keys >= 1e9 are the
         *  Start node's alias and are skipped. */
        _dbIdsByDrawflow() {
            const out = {};
            const map = (this.editor && this.editor.dbNodeToDrawflowMap) || {};
            for (const [db, df] of Object.entries(map)) {
                if (Number(db) < 1e9) out[String(df)] = String(db);
            }
            return out;
        }

        _localSelection() {
            if (!this.editor || !this.editor.container) return [];
            const byDf = this._dbIdsByDrawflow();
            const ids = [];
            for (const el of this.editor.container.querySelectorAll('.drawflow-node.selected, .drawflow-node.multi-selected')) {
                const db = byDf[el.id.replace(/^node-/, '')];
                if (db) ids.push(db);
            }
            return [...new Set(ids)];
        }

        _sendSelection() {
            const sel = this._localSelection();
            const key = sel.join(',');
            if (key === this.lastSelect) return;
            this.lastSelect = key;
            this._send({ t: 'select', nodes: sel });
        }

        _nodeEl(dbId) {
            const map = this.editor && this.editor.dbNodeToDrawflowMap;
            const df = map && map[dbId];
            return df ? document.getElementById('node-' + df) : null;
        }

        _paintSelection(p, on) {
            for (const dbId of p.select || []) {
                const el = this._nodeEl(dbId);
                if (!el) continue;
                const owners = new Set((el.dataset.collabBy || '').split(' ').filter(Boolean));
                if (on) owners.add(p.client); else owners.delete(p.client);
                el.dataset.collabBy = [...owners].join(' ');
                if (owners.size) {
                    const color = this.peers.get([...owners][0])?.color || p.color;
                    el.classList.add('collab-selected');
                    el.style.setProperty('--collab-color', color);
                } else {
                    el.classList.remove('collab-selected');
                    el.style.removeProperty('--collab-color');
                }
            }
        }

        _paintAllSelections() {
            for (const p of this.peers.values()) this._paintSelection(p, true);
        }

        // --- UI -------------------------------------------------------------

        _mountUi() {
            const ed = this.editor;
            if (!ed || !ed.container) return;
            ed.container.removeEventListener('mousemove', this._onMove);
            ed.container.removeEventListener('mouseleave', this._onLeave);
            ed.container.removeEventListener('mouseup', this._onSelectMaybe);
            document.removeEventListener('keyup', this._onSelectMaybe);
            ed.container.addEventListener('mousemove', this._onMove);
            ed.container.addEventListener('mouseleave', this._onLeave);
            ed.container.addEventListener('mouseup', this._onSelectMaybe);
            document.addEventListener('keyup', this._onSelectMaybe);
            if (ed.editor && !ed._collabZoomHooked) {
                ed._collabZoomHooked = true;
                ed.editor.on('zoom', () => this._rescaleCursors());
            }
            this._renderAvatars();
        }

        _unmountUi() {
            const ed = this.editor;
            if (ed && ed.container) {
                ed.container.removeEventListener('mousemove', this._onMove);
                ed.container.removeEventListener('mouseleave', this._onLeave);
                ed.container.removeEventListener('mouseup', this._onSelectMaybe);
            }
            document.removeEventListener('keyup', this._onSelectMaybe);
            document.getElementById('collab-avatars')?.remove();
        }

        _renderAvatars() {
            const bar = document.getElementById('workflow-top-toolbar');
            let box = document.getElementById('collab-avatars');
            if (!bar || this.peers.size === 0) { box?.remove(); return; }
            if (!box) {
                box = document.createElement('div');
                box.id = 'collab-avatars';
                box.className = 'collab-avatars';
                bar.prepend(box);
            }
            box.replaceChildren();
            for (const p of this.peers.values()) {
                const a = document.createElement('span');
                a.className = 'collab-avatar';
                a.style.setProperty('--collab-color', p.color);
                a.textContent = initials(p.name);
                a.title = p.name;
                box.appendChild(a);
            }
        }
    }

    const presence = new Presence();
    window.WorkflowCollab = {
        opened: (editor) => presence.opened(editor),
        closed: (editor) => { if (!editor || presence.editor === editor) presence.closed(); },
        _socketUrl: socketUrl,
        _initials: initials,
    };
})();
