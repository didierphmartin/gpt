/**
 * window.CompiledRunner: a workflow's compiled package under synergyAI/python/scripts/<root>/.
 * Where it lives, and whether it is still the workflow's current code. Shared by the workflow
 * editor and compiled skills.
 */
(function () {
    'use strict';

    const FRAMEWORKS = ['langgraph', 'adk', 'maf', 'nooa'];

    // Layout and bookkeeping: changing them does not change the compiled program.
    const IGNORED_KEYS = new Set(['position', 'pos_x', 'pos_y', 'created_at', 'updated_at']);

    const packageDir = (root) => `python/scripts/${root}`;

    /** The package folder name; `framework` 'langgraph' is named after the codegen mode, the others after the framework. */
    function rootName(workflowName, mode, framework, swarm = false) {
        const safe = (workflowName || 'workflow').replace(/[^a-z0-9_]+/gi, '_').toLowerCase();
        if (framework !== 'langgraph') return mode === 'a2a' ? `${safe}_${framework}_a2a` : `${safe}_${framework}`;
        return swarm ? `${safe}_${mode}_swarm` : `${safe}_${mode}`;
    }

    /** The layout remembered for a workflow in this browser; only a stored A2A choice is not 'modular'. */
    function codegenMode(workflowId) {
        try {
            const raw = localStorage.getItem(`wf:${workflowId}:codegen`);
            const o = raw ? JSON.parse(raw) : {};
            if (['single', 'modular', 'a2a'].includes(o.mode)) return o.mode === 'a2a' ? 'a2a' : 'modular';
            return o.a2a ? 'a2a' : 'modular';
        } catch (_) { return 'modular'; }
    }

    function canonical(value) {
        if (Array.isArray(value)) return value.map(canonical);
        if (!value || typeof value !== 'object') return value;
        return Object.fromEntries(Object.keys(value).sort()
            .filter((k) => !IGNORED_KEYS.has(k))
            .map((k) => [k, canonical(value[k])]));
    }

    /** SHA-256 hex of a workflow as GET /workflows/{id} serves it (its `data`). */
    async function fingerprint(workflowData) {
        const bytes = new TextEncoder().encode(JSON.stringify(canonical(workflowData)));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    function fileHandle(path) {
        return window.localFs.resolvePath(path, { kind: 'file' });
    }

    /** The package's compiled_version.json, or null when it is missing or unparsable. */
    async function readVersion(root) {
        const handle = await fileHandle(`${packageDir(root)}/compiled_version.json`);
        if (!handle) return null;
        try {
            return JSON.parse(await (await handle.getFile()).text());
        } catch (_) { return null; }
    }

    async function hasPackage(root) {
        return !!(await fileHandle(`${packageDir(root)}/api.py`));
    }

    async function status(workflowId, framework, workflowData) {
        const root = rootName(workflowData.name, codegenMode(workflowId), framework, workflowData.orchestration === 'swarm');
        if (!(await hasPackage(root))) return { root, state: 'missing' };
        const v = await readVersion(root);
        const current = !!v
            && v.workflow_id === Number(workflowId)
            && v.framework === framework
            && v.version === await fingerprint(workflowData);
        return { root, state: current ? 'up_to_date' : 'out_of_date' };
    }

    window.CompiledRunner = { FRAMEWORKS, rootName, codegenMode, fingerprint, readVersion, hasPackage, status };
})();
