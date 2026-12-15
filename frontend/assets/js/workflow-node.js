/**
 * Workflow node in the browser: the twin of backend/src/AgentTeam/Services/WorkflowNodeGraph.php
 * (spec docs/superpowers/specs/2026-12-12-workflow-node-design.md). A Workflow node (data.type 'workflow',
 * data.workflow_id = B) IS workflow B used as one step: before a run its node is replaced by
 * entry → a copy of B's nodes → exit (both 'passthrough'), with the server's ids and messages, so the
 * editor's run and the server's run walk the same graph. The canvas never shows the expansion.
 *
 * Nodes are the interpreter's shape (the editor's drawflow data): {id: {id, name, class, data, inputs, outputs}}.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.WorkflowNode = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const ID_BASE = 500000000;
    const TRIGGER_FROM = 1000000000;   // StartOptionGraph::ID_OFFSET
    const MAX_DEPTH = 8;
    const MULTI_EXIT = ['code', 'playbook'];

    const isExpanded = (id) => { const n = Number(id); return n >= ID_BASE && n < TRIGGER_FROM; };
    const kindOf = (node) => String(node?.data?.type || node?.data?.node_type || node?.name || '');

    /** A backend graph (GET /workflows/{id} data.graph) as the interpreter's nodes, without drawing it. */
    function toNodes(graph) {
        const nodes = {};
        for (const n of graph?.nodes || []) {
            const id = String(n.id);
            const type = String(n.type || n.node_type || n.config?.type || 'agent');
            const data = { type, ...(n.config || {}) };
            if (data.agent_id == null && n.agent_id != null) data.agent_id = n.agent_id;
            nodes[id] = { id, name: type, class: type, data, inputs: {}, outputs: {},
                pos_x: n.position?.x ?? n.pos_x ?? 0, pos_y: n.position?.y ?? n.pos_y ?? 0 };
        }
        const edges = (graph?.edges || []).map((e) => ({ id: e.id == null ? null : Number(e.id), from: String(e.from ?? e.from_node_id),
            to: String(e.to ?? e.to_node_id), from_port: e.from_port || 'output_1', to_port: e.to_port || 'input_1',
            meta: e.meta ?? null }));
        return wire(nodes, edges);
    }

    /**
     * Empty ports every node has (a code node: one per exit), then the edges' connections on both sides. A twin
     * link's meta (its tag) rides on the sender's connection, so it survives the expansion of a used twin.
     */
    function wire(nodes, edges) {
        for (const [id, n] of Object.entries(nodes)) {
            const k = kindOf(n);
            if (k !== 'start') n.inputs.input_1 = n.inputs.input_1 || { connections: [] };
            const ports = MULTI_EXIT.includes(k) && Array.isArray(n.data?.exits) && n.data.exits.length ? n.data.exits.length : (k === 'output' ? 0 : 1);
            for (let i = 1; i <= ports; i++) n.outputs[`output_${i}`] = n.outputs[`output_${i}`] || { connections: [] };
            nodes[id] = n;
        }
        for (const e of edges) {
            const a = nodes[e.from], b = nodes[e.to];
            if (!a || !b) continue;
            (a.outputs[e.from_port] = a.outputs[e.from_port] || { connections: [] }).connections
                .push({ node: e.to, output: e.to_port, edge_id: e.id, ...(e.meta ? { meta: e.meta } : {}) });
            (b.inputs[e.to_port] = b.inputs[e.to_port] || { connections: [] }).connections.push({ node: e.from, input: e.from_port });
        }
        return nodes;
    }

    /** Rows (the PHP shape) from nodes: {nodes: [{id, kind, node}], edges: [{id, from, to, from_port, to_port, meta}]}. */
    function rows(nodes, kind) {
        const list = Object.keys(nodes).map((id) => ({ id: String(id), kind: kind(id, nodes), node: nodes[id] }));
        const edges = [];
        for (const r of list) {
            for (const [port, out] of Object.entries(r.node.outputs || {})) {
                for (const c of out?.connections || []) {
                    edges.push({ id: c.edge_id ?? null, from: r.id, to: String(c.node), from_port: port, to_port: c.output || 'input_1',
                        meta: c.meta ?? null });
                }
            }
        }
        return { nodes: list, edges };
    }

    /** Back to nodes: every node keeps its ports (emptied), the edges are wired again. */
    function fromRows(g) {
        const nodes = {};
        for (const r of g.nodes) {
            const n = r.node;
            const empty = (ports) => Object.fromEntries(Object.keys(ports || {}).map((p) => [p, { connections: [] }]));
            nodes[r.id] = { ...n, id: r.id, inputs: empty(n.inputs), outputs: empty(n.outputs) };
        }
        return wire(nodes, g.edges);
    }

    /** WorkflowGraphAnalyzer::reachableGraph: what Start reaches, and the edges leaving it. */
    function reachable(g) {
        const children = {};
        for (const e of g.edges) (children[e.from] = children[e.from] || []).push(e.to);
        const queue = g.nodes.filter((r) => r.kind === 'start').map((r) => r.id);
        if (!queue.length) return g;
        const seen = new Set();
        while (queue.length) {
            const id = queue.shift();
            if (seen.has(id)) continue;
            seen.add(id);
            queue.push(...(children[id] || []));
        }
        return { nodes: g.nodes.filter((r) => seen.has(r.id)), edges: g.edges.filter((e) => seen.has(e.from)) };
    }

    const reachedWorkflowNodes = (g) => reachable(g).nodes.filter((r) => r.kind === 'workflow')
        .sort((a, b) => Number(a.id) - Number(b.id));

    /** B's kind when it cannot be a step: 'swarm' | 'realtime' | 'ingestion' | null. */
    function refusedKind(b, reached) {
        const start = reached.find((r) => r.kind === 'start');
        if ((b.orchestration || 'workflow') === 'swarm') return 'swarm';
        if ((start?.node.data?.runtime_mode || 'batch') === 'realtime' || reached.some((r) => r.kind.startsWith('realtime-'))) return 'realtime';
        if (reached.some((r) => ['loader', 'splitter', 'vectorstore'].includes(r.kind))) return 'ingestion';
        return null;
    }
    const KIND_TEXT = { swarm: 'a swarm', realtime: 'a realtime (voice)', ingestion: 'an ingestion' };

    function facts(b) {
        const reached = reachable(rows(b.nodes || {}, (id, ns) => kindOf(ns[id]))).nodes;
        const start = reached.find((r) => r.kind === 'start') || null;
        return { reached, start, outputs: reached.filter((r) => r.kind === 'output').length,
            option: Number(start?.node.data?.start_option || 0) > 0, kind: refusedKind(b, reached) };
    }

    /** WorkflowNodeGraph::loadChecked: the message when B cannot be used here, else null. */
    function check({ wName, wfId, b, chain, host }) {
        const say = `Workflow node "${wName}": `;
        if (!b) return `${say}the workflow it uses (id ${wfId}) no longer exists.`;
        const bName = String(b.name);
        const names = chain.map((c) => c.name);
        if (chain.some((c) => Number(c.id) === Number(b.id))) {
            return `${say}workflow "${bName}" leads back to a workflow already running (${[...names, bName].join(' → ')}).`;
        }
        if (chain.length > MAX_DEPTH) return `${say}workflows are nested more than ${MAX_DEPTH} deep (${[...names, bName].join(' → ')}).`;
        // A workflow never saved has no owner yet: the server checks it once it is saved.
        if (host.user_id != null && Number(b.user_id) !== Number(host.user_id)) return `${say}workflow "${bName}" belongs to another owner than "${host.name}".`;
        const f = facts(b);
        if (f.kind) return `${say}workflow "${bName}" is ${KIND_TEXT[f.kind]} workflow and cannot be used as a step.`;
        if (f.start && f.option) return `${say}workflow "${bName}" starts on a Start option and cannot be used as a step.`;
        if (!f.start || f.outputs !== 1) return `${say}workflow "${bName}" must have exactly one Output node (it has ${f.outputs}).`;
        return null;
    }

    /** What the node itself shows about B (i18n key under workflow.workflowNode.warn), or null when B can be used. */
    function warning(b, host) {
        if (!b) return { key: 'missing', vars: {} };
        if (host.user_id != null && Number(b.user_id) !== Number(host.user_id)) return { key: 'owner', vars: {} };
        const f = facts(b);
        if (f.kind) return { key: 'kind', vars: { kind: f.kind } };
        if (f.start && f.option) return { key: 'startOption', vars: {} };
        if (!f.start || f.outputs !== 1) return { key: 'outputs', vars: { n: f.outputs } };
        return null;
    }

    class Refused extends Error {}

    async function splice(g, ctx, next) {
        for (const w of reachedWorkflowNodes(g)) g = await replace(g, w, ctx, next);
        return g;
    }

    async function replace(g, w, ctx, next) {
        const cfg = w.node.data || {};
        const wName = String(cfg.name || 'Workflow');
        const wfId = Number(cfg.workflow_id || 0);
        const b = wfId > 0 ? await ctx.load(wfId) : null;
        const msg = check({ wName, wfId, b, chain: ctx.chain, host: ctx.host });
        if (msg) throw new Refused(msg);

        const bGraph = reachable(rows(b.nodes, (id, ns) => kindOf(ns[id])));
        const start = bGraph.nodes.find((r) => r.kind === 'start');
        const output = bGraph.nodes.find((r) => r.kind === 'output');
        const hostId = ctx.hostId ?? w.id;
        const path = [...ctx.path, wName];
        const entryId = String(next.v++);

        // B's own Workflow nodes first (depth first): their nodes get ids before B's nodes do.
        const inner = await splice(bGraph, { ...ctx, chain: [...ctx.chain, { id: b.id, name: String(b.name) }], path, hostId }, next);

        const map = { [start.id]: entryId };
        const own = inner.nodes.filter((r) => !isExpanded(r.id)).sort((x, y) => Number(x.id) - Number(y.id));
        const copies = [];
        for (const r of own) {
            if (r.id === start.id || r.id === output.id) continue;
            const id = String(next.v++);
            map[r.id] = id;
            copies.push({ id, kind: r.kind, node: { ...r.node, id, data: { ...(r.node.data || {}), host_id: hostId, path,
                workflow_name: String(b.name), prompt_from: entryId } } });
        }
        const exitId = String(next.v++);
        map[output.id] = exitId;
        for (const r of inner.nodes) {
            if (!isExpanded(r.id)) continue;   // already renamed by the inner splice
            // An inner entry or exit has no prompt of its own: it falls back to what this workflow's entry received.
            const data = r.node.data?.prompt_from == null ? { ...r.node.data, prompt_from: entryId } : r.node.data;
            copies.push({ ...r, node: { ...r.node, data } });
        }

        const pass = (id, role, extra) => ({ id, kind: 'passthrough', node: { id, name: 'passthrough', class: 'passthrough',
            data: { type: 'passthrough', role, name: wName, workflow_name: String(b.name), host_id: hostId, path, ...extra },
            inputs: { input_1: { connections: [] } }, outputs: { output_1: { connections: [] } }, pos_x: w.node.pos_x || 0, pos_y: w.node.pos_y || 0 } });
        const entry = pass(entryId, 'entry', { description: String(cfg.description || ''),
            documents: Array.isArray(start.node.data?.documents) ? start.node.data.documents : [] });
        const exit = pass(exitId, 'exit', { entry_id: entryId });

        const bEdges = [...inner.edges].sort((x, y) => Number(x.id) - Number(y.id));
        const edges = bEdges.map((e) => ({ ...e, id: next.v++, from: map[e.from] ?? e.from, to: map[e.to] ?? e.to }));

        const outNodes = [];
        for (const r of g.nodes) {
            if (r.id === w.id) outNodes.push(entry, ...copies, exit);
            else outNodes.push(r);
        }
        const outEdges = g.edges.map((e) => ({ ...e, to: e.to === w.id ? entryId : e.to, from: e.from === w.id ? exitId : e.from }));
        return { nodes: outNodes, edges: [...outEdges, ...edges] };
    }

    /**
     * Expands every Workflow node Start reaches. host = workflow A {id, name, user_id}; load(id) → Promise of B
     * {id, name, user_id, orchestration, nodes} or null. Returns {nodes} (the same object when there is nothing to
     * expand) or {error} with the server's message.
     */
    async function expand(nodes, host, load, { kind = (id, ns) => kindOf(ns[id]) } = {}) {
        const g = rows(nodes, kind);
        if (!reachedWorkflowNodes(g).length) return { nodes };
        try {
            const out = await splice(g, { host, load, chain: [{ id: host.id, name: String(host.name) }], path: [], hostId: null }, { v: ID_BASE });
            return { nodes: fromRows(out) };
        } catch (e) {
            if (e instanceof Refused) return { error: e.message };
            throw e;
        }
    }

    /** GraphWorkflowRunner::failureOf for a node of B. */
    function failureSummary(data, name, output) {
        const first = String(output ?? '').split('\n').map((l) => l.trim()).find(Boolean) || '';
        const line = first.replace(/^Error:\s*/, '');
        const head = `Workflow "${data?.workflow_name}" failed at "${name}"`;
        return line ? `${head}: ${line}` : head;
    }

    const unreachedExit = (bName, lastName) => `Workflow "${bName}" ended at "${lastName}" without reaching its Output`;

    const firstLine = (text) => (String(text ?? '').split('\n').map((l) => l.trim()).find(Boolean) || '').replace(/^Error:\s*/, '');

    /**
     * A server run event as A's canvas shows it (the server's twin of _wfRunPassthrough / _wfHostReport): an event of
     * a node copied from a used workflow (it carries host_id, the Workflow node's database id) becomes events of that
     * Workflow node: its entry starts it, its exit completes it, each other node adds one Activity line, a failure
     * fails it. Nested entries and exits stay inside. Any other event comes back as it is.
     */
    function liveEvents(ev) {
        if (!ev || typeof ev !== 'object' || ev.host_id == null) return [ev];
        const host = { node_id: ev.host_id, drawflow_id: null };
        const path = Array.isArray(ev.path) ? ev.path : [];
        if (ev.node_type === 'passthrough') {
            if (path.length !== 1) return [];
            if (ev.type === 'node_start' && ev.role === 'entry') return [{ type: 'node_start', ...host, input: ev.input }];
            if (ev.type === 'node_complete' && ev.role === 'exit') {
                return [{ type: 'node_complete', ...host, success: ev.success !== false, output: ev.output, agent_name: path[0] }];
            }
            return [];
        }
        const label = [...path, ev.agent_name || `node ${ev.node_id}`].join(' › ');
        if (ev.type === 'node_complete') {
            if (ev.success !== false) return [{ type: 'node_log', ...host, level: 'info', phase: 'done', message: `${label}: done` }];
            const err = firstLine(ev.error ?? ev.output);
            return [{ type: 'node_log', ...host, level: 'error', phase: 'error', message: `${label}: failed: ${err}` },
                { type: 'node_complete', ...host, success: false, error: err }];
        }
        if (ev.type === 'node_log' && ev.message) {
            return [{ type: 'node_log', ...host, level: ev.level || 'info', phase: ev.phase || '', message: `${path.join(' › ')} › ${ev.message}` }];
        }
        return [];
    }

    return { ID_BASE, MAX_DEPTH, isExpanded, kindOf, toNodes, check, warning, expand, failureSummary, unreachedExit, liveEvents };
});
