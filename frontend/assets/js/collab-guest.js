/**
 * Workflow collaboration, phase 3: the guest's boot (spec §6.2).
 *
 * Loaded only on the guest page, which the collab service serves through the
 * tunnel: it injects this script into index.html with APP_CONFIG.GPT_EDITION
 * = 'guest'. Apache's own index.html never loads it.
 *
 * The invite token arrives in the link's fragment (#cgi_…), which the browser
 * never sends to a server. It is kept for this tab only (sessionStorage) and
 * used as the session token: authManager.token, the WebSocket hello, and the
 * Authorization header of the API calls the collab service allows.
 */
(function () {
    'use strict';
    if (!window.APP_CONFIG || window.APP_CONFIG.GPT_EDITION !== 'guest') return;

    const TOKEN_KEY = 'collabGuestToken';
    const NAME_KEY = 'collabGuestName';

    let token = '';
    const m = location.hash.match(/^#(cgi_[A-Za-z0-9_-]{20,100})$/);
    if (m) {
        token = m[1];
        try { sessionStorage.setItem(TOKEN_KEY, token); } catch (_) {}
        // Off the address bar, so it is not shown on a shared screen or bookmarked.
        history.replaceState(null, '', location.pathname + location.search);
    } else {
        try { token = sessionStorage.getItem(TOKEN_KEY) || ''; } catch (_) {}
    }
    let name = '';
    try { name = localStorage.getItem(NAME_KEY) || ''; } catch (_) {}

    // The app's service worker caches pages for the installed app; a guest page has nothing to install.
    if ('serviceWorker' in navigator) {
        try {
            navigator.serviceWorker.register = () => Promise.reject(new Error('no service worker on the guest page'));
        } catch (_) {}
    }

    function overlay(html) {
        let el = document.getElementById('collab-guest-overlay');
        if (!el) {
            el = document.createElement('div');
            el.id = 'collab-guest-overlay';
            el.className = 'collab-guest-overlay';
            document.body.appendChild(el);
        }
        el.innerHTML = '<div class="collab-guest-card">' + html + '</div>';
        return el;
    }

    function esc(s) {
        return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    /** forget: the invite is dead (expired, revoked), so a reload should not try it again. */
    function ended(message, forget) {
        if (forget) { try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {} }
        overlay('<h2>Shared workflow</h2><p>' + esc(message) + '</p>');
    }

    function askName() {
        return new Promise((resolve) => {
            const el = overlay('<h2>Join the shared workflow</h2>'
                + '<p>Your name, as the others will see it:</p>'
                + '<form><input id="collab-guest-name" maxlength="40" autocomplete="name" required>'
                + '<button type="submit">Join</button></form>');
            const input = el.querySelector('input');
            input.value = name;
            input.focus();
            el.querySelector('form').addEventListener('submit', (e) => {
                e.preventDefault();
                const v = input.value.trim().replace(/\s+/g, ' ').slice(0, 40);
                if (!v) return;
                try { localStorage.setItem(NAME_KEY, v); } catch (_) {}
                el.remove();
                resolve(v);
            });
        });
    }

    function waitFor(test, ms = 30000) {
        return new Promise((resolve, reject) => {
            const t0 = Date.now();
            (function poll() {
                let ok = false;
                try { ok = !!test(); } catch (_) {}
                if (ok) return resolve();
                if (Date.now() - t0 > ms) return reject(new Error('timed out'));
                setTimeout(poll, 100);
            })();
        });
    }

    async function boot() {
        document.body.classList.add('collab-guest');
        if (!token) return ended('This page opens from an invite link. Ask the person sharing the workflow for one.');
        let info;
        try {
            const r = await fetch('/gpt/collab/guest', { headers: { Authorization: 'Bearer ' + token } });
            if (!r.ok) return ended(r.status === 429 ? 'Too many attempts. Try again in a few minutes.'
                : 'This invite has expired or was revoked. Ask for a new link.', r.status === 401);
            info = (await r.json()).data;
        } catch (_) {
            return ended('The shared workflow cannot be reached. The person sharing it may have stopped sharing.');
        }
        api.workflowId = info.workflow_id;
        if (!name) name = await askName();
        if (window.authManager && window.authManager.user) window.authManager.user.name = name;
        try {
            await waitFor(() => window.agentTeamsPanel && window.agentTeamsPanel.show);
            // The editor writes its labels when it opens: wait for the translations.
            await waitFor(() => window.i18n && window.i18n.translations && Object.keys(window.i18n.translations).length);
            window.agentTeamsPanel.show();
            await waitFor(() => window.workflowEditor && window.workflowEditor.editor);
            await window.workflowEditor.loadWorkflow(info.workflow_id);
        } catch (e) {
            console.warn('[collab-guest] could not open the workflow', e);
            ended('The shared workflow could not be opened.');
        }
    }

    const api = {
        token,
        get name() { return name; },
        workflowId: null,
        ended,
    };
    window.CollabGuest = api;

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
})();
