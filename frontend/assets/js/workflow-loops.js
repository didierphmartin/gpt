/**
 * Workflow loops: which links close a loop, whether the loop can run, and the U drawn for its closing link.
 * Pure; shared by the canvas (workflow-editor.js) and, later, the runner, so the two never disagree.
 * docs/superpowers/specs/2026-12-04-workflow-loops-design.md
 *
 * `nodes` is Drawflow's module data: {id: {data: {type}, outputs: {output_k: {connections: [{node, output}]}}}}.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.WorkflowLoops = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    const LOOP_NEEDS = 'a loop needs a code node with an exit out of it';
    const DEFAULT_MAX_RUNS = 200;               // a loop head's Max loop runs when its form leaves it empty
    const kind = (n) => String(n?.data?.type || n?.data?.node_type || n?.name || '');

    /** [{to, output, input}] for every link leaving `id`. */
    function linksFrom(nodes, id) {
        const out = [];
        for (const [port, o] of Object.entries(nodes[id]?.outputs || {})) {
            for (const c of o.connections || []) out.push({ to: String(c.node), output: port, input: c.output || 'input_1' });
        }
        return out;
    }

    /** Ids reachable from `from` following links (`from` included). */
    function reach(nodes, from) {
        const seen = new Set([String(from)]);
        const todo = [String(from)];
        while (todo.length) for (const l of linksFrom(nodes, todo.pop())) if (!seen.has(l.to)) { seen.add(l.to); todo.push(l.to); }
        return seen;
    }

    /**
     * The loops of the graph, walking from every Start: [{from, to, output, input, members, error}]. The link
     * from -> to closes the loop (a depth-first walk meets `to` still open); members are the nodes on the loop;
     * error is null when one of them is a code node with an exit leading out of the loop.
     */
    function loops(nodes) {
        const state = {};                       // id -> 'open' | 'done'
        const closing = [];
        const visit = (id) => {
            state[id] = 'open';
            for (const l of linksFrom(nodes, id)) {
                if (state[l.to] === 'open') closing.push({ from: id, ...l });
                else if (!state[l.to]) visit(l.to);
            }
            state[id] = 'done';
        };
        for (const id of Object.keys(nodes)) if (kind(nodes[id]) === 'start' && !state[id]) visit(id);
        return closing.map((c) => {
            const fromHead = reach(nodes, c.to);
            const members = [...fromHead].filter((id) => reach(nodes, id).has(c.from));
            const inLoop = new Set(members);
            const gate = members.find((id) => kind(nodes[id]) === 'code'
                && linksFrom(nodes, id).some((l) => !inLoop.has(l.to)));
            if (!gate) return { from: c.from, to: c.to, output: c.output, input: c.input, members, error: LOOP_NEEDS };
            // The loop closes where it comes back into its code node, whatever the walk met first.
            for (const m of members) {
                const back = linksFrom(nodes, m).find((l) => l.to === gate);
                if (back) return { from: m, to: gate, output: back.output, input: back.input, members, error: null };
            }
            return { from: c.from, to: c.to, output: c.output, input: c.input, members, error: null };
        });
    }

    /** {sx, sy, ex, ey}: where a Drawflow path starts and ends (its first and last coordinate pairs), or null. */
    function pathEnds(d) {
        const n = String(d || '').match(/-?\d+(?:\.\d+)?/g);
        if (!n || n.length < 4) return null;
        const v = n.map(Number);
        return { sx: v[0], sy: v[1], ex: v[v.length - 2], ey: v[v.length - 1] };
    }

    /**
     * The U from an output (sx, sy) back to an input (ex, ey): right out of the output, down to `bottom`, left
     * under both nodes, up, and into the input from the left; rounded corners of radius r.
     */
    function uPath(sx, sy, ex, ey, bottom, r = 10, gap = 24) {
        const right = sx + gap, left = ex - gap;
        const k = (x, y) => `${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`;
        return [`M ${k(sx, sy)}`, `L ${k(right - r, sy)}`, `Q ${k(right, sy)} ${k(right, sy + r)}`,
            `L ${k(right, bottom - r)}`, `Q ${k(right, bottom)} ${k(right - r, bottom)}`,
            `L ${k(left + r, bottom)}`, `Q ${k(left, bottom)} ${k(left, bottom - r)}`,
            `L ${k(left, ey + r)}`, `Q ${k(left, ey)} ${k(left + r, ey)}`, `L ${k(ex, ey)}`].join(' ');
    }

    const nameOf = (nodes, id) => nodes[id]?.data?.agent_name || nodes[id]?.data?.name || `node ${id}`;

    /** The loops of the graph as the runner needs them; error is for the first loop that cannot run. */
    function plan(nodes) {
        const all = loops(nodes);
        const closing = new Set(), inLoop = new Set(), heads = new Map();
        let error = null;
        for (const l of all) {
            closing.add(`${l.from}>${l.to}`);
            if (l.error) { error = error || `${LOOP_NEEDS}: ${l.members.map((m) => nameOf(nodes, m)).join(', ')}`; continue; }
            l.members.forEach((m) => inLoop.add(m));
            heads.set(l.to, l);
        }
        return { loops: all, closing, inLoop, heads, error };
    }

    const isLoopLink = (p, from, to) => p.closing.has(`${from}>${to}`);

    /** The members of the loop whose closing link leaves `finishedId`; [] when it closes none. */
    function rearm(p, finishedId) {
        const l = p.loops.find((x) => !x.error && String(x.from) === String(finishedId));
        return l ? l.members.slice() : [];
    }

    /** True when `nodeId` heads a loop and every chosen id is one of its members (nothing is skipped). */
    function skipsNothing(p, nodeId, chosenIds) {
        const l = p.heads.get(String(nodeId));
        return !!l && chosenIds.every((c) => l.members.includes(String(c)));
    }

    /** The head's exit name whose link leaves the loop; port output_k is data.exits[k-1] (as CodeNode.exitForPort). */
    function exitOut(nodes, p, head) {
        const l = p.heads.get(String(head));
        if (!l) return '';
        const out = linksFrom(nodes, String(head)).find((x) => !l.members.includes(x.to));
        const k = out ? Number(String(out.output).replace('output_', '')) : 0;
        return (k && nodes[head]?.data?.exits?.[k - 1]) || '';
    }

    const limitError = (headName, n, exit) => `Loop stopped: "${headName}" ran ${n} times, its Max loop runs. `
        + `A loop ends when its code node takes the exit out of it (here ${exit}), or, for a node that loops on itself, `
        + `on the first pass with no output. Check why it did not end (the last pass's input and output are in the node's window), `
        + `or raise Max loop runs in the node's Settings if the work really needs more passes.`;

    /**
     * What the UI shows for a pass that goes into the loop: {pass, position, count, label}. The code node may put in
     * its `data`: position (from 0) and count, whole numbers, and label, the item's name. Without a valid pair,
     * position and count are null and the pass number is shown.
     */
    function progress(data, pass) {
        const d = data && typeof data === 'object' ? data : {};
        const known = Number.isInteger(d.position) && Number.isInteger(d.count) && d.position >= 0 && d.position < d.count;
        return { pass, position: known ? d.position + 1 : null, count: known ? d.count : null,
            label: typeof d.label === 'string' ? d.label.replace(/\s+/g, ' ').trim().slice(0, 80) : '' };
    }

    /** Safety cap on node runs in a graph with loops: 100 + each head's Max loop runs x its loop's size. */
    function guardLimit(p, maxOf) {
        let total = 100;
        for (const [head, l] of p.heads) total += maxOf(head) * l.members.length;
        return total;
    }

    return { loops, plan, isLoopLink, rearm, skipsNothing, exitOut, limitError, progress, guardLimit, pathEnds, uPath, LOOP_NEEDS, DEFAULT_MAX_RUNS };
});
