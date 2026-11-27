/**
 * Documentation panel (the Help), laid out like the node guides: a home page of topics (one card per service)
 * and one page per topic, with a teal band (title, lead, screenshot), numbered sections and a side column
 * (Contents of the page, the other Topics). The look comes from the node guides (window.GuideKit, in
 * agent-form-guide.js); the words stay in Markdown.
 *
 * Each topic is assets/docs/{lang}/{slug}.md: the # heading is the title, the first paragraph the lead (also the
 * home card's text), the first image before any ## heading the band's screenshot, each ## heading a numbered
 * section. Topic names come from i18n (docs.<key>); pages are fetched lazily and cached per (lang, slug).
 */
(function () {
    'use strict';

    const DOCS_BASE = 'assets/docs';
    const SUPPORTED = ['en', 'fr', 'es'];
    const ID = 'help-guide-';

    // The order of this list drives the order of the topics. Slug = filename (no extension).
    const PAGES = [
        { slug: 'overview',       i18nKey: 'docs.overview',      icon: 'home' },
        { slug: 'conversations',  i18nKey: 'docs.conversations', icon: 'chat' },
        { slug: 'verify',         i18nKey: 'docs.verify',        icon: 'check' },
        { slug: 'compare',        i18nKey: 'docs.compare',       icon: 'compare' },
        { slug: 'prompt-library', i18nKey: 'docs.promptLibrary', icon: 'book' },
        { slug: 'skills',         i18nKey: 'docs.skills',        icon: 'spark' },
        { slug: 'workflows',      i18nKey: 'docs.workflows',     icon: 'flow' },
        { slug: 'file-storage',   i18nKey: 'docs.fileStorage',   icon: 'folder' },
        { slug: 'info-bar',       i18nKey: 'docs.infoBar',       icon: 'info' },
        { slug: 'top-bar',        i18nKey: 'docs.topBar',        icon: 'bar' },
        { slug: 'settings',       i18nKey: 'docs.settings',      icon: 'settings' },
        { slug: 'tips',           i18nKey: 'docs.tips',          icon: 'bulb' },
    ];

    let overlayEl = null;
    let contentEl = null;
    let titleEl   = null;
    let currentView = 'home';
    // Parsed page per `${lang}::${slug}` so repeat clicks are instant.
    const cache = new Map();

    function currentLang() {
        const lang = window.i18n?.currentLanguage;
        return SUPPORTED.includes(lang) ? lang : 'en';
    }

    function tt(key, fallback) {
        try {
            const v = window.i18n?.t?.(key);
            if (v && v !== key) return v;
        } catch (_) { /* ignore */ }
        return fallback;
    }
    const ui = (k, fallback) => tt('workflow.agentForm.guide.ui.' + k, fallback);
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

    /** Slugify a heading: lowercase, strip diacritics, non-alphanumerics → '-' (section ids, so #anchors in the Markdown work). */
    function slugify(text) {
        return String(text)
            .normalize('NFD')
            .replace(/[̀-ͯ]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '');
    }

    /** What the Help adds to the guide look: Markdown content inside a section (code blocks, links, sub-headings). */
    const extraStyle = `
    #${ID}root .ag-shows pre{background:#f3f4f6;border-radius:6px;padding:10px 12px;overflow-x:auto;font-size:14px;margin:8px 0}
    #${ID}root .ag-shows pre code{background:none;padding:0}
    #${ID}root .ag-shows a{color:var(--teal-dark);text-decoration:underline}
    #${ID}root .ag-shows h4{font-size:16px;font-weight:700;margin:16px 0 6px;color:var(--teal-dark)}
    #${ID}root .ag-shows h5{font-size:15px;font-weight:700;margin:12px 0 4px}
    #${ID}root .ag-shows ol{list-style:decimal;margin:6px 0 6px 22px;padding:0}
    #${ID}root .ag-shows img{max-width:100%;height:auto}
    #${ID}root .ag-shows blockquote{border-left:3px solid var(--teal);margin:8px 0;padding:2px 12px;color:var(--muted)}
    #${ID}root .ag-intro{margin-bottom:18px}
    #${ID}root .ag-side li.ag-current button{color:var(--teal-dark);font-weight:700}`;

    function ensureShell() {
        if (overlayEl) return;

        overlayEl = document.createElement('div');
        overlayEl.id = 'documentation-overlay';
        overlayEl.className = 'fixed inset-0 z-[1000] hidden bg-black/50 backdrop-blur-sm flex items-center justify-center p-4';
        overlayEl.innerHTML = `
            <div class="bg-white rounded-2xl shadow-2xl w-full flex flex-col"
                 style="max-width: 72rem; max-height: 90vh;">
                <div class="flex items-center justify-between px-6 py-4 border-b border-gray-200">
                    <h2 id="documentation-title" class="text-lg font-semibold text-gray-900">Documentation</h2>
                    <button id="documentation-close"
                            class="text-gray-400 hover:text-gray-600 transition"
                            aria-label="Close">
                        <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
                        </svg>
                    </button>
                </div>
                <div id="documentation-content" class="flex-1 overflow-y-auto p-4 min-h-0"></div>
            </div>
        `;
        document.body.appendChild(overlayEl);

        contentEl = overlayEl.querySelector('#documentation-content');
        titleEl   = overlayEl.querySelector('#documentation-title');

        overlayEl.querySelector('#documentation-close').addEventListener('click', hide);
        overlayEl.addEventListener('click', (e) => { if (e.target === overlayEl) hide(); });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !overlayEl.classList.contains('hidden')) hide();
        });

        // Topic links switch the view; Contents links and #anchors in the Markdown scroll to a section.
        contentEl.addEventListener('click', (e) => {
            const topic = e.target.closest('[data-help-page]');
            if (topic) { show(topic.dataset.helpPage); return; }
            const sec = e.target.closest('[data-help-target]');
            const anchor = e.target.closest('a[href^="#"]');
            const id = sec ? sec.dataset.helpTarget : anchor ? anchor.getAttribute('href').slice(1) : null;
            if (!id) return;
            const target = contentEl.querySelector('#' + CSS.escape(ID + id));
            if (target) { e.preventDefault(); target.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
        });
    }

    /** One topic, parsed: {title, lead, shot, intro (HTML), sections [{id, title, html}]}. */
    async function fetchPage(lang, slug) {
        const key = `${lang}::${slug}`;
        if (cache.has(key)) return cache.get(key);

        const res = await fetch(`${DOCS_BASE}/${lang}/${slug}.md`, { cache: 'no-cache' });
        if (!res.ok) throw new Error(`HTTP ${res.status} (${lang}/${slug}.md)`);
        const md = await res.text();
        if (typeof window.marked?.parse !== 'function') throw new Error('marked.js not loaded');

        const box = document.createElement('div');
        box.innerHTML = window.marked.parse(md);
        // Section titles are the page's h3: the Markdown's own ### and #### go one level down.
        box.querySelectorAll('h4').forEach((h) => { const n = document.createElement('h5'); n.innerHTML = h.innerHTML; h.replaceWith(n); });
        box.querySelectorAll('h3').forEach((h) => { const n = document.createElement('h4'); n.innerHTML = h.innerHTML; h.replaceWith(n); });

        const page = { title: '', lead: '', shot: '', intro: '', sections: [] };
        let cur = null;
        const intro = [];
        for (const node of [...box.childNodes]) {
            if (node.nodeType === 1 && node.tagName === 'H1' && !page.title) { page.title = node.textContent; continue; }
            if (node.nodeType === 1 && node.tagName === 'H2') {
                cur = { id: slugify(node.textContent), title: node.innerHTML, html: '' };
                page.sections.push(cur);
                continue;
            }
            if (cur) { cur.html += node.outerHTML ?? node.textContent; continue; }
            // Before the first section: the first paragraph is the lead, the first image the screenshot.
            const img = node.nodeType === 1 && (node.tagName === 'IMG' ? node : node.querySelector?.('img'));
            if (img && !page.shot && (node.textContent || '').trim() === '') { page.shot = img.getAttribute('src'); continue; }
            if (node.nodeType === 1 && node.tagName === 'P' && !page.lead) { page.lead = node.innerHTML; continue; }
            intro.push(node.outerHTML ?? node.textContent);
        }
        page.intro = intro.join('').trim();
        cache.set(key, page);
        return page;
    }

    function wrap(inner) {
        const kit = window.GuideKit;
        return `<style>${kit.style(ID)}${extraStyle}</style><div id="${ID}root" class="border border-gray-200 rounded-lg bg-white">${inner}</div>`;
    }

    function renderHome(pages) {
        const kit = window.GuideKit;
        const topics = PAGES.map((p, i) => `
            <button type="button" data-help-page="${p.slug}" class="ag-link ag-topic" id="${ID}topic-${p.slug}">
                <svg viewBox="0 0 40 40" aria-hidden="true">${kit.ICONS[p.icon] || kit.ICONS.info}</svg>
                <span><span class="ag-tt">${esc(tt(p.i18nKey, p.slug))}</span><span class="ag-tc">${pages[i]?.lead || ''}</span></span>
            </button>`).join('');
        return wrap(`
            <div id="${ID}home">
                <div class="ag-hero"><h1>${esc(tt('header.documentation', 'Documentation'))}<small>${esc(tt('docs.subtitle', ''))}</small></h1>${kit.ILLUSTRATION}</div>
                <div class="ag-body" style="grid-template-columns:minmax(0,1fr)">
                    <div><h2>${esc(tt('docs.topicsHeading', ui('topics', 'Topics')))}</h2><div class="ag-grid">${topics}</div></div>
                </div>
            </div>`);
    }

    function renderPage(p, page) {
        const kit = window.GuideKit;
        const label = tt(p.i18nKey, p.slug);
        const title = page.title || label;
        const sections = page.sections.map((s, i) => `
            <section id="${ID}${s.id}">
                <h3>${i + 1}. ${s.title}</h3>
                <div class="ag-shows">${s.html}</div>
            </section>`).join('');
        const toc = page.sections.map((s) => `<li><button type="button" class="ag-link" data-help-target="${s.id}">${s.title}</button></li>`).join('');
        const others = PAGES.map((o) => `<li class="${o.slug === p.slug ? 'ag-current' : ''}">${kit.DOC_ICON}<button type="button" class="ag-link" data-help-page="${o.slug}">${esc(tt(o.i18nKey, o.slug))}</button></li>`).join('');
        const shot = page.shot || `assets/images/help/${p.slug}.png`;
        return wrap(`
            <div id="${ID}page-${p.slug}">
                <div class="ag-band">
                    <div>
                        <div class="ag-crumb"><button type="button" class="ag-link" data-help-page="home">${esc(ui('topics', 'Topics'))}</button> › ${esc(label)}</div>
                        <h1>${esc(title)}</h1>
                        <p>${page.lead}</p>
                    </div>
                    <div class="ag-shot">
                        <div class="ag-ph">${kit.PIC_ICON}<span>${esc(tt('docs.shotMissing', '').replace('{topic}', label))}</span></div>
                        <img src="${esc(shot)}" alt="" onerror="this.remove()">
                    </div>
                </div>
                <div class="ag-body">
                    <div class="ag-article">
                        ${page.intro ? `<div class="ag-shows ag-intro">${page.intro}</div>` : ''}
                        ${sections}
                        <p class="ag-back"><button type="button" class="ag-link" data-help-page="home">${esc(ui('back', '← Back'))}</button></p>
                    </div>
                    <aside class="ag-side">
                        ${toc ? `<div class="ag-box"><h4>${esc(ui('contents', 'Contents'))}</h4><ol class="ag-toc">${toc}</ol></div>` : ''}
                        <div class="ag-box"><h4>${esc(ui('topics', 'Topics'))}</h4><ul>${others}</ul></div>
                    </aside>
                </div>
            </div>`);
    }

    /** Show the home ('home') or one topic (its slug). */
    async function render(view) {
        currentView = view;
        const lang = currentLang();
        contentEl.innerHTML = '<p class="text-gray-500 text-sm">…</p>';
        try {
            if (view === 'home') {
                // The cards show each topic's lead, so the home reads every page (cached after the first time).
                const pages = await Promise.all(PAGES.map((p) => fetchPage(lang, p.slug).catch(() => null)));
                if (currentView !== view) return;
                contentEl.innerHTML = renderHome(pages);
            } else {
                const p = PAGES.find((x) => x.slug === view) || PAGES[0];
                const page = await fetchPage(lang, p.slug);
                if (currentView !== view) return;
                contentEl.innerHTML = renderPage(p, page);
                // Render any ```mermaid blocks in the doc (e.g. architecture diagrams).
                if (typeof window.renderMermaidIn === 'function') window.renderMermaidIn(contentEl);
            }
            contentEl.scrollTop = 0;
        } catch (err) {
            console.error('[documentation] load failed:', err);
            contentEl.innerHTML = `<p class="text-red-600 text-sm">Failed to load: ${esc(err.message)}</p>`;
        }
    }

    /** Open the Help, on its home page or on a topic (slug). */
    async function show(view) {
        ensureShell();
        titleEl.textContent = tt('header.documentation', 'Documentation');
        overlayEl.classList.remove('hidden');
        await render(typeof view === 'string' ? view : currentView);
    }

    function hide() {
        if (overlayEl) overlayEl.classList.add('hidden');
    }

    // Live language switch: if the panel is open, redraw the current view in the new language.
    window.addEventListener('languageChanged', () => {
        if (overlayEl && !overlayEl.classList.contains('hidden')) {
            titleEl.textContent = tt('header.documentation', 'Documentation');
            render(currentView);
        }
    });

    window.openDocumentation  = show;
    window.closeDocumentation = hide;

    function bindButton() {
        const btn = document.getElementById('documentation-btn');
        if (btn) btn.addEventListener('click', () => show('home'));
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindButton, { once: true });
    } else {
        bindButton();
    }
})();
