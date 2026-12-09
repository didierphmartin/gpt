/**
 * Skill result as node output (docs/superpowers/specs/2026-11-18-skill-result-as-node-output-design.md).
 *
 * A tool (backend `node_output`) or a skill script (files under /node-output/) may declare its result as the
 * workflow node's output. Then that result — files, never written or read by an LLM — is what the node passes
 * on; the next node's input text is a short manifest and its scripts read the files at
 * /scratch/input/<sender>/. Pure functions: no DOM, no fetch.
 */
(function (root) {
    const INPUT_ROOT = '/scratch/input';
    const PLAIN_AGENT_LIMIT = 50000;

    function safeName(name) {
        return String(name || 'node').replace(/[^A-Za-z0-9._-]/g, '_');
    }

    function b64ToBytes(b64) {
        const bin = (typeof atob === 'function') ? atob(b64) : Buffer.from(b64, 'base64').toString('binary');
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    /** The backend's node_output → {summary, view, files: {path: string|Uint8Array}, refs: {path: ref}} | {error} | null. */
    function fromBackend(no) {
        if (!no || typeof no !== 'object') return null;
        if (no.error) return { error: String(no.error) };
        const files = {};
        const refs = {};   // path -> mcp-resource://<server>/<uri>: how the next node names the file (NodeEnvelope)
        for (const f of no.files || []) {
            if (!f || !f.path) continue;
            files[f.path] = (typeof f.text === 'string') ? f.text : b64ToBytes(String(f.bytes_base64 || ''));
            if (no.server && f.uri) refs[f.path] = 'mcp-resource://' + encodeURIComponent(String(no.server)) + '/' + f.uri;
        }
        // The view is shown with the node but not passed on: keep it apart from the files.
        const v = (no.view && typeof no.view === 'object') ? no.view : null;
        return { summary: String(no.summary || ''), view: v ? v.path : null,
                 viewText: v && typeof v.text === 'string' ? v.text : null, files, refs };
    }

    /** What a script wrote under /node-output/ → the same shape, or null when it wrote nothing. */
    function fromScript(written) {
        const entries = Object.entries(written || {});
        if (!entries.length) return null;
        const files = {};
        let summary = '';
        for (const [p, v] of entries) {
            if (p === '_summary.txt') { summary = (typeof v === 'string' ? v : new TextDecoder().decode(v)).trim(); continue; }
            files[p] = v;
        }
        if (!Object.keys(files).length) return null;
        const view = ('index.html' in files) ? 'index.html' : (('index.md' in files) ? 'index.md' : null);
        return { summary, view, files };
    }

    function sizeOf(v) {
        return typeof v === 'string' ? v.length : (v && v.byteLength) || 0;
    }

    function kb(n) {
        return n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`;
    }

    /** The next node's input text: who sent what, where its scripts find it. */
    function manifest(nodeName, declared, { forPlainAgent = false, limit = PLAIN_AGENT_LIMIT } = {}) {
        const files = declared.files || {};
        const top = [];
        const dirs = {};
        for (const p of Object.keys(files).sort()) {
            const i = p.indexOf('/');
            if (i < 0) top.push(`${p} (${kb(sizeOf(files[p]))})`);
            else dirs[p.slice(0, i)] = (dirs[p.slice(0, i)] || 0) + 1;
        }
        const listed = top.concat(Object.keys(dirs).sort().map((d) => `${d}/… (${dirs[d]} file${dirs[d] === 1 ? '' : 's'})`));
        const lines = [
            `Output of node "${nodeName}" (files, not shown to you; your skill's scripts read them):`,
            ...(declared.summary ? [`  summary: ${declared.summary}`] : []),
            `  folder: ${INPUT_ROOT}/${safeName(nodeName)}/`,
            `  files: ${listed.join(', ')}`,
        ];
        const view = viewFor(declared, limit);
        if (forPlainAgent && view != null) lines.push('', `${declared.view}:`, view);
        return lines.join('\n');
    }

    /** The declared view as text a plain agent may read inline, or null (none, binary, or larger than limit). */
    function viewFor(declared, limit = PLAIN_AGENT_LIMIT) {
        const d = declared || {};
        const view = d.viewText ?? (d.view ? (d.files || {})[d.view] : null);
        return (typeof view === 'string' && view.length <= limit) ? view : null;
    }

    /** Files of one sender, keyed where the next node's scripts read them. */
    function stage(nodeName, files) {
        const out = {};
        for (const [p, v] of Object.entries(files || {})) out[`${INPUT_ROOT}/${safeName(nodeName)}/${p}`] = v;
        return out;
    }

    /**
     * The node's output: the error when the node failed (even after a declaration), the declared error, the
     * declared result (manifest + files), else the LLM text.
     */
    function decide({ declared, failed, stepFailedAfter = false, errorText, llmText, nodeName = 'node', forPlainAgent = false }) {
        // A step (script or tool) that failed after the declaration: the result is partial, the failure wins.
        if (failed || (declared && stepFailedAfter)) return { output: String(errorText || 'Error'), files: null };
        if (declared && declared.error) return { output: declared.error, files: null };
        if (declared && declared.files) {
            return { output: manifest(nodeName, declared, { forPlainAgent }), files: declared.files };
        }
        return { output: String(llmText ?? ''), files: null };
    }

    /**
     * The error shown when a node's model ends with neither text nor a tool call: what stopped it, so the run never
     * reports a bare "Error". stopReason is the provider's (max_tokens / length = the output limit).
     */
    function emptyReply({ nodeName = 'node', stopReason = null, outTokens = 0, maxTokens = null } = {}) {
        if (stopReason && /max_tokens|length/i.test(stopReason)) {
            const limit = maxTokens ? `${outTokens} tokens, Max Tokens ${maxTokens}` : `${outTokens} tokens`;
            return `Error: ${nodeName}: the reply reached the output limit (${limit}) before any text or tool call. `
                + 'Raise the node\'s Max Tokens or give it a smaller task.';
        }
        return `Error: ${nodeName}: the model returned no text and no tool call (stop reason ${stopReason || 'not given'}, `
            + `${outTokens} output tokens).`;
    }

    const api = { fromBackend, fromScript, decide, emptyReply, safeName, manifest, viewFor, stage, INPUT_ROOT };
    root.NodeOutput = api;
    root.__NODE_OUTPUT_TEST__ = api;
})(typeof window !== 'undefined' && window ? window : globalThis);
