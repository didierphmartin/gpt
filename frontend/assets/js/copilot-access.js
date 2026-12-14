/**
 * "How should SynergyAI reach AI models?" — the choice between the user's own
 * provider keys and GitHub Copilot, with Copilot's sign-in (GitHub's device
 * code, or a pasted fine-grained token), the connected account and its model
 * count, and Disconnect. One block, used by Settings → AI models and by the
 * setup wizard's keys step (pwa-install-prompt.js); each passes its own t()
 * and theme. Talks only to the signed-in user's /settings/copilot routes;
 * the token is sent once (Save) and never read back.
 */
(function (root) {
    'use strict';

    const POLL_MS = 3000;

    const THEMES = {
        light: {
            box: '',   // the Settings section is the frame
            text: 'text-gray-800',
            muted: 'text-gray-600',
            input: 'w-full px-3 py-2 text-sm border border-gray-300 rounded-md bg-white text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500',
            btn: 'px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition disabled:opacity-50',
            btn2: 'px-4 py-2 text-sm font-medium bg-white hover:bg-gray-50 text-gray-700 border border-gray-300 rounded-md transition disabled:opacity-50',
            ok: 'text-green-700',
            warn: 'text-red-700',
            code: 'px-2 py-0.5 rounded bg-gray-100 text-gray-900 font-mono',
            link: 'text-blue-700 underline',
        },
        dark: {
            box: 'border border-zinc-600 rounded-lg p-4 bg-zinc-900/40',
            text: 'text-gray-100',
            muted: 'text-gray-300',
            input: 'w-full px-3 py-2 text-sm bg-zinc-900 text-gray-100 placeholder-gray-500 border border-zinc-600 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500',
            btn: 'px-4 py-2 text-sm font-medium bg-blue-600 hover:bg-blue-700 text-white rounded-md transition disabled:opacity-50',
            btn2: 'px-4 py-2 text-sm font-medium text-gray-200 bg-zinc-700/60 hover:bg-zinc-700 border border-zinc-600 rounded-md transition disabled:opacity-50',
            ok: 'text-green-300',
            warn: 'text-red-300',
            code: 'px-2 py-0.5 rounded bg-zinc-700 text-gray-100 font-mono',
            link: 'text-blue-300 underline',
        },
    };

    function esc(s) {
        return String(s ?? '')
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    /** "{name}" placeholders of a translated string, each replaced by already-escaped HTML. */
    function fill(text, html) {
        return esc(text).replace(/\{(\w+)\}/g, (m, k) => (k in html ? html[k] : m));
    }

    function apiUrl(path) {
        if (typeof root.apiUrl === 'function') return root.apiUrl(path);
        const base = (root.APP_CONFIG && root.APP_CONFIG.API_BASE_URL) || '/gpt/backend/api/v1';
        return base + path;
    }

    function authHeaders(json) {
        let token = (root.authManager && root.authManager.token) || '';
        if (!token) { try { token = root.localStorage.getItem('token') || ''; } catch { /* none */ } }
        const h = { Authorization: `Bearer ${token}` };
        if (json) h['Content-Type'] = 'application/json';
        return h;
    }

    async function call(method, path, body) {
        try {
            const res = await fetch(apiUrl(path), {
                method,
                headers: authHeaders(body !== undefined),
                credentials: 'include',
                body: body !== undefined ? JSON.stringify(body) : undefined,
            });
            const data = await res.json().catch(() => ({}));
            return res.ok && data.success !== false ? data : { success: false, error: data.error || `HTTP ${res.status}` };
        } catch (e) {
            return { success: false, error: e.message || String(e) };
        }
    }

    class CopilotAccessBlock {
        /**
         * @param {object} o
         * @param {(key: string) => string} o.t        translation (returns the key when missing)
         * @param {'light'|'dark'} [o.theme]
         * @param {boolean} [o.withModel]  the default Copilot model select (Settings)
         * @param {boolean} [o.withSave]   its own Save button (Settings; the wizard saves with its step)
         * @param {(copilot: boolean) => void} [o.onChoice]  the radio changed (hide/show the key fields)
         * @param {(ok: boolean) => void} [o.onSaved]
         */
        constructor(o) {
            this.o = Object.assign({ theme: 'light', withModel: false, withSave: false }, o);
            this.uid = 'cpa' + Math.random().toString(36).slice(2, 8);
            this.s = {
                loaded: false, available: true, chosen: false, selected: 'keys', connected: false, login: null, models: 0,
                modelIds: [], model: '', code: null, link: null, waiting: false, busy: false,
                error: '', message: '', messageOk: true, showToken: false, token: '',
            };
            this.container = null;
            this.pollTimer = null;
        }

        t(key) { return this.o.t(key); }

        /** Whether the radio shows GitHub Copilot (saved or not). */
        isCopilot() { return this.s.selected === 'copilot'; }

        /** Whether the radio differs from the saved choice (a host's own Save must save the block first). */
        needsSave() { return this.s.loaded && this.isCopilot() !== this.s.chosen; }

        async load() {
            const d = await call('GET', '/settings/copilot');
            if (d.success) {
                Object.assign(this.s, {
                    loaded: true, available: d.available !== false, chosen: !!d.chosen, connected: !!d.connected,
                    login: d.login || null, models: d.models || 0, modelIds: d.model_ids || [], model: d.model || '',
                });
                if (!this._touched) this.s.selected = d.chosen ? 'copilot' : 'keys';
                // Not offered on this install: no Copilot choice; a user switched before is switched back on Save.
                if (!this.s.available) this.s.selected = 'keys';
            } else {
                this.s.loaded = true;
                this.s.error = d.error || '';
            }
            this.render();
            this.o.onChoice?.(this.isCopilot());
            return d;
        }

        mount(container) {
            this.container = container;
            container.addEventListener('click', (e) => this._click(e));
            container.addEventListener('change', (e) => this._change(e));
            container.addEventListener('input', (e) => {
                if (e.target.matches('[data-cpa="token"]')) this.s.token = e.target.value;
            });
            this.render();
        }

        destroy() {
            this._stopPoll();
            this.container = null;
        }

        render() {
            const c = this.container;
            if (!c) return;
            const th = THEMES[this.o.theme] || THEMES.light;
            const s = this.s;
            if (!s.available) {
                // Nothing to choose here. Only a user who had chosen Copilot is told why it is gone.
                c.innerHTML = !s.chosen ? '' : `
                    <div class="${th.box}">
                        <p class="text-sm font-bold ${th.warn}">${esc(this.t('copilot.notAvailable'))}</p>
                        ${!this.o.withSave ? (s.message && !s.messageOk ? `<p class="text-sm font-bold ${th.warn} mt-2">${esc(s.message)}</p>` : '') : `
                        <div class="flex items-center justify-end gap-3 mt-4">
                            ${s.message ? `<span class="text-sm ${s.messageOk ? th.ok : th.warn + ' font-bold'}">${esc(s.message)}</span>` : ''}
                            <button type="button" class="${th.btn}" data-cpa="save" ${s.busy ? 'disabled' : ''}>${esc(this.t('copilot.save'))}</button>
                        </div>`}
                    </div>`;
                return;
            }
            const id = (n) => `${this.uid}-${n}`;
            const radio = (value, label) => `
                <label class="flex items-center gap-2 text-sm ${th.text} cursor-pointer">
                    <input type="radio" name="${id('choice')}" value="${value}" data-cpa="choice" ${s.selected === value ? 'checked' : ''}>
                    <span>${esc(label)}</span>
                </label>`;

            let status;
            if (s.connected) {
                status = `<p class="text-sm font-medium ${th.ok}">✓ ${fill(this.t('copilot.connected'), { login: esc(s.login || '?'), n: esc(s.models) })}</p>`;
            } else {
                status = `<p class="text-sm ${th.muted}">${esc(this.t('copilot.notConnected'))}</p>`;
            }

            const code = s.code ? `
                <p class="text-sm ${th.text}" aria-live="polite">${fill(this.t('copilot.enterCode'), {
                    code: `<strong class="${th.code}">${esc(s.code)}</strong> <button type="button" class="${th.btn2}" data-cpa="copy"
                        title="${esc(this.t('copilot.copyCode'))}" aria-label="${esc(this.t('copilot.copyCode'))}">${s.copied ? '✓ ' + esc(this.t('copilot.codeCopied')) : '📋'}</button>`,
                    link: `<a href="${esc(s.link)}" target="_blank" rel="noopener noreferrer" class="${th.link}">${esc(String(s.link).replace(/^https?:\/\//, ''))}</a>`,
                })}</p>
                <p class="text-sm ${th.muted}">${esc(this.t('copilot.signInNote'))}${s.waiting ? ' · ' + esc(this.t('copilot.waiting')) : ''}</p>` : '';

            const actions = s.connected
                ? `<button type="button" class="${th.btn2}" data-cpa="disconnect" ${s.busy ? 'disabled' : ''}>${esc(this.t('copilot.disconnect'))}</button>`
                : `<button type="button" class="${th.btn}" data-cpa="connect" ${s.busy || s.waiting ? 'disabled' : ''}>${esc(this.t('copilot.connect'))}</button>`;

            const tokenField = s.connected ? '' : `
                <div class="mt-3">
                    <label for="${id('token')}" class="block text-sm ${th.text} mb-1">${esc(this.t('copilot.pasteToken'))}
                        <span class="${th.muted}">${esc(this.t('copilot.optional'))}</span></label>
                    <div class="flex gap-2 items-center">
                        <input id="${id('token')}" type="${s.showToken ? 'text' : 'password'}" autocomplete="off" spellcheck="false"
                            data-cpa="token" class="${th.input} font-mono" value="${esc(s.token)}" placeholder="github_pat_…">
                        <button type="button" class="${th.btn2}" data-cpa="eye" title="${esc(this.t(s.showToken ? 'copilot.hideToken' : 'copilot.showToken'))}"
                            aria-label="${esc(this.t(s.showToken ? 'copilot.hideToken' : 'copilot.showToken'))}">${s.showToken ? '🙈' : '👁'}</button>
                    </div>
                </div>`;

            let modelField = '';
            if (this.o.withModel) {
                const ids = s.modelIds.length ? s.modelIds : (s.model ? [s.model] : []);
                const pick = ids.includes(s.model) ? s.model : (ids[0] || '');
                modelField = `
                    <div class="mt-3">
                        <label for="${id('model')}" class="block text-sm ${th.text} mb-1">${esc(this.t('copilot.defaultModel'))}
                            <span class="text-red-600">*</span> <span class="${th.muted}">${esc(this.t('copilot.mandatory'))}</span></label>
                        <select id="${id('model')}" data-cpa="model" class="${th.input}" ${ids.length ? '' : 'disabled'}>
                            ${ids.map((m) => `<option value="${esc(m)}" ${m === pick ? 'selected' : ''}>${esc(m)}</option>`).join('')}
                        </select>
                        ${ids.length ? '' : `<p class="text-sm ${th.muted} mt-1">${esc(this.t('copilot.modelsAfterConnect'))}</p>`}
                    </div>`;
            }

            const pane = s.selected !== 'copilot' ? '' : `
                <div class="mt-3 pl-6 space-y-2">
                    ${!s.connected ? `<p class="text-sm font-bold ${th.warn}">${esc(this.t('copilot.needsConnect'))}</p>` : ''}
                    <div class="flex flex-wrap items-center gap-3">${actions}${status}</div>
                    ${code}
                    ${s.error ? `<p class="text-sm font-bold ${th.warn}" role="alert">${esc(s.error)}</p>` : ''}
                    ${tokenField}
                    ${modelField}
                </div>`;

            const save = !this.o.withSave ? '' : `
                <div class="flex items-center justify-end gap-3 mt-4">
                    ${s.message ? `<span class="text-sm ${s.messageOk ? th.ok : th.warn + ' font-bold'}">${esc(s.message)}</span>` : ''}
                    <button type="button" class="${th.btn}" data-cpa="save" ${s.busy ? 'disabled' : ''}>${esc(this.t('copilot.save'))}</button>
                </div>`;

            c.innerHTML = `
                <div class="${th.box}">
                    <fieldset>
                        <legend class="text-sm font-semibold ${th.text} mb-2">${esc(this.t('copilot.choiceTitle'))}
                            <span class="text-red-600">*</span> <span class="font-normal ${th.muted}">${esc(this.t('copilot.mandatory'))}</span></legend>
                        <div class="space-y-2">
                            ${radio('keys', this.t('copilot.keys'))}
                            ${radio('copilot', this.t('copilot.copilot'))}
                        </div>
                        ${pane}
                    </fieldset>
                    ${!this.o.withSave && s.message && !s.messageOk ? `<p class="text-sm font-bold ${th.warn} mt-2">${esc(s.message)}</p>` : ''}
                    ${save}
                </div>`;
        }

        _change(e) {
            const el = e.target;
            if (el.matches('[data-cpa="choice"]')) {
                this._touched = true;
                this.s.selected = el.value;
                this.s.message = '';
                this.render();
                this.o.onChoice?.(this.isCopilot());
            } else if (el.matches('[data-cpa="model"]')) {
                this.s.model = el.value;
            }
        }

        async _click(e) {
            const el = e.target.closest('[data-cpa]');
            if (!el) return;
            const what = el.dataset.cpa;
            if (what === 'eye') { this.s.showToken = !this.s.showToken; this.render(); }
            else if (what === 'copy') await this.copyCode();
            else if (what === 'connect') await this.connect();
            else if (what === 'disconnect') await this.disconnect();
            else if (what === 'save') await this.save();
        }

        async copyCode() {
            if (!this.s.code || !navigator.clipboard) return;
            try {
                await navigator.clipboard.writeText(this.s.code);
            } catch (_) {
                return;  // clipboard refused: the code stays on screen to type
            }
            this.s.copied = true;
            this.render();
            setTimeout(() => { this.s.copied = false; this.render(); }, 2000);
        }

        async connect() {
            this._stopPoll();
            Object.assign(this.s, { busy: true, error: '', code: null, link: null });
            this.render();
            const d = await call('POST', '/settings/copilot/connect');
            this.s.busy = false;
            if (!d.success) {
                this.s.error = d.error || '';
                this.render();
                return;
            }
            Object.assign(this.s, { code: d.user_code, link: d.verification_uri, waiting: true });
            this.render();
            const until = Date.now() + Math.max(60, d.expires_in || 900) * 1000;
            this.pollTimer = setInterval(() => this._poll(until), POLL_MS);
        }

        async _poll(until) {
            if (Date.now() > until) {
                this._stopPoll();
                Object.assign(this.s, { waiting: false, code: null, error: this.t('copilot.codeExpired') });
                this.render();
                return;
            }
            const d = await call('GET', '/settings/copilot/connect');
            if (!this.pollTimer) return;
            if (d.success && d.state === 'pending') return;
            this._stopPoll();
            this.s.waiting = false;
            if (d.success && d.state === 'connected') {
                this.s.code = null;
                await this.load();
            } else {
                this.s.error = d.reason || d.error || '';
                this.render();
            }
        }

        _stopPoll() {
            if (this.pollTimer) clearInterval(this.pollTimer);
            this.pollTimer = null;
        }

        async disconnect() {
            this._stopPoll();
            Object.assign(this.s, { busy: true, error: '' });
            this.render();
            const d = await call('POST', '/settings/copilot/disconnect');
            this.s.busy = false;
            if (!d.success) this.s.error = d.error || '';
            await this.load();
        }

        /**
         * Save the choice (and the pasted token / default model when Copilot is
         * selected). Returns {ok, error}.
         */
        async save() {
            const s = this.s;
            Object.assign(s, { busy: true, error: '', message: '' });
            this.render();
            const copilot = this.isCopilot();
            let error = '';
            if (copilot && s.token.trim()) {
                const d = await call('POST', '/settings/copilot/token', { token: s.token.trim() });
                if (d.success && d.state === 'connected') {
                    s.token = '';
                } else {
                    error = d.reason || d.error || '';
                }
            }
            if (!error) {
                const body = { chosen: copilot };
                if (copilot && this.o.withModel) {
                    const sel = this.container?.querySelector('[data-cpa="model"]');
                    if (sel && sel.value) body.model = sel.value;
                }
                const d = await call('POST', '/settings/copilot', body);
                if (!d.success) error = d.error || '';
            }
            s.busy = false;
            if (error) {
                Object.assign(s, { error: copilot ? error : '', message: this.t('copilot.saveFailed').replace('{error}', error), messageOk: false });
                this.render();
                this.o.onSaved?.(false);
                return { ok: false, error };
            }
            this._touched = false;
            await this.load();
            Object.assign(s, { message: this.t('copilot.saved'), messageOk: true });
            this.render();
            this.o.onSaved?.(true);
            return { ok: true };
        }
    }

    root.CopilotAccessBlock = CopilotAccessBlock;
})(typeof window !== 'undefined' ? window : globalThis);
