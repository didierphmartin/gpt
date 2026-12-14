/**
 * Digital Twin Step nodes: pure helpers. A twin is a workflow of Step nodes (data.type 'step').
 * Before a run each Step is lowered into a node type the existing runners already execute.
 * Also: link tags (file / data / trigger), their envelopes and labels.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.TwinStep = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const ICONS = { file: '📁', data: '🧾', trigger: '⚡' };

    function isActive(data) {
        return !!data && data.type === 'step' && data.run != null;
    }

    // Python source for a tool step: the harness injects the filled args as the global ARGS.
    function toolCode(run) {
        return 'def run(input, call_tool):\n    return call_tool('
            + JSON.stringify(run.server) + ', ' + JSON.stringify(run.tool) + ', ARGS)\n';
    }

    function lower(data) {
        if (!data || data.type !== 'step') return data;
        const run = data.run;
        if (run == null) return { ...data, type: 'twin-pause' };
        switch (run.kind) {
            case 'code': {
                const { kind, ...rest } = run;
                return { ...data, ...rest, type: 'code', exits: rest.exits || ['done'] };
            }
            case 'component':
                return { ...data, type: 'code', code_component_id: run.code_component_id, args: run.args };
            case 'tool':
                return { ...data, type: 'code', code: toolCode(run), mcp_servers: [run.server], args: run.args, exits: ['done'] };
            case 'workflow':
            case 'process':
                return { ...data, type: 'workflow', workflow_id: run.workflow_id };
            default:
                return { ...data, type: 'twin-pause' };
        }
    }

    function tagEnvelope(env, tag) {
        const e = env || {};
        if (tag === 'file') return { text: '', data: null, files: e.files || [] };
        if (tag === 'data') return { text: e.text || '', data: e.data ?? null, files: [] };
        return { text: '', data: null, files: [] };
    }

    function linkKey(fromName, fromPort, toName, toPort) {
        return [fromName, fromPort, toName, toPort].join('|');
    }

    function labelText(meta) {
        const m = meta || {};
        const parts = [ICONS[m.tag] || ''];
        const name = m.transport && m.transport.name;
        const head = [parts[0], name].filter(Boolean).join(' ');
        return [head, m.detail].filter(Boolean).join(' · ');
    }

    function tagMismatch(parentData, tag) {
        if (tag !== 'file' || !isActive(parentData)) return null;
        const run = parentData.run;
        if (run.kind === 'tool') return null;
        if (!/['"]files['"]/.test(run.code || '')) return 'twin.warn.noFiles';
        return null;
    }

    // True when candidate differs from every name (case-insensitive, surrounding spaces ignored).
    function uniqueName(names, candidate) {
        const c = String(candidate || '').trim().toLowerCase();
        return !(names || []).some(n => String(n || '').trim().toLowerCase() === c);
    }

    // The first n non-empty lines of a markdown doc as plain text (block markers and emphasis dropped).
    function previewLines(doc, n = 3) {
        return String(doc || '').split(/\r?\n/)
            .map(l => l.trim()
                .replace(/^(#{1,6}\s+|>\s*|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
                .replace(/(\*\*|__|\*|_|`)/g, '')
                .trim())
            .filter(Boolean)
            .slice(0, n);
    }

    return { lower, toolCode, tagEnvelope, linkKey, labelText, tagMismatch, isActive, uniqueName, previewLines };
});
