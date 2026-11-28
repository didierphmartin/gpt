/**
 * The node guides (Documentation tab), laid out like a knowledge base: a home page of topics (one per form tab) and
 * one page per tab, each page made of numbered sections ("What it shows" + a table "What you can set"). Three guides
 * share this one renderer: the agent node (AgentFormGuide), the playbook node (PlaybookGuide) and the code node
 * (CodeNodeGuide). This module owns the STRUCTURE (pages, sections, rows, tasks, related links, icons); i18n owns
 * every word, each guide under its own prefix, the labels they share (Contents, Related, table headings…) under
 * workflow.agentForm.guide.ui.*. The texts are HTML we author (never user data) with bare <p> <b> <i> <code> <ul><li>.
 * Every guide also opens with the same "How the workflow works" topic (WORKFLOW below, texts under
 * workflow.workflowGuide.*): how a run goes, the node types, the typed data passed between nodes, failures and
 * compaction. It is a concept page: its sections have text only, no table.
 * Pure; the editor (workflow-editor.js) inserts the markup and handles the clicks: data-guide-page switches the
 * visible view of the guide clicked in, data-guide-target scrolls to an id. No link changes the URL.
 */
(function (root, factory) {
    const guides = factory();
    if (typeof module === 'object' && module.exports) module.exports = guides;
    else { root.AgentFormGuide = guides.agent; root.PlaybookGuide = guides.playbook; root.CodeNodeGuide = guides.code; root.GuideKit = guides.kit; }
})(typeof self !== 'undefined' ? self : this, function () {
    /** The labels every guide shares (they live with the agent guide's texts). */
    const COMMON = 'workflow.agentForm.guide.';
    const COMMON_UI = ['topicsHeading', 'tasksHeading', 'topics', 'contents', 'related', 'back', 'shows', 'canSet', 'readOnly',
        'shotMissing', 'cols.control', 'cols.does', 'cols.default', 'cols.reset'];

    const ICONS = {
        settings: '<circle cx="20" cy="20" r="5"/><path d="M20 4v6M20 30v6M4 20h6M30 20h6M8.7 8.7l4.2 4.2M27.1 27.1l4.2 4.2M8.7 31.3l4.2-4.2M27.1 12.9l4.2-4.2"/>',
        pen: '<path d="M8 30l3-9L27 5l6 6-16 16z"/><path d="M24 8l6 6"/><path d="M6 35h28"/>',
        braces: '<path d="M14 6c-4 0-4 3-4 6s-1 6-4 8c3 2 4 5 4 8s0 6 4 6M26 6c4 0 4 3 4 6s1 6 4 8c-3 2-4 5-4 8s0 6-4 6"/>',
        input: '<path d="M5 20h20M18 13l7 7-7 7"/><rect x="27" y="8" width="8" height="24" rx="2"/>',
        output: '<rect x="5" y="8" width="8" height="24" rx="2"/><path d="M15 20h20M28 13l7 7-7 7"/>',
        context: '<path d="M6 10h28v18H18l-7 6v-6H6z"/><path d="M12 17h16M12 22h10"/>',
        stats: '<path d="M6 34h28"/><rect x="9" y="20" width="5" height="14"/><rect x="18" y="12" width="5" height="22"/><rect x="27" y="6" width="5" height="28"/>',
        logs: '<rect x="6" y="6" width="28" height="28" rx="2"/><path d="M12 14l4 4-4 4M19 24h9"/>',
        servers: '<rect x="6" y="8" width="28" height="9" rx="2"/><rect x="6" y="23" width="28" height="9" rx="2"/><circle cx="11" cy="12.5" r="1"/><circle cx="11" cy="27.5" r="1"/>',
        args: '<path d="M8 12h24M8 20h24M8 28h14"/><circle cx="30" cy="28" r="3"/>',
        code: '<path d="M14 12l-8 8 8 8M26 12l8 8-8 8M22 8l-4 24"/>',
        key: '<circle cx="13" cy="20" r="6"/><path d="M19 20h16M30 20v6M35 20v4"/>',
        tools: '<path d="M24 6a8 8 0 0 0-9 11L6 26l4 4 9-9a8 8 0 0 0 11-9l-5 5-4-1-1-4z"/>',
        chat: '<path d="M6 8h28v18H18l-7 6v-6H6z"/>',
        check: '<circle cx="20" cy="20" r="14"/><path d="M13 20l5 5 9-10"/>',
        compare: '<rect x="5" y="7" width="13" height="26" rx="2"/><rect x="22" y="7" width="13" height="26" rx="2"/><path d="M9 14h5M9 19h5M26 14h5M26 19h5"/>',
        book: '<path d="M20 10c-4-3-9-3-14-2v24c5-1 10-1 14 2 4-3 9-3 14-2V8c-5-1-10-1-14 2zM20 10v24"/>',
        spark: '<path d="M20 4l3.5 11.5L35 20l-11.5 3.5L20 35l-3.5-11.5L5 20l11.5-4.5z"/>',
        folder: '<path d="M5 10h11l3 4h16v18H5z"/>',
        info: '<circle cx="20" cy="20" r="14"/><path d="M20 18v10M20 12v1"/>',
        bar: '<rect x="4" y="9" width="32" height="8" rx="2"/><path d="M8 25h24M8 31h16"/>',
        bulb: '<path d="M14 26c-3-2-5-5-5-9a11 11 0 0 1 22 0c0 4-2 7-5 9v4H14zM15 34h10"/>',
        home: '<path d="M5 19L20 6l15 13M9 16v18h22V16"/>',
        flow: '<rect x="4" y="15" width="10" height="10" rx="2"/><rect x="26" y="5" width="10" height="10" rx="2"/><rect x="26" y="25" width="10" height="10" rx="2"/><path d="M14 20h5M19 20V10h7M19 20v10h7"/>',
    };

    /** The workflow topic every node guide shares (same texts in each): read-only concept sections. */
    const WORKFLOW = {
        prefix: 'workflow.workflowGuide.', img: 'assets/images/workflow-guide/',
        page: { id: 'workflow', icon: 'flow', concept: true,
            sections: ['run', 'nodeTypes', 'passOn', 'receive', 'failure', 'compaction'].map((id) => ({ id, rows: [] })),
            related: [{ page: 'input', section: 'content' }, { page: 'output', section: 'content' }, { page: 'logs', section: 'activity' }] },
    };
    const WORKFLOW_KEYS = ['ui.heading', 'pages.workflow.title', 'pages.workflow.card', 'pages.workflow.lead',
        ...WORKFLOW.page.sections.flatMap((s) => [`pages.workflow.sections.${s.id}.title`, `pages.workflow.sections.${s.id}.shows`])]
        .map((k) => WORKFLOW.prefix + k);

    const DOC_ICON = '<svg width="14" height="16" viewBox="0 0 14 16" aria-hidden="true"><path d="M2 1h7l3 3v11H2z"/></svg>';
    const PIC_ICON = '<svg width="34" height="28" viewBox="0 0 34 28" fill="none" stroke="#008f8e" stroke-width="2" aria-hidden="true"><rect x="1" y="1" width="32" height="26" rx="3"/><circle cx="10" cy="9" r="3"/><path d="M1 22l10-8 7 6 5-4 10 8"/></svg>';
    const ILLUSTRATION = `<svg width="300" height="150" viewBox="0 0 300 150" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="8" y="10" width="150" height="128" rx="8" fill="rgba(255,255,255,.14)"/>
        <path d="M8 32h150"/><circle cx="20" cy="21" r="3"/><circle cx="31" cy="21" r="3"/><circle cx="42" cy="21" r="3"/>
        <path d="M22 48h40M70 48h30M108 48h34" stroke-width="3" opacity=".9"/><path d="M22 54h40" stroke-width="2"/>
        <rect x="22" y="66" width="60" height="10" rx="3"/><rect x="22" y="84" width="60" height="10" rx="3"/>
        <rect x="22" y="102" width="60" height="10" rx="3"/>
        <rect x="94" y="66" width="10" height="10" rx="2" fill="#fff"/><path d="M110 71h32"/>
        <rect x="94" y="84" width="10" height="10" rx="2"/><path d="M110 89h26"/>
        <rect x="94" y="102" width="10" height="10" rx="2" fill="#fff"/><path d="M110 107h30"/>
        <rect x="112" y="120" width="34" height="11" rx="3" fill="#fff"/>
        <rect x="190" y="18" width="52" height="28" rx="6" fill="rgba(255,255,255,.14)"/>
        <rect x="178" y="98" width="52" height="28" rx="6" fill="rgba(255,255,255,.14)"/>
        <rect x="244" y="98" width="48" height="28" rx="6" fill="#fff"/>
        <path d="M216 46v18M216 64l-12 34M216 64l50 34"/>
        <circle cx="216" cy="64" r="4" fill="#fff"/>
        <path d="M158 74c10 0 14-12 32-32" stroke-dasharray="3 5" opacity=".8"/>
        <path d="M254 112h28" stroke="#00b4b3" stroke-width="3"/>
    </svg>`;

    const style = (ID) => `
    #${ID}root{--teal:#00b4b3;--teal-dark:#008f8e;--ink:#1f2937;--muted:#4b5563;--line:#e5e7eb;--card:#f4f5f5;color:var(--ink);font-size:15px;line-height:1.5;container-type:inline-size;overflow:hidden}
    #${ID}root *{box-sizing:border-box}
    #${ID}root .ag-hidden{display:none!important}
    #${ID}root button.ag-link{background:none;border:0;padding:0;margin:0;font:inherit;color:inherit;cursor:pointer;text-align:left}
    #${ID}root .ag-hero{background:var(--teal);color:#fff;display:flex;align-items:center;justify-content:center;gap:40px;padding:28px 32px;border-radius:8px 8px 0 0}
    #${ID}root .ag-hero h1{margin:0;font-size:28px;font-weight:700;line-height:1.25;max-width:340px}
    #${ID}root .ag-hero h1 small{display:block;font-size:16px;font-weight:400;margin-top:6px}
    #${ID}root .ag-hero svg{flex:none;max-width:100%}
    #${ID}root .ag-band{background:var(--teal);color:#fff;display:flex;align-items:center;justify-content:space-between;gap:24px;padding:16px 28px;border-radius:8px 8px 0 0}
    #${ID}root .ag-crumb{font-size:14px}
    #${ID}root .ag-crumb button{color:#fff;text-decoration:underline}
    #${ID}root .ag-band h1{margin:2px 0 0;font-size:26px;font-weight:700}
    #${ID}root .ag-band p{margin:4px 0 0;font-size:15px;max-width:420px}
    #${ID}root .ag-shot{flex:none;width:260px;max-width:100%;height:150px;background:#fff;border:3px solid #fff;border-radius:6px;box-shadow:0 4px 14px rgba(0,0,0,.18);overflow:hidden;position:relative}
    #${ID}root .ag-shot img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:top left;display:block}
    #${ID}root .ag-ph{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;background:#eef6f6;color:var(--teal-dark);font-size:14px;text-align:center;padding:10px}
    #${ID}root .ag-body{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:28px;padding:26px 28px 30px}
    #${ID}root h2{font-size:18px;font-weight:700;margin:0 0 10px;padding-bottom:10px;border-bottom:1px solid #d1d5db}
    #${ID}root .ag-grid{display:grid;grid-template-columns:1fr 1fr;column-gap:28px}
    #${ID}root button.ag-topic{display:flex;gap:14px;padding:14px 0;border-bottom:1px solid var(--line);width:100%}
    #${ID}root .ag-topic:hover .ag-tt{color:var(--teal-dark);text-decoration:underline}
    #${ID}root .ag-topic svg{flex:none;width:40px;height:40px;stroke:var(--teal);fill:none;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
    #${ID}root .ag-tt{display:block;margin:0 0 2px;font-size:15px;font-weight:700}
    #${ID}root .ag-tc{display:block;font-size:14px;color:var(--muted)}
    #${ID}root .ag-when{display:block;margin-top:4px;font-size:14px;color:var(--teal-dark);font-weight:600}
    #${ID}root .ag-side .ag-box{background:var(--card);border-radius:8px;padding:16px 18px;margin-bottom:16px;min-width:0}
    #${ID}root .ag-side h4{margin:0 0 10px;font-size:16px;font-weight:700}
    #${ID}root .ag-side ul,#${ID}root .ag-side ol{margin:0;padding:0;list-style:none}
    #${ID}root .ag-side li{display:flex;gap:9px;align-items:flex-start;padding:5px 0;font-size:14px}
    #${ID}root .ag-side li svg{flex:none;margin-top:3px;stroke:var(--muted);fill:none;stroke-width:1.6}
    #${ID}root .ag-side button.ag-link:hover{color:var(--teal-dark);text-decoration:underline}
    #${ID}root .ag-toc{counter-reset:n}
    #${ID}root .ag-toc li{counter-increment:n}
    #${ID}root .ag-toc li::before{content:counter(n) ".";color:var(--teal-dark);font-weight:700;min-width:22px}
    #${ID}root .ag-btn{display:inline-block;background:var(--teal);color:#fff;border:0;border-radius:6px;padding:8px 16px;font:inherit;font-size:14px;font-weight:600;cursor:pointer;margin-top:10px}
    #${ID}root .ag-btn:hover{background:var(--teal-dark)}
    #${ID}root .ag-article h3{font-size:18px;font-weight:700;margin:26px 0 6px}
    #${ID}root .ag-article section:first-child h3{margin-top:0}
    #${ID}root .ag-article h4{font-size:15px;font-weight:700;margin:14px 0 6px;color:var(--teal-dark)}
    #${ID}root .ag-shows{font-size:15px}
    #${ID}root .ag-shows p{margin:6px 0}
    #${ID}root .ag-shows ul{list-style:disc;margin:6px 0 6px 20px;padding:0}
    #${ID}root .ag-shows li{margin:3px 0}
    #${ID}root code{padding:0 4px;border-radius:3px;background:#f3f4f6;font-size:14px}
    #${ID}root .ag-ro{font-size:14px;color:var(--muted);margin:6px 0}
    #${ID}root .ag-tablewrap{overflow-x:auto}
    #${ID}root table{width:100%;border-collapse:collapse;font-size:14px;margin:6px 0 4px}
    #${ID}root th{text-align:left;background:var(--card);font-weight:700;padding:8px 10px;border-bottom:1px solid #d1d5db}
    #${ID}root td{padding:8px 10px;border-bottom:1px solid var(--line);vertical-align:top}
    #${ID}root td:first-child{font-weight:600}
    #${ID}root .ag-back{margin-top:22px;font-size:14px}
    #${ID}root .ag-back button{color:var(--teal-dark);text-decoration:underline}
    #${ID}root .ag-typedoc{font-size:14px}
    @container (max-width:820px){#${ID}root .ag-body{grid-template-columns:minmax(0,1fr)}#${ID}root .ag-grid{grid-template-columns:1fr}#${ID}root .ag-hero,#${ID}root .ag-band{flex-direction:column;text-align:center}#${ID}root .ag-shot{width:100%}}`;

    /**
     * One guide. cfg: prefix (its i18n root), id (its DOM id prefix), img (its screenshot folder: <page id>.png),
     * pages (in the on-screen order of the tabs; each: sections, each section its table rows - no rows = read-only -
     * and "Related" links {page, section?}; `when` = the home card has a "when it appears" line), tasks (each answered
     * on a page + section), typeBox (the home's "What this node does" box with Change the type: the agent guide).
     */
    function makeGuide({ prefix, id: ID, img: IMG, pages: PAGES, tasks: TASKS, typeBox = false }) {
        const PAGE_IDS = PAGES.map((p) => p.id);
        // The shared workflow page first, then one page per tab; each page reads its texts under its own prefix.
        const ALL_PAGES = [{ ...WORKFLOW.page, prefix: WORKFLOW.prefix, img: WORKFLOW.img }, ...PAGES];
        const pfx = (pageId) => (ALL_PAGES.find((p) => p.id === pageId) || {}).prefix || prefix;
        const homeId = () => ID + 'home';
        const pageDomId = (p) => `${ID}page-${p}`;
        const sectionDomId = (p, s) => `${ID}${p}-${s}`;
        const rowDomId = (p, s, r) => `${ID}${p}-${s}-${r}`;

        /** Every i18n key this guide reads under its own prefix (full names); the shared labels are listed by the agent guide. */
        const keys = () => {
            const k = ['ui.title', 'ui.subtitle'];
            if (prefix === COMMON) k.push(...COMMON_UI.map((x) => 'ui.' + x));
            if (typeBox) k.push('ui.typeHeading', 'ui.changeType');
            for (const t of TASKS) k.push(`tasks.${t.id}`);
            for (const p of PAGES) {
                k.push(`pages.${p.id}.title`, `pages.${p.id}.card`, `pages.${p.id}.lead`);
                if (p.when) k.push(`pages.${p.id}.when`);
                for (const s of p.sections) {
                    k.push(`pages.${p.id}.sections.${s.id}.title`, `pages.${p.id}.sections.${s.id}.shows`);
                    for (const r of s.rows) for (const f of ['control', 'does', 'default', 'reset']) k.push(`pages.${p.id}.sections.${s.id}.rows.${r}.${f}`);
                }
            }
            return [...k.map((x) => prefix + x), ...WORKFLOW_KEYS];
        };

        /** The guide's markup; `t(key)` returns the translated string for a full key; opts.typeDoc = the per-type description panels. */
        function html(t, opts) {
            const typeDoc = (opts && opts.typeDoc) || '';
            const tr = (k) => t(prefix + k);
            const pt = (pageId, k) => t(pfx(pageId) + `pages.${pageId}.` + k);   // a page's own text
            const ui = (k) => t(COMMON + 'ui.' + k);
            const link = (attrs, text) => `<button type="button" ${attrs} class="ag-link">${text}</button>`;
            const pageLink = (p, text) => link(`data-guide-page="${p}"`, text);
            // A link to a page, or to a section of a page (switches the page, then scrolls to the section).
            const refLink = (ref) => {
                const title = pt(ref.page, ref.section ? `sections.${ref.section}.title` : 'title');
                const attrs = `data-guide-page="${ref.page}"` + (ref.section ? ` data-guide-target="${sectionDomId(ref.page, ref.section)}"` : '');
                return `<li>${DOC_ICON}${link(attrs, title)}</li>`;
            };

            const topics = PAGES.map((p) => `
                <button type="button" data-guide-page="${p.id}" class="ag-link ag-topic" id="${ID}topic-${p.id}">
                    <svg viewBox="0 0 40 40" aria-hidden="true">${ICONS[p.icon]}</svg>
                    <span><span class="ag-tt">${tr(`pages.${p.id}.title`)}</span><span class="ag-tc">${tr(`pages.${p.id}.card`)}</span>${p.when ? `<span class="ag-when">${tr(`pages.${p.id}.when`)}</span>` : ''}</span>
                </button>`).join('');
            const wf = WORKFLOW.page;
            const wfTopic = `
                <button type="button" data-guide-page="${wf.id}" class="ag-link ag-topic" id="${ID}topic-${wf.id}">
                    <svg viewBox="0 0 40 40" aria-hidden="true">${ICONS[wf.icon]}</svg>
                    <span><span class="ag-tt">${pt(wf.id, 'title')}</span><span class="ag-tc">${pt(wf.id, 'card')}</span></span>
                </button>`;
            const tasks = TASKS.map((x) => `<li>${DOC_ICON}${link(`data-guide-page="${x.page}" data-guide-target="${sectionDomId(x.page, x.section)}" id="${ID}task-${x.id}"`, tr(`tasks.${x.id}`))}</li>`).join('');
            const typeBoxHtml = typeBox ? `<div class="ag-box"><h4>${tr('ui.typeHeading')}</h4><div class="ag-typedoc">${typeDoc}</div>
                                <button type="button" id="${ID}change-type" data-guide-change-type class="ag-btn">${tr('ui.changeType')}</button></div>` : '';

            const home = `
                <div id="${homeId()}" data-guide-view="home">
                    <div class="ag-hero"><h1>${tr('ui.title')}<small>${tr('ui.subtitle')}</small></h1>${ILLUSTRATION}</div>
                    <div class="ag-body">
                        <div><h2>${t(WORKFLOW.prefix + 'ui.heading')}</h2>${wfTopic}
                            <h2 style="margin-top:22px">${ui('topicsHeading')}</h2><div class="ag-grid">${topics}</div></div>
                        <aside class="ag-side">
                            <div class="ag-box"><h4>${ui('tasksHeading')}</h4><ul>${tasks}</ul></div>
                            ${typeBoxHtml}
                        </aside>
                    </div>
                </div>`;

            const rowsTable = (p, s) => `
                <div class="ag-tablewrap"><table>
                    <tr><th>${ui('cols.control')}</th><th>${ui('cols.does')}</th><th>${ui('cols.default')}</th><th>${ui('cols.reset')}</th></tr>
                    ${s.rows.map((r) => {
                        const b = `pages.${p.id}.sections.${s.id}.rows.${r}.`;
                        return `<tr id="${rowDomId(p.id, s.id, r)}"><td>${t(pfx(p.id) + b + 'control')}</td><td>${t(pfx(p.id) + b + 'does')}</td><td>${t(pfx(p.id) + b + 'default')}</td><td>${t(pfx(p.id) + b + 'reset')}</td></tr>`;
                    }).join('')}
                </table></div>`;

            const pages = ALL_PAGES.map((p) => {
                const title = pt(p.id, 'title');
                // A concept page (the workflow one) is text only: no "What it shows" heading, no read-only line.
                const sections = p.sections.map((s, i) => `
                    <section id="${sectionDomId(p.id, s.id)}">
                        <h3>${i + 1}. ${pt(p.id, `sections.${s.id}.title`)}</h3>
                        ${p.concept ? '' : `<h4>${ui('shows')}</h4>`}
                        <div class="ag-shows">${pt(p.id, `sections.${s.id}.shows`)}</div>
                        ${s.rows.length ? `<h4>${ui('canSet')}</h4>${rowsTable(p, s)}` : p.concept ? '' : `<p class="ag-ro">${ui('readOnly')}</p>`}
                    </section>`).join('');
                const toc = p.sections.map((s) => `<li>${link(`data-guide-target="${sectionDomId(p.id, s.id)}"`, pt(p.id, `sections.${s.id}.title`))}</li>`).join('');
                return `
                <div id="${pageDomId(p.id)}" data-guide-view="${p.id}" class="ag-hidden">
                    <div class="ag-band">
                        <div>
                            <div class="ag-crumb">${pageLink('home', ui('topics'))} › ${title}</div>
                            <h1>${title}</h1>
                            <p>${pt(p.id, 'lead')}</p>
                        </div>
                        <div class="ag-shot">
                            <div class="ag-ph">${PIC_ICON}<span>${ui('shotMissing').replace('{tab}', title)}</span></div>
                            <img src="${p.img || IMG}${p.id}.png" alt="" onerror="this.remove()">
                        </div>
                    </div>
                    <div class="ag-body">
                        <div class="ag-article">${sections}<p class="ag-back">${pageLink('home', ui('back'))}</p></div>
                        <aside class="ag-side">
                            <div class="ag-box"><h4>${ui('contents')}</h4><ol class="ag-toc">${toc}</ol></div>
                            <div class="ag-box"><h4>${ui('related')}</h4><ul>${p.related.map(refLink).join('')}</ul></div>
                        </aside>
                    </div>
                </div>`;
            }).join('');

            return `<style>${style(ID)}</style><div id="${ID}root" data-guide-root class="mt-4 border border-gray-200 rounded-lg bg-white">${home}${pages}</div>`;
        }

        return { PREFIX: prefix, ID, PAGES, PAGE_IDS, ALL_PAGES, TASKS, keys, html, homeId, pageDomId, sectionDomId, rowDomId };
    }

    const agent = makeGuide({
        prefix: COMMON, id: 'agent-guide-', img: 'assets/images/agent-guide/', typeBox: true,
        pages: [
            { id: 'settings', when: false, icon: 'settings',
              sections: [
                { id: 'identity', rows: ['type', 'name', 'description'] },
                { id: 'dispatcher', rows: ['routing', 'minConfidence', 'catchAll'] },
                { id: 'model', rows: ['provider', 'model', 'temperature', 'maxTokens', 'thinking'] },
                { id: 'node', rows: ['saveTemplate', 'runAgain', 'reuse', 'merge'] },
                { id: 'servers', rows: ['serverBox', 'selectAll'] },
                { id: 'skills', rows: ['number', 'check', 'search', 'clear'] },
                { id: 'run', rows: [] },
                { id: 'attach', rows: [] }],
              related: [{ page: 'settings', section: 'run' }, { page: 'settings', section: 'attach' }, { page: 'settings', section: 'dispatcher' }, { page: 'logs', section: 'activity' }] },
            { id: 'systemPrompt', when: true, icon: 'pen',
              sections: [{ id: 'prompt', rows: ['prompt'] }],
              related: [{ page: 'settings', section: 'run' }, { page: 'settings', section: 'servers' }, { page: 'context', section: 'rounds' }] },
            { id: 'schema', when: true, icon: 'braces',
              sections: [{ id: 'schema', rows: ['load', 'strict', 'clear', 'saveLib'] }],
              related: [{ page: 'output', section: 'content' }, { page: 'settings', section: 'node' }] },
            { id: 'input', when: true, icon: 'input',
              sections: [{ id: 'content', rows: [] }, { id: 'files', rows: [] }],
              related: [{ page: 'settings', section: 'node' }, { page: 'output', section: 'content' }, { page: 'context', section: 'rounds' }] },
            { id: 'output', when: true, icon: 'output',
              sections: [{ id: 'content', rows: [] }, { id: 'files', rows: [] }],
              related: [{ page: 'schema', section: 'schema' }, { page: 'input', section: 'content' }, { page: 'logs', section: 'activity' }] },
            { id: 'context', when: true, icon: 'context',
              sections: [{ id: 'rounds', rows: [] }],
              related: [{ page: 'systemPrompt', section: 'prompt' }, { page: 'statistics', section: 'numbers' }] },
            { id: 'statistics', when: true, icon: 'stats',
              sections: [{ id: 'numbers', rows: [] }],
              related: [{ page: 'settings', section: 'model' }, { page: 'context', section: 'rounds' }] },
            { id: 'logs', when: true, icon: 'logs',
              sections: [{ id: 'activity', rows: [] }, { id: 'skillRuns', rows: [] }],
              related: [{ page: 'settings', section: 'run' }, { page: 'settings', section: 'model' }, { page: 'context', section: 'rounds' }] },
        ],
        tasks: [
            { id: 'order', page: 'settings', section: 'skills' },
            { id: 'choose', page: 'settings', section: 'skills' },
            { id: 'example', page: 'settings', section: 'attach' },
            { id: 'model', page: 'settings', section: 'model' },
            { id: 'cutoff', page: 'settings', section: 'model' },
            { id: 'failed', page: 'logs', section: 'activity' },
        ],
    });

    const playbook = makeGuide({
        prefix: 'workflow.playbookGuide.', id: 'pb-guide-', img: 'assets/images/playbook-guide/',
        pages: [
            { id: 'settings', when: false, icon: 'settings',
              sections: [
                { id: 'identity', rows: ['type', 'name', 'description'] },
                { id: 'model', rows: ['provider', 'model', 'temperature', 'maxTokens', 'thinking'] },
                { id: 'playbook', rows: ['writes', 'source', 'jobField'] }],
              related: [{ page: 'playbook', section: 'text' }, { page: 'logs', section: 'conversation' }] },
            { id: 'playbook', when: false, icon: 'pen',
              sections: [
                { id: 'text', rows: ['key', 'validate', 'editPreview', 'done'] },
                { id: 'collection', rows: [] }],
              related: [{ page: 'mcpServers', section: 'servers' }, { page: 'settings', section: 'playbook' }] },
            { id: 'mcpServers', when: false, icon: 'servers',
              sections: [{ id: 'servers', rows: [] }],
              related: [{ page: 'playbook', section: 'text' }, { page: 'settings', section: 'playbook' }] },
            { id: 'input', when: true, icon: 'input',
              sections: [{ id: 'content', rows: [] }],
              related: [{ page: 'settings', section: 'playbook' }, { page: 'output', section: 'content' }] },
            { id: 'output', when: true, icon: 'output',
              sections: [{ id: 'content', rows: [] }, { id: 'exits', rows: [] }],
              related: [{ page: 'input', section: 'content' }, { page: 'logs', section: 'conversation' }] },
            { id: 'context', when: true, icon: 'context',
              sections: [{ id: 'rounds', rows: [] }],
              related: [{ page: 'logs', section: 'conversation' }] },
            { id: 'statistics', when: true, icon: 'stats',
              sections: [{ id: 'numbers', rows: [] }],
              related: [{ page: 'settings', section: 'model' }, { page: 'logs', section: 'activity' }] },
            { id: 'logs', when: true, icon: 'logs',
              sections: [{ id: 'activity', rows: [] }, { id: 'conversation', rows: [] }],
              related: [{ page: 'output', section: 'exits' }, { page: 'settings', section: 'playbook' }] },
        ],
        tasks: [
            { id: 'write', page: 'playbook', section: 'text' },
            { id: 'check', page: 'playbook', section: 'text' },
            { id: 'readOnly', page: 'settings', section: 'playbook' },
            { id: 'fromJob', page: 'settings', section: 'playbook' },
            { id: 'approve', page: 'logs', section: 'conversation' },
            { id: 'failed', page: 'output', section: 'exits' },
        ],
    });

    const code = makeGuide({
        prefix: 'workflow.codeGuide.', id: 'code-guide-', img: 'assets/images/code-guide/',
        pages: [
            { id: 'settings', when: false, icon: 'settings',
              sections: [
                { id: 'node', rows: ['name', 'exits', 'timeout'] },
                { id: 'connect', rows: [] },
                { id: 'library', rows: ['save', 'toLibrary', 'cancel'] }],
              related: [{ page: 'code', section: 'code' }, { page: 'logs', section: 'activity' }] },
            { id: 'args', when: false, icon: 'args',
              sections: [{ id: 'values', rows: ['field'] }, { id: 'placeholders', rows: [] }, { id: 'call', rows: [] }],
              related: [{ page: 'code', section: 'code' }, { page: 'settings', section: 'library' }] },
            { id: 'code', when: false, icon: 'code',
              sections: [
                { id: 'code', rows: ['code'] },
                { id: 'assistant', rows: ['request', 'model', 'submit', 'accept'] }],
              related: [{ page: 'servers', section: 'servers' }, { page: 'tools', section: 'tools' }, { page: 'settings', section: 'node' }] },
            { id: 'servers', when: false, icon: 'servers',
              sections: [{ id: 'servers', rows: ['box'] }],
              related: [{ page: 'srvsettings', section: 'settings' }, { page: 'tools', section: 'tools' }, { page: 'settings', section: 'connect' }] },
            { id: 'srvsettings', when: true, icon: 'key',
              sections: [{ id: 'settings', rows: [] }],
              related: [{ page: 'servers', section: 'servers' }] },
            { id: 'tools', when: true, icon: 'tools',
              sections: [{ id: 'tools', rows: [] }],
              related: [{ page: 'servers', section: 'servers' }, { page: 'code', section: 'assistant' }] },
            { id: 'input', when: true, icon: 'input',
              sections: [{ id: 'content', rows: [] }],
              related: [{ page: 'code', section: 'code' }, { page: 'output', section: 'content' }] },
            { id: 'output', when: true, icon: 'output',
              sections: [{ id: 'content', rows: [] }],
              related: [{ page: 'settings', section: 'node' }, { page: 'logs', section: 'activity' }] },
            { id: 'logs', when: true, icon: 'logs',
              sections: [{ id: 'activity', rows: [] }],
              related: [{ page: 'output', section: 'content' }, { page: 'settings', section: 'node' }] },
        ],
        tasks: [
            { id: 'route', page: 'settings', section: 'node' },
            { id: 'callTool', page: 'code', section: 'code' },
            { id: 'assistant', page: 'code', section: 'assistant' },
            { id: 'reuse', page: 'settings', section: 'library' },
            { id: 'placeholder', page: 'args', section: 'placeholders' },
            { id: 'failed', page: 'logs', section: 'activity' },
        ],
    });

    // The look, shared with the Help panel (documentation-panel.js): not a guide, so not enumerable.
    const guides = { agent, playbook, code };
    Object.defineProperty(guides, 'kit', { value: { style, ICONS, ILLUSTRATION, PIC_ICON, DOC_ICON }, enumerable: false });
    return guides;
});
