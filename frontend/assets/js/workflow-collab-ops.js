/**
 * Workflow collaboration, phase 2: what changed on the canvas, as ops.
 *
 * Instead of instrumenting the ~40 places that change a workflow (many fire
 * no Drawflow event), the canvas is compared with the last snapshot after each
 * user action and the differences become ops. Nodes are named by their
 * permanent uid (node.data.uid): Drawflow ids and database ids both change on
 * every save. Pure functions, no DOM: contentHtml(dfId) is passed in.
 */
(function (root) {
    'use strict';

    const META_FIELDS = ['currentWorkflowName', 'currentWorkflowDescription', 'orchestration', 'mlflowTracing', 'debugMode',
        'outputStorageEnabled', 'outputFolder', 'scheduleEnabled'];
    // Per-client values in node data that must never travel or count as a change.
    const LOCAL_DATA_KEYS = ['db_node_id'];

    function sharedData(data) {
        const out = { ...(data || {}) };
        for (const k of LOCAL_DATA_KEYS) delete out[k];
        return out;
    }

    function edgeKey(e) {
        return `${e.from}|${e.fromPort}|${e.to}|${e.toPort}`;
    }

    /** Snapshot of Drawflow's Home.data plus the workflow fields kept on the editor. */
    function snapshot(home, editorFields) {
        const nodes = {};
        const edges = {};
        const uidOf = {};
        for (const [df, n] of Object.entries(home || {})) {
            if (n && n.data && n.data.uid) uidOf[df] = n.data.uid;
        }
        for (const [df, n] of Object.entries(home || {})) {
            const uid = uidOf[df];
            if (!uid) continue;
            const data = sharedData(n.data);
            nodes[uid] = {
                df: String(df), name: n.name, cls: n.class, x: n.pos_x, y: n.pos_y,
                ins: Object.keys(n.inputs || {}).length, outs: Object.keys(n.outputs || {}).length,
                data, json: JSON.stringify(data),
            };
            for (const [port, out] of Object.entries(n.outputs || {})) {
                for (const c of (out && out.connections) || []) {
                    const to = uidOf[String(c.node)];
                    if (!to) continue;
                    const e = { from: uid, fromPort: port, to, toPort: c.output };
                    edges[edgeKey(e)] = e;
                }
            }
        }
        const meta = {};
        for (const f of META_FIELDS) meta[f] = editorFields ? editorFields[f] ?? null : null;
        return { nodes, edges, meta };
    }

    /**
     * Ops that turn `prev` into `next`, in the order they must be applied:
     * adds, ports, data, moves, edge removals, edge additions, node removals, meta.
     */
    function diff(prev, next, contentHtml) {
        const html = (df) => (contentHtml ? contentHtml(df) : undefined);
        const adds = [], ports = [], updates = [], moves = [], edgeRemoves = [], edgeAdds = [], removes = [];
        for (const [uid, n] of Object.entries(next.nodes)) {
            const p = prev.nodes[uid];
            if (!p) {
                adds.push({ op: 'node.add', id: uid, name: n.name, cls: n.cls, x: n.x, y: n.y, ins: n.ins, outs: n.outs,
                    data: n.data, html: html(n.df) });
                continue;
            }
            if (p.outs !== n.outs) ports.push({ op: 'node.ports', id: uid, outs: n.outs });
            if (p.json !== n.json) updates.push({ op: 'node.update', id: uid, data: n.data, html: html(n.df) });
            if (p.x !== n.x || p.y !== n.y) moves.push({ op: 'node.move', id: uid, x: n.x, y: n.y });
        }
        for (const uid of Object.keys(prev.nodes)) {
            if (!next.nodes[uid]) removes.push({ op: 'node.remove', id: uid });
        }
        const gone = new Set(removes.map((r) => r.id));
        for (const [k, e] of Object.entries(prev.edges)) {
            // A removed node takes its edges with it.
            if (!next.edges[k] && !gone.has(e.from) && !gone.has(e.to)) edgeRemoves.push({ op: 'edge.remove', ...e });
        }
        for (const [k, e] of Object.entries(next.edges)) {
            if (!prev.edges[k]) edgeAdds.push({ op: 'edge.add', ...e });
        }
        const metaOps = [];
        const changed = {};
        for (const f of META_FIELDS) {
            if (JSON.stringify(prev.meta[f]) !== JSON.stringify(next.meta[f])) changed[f] = next.meta[f];
        }
        if (Object.keys(changed).length) metaOps.push({ op: 'meta.update', fields: changed });
        return [...adds, ...ports, ...updates, ...moves, ...edgeRemoves, ...edgeAdds, ...removes, ...metaOps];
    }

    /** What an op touches, for "my unconfirmed edit wins over an older remote one". */
    function opKey(op) {
        if (op.op === 'edge.add' || op.op === 'edge.remove') return 'e:' + edgeKey(op);
        if (op.op === 'meta.update') return 'm:' + Object.keys(op.fields || {}).sort().join(',');
        return 'n:' + op.id;
    }

    // What the collab service puts in place of a secret it does not send a guest (filters.py SENTINEL).
    const SENTINEL = '\u2022\u2022\u2022\u2022';

    /**
     * Node data from a guest, with what the guest was never sent put back from
     * this canvas: masked connection secrets and documents' storage paths.
     */
    function restoreMasked(incoming, local) {
        if (incoming === SENTINEL) return typeof local === 'string' ? local : incoming;
        if (Array.isArray(incoming)) return incoming.map((v, i) => restoreMasked(v, Array.isArray(local) ? local[i] : undefined));
        if (!incoming || typeof incoming !== 'object') return incoming;
        const out = {};
        for (const [k, v] of Object.entries(incoming)) {
            const lv = local && typeof local === 'object' ? local[k] : undefined;
            if (k === 'documents' && Array.isArray(v) && Array.isArray(lv)) {
                out[k] = v.map((d) => {
                    if (!d || typeof d !== 'object' || d.path || d.fullPath) return d;
                    const same = lv.find((x) => x && ((d.id != null && x.id === d.id) || (d.id == null && x.name === d.name)));
                    if (!same) return d;
                    const back = { ...d };
                    if (same.path !== undefined) back.path = same.path;
                    if (same.fullPath !== undefined) back.fullPath = same.fullPath;
                    return back;
                });
            } else {
                out[k] = restoreMasked(v, lv);
            }
        }
        return out;
    }

    function newUid() {
        if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
        return 'n-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    }

    const api = { snapshot, diff, opKey, edgeKey, sharedData, newUid, restoreMasked, SENTINEL, META_FIELDS };
    root.WorkflowCollabOps = api;
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
