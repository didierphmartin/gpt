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
 *
 * Phase 2 (SharedEdits below): every edit is sent as ops (workflow-collab-ops.js
 * finds them by comparing the canvas with its last snapshot), numbered by the
 * collab service and applied by everyone in the same order. The earliest
 * person in the room saves when the service asks; nobody rebuilds the canvas
 * after a save, the new database ids are remapped by node uid instead.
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

    /** On the tunnel's guest page (collab-guest.js). */
    function isGuest() {
        return !!(window.APP_CONFIG && window.APP_CONFIG.GPT_EDITION === 'guest');
    }

    function displayName() {
        if (isGuest()) return String((window.CollabGuest && window.CollabGuest.name) || 'Guest').slice(0, 40);
        const u = (window.authManager && window.authManager.user) || {};
        const full = [u.first_name, u.last_name].filter(Boolean).join(' ');
        return (full || u.name || u.username || u.email || '').slice(0, 40);
    }

    function initials(name) {
        const parts = String(name || '?').trim().split(/\s+/);
        return ((parts[0] || '?')[0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
    }


    const TICK_DEBOUNCE_MS = 100;
    const TICK_EVERY_MS = 1000;
    const DRAG_TICK_MS = 100;

    /** Drawflow helpers on the WorkflowEditor's own editor. */
    function homeOf(editor) {
        return editor && editor.editor && editor.editor.drawflow && editor.editor.drawflow.drawflow
            && editor.editor.drawflow.drawflow.Home && editor.editor.drawflow.drawflow.Home.data || {};
    }

    function editorFields(editor) {
        const out = {};
        for (const f of window.WorkflowCollabOps.META_FIELDS) out[f] = editor[f];
        return out;
    }

    class SharedEdits {
        constructor(presence) {
            this.p = presence;
            this.editor = null;
            this.active = false;          // false for ingestion workflows (presence only, spec §11 q4)
            this.snap = null;
            this.applying = false;
            this.syncing = false;         // a newcomer catching up: waits for a save, then reloads
            this.waitSave = false;
            this.buffer = [];
            this.appliedSeq = 0;
            this.lastOwnSeq = 0;
            this.saveStartSeq = 0;
            this.batchNo = 0;
            this.pending = new Map();     // op key -> number of my batches not yet numbered
            this.batchKeys = new Map();   // my batch id -> its op keys
            this.tickTimer = null;
            this.lastDragTick = 0;
            this.interval = null;
            this._schedule = () => this._scheduleTick();
            this._onDrag = (e) => {
                if (!e.buttons) return;
                const now = Date.now();
                if (now - this.lastDragTick >= DRAG_TICK_MS) { this.lastDragTick = now; this.tick(); }
            };
        }

        get ops() { return window.WorkflowCollabOps; }

        start(editor) {
            this.stop();
            this.editor = editor;
            this.active = !!this.ops && !(editor._isIngestionWorkflow && editor._isIngestionWorkflow());
            if (!this.active) return;
            this._ensureUids();
            this.snap = this._take();
            document.addEventListener('mouseup', this._schedule, true);
            document.addEventListener('keyup', this._schedule, true);
            document.addEventListener('change', this._schedule, true);
            document.addEventListener('input', this._schedule, true);
            document.addEventListener('click', this._schedule, true);
            document.addEventListener('mousemove', this._onDrag, true);
            if (editor.editor && !editor._collabEditsHooked) {
                editor._collabEditsHooked = true;
                for (const ev of ['nodeCreated', 'nodeRemoved', 'connectionCreated', 'connectionRemoved', 'nodeMoved', 'nodeDataChanged']) {
                    editor.editor.on(ev, () => window.WorkflowCollab._edits()?._scheduleTick());
                }
            }
            this.interval = setInterval(() => this.tick(), TICK_EVERY_MS);
        }

        stop() {
            clearInterval(this.interval);
            clearTimeout(this.tickTimer);
            this.interval = this.tickTimer = null;
            for (const ev of ['mouseup', 'keyup', 'change', 'input', 'click']) document.removeEventListener(ev, this._schedule, true);
            document.removeEventListener('mousemove', this._onDrag, true);
            this.active = false;
            this.syncing = this.waitSave = false;
            this.buffer = [];
            this.pending.clear();
            this.batchKeys.clear();
            this.snap = null;
        }

        /** The canvas was rebuilt for the same workflow (a newcomer's catch-up reload). */
        reopened() {
            if (!this.active) return;
            this._ensureUids();
            this.snap = this._take();
        }

        // --- local edits -> ops ----------------------------------------------

        _ensureUids() {
            for (const n of Object.values(homeOf(this.editor))) {
                if (n && n.data && !n.data.uid) n.data.uid = this.ops.newUid();
            }
        }

        _take() {
            return this.ops.snapshot(homeOf(this.editor), editorFields(this.editor));
        }

        _contentHtml(df) {
            const el = document.getElementById('node-' + df);
            const content = el && el.querySelector('.drawflow_content_node');
            return content ? content.innerHTML : undefined;
        }

        _scheduleTick() {
            if (!this.active) return;
            clearTimeout(this.tickTimer);
            this.tickTimer = setTimeout(() => this.tick(), TICK_DEBOUNCE_MS);
        }

        /** Send whatever changed on this canvas since the last snapshot. */
        tick() {
            if (!this.active || this.applying || this.syncing || !this.snap || !this.p.isOpen()) return;
            this._ensureUids();
            const next = this._take();
            const ops = this.ops.diff(this.snap, next, (df) => this._contentHtml(df));
            this.snap = next;
            if (!ops.length) return;
            const batch = this.p.client.slice(0, 8) + '-' + (++this.batchNo);
            const keys = ops.map((o) => this.ops.opKey(o));
            for (const k of keys) this.pending.set(k, (this.pending.get(k) || 0) + 1);
            this.batchKeys.set(batch, keys);
            this.p._send({ t: 'ops', batch, ops });
            this.editor._workflowDirty = true;   // leaving the workflow saves it, as for any edit
        }

        // --- messages from the room --------------------------------------------

        onWelcome(msg) {
            const seen = this.appliedSeq;
            this.appliedSeq = msg.seq || 0;
            if (!this.active || !msg.seq) return;   // a fresh room: what we loaded is current
            if (this.snap && seen === msg.seq) return;   // a reconnect that missed nothing
            // Someone has edited since the room opened: what we loaded may be behind.
            this.syncing = true;
            this.buffer = [];
            if (msg.dirty) this.waitSave = true;    // the leader has been asked to save
            else this._catchUp(msg.saved_seq || 0);
        }

        async _catchUp(baseSeq) {
            this.waitSave = false;
            try {
                await this.editor.loadWorkflow(this.p.workflowId, { quiet: true });
            } catch (e) {
                console.warn('[collab] catch-up reload failed', e);
            }
            const later = this.buffer.filter((m) => m.seq > baseSeq);
            this.buffer = [];
            this.syncing = false;
            this._ensureUids();
            for (const m of later) this._applyRemote(m);
            this.snap = this._take();
        }

        /** The room did not number my batch (a guest while the host is away, or a field a guest may not set). */
        onRefused(msg) {
            this._settle(msg.batch);
        }

        _settle(batch) {
            for (const k of this.batchKeys.get(batch) || []) {
                const n = (this.pending.get(k) || 1) - 1;
                if (n > 0) this.pending.set(k, n); else this.pending.delete(k);
            }
            this.batchKeys.delete(batch);
        }

        /** Only guests are left: what was not saved is gone, so show what the database has. */
        onHostAway(msg) {
            if (!this.active) return;
            this.pending.clear();
            this.batchKeys.clear();
            this.syncing = true;
            this.buffer = [];
            this._catchUp(msg.seq || 0);
        }

        onOps(msg) {
            if (!this.active) return;
            if (this.syncing) { this.buffer.push(msg); return; }
            if (msg.by === this.p.client) {
                // My own batch, numbered: already on my canvas.
                this._settle(msg.batch);
                this.appliedSeq = msg.seq;
                this.lastOwnSeq = msg.seq;
                return;
            }
            this.tick();   // send my own changes first, so they are not taken for the remote ones
            this._applyRemote(msg);
            this.snap = this._take();
        }

        _applyRemote(msg) {
            // An edit of mine not yet numbered comes after this one everywhere, so
            // it wins: skip the older remote op on the same thing. A removal is
            // never skipped (an edit of a node removed before it is a no-op).
            const ops = (msg.ops || []).filter((o) => o.op === 'node.remove' || !this.pending.has(this.ops.opKey(o)));
            this.applying = true;
            try {
                for (const op of ops) {
                    try { this._apply(op); } catch (e) { console.warn('[collab] op failed', op.op, e); }
                }
            } finally {
                this.applying = false;
            }
            this.appliedSeq = Math.max(this.appliedSeq, msg.seq || 0);
        }

        _dfOf(uid) {
            for (const [df, n] of Object.entries(homeOf(this.editor))) {
                if (n && n.data && n.data.uid === uid) return df;
            }
            return null;
        }

        _apply(op) {
            const ed = this.editor.editor;
            const home = homeOf(this.editor);
            switch (op.op) {
                case 'node.add': {
                    const have = this._dfOf(op.id);
                    if (have) {   // already here (a catch-up replay): bring it up to date instead
                        this._apply({ op: 'node.update', id: op.id, data: op.data, html: op.html });
                        this._apply({ op: 'node.move', id: op.id, x: op.x, y: op.y });
                        return;
                    }
                    ed.addNode(op.name, op.ins || 0, op.outs || 0, op.x || 0, op.y || 0, op.cls || '', { ...(op.data || {}), uid: op.id }, op.html || '');
                    break;
                }
                case 'node.remove': {
                    const df = this._dfOf(op.id);
                    if (df) ed.removeNodeId('node-' + df);
                    break;
                }
                case 'node.move': {
                    const df = this._dfOf(op.id);
                    if (!df) return;
                    home[df].pos_x = op.x;
                    home[df].pos_y = op.y;
                    const el = document.getElementById('node-' + df);
                    if (el) { el.style.left = op.x + 'px'; el.style.top = op.y + 'px'; }
                    ed.updateConnectionNodes('node-' + df);
                    break;
                }
                case 'node.update': {
                    const df = this._dfOf(op.id);
                    if (!df) return;
                    const local = home[df].data || {};
                    // A guest's edit carries placeholders for what it was never sent; keep ours.
                    const data = isGuest() ? (op.data || {}) : this.ops.restoreMasked(op.data || {}, local);
                    ed.updateNodeDataFromId(df, { ...data, uid: op.id, db_node_id: local.db_node_id });
                    if (typeof op.html === 'string') {
                        const content = document.querySelector('#node-' + df + ' .drawflow_content_node');
                        if (content) content.innerHTML = op.html;
                    }
                    ed.updateConnectionNodes('node-' + df);
                    break;
                }
                case 'node.ports': {
                    const df = this._dfOf(op.id);
                    if (!df) return;
                    let have = Object.keys(home[df].outputs || {}).length;
                    while (have < op.outs) { ed.addNodeOutput(df); have++; }
                    while (have > op.outs) { ed.removeNodeOutput(df, 'output_' + have); have--; }
                    break;
                }
                case 'edge.add': {
                    const from = this._dfOf(op.from), to = this._dfOf(op.to);
                    if (!from || !to || !home[from].outputs[op.fromPort] || !home[to].inputs[op.toPort]) return;
                    const exists = (home[from].outputs[op.fromPort].connections || [])
                        .some((c) => String(c.node) === String(to) && c.output === op.toPort);
                    if (!exists) ed.addConnection(from, to, op.fromPort, op.toPort);
                    break;
                }
                case 'edge.remove': {
                    const from = this._dfOf(op.from), to = this._dfOf(op.to);
                    if (from && to) ed.removeSingleConnection(from, to, op.fromPort, op.toPort);
                    break;
                }
                case 'meta.update': {
                    for (const [k, v] of Object.entries(op.fields || {})) {
                        if (window.WorkflowCollabOps.META_FIELDS.includes(k)) this.editor[k] = v;
                    }
                    this.editor.updateWorkflowInfoBox && this.editor.updateWorkflowInfoBox();
                    break;
                }
            }
        }

        // --- saving ---------------------------------------------------------

        /** Called by the editor as a save begins: everything up to here is in it. */
        saveStarting() {
            if (!this.active || !this.p.isOpen()) return;
            this.tick();
            this.saveStartSeq = this.appliedSeq;
        }

        /** Called by the editor after a save, instead of rebuilding the canvas. */
        afterSave() {
            if (!this.active || !this.p.isOpen()) return false;
            this.p._send({ t: 'saved', seq: this.saveStartSeq });
            return true;
        }

        async onSaveRequest() {
            if (!this.active || this.syncing || isGuest()) return;
            const ed = this.editor;
            ed._collabQuietSave = true;
            ed._collabSaveError = null;
            try {
                await ed.saveWorkflow();
            } finally {
                ed._collabQuietSave = false;
            }
            if (ed._collabSaveError) this.p._send({ t: 'save-failed', error: ed._collabSaveError });
        }

        async onSaved(msg) {
            if (!this.active) return;
            if (this.syncing) {
                if (this.waitSave) this._catchUp(msg.seq);
                return;
            }
            if (msg.seq >= this.lastOwnSeq && !this.pending.size) this.editor._workflowDirty = false;
            await this._remapDbIds();
        }

        /** Every save gives the nodes new database ids; find them by uid. */
        async _remapDbIds() {
            const ed = this.editor;
            const base = (window.APP_CONFIG && window.APP_CONFIG.API_BASE_URL) || '/gpt/backend/api/v1';
            let graph;
            try {
                const r = await fetch(`${base}/workflows/${this.p.workflowId}?_=${Date.now()}`, { headers: ed.getAuthHeaders() });
                const j = await r.json();
                graph = (j.data && j.data.graph) || j.graph;
            } catch (e) {
                console.warn('[collab] could not refresh node ids', e);
                return;
            }
            if (!graph || !Array.isArray(graph.nodes)) return;
            const home = homeOf(ed);
            const map = {};
            for (const n of graph.nodes) {
                const uid = n.config && n.config.uid;
                const df = uid && this._dfOf(uid);
                if (!df) continue;
                home[df].data.db_node_id = n.id;
                map[n.id] = String(df);
                if (home[df].name === 'start') map[1000000000 + Number(n.id)] = String(df);
            }
            ed.dbNodeToDrawflowMap = map;
        }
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
            this.edits = new SharedEdits(this);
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
                // Same workflow re-rendered (a reload after a Save outside a room, or a
                // newcomer's catch-up): the node elements are new.
                this.edits.reopened();
                this._mountUi();
                this._paintAllSelections();
                return;
            }
            this.closed();
            this.editor = editor;
            this.workflowId = id;
            this.stopped = false;
            this.edits.start(editor);
            this._mountUi();
            this._connect();
        }

        closed() {
            this.stopped = true;
            this.edits.stop();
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
                    if (isGuest()) window.CollabGuest?.ended?.('The invite was revoked or has expired. Ask for a new link.', true);
                    return;   // a new token or another workflow is needed, not a retry
                }
                const delay = Math.min(30000, 1000 * Math.pow(2, this.retry++));
                this.retryTimer = setTimeout(() => this._connect(), delay);
            };
        }

        isOpen() {
            return !!(this.ws && this.ws.readyState === 1);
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
                    this.edits.onWelcome(msg);
                    for (const p of msg.peers || []) this._addPeer(p);
                    this._renderAvatars();
                    this._setPaused(isGuest() && !msg.host);
                    this.lastSelect = '';
                    this._sendSelection();
                    break;
                case 'peer-join':
                    this._addPeer(msg);
                    this._renderAvatars();
                    if (msg.role !== 'guest') this._setPaused(false);
                    break;
                case 'host-away':
                    this.edits.onHostAway(msg);
                    this._setPaused(isGuest());
                    break;
                case 'ops-refused':
                    this.edits.onRefused(msg);
                    break;
                case 'peer-leave':
                    this._removePeer(msg.client);
                    this._renderAvatars();
                    break;
                case 'cursor':
                    this._moveCursor(msg.by, msg.x, msg.y);
                    break;
                case 'ops':
                    this.edits.onOps(msg);
                    break;
                case 'saved':
                    this.edits.onSaved(msg);
                    break;
                case 'save-request':
                    this.edits.onSaveRequest();
                    break;
                case 'save-failed':
                    console.warn('[collab] a save failed:', msg.error);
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
            const peer = { client: p.client, name: p.name, color: p.color, role: p.role || 'member', select: p.select || [], cursorEl: null, hideTimer: null };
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
        // Nodes are named by their permanent uid (node.data.uid), the same for
        // everyone; Drawflow and database ids change on every save.

        _localSelection() {
            if (!this.editor || !this.editor.container) return [];
            const home = homeOf(this.editor);
            const ids = [];
            for (const el of this.editor.container.querySelectorAll('.drawflow-node.selected, .drawflow-node.multi-selected')) {
                const n = home[el.id.replace(/^node-/, '')];
                if (n && n.data && n.data.uid) ids.push(String(n.data.uid));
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

        _nodeEl(uid) {
            const df = this.edits.editor === this.editor ? this.edits._dfOf(uid) : null;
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
            if (window.CollabShare && window.CollabShare.available()) window.CollabShare.mountButton(this);
        }

        /** A guest edits only while someone who can save is in the room. */
        _setPaused(on) {
            const ed = this.editor;
            this.paused = !!on;
            if (ed && ed.editor) ed.editor.editor_mode = on ? 'fixed' : 'edit';
            let bar = document.getElementById('collab-paused');
            if (!on) { bar?.remove(); return; }
            if (!bar && ed && ed.container) {
                bar = document.createElement('div');
                bar.id = 'collab-paused';
                bar.className = 'collab-paused';
                bar.textContent = 'The person sharing this workflow is not here. You can look, and edit again when they are back.';
                ed.container.parentElement.appendChild(bar);
            }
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
            document.getElementById('collab-share-btn')?.remove();
            document.getElementById('collab-paused')?.remove();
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
                a.title = p.role === 'guest' ? p.name + ' (guest)' : p.name;
                if (p.role === 'guest') a.classList.add('collab-avatar-guest');
                box.appendChild(a);
            }
        }
    }

    const presence = new Presence();
    window.WorkflowCollab = {
        opened: (editor) => presence.opened(editor),
        closed: (editor) => { if (!editor || presence.editor === editor) presence.closed(); },
        saveStarting: (editor) => { if (presence.editor === editor) presence.edits.saveStarting(); },
        handlesReload: (editor, id) => presence.editor === editor && Number(id) === presence.workflowId
            && presence.edits.afterSave(),
        _edits: () => presence.edits,
        _socketUrl: socketUrl,
        _initials: initials,
    };
})();
