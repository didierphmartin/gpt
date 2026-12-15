/**
 * Digital Twin Library
 *
 * Left-nav pane listing the caller's twins (GET /workflows?kind=twin). A twin is a workflow with
 * kind='twin'; a click on a row opens it in the workflow editor in twin mode. "New" asks for a
 * name with an inline input (no native dialog) and creates the twin with POST /workflows.
 */
class DigitalTwinLibrary {
    constructor(t) {
        this.t = typeof t === 'function' ? t : (k) => k;
        this.rows = [];
        this.api = window.APP_CONFIG?.API_BASE_URL || '/gpt/backend/api/v1';
    }

    /** The twin rows of a GET /workflows response, sorted by name (a defensive kind filter). */
    static rowsFromResponse(json) {
        const list = Array.isArray(json) ? json : (Array.isArray(json?.data) ? json.data : []);
        return list
            .filter(w => w && w.kind === 'twin')
            .map(w => ({ id: w.id, name: w.name, updated_at: w.updated_at ?? null }))
            .sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base' }));
    }

    headers() { return window.chatApp?.getAuthHeaders?.() || {}; }

    init() {
        this.treeContainer = document.getElementById('twins-tree');
        this.newBtn = document.getElementById('twins-new-btn');
        this.newForm = document.getElementById('twins-new-form');
        this.nameInput = document.getElementById('twins-name-input');
        this.createBtn = document.getElementById('twins-create-btn');
        this.statusLine = document.getElementById('twins-status');
        this.newBtn?.addEventListener('click', () => this.toggleForm(true));
        this.createBtn?.addEventListener('click', () => this.create(this.nameInput?.value));
        this.nameInput?.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') this.create(this.nameInput.value);
            if (e.key === 'Escape') this.toggleForm(false);
        });
    }

    toggleForm(show) {
        this.newForm?.classList.toggle('hidden', !show);
        if (show) { if (this.nameInput) { this.nameInput.value = ''; this.nameInput.focus(); } }
    }

    setStatus(msg) {
        if (!this.statusLine) return;
        this.statusLine.textContent = msg || '';
        this.statusLine.classList.toggle('hidden', !msg);
    }

    async loadTree() {
        try {
            const res = await fetch(`${this.api}/workflows?kind=twin&_=${Date.now()}`, { headers: this.headers(), cache: 'no-store' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            this.rows = DigitalTwinLibrary.rowsFromResponse(await res.json());
            this.renderTree();
        } catch (err) {
            console.error('[digitalTwinLibrary] loadTree failed:', err);
            if (this.treeContainer) {
                this.treeContainer.innerHTML = `<div class="text-center text-red-500 text-sm py-6">${this.esc(err.message)}</div>`;
            }
        }
    }

    renderTree() {
        if (!this.treeContainer) return;
        if (this.rows.length === 0) {
            this.treeContainer.innerHTML = `<div class="text-center text-gray-400 text-sm py-6">${this.esc(this.t('twin.empty'))}</div>`;
            return;
        }
        this.treeContainer.innerHTML = this.rows.map(r => `
            <div class="mcp-lib-item" data-twin-id="${r.id}">
                <span>🪞</span><span class="flex-1 truncate">${this.esc(r.name)}</span>
            </div>`).join('');
        this.treeContainer.querySelectorAll('[data-twin-id]').forEach(el =>
            el.addEventListener('click', () => this.open(Number(el.dataset.twinId))));
    }

    async create(name) {
        const clean = String(name || '').trim();
        if (!clean) return;
        this.setStatus('');
        try {
            const res = await fetch(`${this.api}/workflows`, {
                method: 'POST', headers: this.headers(),
                body: JSON.stringify({ name: clean, description: '', kind: 'twin' }),
            });
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
            const id = Number(body.data?.id ?? body.id);
            this.toggleForm(false);
            await this.loadTree();
            if (id) await this.open(id);
        } catch (err) {
            console.error('[digitalTwinLibrary] create failed:', err);
            this.setStatus(err.message);
        }
    }

    /** Opens the twin in the workflow editor: editor.loadWorkflow(id, { twin: true }). */
    /** The twin the Digital Twin button opens: the one open last, else the first listed; null when there are none. */
    static pickTwin(rows, lastId) {
        if (!Array.isArray(rows) || !rows.length) return null;
        return rows.find(r => Number(r.id) === Number(lastId)) || rows[0];
    }

    /**
     * The Digital Twin button: the twin canvas and its palette, like the Workflows button shows the editor.
     * A twin already on the canvas stays; else the last one opened (or the first); with none, the New name field.
     */
    async showCanvas() {
        await this.loadTree();
        const ed = window.workflowEditor;
        const shown = ed?._twinMode && this.rows.some(r => Number(r.id) === Number(ed.currentWorkflowId));
        if (shown) {
            const panel = window.agentTeamsPanel;
            if (panel && !panel.isActive && typeof panel.show === 'function') panel.show();
            return;
        }
        const row = DigitalTwinLibrary.pickTwin(this.rows, localStorage.getItem('twin:last'));
        if (!row) { this.toggleForm(true); return; }
        await this.open(Number(row.id));
    }

    async open(id) {
        try { localStorage.setItem('twin:last', String(id)); } catch (_) { /* storage off: no memory of the last twin */ }
        const panel = window.agentTeamsPanel;
        if (panel && !panel.isActive && typeof panel.show === 'function') panel.show();
        let ed = window.workflowEditor;
        for (let i = 0; i < 20 && !ed?.loadWorkflow; i++) {
            await new Promise(r => setTimeout(r, 50));
            ed = window.workflowEditor;
        }
        if (!ed) { this.setStatus(this.t('twin.editorUnavailable')); return; }
        await ed.loadWorkflow(id, { twin: true });
    }

    esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    }
}

if (typeof window !== 'undefined') window.DigitalTwinLibrary = DigitalTwinLibrary;
if (typeof module === 'object' && module.exports) module.exports = { DigitalTwinLibrary };
