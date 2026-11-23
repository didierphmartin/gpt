/**
 * The MCP server picker shared by the node forms: tools grouped by the MCP server they come from, which
 * servers a saved function list ticks, the function list a set of ticks saves, and the two-column grid
 * markup. Pure; the editor (workflow-editor.js) does the DOM and the API calls.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.McpServerPick = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    const BUILTIN = '__builtin__';    // functions that are not MCP functions
    const OTHER = '__other_mcp__';    // MCP functions the listing does not tie to a server
    const UNLISTED = '__unlisted__';  // saved functions that no listed group holds any more
    // `groups` is a plain object keyed by server name: a server named e.g. `constructor` must not hit Object.prototype.
    const has = (groups, key) => Object.prototype.hasOwnProperty.call(groups, key);

    /** {name, type, server?}[] -> { key: names[] }, with the listing's order kept. */
    function groupTools(tools) {
        const groups = {};
        for (const t of tools || []) {
            const key = t.type === 'builtin' ? BUILTIN : (t.type === 'mcp' ? (t.server || OTHER) : null);
            if (key === null) continue;
            (has(groups, key) ? groups[key] : (groups[key] = [])).push(t.name);
        }
        return groups;
    }

    const grouped = (groups) => new Set(Object.values(groups).flat());
    const unlistedOf = (groups, saved) => { const all = grouped(groups); return (saved || []).filter((n) => !all.has(n)); };

    /** The keys a saved function list ticks: any group holding a saved name, plus UNLISTED for strays. */
    function tickedServers(groups, savedTools) {
        const saved = new Set(savedTools || []);
        const keys = Object.keys(groups).filter((k) => groups[k].some((n) => saved.has(n)));
        if (unlistedOf(groups, savedTools).length) keys.push(UNLISTED);
        return keys;
    }

    /** The function list saved for the ticked keys: whole groups, plus the strays while UNLISTED is ticked. */
    function toolsForServers(groups, checked, savedTools) {
        const out = [];
        for (const k of checked || []) {
            if (k === UNLISTED) out.push(...unlistedOf(groups, savedTools));
            else if (has(groups, k)) out.push(...groups[k]);
        }
        return [...new Set(out)];
    }

    /** The grid's rows: Built-in, the user's servers, groups of servers not theirs, Other MCP, Not listed. */
    function agentRows(servers, groups, savedTools) {
        const rows = [];
        const special = (key, label) => rows.push({ key, label, meta: null, special: true });
        if (has(groups, BUILTIN)) special(BUILTIN, 'Built-in');
        const known = new Set();
        for (const m of servers || []) {
            known.add(m.name);
            const row = { key: m.name, label: m.name, meta: m };
            if (!has(groups, m.name)) row.noFunctions = true;
            rows.push(row);
        }
        for (const k of Object.keys(groups)) {
            if (k === BUILTIN || k === OTHER || known.has(k)) continue;
            rows.push({ key: k, label: k, meta: null });
        }
        if (has(groups, OTHER)) special(OTHER, 'Other MCP');
        const strays = unlistedOf(groups, savedTools);
        if (strays.length) { special(UNLISTED, 'Not listed'); rows[rows.length - 1].title = strays.join(', '); }
        return rows;
    }

    /** The two-column grid of server checkboxes (the code node's markup); the row's tooltip is its `title`, else the URL.
     *  `checkboxClass` is an extra class on each checkbox, for a form that finds them by class. */
    function gridHtml(rows, checked, { esc, slug, labels, checkboxClass = '', readOnly = false }) {
        if (!rows.length) return `<p class="text-sm text-gray-400 italic">${labels.empty}</p>`;
        const on = new Set(checked || []);
        const badge = (cls, text) => `<span class="px-1 rounded text-xs ${cls}">${text}</span>`;
        return `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px;">${rows.map((r) => {
            const meta = r.meta;
            const badges = [
                !meta && !r.special ? badge('bg-red-100 text-red-700', labels.notYours) : '',
                meta && meta.effective_on === false ? badge('bg-red-100 text-red-700', labels.disabled) : '',
                meta && meta.is_mock ? badge('bg-amber-100 text-amber-700', labels.mock) : '',
                r.noFunctions ? badge('bg-gray-100 text-gray-600', labels.noFunctions) : '',
            ].join(' ');
            // Read-only (the playbook tab): greyed names, no pointer or hover, as nothing here can be set by hand.
            return `<label class="flex items-center gap-2 px-1 py-0.5 ${readOnly ? 'cursor-default' : 'hover:bg-gray-100 rounded cursor-pointer'}" style="min-width:0;" title="${esc(r.title ?? meta?.url ?? '')}">
                    <input type="checkbox" class="${checkboxClass ? checkboxClass + ' ' : ''}w-3.5 h-3.5" style="flex:none;" data-server="${esc(r.key)}" ${on.has(r.key) ? 'checked' : ''}${r.noFunctions || readOnly ? ' disabled' : ''}>
                    <span class="text-sm ${readOnly ? 'text-gray-400' : 'text-gray-800'} truncate">${esc(r.label)}</span>
                    ${r.special ? '' : `<code class="text-xs text-gray-400 truncate">${esc(slug(r.key))}</code>`} ${badges}
                </label>`;
        }).join('')}</div>`;
    }

    /**
     * The MCP servers a playbook uses, each with the functions its instructions call: { server: {fn, action?,
     * description?}[] }, in first-use order. A Validate run's bound actions (target "server.function") are the only
     * source when there are any; otherwise the saved tools ("mcp_<fn>"), tied to a server by the /tools catalog
     * (OTHER when the catalog does not know the function).
     */
    function playbookUsage({ boundActions, savedTools, catalog }) {
        const usage = {};
        const add = (server, entry) => {
            const list = has(usage, server) ? usage[server] : (usage[server] = []);
            if (!list.some((e) => e.fn === entry.fn)) list.push(entry);
        };
        if (boundActions && boundActions.length) {
            for (const a of boundActions) {
                const target = String(a.target || '');
                const dot = target.indexOf('.');
                if (dot <= 0) continue;
                add(target.slice(0, dot), { fn: target.slice(dot + 1), action: a.name });
            }
            return usage;
        }
        for (const name of savedTools || []) {
            if (typeof name !== 'string' || !name.startsWith('mcp_')) continue;
            const t = (catalog || []).find((c) => c.name === name);
            const entry = { fn: name.slice(4) };
            if (t && t.description) entry.description = t.description;
            add((t && t.server) || OTHER, entry);
        }
        return usage;
    }

    /**
     * Key a playbook's usage by the user's server names. Playbook targets name a server by its slug
     * ("okta.create_user"), the listing by its display name ("Okta"): a key matching a server's name or slug becomes
     * that name; anything else (not the user's, OTHER) stays as it is. Lists that land on one name are merged.
     */
    function resolveUsageServers(usage, servers, slug) {
        const byKey = new Map();
        for (const m of servers || []) {
            byKey.set(m.name, m.name);
            if (!byKey.has(slug(m.name))) byKey.set(slug(m.name), m.name);
        }
        const out = {};
        for (const key of Object.keys(usage || {})) {
            const name = key === OTHER ? OTHER : (byKey.get(key) || key);
            const list = has(out, name) ? out[name] : (out[name] = []);
            for (const e of usage[key]) if (!list.some((x) => x.fn === e.fn)) list.push(e);
        }
        return out;
    }

    /** Grid rows for a playbook: the user's servers, then used servers that are not theirs, then Other MCP. */
    function playbookRows(servers, usage) {
        const rows = (servers || []).map((m) => ({ key: m.name, label: m.name, meta: m }));
        const known = new Set(rows.map((r) => r.key));
        for (const key of Object.keys(usage || {})) {
            if (key === OTHER || known.has(key)) continue;
            rows.push({ key, label: key, meta: null });
        }
        if (has(usage || {}, OTHER)) rows.push({ key: OTHER, label: 'Other MCP', meta: null, special: true });
        return rows;
    }

    return { BUILTIN, OTHER, UNLISTED, groupTools, tickedServers, toolsForServers, agentRows, gridHtml, playbookUsage, resolveUsageServers, playbookRows };
});
