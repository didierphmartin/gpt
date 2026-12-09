/**
 * The rules for several skills per agent node: a node's `skills` list (numbered = run in that order, ✓ = offered
 * to the model), the box a user types a number in, the card summary, the grid markup, and the attached-document
 * paths. Pure; the editor (workflow-editor.js) does the DOM.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.SkillPick = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    const CHECK = 'check';

    const toOrder = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : null; };

    /** A node's data -> Entry[]; the old single `bound_skill` reads as one entry numbered 1. */
    function normalize(data) {
        const d = data || {};
        if (Array.isArray(d.skills)) {
            const seen = new Set();
            const out = [];
            for (const s of d.skills) {
                if (!s || typeof s.dir_name !== 'string' || !s.dir_name || seen.has(s.dir_name)) continue;
                seen.add(s.dir_name);
                out.push({ ...s, order: toOrder(s.order) });
            }
            return out;
        }
        const b = d.bound_skill;
        if (b && typeof b.dir_name === 'string' && b.dir_name) return [{ ...b, order: 1 }];
        return [];
    }

    const numbered = (entries) => (entries || []).filter((e) => e.order !== null).sort((a, b) => a.order - b.order);
    const checked = (entries) => (entries || []).filter((e) => e.order === null);

    /** The dir_names whose number another entry also has. */
    function duplicateOrders(entries) {
        const by = new Map();
        for (const e of entries || []) if (e.order !== null) (by.get(e.order) || by.set(e.order, []).get(e.order)).push(e.dir_name);
        const out = new Set();
        for (const names of by.values()) if (names.length > 1) names.forEach((n) => out.add(n));
        return out;
    }

    /** A box's next state (number | 'check' | null) after a click, a digit typed, or a clear. */
    function nextBoxState(state, ev) {
        switch (ev.type) {
            case 'click': return state === null ? CHECK : null;
            case 'clear': return null;
            case 'digit':
                if (typeof state === 'number' && state < 10) return state * 10 + ev.d;
                return ev.d === 0 ? state : ev.d;
            default: return state;
        }
    }

    /** Box states -> entries: numbered ascending, then ticked in insertion order; empty boxes are left out. */
    function toEntries(states, skillsByDir) {
        const out = [];
        for (const [dir_name, st] of states) {
            if (st === null || st === undefined) continue;
            const s = (skillsByDir && skillsByDir.get(dir_name)) || {};
            out.push({ dir_name, name: s.name, id: s.id, source: s.source, order: st === CHECK ? null : toOrder(st) });
        }
        return [...numbered(out), ...checked(out)];
    }

    const circled = (n) => (n >= 1 && n <= 20 ? String.fromCodePoint(0x2460 + n - 1) : `(${n})`);

    /** "① a → ② b · + c, d": numbered by rank, then the ticked ones. */
    function cardLine(entries) {
        const label = (e) => e.name || e.dir_name;
        const run = numbered(entries).map((e, i) => `${circled(i + 1)} ${label(e)}`).join(' → ');
        const rest = checked(entries).map(label).join(', ');
        return [run, rest ? `+ ${rest}` : ''].filter(Boolean).join(' · ');
    }

    /** The two-column grid of skill boxes; a folder row is a full-width header. */
    function gridHtml(rows, states, { esc, labels }) {
        const badge = (cls, text) => `<span class="px-1 rounded text-xs ${cls}">${text}</span>`;
        const dupes = labels.dupes || new Set();
        return `<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 16px;">${rows.map((r) => {
            if (r.folder) return `<div class="text-xs font-semibold text-gray-500 uppercase mt-1" style="grid-column: 1 / -1;">${esc(r.label)}</div>`;
            const st = states && states.has(r.key) ? states.get(r.key) : null;
            const value = st === CHECK ? '✓' : (st === null ? '' : String(st));
            const badges = [
                r.missing ? badge('bg-red-100 text-red-700', labels.missing) : '',
                dupes.has(r.key) ? badge('bg-red-100 text-red-700', labels.duplicate) : '',
            ].join(' ');
            return `<label class="flex items-center gap-2 px-1 py-0.5 hover:bg-gray-100 rounded cursor-pointer" style="min-width:0;" title="${esc(r.title ?? '')}">
                    <input type="text" inputmode="numeric" class="skill-box text-center text-sm border border-gray-300 rounded" style="flex:none;width:2.25rem;height:1.5rem;cursor:pointer;caret-color:transparent;" data-skill="${esc(r.key)}" value="${esc(value)}" autocomplete="off">
                    <span class="text-sm text-gray-800 truncate">${esc(r.label)}</span> ${badges}
                    ${labels.edit && !r.missing ? `<button type="button" class="skill-edit text-gray-400 hover:text-blue-600" style="flex:none;margin-left:auto;padding:0 4px;font-size:15px;line-height:1;" data-skill-edit="${esc(r.key)}" title="${esc(labels.edit)}" aria-label="${esc(labels.edit)}">✎</button>` : ''}
                </label>`;
        }).join('')}</div>`;
    }

    /**
     * The grid's rows: top-level skills, then a folder header per group, then a `missing` row for every node skill
     * (dir_name string or entry) the library lacks. `query` filters by name, dir_name or description.
     */
    function gridRows(library, nodeSkills, query) {
        const q = String(query || '').trim().toLowerCase();
        const hit = (...parts) => !q || parts.some((p) => String(p || '').toLowerCase().includes(q));
        const byName = (a, b) => String(a.name || a.dir_name).localeCompare(String(b.name || b.dir_name));
        const groups = new Map();
        for (const s of library || []) {
            if (!s || !s.dir_name || !hit(s.name, s.dir_name, s.description)) continue;
            const g = s.group || s.category || '';
            (groups.get(g) || groups.set(g, []).get(g)).push(s);
        }
        const row = (s) => ({ key: s.dir_name, label: s.name || s.dir_name, title: s.description ? `${s.dir_name} — ${s.description}` : s.dir_name });
        const rows = (groups.get('') || []).sort(byName).map(row);
        for (const g of [...groups.keys()].filter(Boolean).sort()) rows.push({ folder: true, label: g }, ...groups.get(g).sort(byName).map(row));
        const known = new Set((library || []).map((s) => s && s.dir_name));
        for (const n of nodeSkills || []) {
            const e = typeof n === 'string' ? { dir_name: n } : (n || {});
            if (!e.dir_name || known.has(e.dir_name) || !hit(e.name, e.dir_name)) continue;
            known.add(e.dir_name);
            rows.push({ key: e.dir_name, label: e.name || e.dir_name, title: e.dir_name, missing: true });
        }
        return rows;
    }

    /** Where an attached document sits in the node's scratch folder. */
    function attachmentPath(name) {
        const base = String(name || '').split(/[\/\\]/).pop().replace(/\0/g, '').replace(/^\.+/, '');
        return '/scratch/attachments/' + (base || 'attachment');
    }

    // The paths of several documents, in order: a name already taken gets " (2)", " (3)"… before its extension,
    // so two documents with the same name never land on one path (the second would replace the first).
    function attachmentPaths(names) {
        const taken = new Set((names || []).map(attachmentPath));
        const seen = new Set();
        return (names || []).map((name) => {
            const p = attachmentPath(name);
            if (!seen.has(p)) { seen.add(p); return p; }
            const m = /^(.*?)(\.[^./]*)?$/.exec(p.slice('/scratch/attachments/'.length));
            let i = 2, q;
            do { q = `/scratch/attachments/${m[1]} (${i++})${m[2] || ''}`; } while (seen.has(q) || taken.has(q));
            seen.add(q);
            return q;
        });
    }

    const attachmentsLine = (paths) => (paths && paths.length ? 'Attached to this node: ' + paths.join(', ') : '');

    /**
     * Which section of the agent form's servers/skills accordion is open: the one the user opened (`open`), else
     * Skills when the node has a skill and no ticked server, else MCP servers. A hidden Skills section never opens.
     */
    function openSection({ skills = 0, servers = 0, open = null, skillsHidden = false } = {}) {
        if (skillsHidden) return 'servers';
        if (open === 'servers' || open === 'skills') return open;
        return skills > 0 && servers === 0 ? 'skills' : 'servers';
    }

    return { openSection, normalize, numbered, checked, duplicateOrders, nextBoxState, toEntries, cardLine, gridHtml, gridRows, attachmentPath, attachmentPaths, attachmentsLine };
});
