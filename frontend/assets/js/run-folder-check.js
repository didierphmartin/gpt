/**
 * Does a workflow run need the user's synergyAI folder? Skill scripts run in the browser (Pyodide) and write to
 * outputs/ in that folder, and debug mode keeps every node's output in <root>/.last-run/. Chrome drops the folder's
 * write grant on restart and only a user gesture can restore it, so the editor checks this on Run / Send, while the
 * click still lets Chrome ask (WorkflowEditor._ensureRunFolder). Pure: takes the Drawflow graph as plain data.
 *
 * Code nodes are not counted: they run in their own Pyodide worker, which mounts no folder.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.RunFolderCheck = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    /** The editor's Start rule (WorkflowEditor._wfNodeKind). */
    function isStart(n) {
        const d = (n && n.data) || {};
        const t = d.type || d.node_type || (n && n.name) || '';
        return t === 'start' || String((n && n.class) || '').includes('start-node');
    }

    function downstream(n) {
        const outs = (n && n.outputs) || {};
        const out = [];
        for (const k in outs) for (const c of (outs[k].connections || [])) out.push(String(c.node));
        return out;
    }

    /** A skill on the node: an entry of `skills` (numbered or checked), or the old single `bound_skill`. */
    function hasSkill(data) {
        const d = data || {};
        const named = (s) => !!(s && typeof s.dir_name === 'string' && s.dir_name);
        if (Array.isArray(d.skills)) return d.skills.some(named);
        return named(d.bound_skill);
    }

    /** The ids Start reaches (the run's workflow; an unconnected node never runs). */
    function reachedIds(nodes) {
        const reached = new Set();
        const walk = Object.keys(nodes).filter((id) => isStart(nodes[id]));
        while (walk.length) {
            const id = String(walk.pop());
            if (reached.has(id) || !nodes[id]) continue;
            reached.add(id);
            walk.push(...downstream(nodes[id]));
        }
        return reached;
    }

    /**
     * nodes: Drawflow's Home.data. debugMode: the workflow keeps its outputs in the folder. wholeGraph: count every
     * node, not only what Start reaches (a swarm hands the turn to any agent).
     */
    function needsFolder(nodes, { debugMode = false, wholeGraph = false } = {}) {
        if (debugMode) return true;
        const all = nodes || {};
        const ids = wholeGraph ? Object.keys(all) : [...reachedIds(all)];
        return ids.some((id) => hasSkill(all[id] && all[id].data));
    }

    return { needsFolder, hasSkill, reachedIds };
});
