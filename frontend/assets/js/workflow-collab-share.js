/**
 * Workflow collaboration, phase 3: the owner's Share dialog (spec §6.1, §6.4).
 *
 * Individual edition only (each person has their own install). Creates an
 * invite link for the open workflow, lists the live ones with Revoke, and
 * says whether the tunnel is up. Calls the collab service through Apache
 * (APP_CONFIG.COLLAB_URL: /share and /invites) with the owner's session.
 */
(function () {
    'use strict';

    const TUNNEL_CMD = 'docker compose --profile share up -d tunnel';

    function base() {
        return String((window.APP_CONFIG && window.APP_CONFIG.COLLAB_URL) || '').replace(/\/?$/, '/');
    }

    function available() {
        return !!(window.APP_CONFIG && window.APP_CONFIG.GPT_EDITION === 'individual' && window.APP_CONFIG.COLLAB_URL);
    }

    async function call(method, path, body) {
        const headers = { Accept: 'application/json' };
        const token = window.authManager && window.authManager.token;
        if (token) headers.Authorization = 'Bearer ' + token;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const r = await fetch(base() + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        let j = null;
        try { j = await r.json(); } catch (_) {}
        if (!r.ok || !j || j.success === false) {
            const err = new Error((j && j.error) || ('HTTP ' + r.status));
            err.code = j && j.code;
            throw err;
        }
        return j.data;
    }

    function el(tag, attrs, ...children) {
        const e = document.createElement(tag);
        for (const [k, v] of Object.entries(attrs || {})) {
            if (k === 'class') e.className = v;
            else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
            else e.setAttribute(k, v);
        }
        for (const c of children) if (c != null) e.append(c);
        return e;
    }

    function when(ts) {
        return ts ? new Date(ts * 1000).toLocaleString() : 'never';
    }

    class ShareDialog {
        constructor(editor) {
            this.editor = editor;
            this.workflowId = Number(editor.currentWorkflowId);
            this.status = null;
        }

        async open() {
            document.getElementById('collab-share-dialog')?.remove();
            this.box = el('div', { class: 'collab-share-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'collab-share-title' });
            this.root = el('div', { id: 'collab-share-dialog', class: 'collab-share-backdrop', onclick: (e) => { if (e.target === this.root) this.close(); } }, this.box);
            this._onKey = (e) => { if (e.key === 'Escape') this.close(); };
            document.addEventListener('keydown', this._onKey);
            document.body.appendChild(this.root);
            this.box.append(el('p', {}, 'Loading…'));
            await this.render();
        }

        close() {
            document.removeEventListener('keydown', this._onKey);
            this.root?.remove();
        }

        async render(newLink) {
            let invites = [];
            let error = '';
            try {
                [this.status, invites] = await Promise.all([call('GET', 'share'), call('GET', 'invites?workflow=' + this.workflowId)]);
            } catch (e) {
                // Deleted since it was opened: the editor closes it and says so.
                if (e.code === 'workflow_gone' && this.editor._closeIfWorkflowGone && await this.editor._closeIfWorkflowGone(this.workflowId)) {
                    this.close();
                    return;
                }
                error = e.message;
            }
            const name = this.editor.currentWorkflowName || 'this workflow';
            const b = this.box;
            b.replaceChildren(el('h2', { id: 'collab-share-title' }, 'Share “' + name + '”'));
            if (error) {
                b.append(el('p', { class: 'collab-share-error' }, 'The sharing service did not answer: ' + error));
                b.append(el('div', { class: 'collab-share-actions' }, el('button', { type: 'button', onclick: () => this.close() }, 'Close')));
                return;
            }
            b.append(this._addressSection());
            b.append(this._createSection(newLink));
            b.append(this._listSection(invites));
            b.append(el('p', { class: 'collab-share-note' },
                'A guest sees your mouse and changes, and can move, add, connect and configure nodes. A guest cannot run the workflow '
                + '(they can follow your runs with Monitoring), see your keys and passwords, or open your other workflows.'));
            b.append(el('div', { class: 'collab-share-actions' }, el('button', { type: 'button', onclick: () => this.close() }, 'Close')));
        }

        _addressSection() {
            const s = this.status || {};
            const sec = el('section', {});
            if (s.public_url) {
                sec.append(el('p', {}, 'Public address: ', el('code', {}, s.public_url),
                    s.source === 'tunnel' ? ' (the quick tunnel; it changes when the tunnel restarts)' : ' (pasted)'));
                return sec;
            }
            const cmd = el('code', { class: 'collab-share-cmd' }, TUNNEL_CMD);
            sec.append(el('p', {}, 'Not reachable from outside this computer yet. To share, run this in the SynergyAI folder, then reopen this dialog:'), cmd);
            const input = el('input', { type: 'url', placeholder: 'https://… (another tunnel pointing at 127.0.0.1:8791)' });
            sec.append(el('p', { class: 'collab-share-small' }, 'Or paste the address of a tunnel you run yourself. Point it at port 8791 only, never at 8080.'));
            sec.append(el('div', { class: 'collab-share-row' }, input, el('button', {
                type: 'button', onclick: async () => {
                    try { await call('POST', 'share', { public_url: input.value.trim() }); await this.render(); } catch (e) { this._flash(e.message); }
                },
            }, 'Save address')));
            return sec;
        }

        _createSection(newLink) {
            const sec = el('section', {});
            const ttl = el('select', { 'aria-label': 'The link works for' },
                el('option', { value: '1' }, '1 hour'), el('option', { value: '24', selected: 'selected' }, '24 hours'),
                el('option', { value: '168' }, '7 days'));
            const create = el('button', {
                type: 'button', class: 'collab-share-primary', onclick: async () => {
                    create.disabled = true;
                    try {
                        const inv = await call('POST', 'invites', { workflow_id: this.workflowId, ttl_hours: Number(ttl.value) });
                        await this.render(inv);
                    } catch (e) {
                        if (e.code === 'workflow_gone') return this.render();
                        create.disabled = false; this._flash(e.message);
                    }
                },
            }, 'Create link');
            sec.append(el('div', { class: 'collab-share-row' }, el('span', {}, 'A new link that works for '), ttl, create));
            if (newLink) {
                const url = this.status && this.status.public_url ? this.status.public_url + '/#' + newLink.token : null;
                if (url) {
                    const out = el('input', { type: 'text', readonly: 'readonly', value: url, class: 'collab-share-link' });
                    const copy = el('button', {
                        type: 'button', onclick: async () => {
                            try { await navigator.clipboard.writeText(url); copy.textContent = 'Copied'; } catch (_) { out.select(); }
                        },
                    }, 'Copy');
                    sec.append(el('div', { class: 'collab-share-row' }, out, copy));
                    sec.append(el('p', { class: 'collab-share-small' }, 'Send it to your guest. It is shown only now; anyone with it can edit this workflow until it expires or you revoke it.'));
                } else {
                    sec.append(el('p', { class: 'collab-share-error' }, 'Link created, but there is no public address to put in it. Start the tunnel, then create a new link.'));
                }
            }
            return sec;
        }

        _listSection(invites) {
            const sec = el('section', {}, el('h3', {}, 'Live links'));
            if (!invites.length) { sec.append(el('p', { class: 'collab-share-small' }, 'None.')); return sec; }
            const list = el('ul', { class: 'collab-share-list' });
            for (const inv of invites) {
                list.append(el('li', {},
                    el('span', {}, 'Link #' + inv.id + ' · expires ' + when(inv.expires_at) + ' · last used ' + when(inv.last_used_at)),
                    el('button', {
                        type: 'button', onclick: async () => {
                            try { await call('DELETE', 'invites/' + inv.id); await this.render(); } catch (e) { this._flash(e.message); }
                        },
                    }, 'Revoke')));
            }
            sec.append(list);
            return sec;
        }

        _flash(message) {
            this.box.querySelector('.collab-share-flash')?.remove();
            this.box.prepend(el('p', { class: 'collab-share-error collab-share-flash' }, message));
        }
    }

    function mountButton(presence) {
        const bar = document.getElementById('workflow-top-toolbar');
        const editor = presence && presence.editor;
        if (!bar || !editor || document.getElementById('collab-share-btn')) return;
        const btn = el('button', {
            id: 'collab-share-btn', type: 'button', class: 'collab-share-btn', title: 'Invite someone to edit this workflow with you',
            onclick: () => new ShareDialog(editor).open(),
        }, el('span', { 'aria-hidden': 'true' }, '👥'), el('span', {}, 'Share'));
        bar.append(btn);
    }

    window.CollabShare = { available, mountButton, _ShareDialog: ShareDialog };
})();
