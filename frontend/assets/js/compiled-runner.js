/**
 * window.CompiledRunner: a workflow's compiled package under synergyAI/python/scripts/<root>/.
 * Where it lives, whether it is still the workflow's current code, and how to run it through the
 * local runner. Shared by the workflow editor and compiled skills.
 */
(function () {
    'use strict';

    const FRAMEWORKS = ['langgraph', 'adk', 'maf', 'nooa'];

    // Docs, not code: they differ with the MCP server settings, not with the program.
    const DOC_FILES = new Set(['README.md', 'ARCHITECTURE.md']);

    // The local runner, which starts a package's run server.
    const BASE = 'http://127.0.0.1:8765';

    const packageDir = (root) => `python/scripts/${root}`;

    /**
     * The package folder name; `framework` 'langgraph' is named after the codegen mode, the others after the framework.
     * LangGraph's name is LangGraphGenerator::safeVar's: every run of non-[A-Za-z0-9] becomes one '_', the ends are
     * trimmed of '_', lowercased; nothing left means `workflow_<workflowId>`.
     */
    function rootName(workflowName, mode, framework, swarm = false, workflowId = null) {
        if (framework !== 'langgraph') {
            const safe = (workflowName || 'workflow').replace(/[^a-z0-9_]+/gi, '_').toLowerCase();
            return mode === 'a2a' ? `${safe}_${framework}_a2a` : `${safe}_${framework}`;
        }
        const safe = String(workflowName || '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toLowerCase()
            || `workflow_${workflowId}`;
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

    /**
     * `text` with each node id (a whole number: no digit on either side, so node_1710_poet counts) replaced by
     * N<its index in `nodeIds`). Saving a workflow re-inserts its nodes under new ids; the code is the same.
     */
    function unnumbered(text, nodeIds) {
        const ids = [...new Set(nodeIds.map(String).filter(Boolean))];
        if (!ids.length) return text;
        const index = new Map(nodeIds.map((id, i) => [String(id), i]).reverse());
        const escaped = ids.sort((a, b) => b.length - a.length).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        return text.replace(new RegExp(`(?<![0-9])(?:${escaped.join('|')})(?![0-9])`, 'g'), (id) => `N${index.get(id)}`);
    }

    /**
     * SHA-256 hex of a generated package's `files`: the same value means compiling again would give the same code.
     * `nodeIds` (the workflow's node ids, graph order) are normalised, so a save that only renumbers nodes is no change.
     */
    async function fingerprint(files, nodeIds = []) {
        const ids = Array.from(nodeIds || [], String);
        const list = files
            .filter((f) => !DOC_FILES.has(f.path.split('/').pop()))
            .map((f) => ({ code: unnumbered(undated(f.code), ids), path: unnumbered(f.path, ids) }))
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

    /** GET `url` from the backend with the user's token; its `data`, or the server's refusal thrown. */
    async function backendData(url) {
        const resp = await fetch(url, {
            headers: { 'Authorization': `Bearer ${localStorage.getItem('token')}` },
        });
        const text = await resp.text();
        let body = null;
        try { body = JSON.parse(text); } catch (_) { /* not JSON: the body is the message */ }
        if (!resp.ok || body?.success === false) throw new Error(body?.error || text || `HTTP ${resp.status}`);
        return body?.data;
    }

    /** The workflow's node ids as strings, in graph order (what fingerprint normalises). */
    async function nodeIds(workflowId) {
        const data = await backendData(`${window.apiUrl('').replace(/\/+$/, '')}/workflows/${workflowId}`);
        return (data?.graph?.nodes || []).map((n) => String(n.id));
    }

    /** The fingerprint of what compiling the workflow would give now. Throws the server's refusal. */
    async function currentVersion(workflowId, framework, mode) {
        const [data, ids] = await Promise.all([
            backendData(generateUrl(window.apiUrl(''), workflowId, framework, mode)),
            nodeIds(workflowId),
        ]);
        if (!Array.isArray(data?.files)) throw new Error('Unexpected manifest response');
        return fingerprint(data.files, ids);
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

    /** Whether the local runner answers. */
    async function health() {
        if (window.APP_CONFIG?.GPT_EDITION === 'guest') return false;   // the guest edition has no local runner
        try {
            return (await fetch(`${BASE}/health`)).ok;
        } catch (_) { return false; }
    }

    /** What a refused request says: the server's `error`, else its text. */
    async function failureText(resp) {
        const text = await resp.text();
        try {
            const e = JSON.parse(text)?.error;
            if (typeof e === 'string' && e) return e;
        } catch (_) { /* not JSON: the body is the text */ }
        return text || `HTTP ${resp.status}`;
    }

    /** `cd` into the synergyAI folder, then start the runner. */
    async function runnerStartCmd() {
        const name = (await window.localFs.getRootHandle?.())?.name || 'synergyAI';
        const sh = window.localFs.runnerShell;
        return sh.then(sh.cd(name), sh.python('main.py'));
    }

    /** Ask the local runner to start (or reuse) the package's run server. Returns its url. */
    async function start(root) {
        const resp = await fetch(`${BASE}/api/workflow-server/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ folder: root }),
        });
        if (resp.status === 404) {
            // The route exists in the runner's source but not in the process
            // answering right now: it was started before the runner was updated
            // and uvicorn does not reload. Say so — a bare "Not Found" here sends
            // people looking for a bug in the workflow instead of restarting.
            throw new Error('the local runner is running an older version (no workflow-server route). '
                + `Restart it — stop the running runner, then: ${await runnerStartCmd()}`);
        }
        if (!resp.ok) throw new Error(await failureText(resp));
        return (await resp.json()).url;
    }

    /**
     * Check that the run server at `url` is this workflow's compile and speaks run/1.
     * Returns {base, version}.
     */
    async function verify(url, workflowId) {
        if (!workflowId) {
            throw new Error(window.i18n?.t('workflow.output.saveFirst') || 'Save the workflow first.');
        }
        const base = url.endsWith('/') ? url : url + '/';
        // A stale process squatting on the port answers 200 too — check identity
        // before trusting it, or we run yesterday's graph against today's canvas.
        const cardResp = await fetch(`${base}.well-known/workflow.json`);
        if (!cardResp.ok) throw new Error(`${base} did not serve its identity`);
        const card = await cardResp.json();
        if (String(card.workflow_id) !== String(workflowId)) {
            throw new Error(`${base} is serving workflow ${card.workflow_id}, not ${workflowId} — stop that process`);
        }
        if (card.protocol !== 'run/1') {
            throw new Error(`${base} speaks protocol ${card.protocol}, this editor speaks run/1`);
        }
        return { base: base.replace(/\/$/, ''), version: card.version };
    }

    /**
     * One run on a run server: POST /runs, then its events until a terminal frame. Sets
     * target.runId, gives every plain message to `onEvent` and resolves with the `done` frame.
     * `onStarted(runId)` is called once the run is accepted, `onStream(es)` with its EventSource.
     */
    async function run(target, prompt, {
        session = null, onEvent = null, onStarted = null, onStream = null, EventSourceImpl = window.EventSource,
    } = {}) {
        const started = await fetch(`${target.base}/runs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(session != null ? { prompt, session } : { prompt }),
        });
        if (!started.ok) throw new Error((await started.text()) || `HTTP ${started.status}`);
        const { run_id: runId } = await started.json();
        target.runId = runId;
        onStarted?.(runId);

        let es;
        try {
            return await new Promise((resolve, reject) => {
                const eventsUrl = `${target.base}/runs/${runId}/events`;
                // EventSource retries a dropped connection silently and forever,
                // so a run server that CRASHED looks exactly like a slow one: no
                // terminal frame ever arrives and this promise never settles.
                // Count reconnects that deliver nothing and give up after a few.
                let deadRetries = 0;
                es = new EventSourceImpl(eventsUrl);
                onStream?.(es);
                es.addEventListener('done', (m) => {
                    try { resolve(JSON.parse(m.data)); } catch (e) { reject(e); }
                });
                es.addEventListener('error', (m) => {
                    // A transport error has no data; a protocol error does.
                    if (!m.data) {
                        // EventSource reconnects on its own — but only a
                        // reconnect that then delivers a frame proves the
                        // server is still there. Three in a row with nothing
                        // in between means it is gone.
                        if (++deadRetries >= 3) {
                            reject(new Error(
                                `lost the run server at ${eventsUrl} (${deadRetries} failed reconnects, no events) — `
                                + 'it probably crashed; check the workflow server log'));
                        }
                        return;
                    }
                    try {
                        const ev = JSON.parse(m.data);
                        reject(new Error(ev.error || 'run failed'));
                    } catch (e) { reject(e); }
                });
                es.onmessage = (m) => {
                    deadRetries = 0;   // a frame arrived: the connection is alive
                    let ev;
                    try { ev = JSON.parse(m.data); } catch (_) { return; /* keep streaming */ }
                    // A failing handler (sync or async) must not kill the stream.
                    new Promise((done) => done(onEvent?.(ev)))
                        .catch((err) => console.error('run event handling failed', err));
                };
            });
        } finally {
            es?.close();
        }
    }

    window.CompiledRunner = {
        FRAMEWORKS, rootName, codegenMode, fingerprint, generateUrl, nodeIds, currentVersion, readVersion, hasPackage, status,
        base: BASE, health, failureText, runnerStartCmd, start, verify, run,
    };
})();
