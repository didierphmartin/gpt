/**
 * window.CompiledRunner: a workflow's compiled package under synergyAI/python/scripts/<root>/.
 * Where it lives, and whether it is still the workflow's current code. Shared by the workflow
 * editor and compiled skills.
 */
(function () {
    'use strict';

    const FRAMEWORKS = ['langgraph', 'adk', 'maf', 'nooa'];

    // Docs, not code: they differ with the MCP server settings, not with the program.
    const DOC_FILES = new Set(['README.md', 'ARCHITECTURE.md']);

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

    /** A file's code without the compile date it carries: the "Generated:" header and WORKFLOW_VERSION's value. */
    function undated(code) {
        return code.split('\n').filter((line) => !/^\s*Generated:\s/.test(line)).join('\n')
            .replace(/WORKFLOW_VERSION = .*/g, 'WORKFLOW_VERSION = ""');
    }

    /** SHA-256 hex of a generated package's `files`: the same value means compiling again would give the same code. */
    async function fingerprint(files) {
        const list = files
            .filter((f) => !DOC_FILES.has(f.path.split('/').pop()))
            .map((f) => ({ code: undated(f.code), path: f.path }))
            .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(list)));
        return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    /** The compile endpoint of a workflow, as the editor's _fetchManifest builds it. */
    function generateUrl(apiBase, workflowId, framework, mode) {
        const target = framework === 'langgraph' ? 'python' : framework;
        const flag = mode === 'a2a' ? 'a2a=1' : 'modular=1';
        return `${apiBase.replace(/\/+$/, '')}/workflows/${workflowId}/generate-${target}?${flag}`;
    }

    /** The fingerprint of what compiling the workflow would give now. Throws the server's refusal. */
    async function currentVersion(workflowId, framework, mode) {
        const resp = await fetch(generateUrl(window.apiUrl(''), workflowId, framework, mode), {
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
        });
        const text = await resp.text();
        let body = null;
        try { body = JSON.parse(text); } catch (_) { /* not JSON: the body is the message */ }
        if (!resp.ok || body?.success === false) throw new Error(body?.error || text || `HTTP ${resp.status}`);
        if (!Array.isArray(body?.data?.files)) throw new Error('Unexpected manifest response');
        return fingerprint(body.data.files);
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

    /** Whether the package in `root` is there and holds `version` (the current fingerprint) of the workflow. */
    async function status({ workflowId, framework, root, version }) {
        if (!(await hasPackage(root))) return 'missing';
        const v = await readVersion(root);
        const current = !!v && v.workflow_id === Number(workflowId) && v.framework === framework && v.version === version;
        return current ? 'up_to_date' : 'out_of_date';
    }

    window.CompiledRunner = {
        FRAMEWORKS, rootName, codegenMode, fingerprint, generateUrl, currentVersion, readVersion, hasPackage, status,
    };
})();
