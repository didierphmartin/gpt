/**
 * The agent form's "Using this form" guide (Documentation tab): a table of contents and one section per tab,
 * every word from i18n keys under workflow.agentForm.guide.*. The bodies are HTML we author (never user data),
 * written with bare <p>, <h5>, <ul>/<li>, <b>, <i>, <code>; html() adds the classes. Pure; the editor
 * (workflow-editor.js) inserts the markup and scrolls on a link click.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.AgentFormGuide = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    const PREFIX = 'workflow.agentForm.guide.';
    // The tabs, in their on-screen order.
    const SECTIONS = ['documentation', 'settings', 'systemPrompt', 'mcpServers', 'schema', 'input', 'output', 'context', 'statistics', 'logs'];
    const ID = 'agent-guide-';

    /** Every i18n key the guide reads (full names). */
    const keys = () => ['title', 'intro', 'toc', 'back',
        ...SECTIONS.flatMap((s) => [`sections.${s}.title`, `sections.${s}.body`])].map((k) => PREFIX + k);

    /** Classes for the bare tags of a section body. */
    function decorate(body) {
        return String(body || '')
            .replace(/<p>/g, '<p class="mt-2">')
            .replace(/<h5>/g, '<h5 class="font-semibold text-gray-900 mt-4 mb-1">')
            .replace(/<ul>/g, '<ul class="list-disc ml-5 mt-1 space-y-1">')
            .replace(/<code>/g, '<code class="px-1 rounded bg-gray-100 text-gray-900">');
    }

    /** The guide's markup; `t(key)` returns the translated string for a full key. */
    function html(t) {
        const tr = (k) => t(PREFIX + k);
        const link = (target, text) =>
            `<button type="button" data-guide-target="${ID}${target}" class="text-sm text-blue-700 underline hover:text-blue-900 text-left">${text}</button>`;
        const toc = SECTIONS.map((s) => `<li>${link(s, tr(`sections.${s}.title`))}</li>`).join('');
        const sections = SECTIONS.map((s) => `
            <section id="${ID}${s}" class="mt-6 pt-4 border-t border-gray-200">
                <h4 class="text-base font-bold text-gray-900">${tr(`sections.${s}.title`)}</h4>
                <div>${decorate(tr(`sections.${s}.body`))}</div>
                <p class="mt-3">${link('toc', tr('back'))}</p>
            </section>`).join('');
        return `
            <div id="${ID}root" class="mt-4 border border-gray-200 rounded-lg bg-white p-4 text-sm text-gray-700 leading-relaxed">
                <p class="text-base font-bold text-gray-900 mb-2">${tr('title')}</p>
                <p>${tr('intro')}</p>
                <div id="${ID}toc" class="mt-3">
                    <p class="font-bold text-gray-900 mb-1">${tr('toc')}</p>
                    <ul class="grid grid-cols-2 gap-x-6 gap-y-1">${toc}</ul>
                </div>
                ${sections}
            </div>`;
    }

    return { PREFIX, SECTIONS, keys, decorate, html };
});
