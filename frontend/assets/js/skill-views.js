/**
 * Skill views: a skill declares, in its SKILL.md frontmatter, a tab its node window shows from one of the node's
 * output files (docs/superpowers/specs/2026-12-05-ontology-node-design.md):
 *
 *   node-view: {"tab": "Ontology", "file": "ontology.view.json"}      (or a JSON array of such objects)
 *
 * The file is {title, graph (Mermaid text), items: [{label, text, lines[]}]}: the tab draws the graph and lists the
 * items. Nothing here knows any skill. Pure: no DOM.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.SkillViews = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    /** [{tab, file}] declared by a SKILL.md text; [] when none, or when the declaration is malformed. */
    function viewsOf(skillMd) {
        const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(skillMd || ''));
        if (!fm) return [];
        const line = fm[1].split(/\r?\n/).find((l) => /^node-view\s*:/.test(l));
        if (!line) return [];
        let v;
        try { v = JSON.parse(line.replace(/^node-view\s*:\s*/, '')); } catch (_) { return []; }
        return (Array.isArray(v) ? v : [v])
            .filter((x) => x && typeof x.tab === 'string' && x.tab.trim() && typeof x.file === 'string' && x.file.trim())
            .map((x) => ({ tab: x.tab.trim(), file: x.file.trim() }));
    }

    /** A file's content as text: a string as is, bytes decoded as UTF-8; null otherwise. */
    function asText(content) {
        if (typeof content === 'string') return content;
        if (content instanceof Uint8Array || content instanceof ArrayBuffer) {
            try { return new TextDecoder('utf-8').decode(content); } catch (_) { return null; }
        }
        return null;
    }

    /** The text of the envelope's file named `name` (or ending with /name), or null. */
    function fileFrom(envelope, name) {
        const f = (envelope?.files || []).find((x) => x && (x.name === name || String(x.name || '').endsWith('/' + name)));
        return f ? asText(f.content) : null;
    }

    /** The tab's content from the file's text: empty (no file yet), bad (unreadable), or ok. */
    function viewModel(text) {
        if (text == null) return { state: 'empty' };
        let v;
        try { v = JSON.parse(text); } catch (_) { return { state: 'bad' }; }
        if (!v || typeof v.graph !== 'string' || !Array.isArray(v.items)) return { state: 'bad' };
        const items = v.items.filter((i) => i && typeof i.label === 'string')
            .map((i) => ({ label: i.label, text: String(i.text || ''), lines: Array.isArray(i.lines) ? i.lines.map(String) : [] }));
        return { state: 'ok', title: String(v.title || ''), graph: v.graph, items };
    }

    return { viewsOf, asText, fileFrom, viewModel };
});
