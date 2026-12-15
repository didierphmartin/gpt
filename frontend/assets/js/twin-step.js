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

    /** The server slug call_tool uses: twin of CodeNode.slug and CodeNodeEmit::slug. */
    function slug(serverName) {
        return String(serverName).replace(/[^a-z0-9]+/gi, '_').toLowerCase();
    }

    // Python source for a tool step: the harness injects the filled args as the global ARGS.
    // call_tool takes the server's slug; mcp_servers keeps its name.
    function toolCode(run) {
        return 'def run(input, call_tool):\n    return call_tool('
            + JSON.stringify(slug(run.server ?? '')) + ', ' + JSON.stringify(run.tool) + ', ARGS)\n';
    }

    function lower(data) {
        if (!data || data.type !== 'step') return data;
        const run = data.run;
        if (run == null) return { ...data, type: 'twin-pause' };
        switch (run.kind) {
            case 'code': {
                const { kind, ...rest } = run;
                // A Step has one output port: one exit, whatever run.exits says.
                return { ...data, ...rest, type: 'code', exits: ['done'] };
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
        // A tool step returns the tool's result only: the files a tool declares (TOOL_FILES) are not handed on yet
        // (data must be an object, and server runs refuse code that reads TOOL_FILES).
        if (run.kind === 'tool') return 'twin.warn.toolNoFiles';
        if (run.kind === 'component') return null;   // its code is in the library, unknown at edit time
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
                .replace(/(\*\*|__)(.+?)\1/g, '$2')
                .replace(/(\*)(\S.*?\S|\S)\1/g, '$2')
                .replace(/(^|\W)_(\S.*?\S|\S)_(?!\w)/g, '$1$2')
                .replace(/`/g, '')
                .trim())
            .filter(Boolean)
            .slice(0, n);
    }

    // The name a node has in a link key: a step its name, Start 'start', Output 'output:<name>' (or 'output').
    function nodeKeyName(data) {
        if (!data) return '';
        if (data.type === 'start') return 'start';
        if (data.type === 'output') return data.name ? 'output:' + data.name : 'output';
        return String(data.name || '');
    }

    function defaultMeta() {
        return { tag: 'data', detail: '', transport: { name: '', note: '', driver: null } };
    }

    // The link meta of loaded edges ({from, to, from_port, to_port, meta}) as a Map keyed by name, never by id.
    function remapMeta(edges, nameOfId) {
        const out = new Map();
        for (const e of edges || []) {
            if (!e || !e.meta) continue;
            const a = nameOfId(e.from), b = nameOfId(e.to);
            if (!a || !b) continue;
            out.set(linkKey(a, e.from_port || 'output_1', b, e.to_port || 'input_1'), e.meta);
        }
        return out;
    }

    // The tag a connection u -> id carries itself (a link inside a used twin, kept by WorkflowNode.toNodes), else null.
    function connectionTag(nodes, u, id) {
        for (const out of Object.values((nodes || {})[u]?.outputs || {})) {
            for (const c of out?.connections || []) {
                if (String(c.node) === String(id) && c.meta && c.meta.tag) return c.meta.tag;
            }
        }
        return null;
    }

    // The meta of an exported edge: nodesById is Drawflow's node map ({id: {data}}), metaMap the editor's Map.
    function edgeMeta(nodesById, edge, metaMap) {
        const nm = (id) => nodeKeyName((nodesById || {})[id] && nodesById[id].data);
        return (metaMap && metaMap.get(linkKey(nm(edge.from), edge.from_port, nm(edge.to), edge.to_port))) || null;
    }

    // The fields of a documentation step's pause: one per distinct outgoing tag, in the order file, data,
    // trigger. No outgoing tag (a last step) still asks for a confirmation: one trigger field.
    function pauseFields(tags) {
        const set = new Set(tags || []);
        const out = ['file', 'data', 'trigger'].filter(t => set.has(t))
            .map(tag => ({ tag, label_key: 'twin.pause.' + tag }));
        return out.length ? out : [{ tag: 'trigger', label_key: 'twin.pause.trigger' }];
    }

    // What an attached run still needs before it can run: '' when complete, else an i18n key under twin.step.
    // The tool kind needs a server AND a tool (toolCode would emit undefined).
    function runProblem(run) {
        switch (run?.kind) {
            case 'code': return String(run.code || '').trim() ? '' : 'codeRequired';
            case 'component': return run.code_component_id ? '' : 'pickComponent';
            case 'workflow':
            case 'process': return run.workflow_id ? '' : 'pickWorkflow';
            case 'tool': return run.server && run.tool ? '' : 'toolNeedsBoth';
            default: return '';
        }
    }

    // A run's copy of a Drawflow node map ({id: node}) with every Step lowered. The live map is never changed (the
    // canvas keeps its Steps); a lowered node keeps its id and ports, so the run's highlights land on the Step.
    function lowerNodes(nodes) {
        if (!Object.values(nodes || {}).some((n) => n?.data?.type === 'step')) return nodes;
        const out = {};
        for (const [id, n] of Object.entries(nodes)) out[id] = n?.data?.type === 'step' ? { ...n, data: lower(n.data) } : n;
        return out;
    }

    // What a pause's data field hands on: JSON that parses is data, any other text is text, blank is nothing.
    function pauseData(raw) {
        const text = String(raw ?? '').trim();
        if (!text) return { text: '', data: null };
        try { return { text: '', data: JSON.parse(text) }; } catch (_) { return { text, data: null }; }
    }

    // A queue of async jobs: the function it returns runs each job (a function returning a promise) after the ones
    // before it have settled, and resolves or rejects as that job does. Pauses use it: a person does one step at a time.
    function serial() {
        let tail = Promise.resolve();
        return (job) => {
            const res = tail.then(() => job());
            tail = res.catch(() => {});
            return res;
        };
    }

    // A twin of documentation steps only is shown, not run: its steps [{id, name, doc}] in process order (from Start,
    // each step after all the steps that lead to it; steps not reached that way follow, in id order). null when a step
    // is active (the twin runs) or there is no step.
    function walkthrough(nodes) {
        const all = nodes || {};
        const steps = Object.keys(all).filter((id) => all[id]?.data?.type === 'step');
        if (!steps.length || steps.some((id) => isActive(all[id].data))) return null;
        const next = (id) => Object.values(all[id]?.outputs || {})
            .flatMap((o) => (o?.connections || []).map((c) => String(c.node))).filter((t) => t in all);
        const indeg = {};
        for (const id of Object.keys(all)) for (const t of next(id)) indeg[t] = (indeg[t] || 0) + 1;
        const queue = Object.keys(all).filter((id) => all[id]?.data?.type === 'start');
        const order = [], seen = new Set(queue);
        while (queue.length) {
            const id = queue.shift();
            order.push(id);
            for (const t of next(id)) {
                indeg[t] -= 1;
                if (indeg[t] <= 0 && !seen.has(t)) { seen.add(t); queue.push(t); }
            }
        }
        const listed = order.filter((id) => steps.includes(id));
        for (const id of steps) if (!listed.includes(id)) listed.push(id);
        return listed.map((id) => ({ id, name: String(all[id].data.name || ''), doc: String(all[id].data.doc || '') }));
    }

    return { walkthrough, connectionTag, serial, pauseData, runProblem, lowerNodes, pauseFields, edgeMeta, nodeKeyName, defaultMeta, remapMeta, lower, toolCode, tagEnvelope, linkKey, labelText, tagMismatch, isActive, uniqueName, previewLines };
});
