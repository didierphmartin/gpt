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
    function gridHtml(rows, checked, { esc, slug, labels, checkboxClass = '' }) {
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
            return `<label class="flex items-center gap-2 px-1 py-0.5 hover:bg-gray-100 rounded cursor-pointer" style="min-width:0;" title="${esc(r.title ?? meta?.url ?? '')}">
                    <input type="checkbox" class="${checkboxClass ? checkboxClass + ' ' : ''}w-3.5 h-3.5" style="flex:none;" data-server="${esc(r.key)}" ${on.has(r.key) ? 'checked' : ''}${r.noFunctions ? ' disabled' : ''}>
                    <span class="text-sm text-gray-800 truncate">${esc(r.label)}</span>
                    ${r.special ? '' : `<code class="text-xs text-gray-400 truncate">${esc(slug(r.key))}</code>`} ${badges}
                </label>`;
        }).join('')}</div>`;
    }

    return { BUILTIN, OTHER, UNLISTED, groupTools, tickedServers, toolsForServers, agentRows, gridHtml };
});
