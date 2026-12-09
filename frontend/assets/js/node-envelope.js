/**
 * The typed contract between workflow nodes (docs/superpowers/specs/2026-11-27-workflow-explicit-handoff-design.md).
 *
 * A node passes on up to three parts: `text` (Markdown), `data` (JSON object, <= 256 KB) and `files`
 * ([{name, ref, type}], by reference: `mcp-resource://<server>/<uri>` or `node-output:/<path>`).
 * Pure functions: no DOM, no fetch. Depends on NodeOutput (node-output.js, loaded first) for safeName and
 * INPUT_ROOT; falls back to identical local copies when it is absent.
 */
(function (root) {
    const PROTOCOLS = ['mcp-resource', 'node-output'];
    const DATA_LIMIT = 262144;
    const NO = root.NodeOutput || {};
    const INPUT_ROOT = NO.INPUT_ROOT || '/scratch/input';
    const safeName = NO.safeName || ((n) => String(n || 'node').replace(/[^A-Za-z0-9._-]/g, '_'));

    // Sent once to a node whose instructions say to call pass_on and whose reply ended without it.
    const PASS_ON_REMINDER = 'You ended your turn without calling pass_on, so nothing reaches the next node. If your task '
        + 'succeeded, call pass_on now with the text and data your instructions ask for, then reply with the same lines. '
        + 'If it failed, reply with your STOP line instead.';
    const INSTRUCTION_LINE = 'Only what you pass with pass_on(text, data, files) reaches the next node; your reply alone is passed as text. pass_on(forward: true) passes on everything this node received (text, data, files) unchanged.';

    /** What a script said comes next: a JSON result's `then` replaces it, a JSON result with a status and no `then`
     *  ends it (null), any other output (a plain status line) leaves it as it was. */
    function pendingThen(prev, stdout) {
        let j = null;
        try { j = JSON.parse(String(stdout || '').trim()); } catch { return prev || null; }
        if (!j || typeof j !== 'object') return prev || null;
        if (typeof j.then === 'string' && j.then.trim()) return j.then.trim();
        return j.status ? null : (prev || null);
    }

    /** The message that sends a model back to work its scripts say is not done. */
    function continueMessage(then) {
        return `The work is not done, so do not stop or reply yet: ${then}`;
    }

    function passOnTool() {
        return {
            name: 'pass_on',
            description: 'Pass this node\'s result to the next node. Three optional parts: text (Markdown string), '
                + 'data (JSON object, at most 256 KB), files (array of {name, ref, type}: name is a relative path, '
                + 'ref points to the content, type is the media type). A ref uses one of two protocols: '
                + '"mcp-resource://<server name, URI-encoded>/<resource uri>" or "node-output:/<path>" (a file this node declared).',
            input_schema: {
                type: 'object',
                properties: {
                    forward: { type: 'boolean', description: 'true: pass on everything this node received (text, data and files) unchanged, as a passthrough; text or data given with it replace the received ones.' },
                    text: { type: 'string', description: 'Markdown text for the next node.' },
                    data: { type: 'object', description: 'JSON object (at most 256 KB serialized).' },
                    files: {
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                name: { type: 'string', description: 'Relative file name, e.g. "model.json".' },
                                ref: { type: 'string', description: 'mcp-resource://<server>/<uri> or node-output:/<path>' },
                                type: { type: 'string', description: 'Media type, e.g. application/json.' },
                            },
                            required: ['name', 'ref', 'type'],
                        },
                    },
                },
            },
        };
    }

    function parseRef(ref) {
        const s = String(ref == null ? '' : ref);
        const m = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(s);
        const proto = m ? m[1] : '';
        if (!PROTOCOLS.includes(proto)) {
            return { error: `unsupported protocol "${proto}" (allowed: ${PROTOCOLS.join(', ')})` };
        }
        if (proto === 'node-output') {
            if (!s.startsWith('node-output:/') || s.length <= 'node-output:/'.length) return { error: `invalid node-output ref "${s}"` };
            return { protocol: 'node-output', path: s.slice('node-output:/'.length) };
        }
        const rest = s.slice('mcp-resource://'.length);
        const i = rest.indexOf('/');
        if (!s.startsWith('mcp-resource://') || i <= 0 || i === rest.length - 1) return { error: `invalid mcp-resource ref "${s}"` };
        let server;
        try { server = decodeURIComponent(rest.slice(0, i)); } catch (e) { return { error: `invalid mcp-resource ref "${s}"` }; }
        return { protocol: 'mcp-resource', server, uri: rest.slice(i + 1) };
    }

    function validName(n) {
        if (typeof n !== 'string' || !n || n.startsWith('/') || n.includes('\\')) return false;
        return n.split('/').every((seg) => seg !== '' && seg !== '..');
    }

    /** pass_on arguments → {ok:true, envelope} | {ok:false, error}. */
    function validate(args) {
        const a = (args && typeof args === 'object') ? args : {};
        const env = {};
        if (a.forward !== undefined) {
            if (typeof a.forward !== 'boolean') return { ok: false, error: 'forward must be true or false' };
            if (a.forward) env.forward = true;
        }
        if (a.text !== undefined) {
            if (typeof a.text !== 'string') return { ok: false, error: 'text must be a string' };
            env.text = a.text;
        }
        if (a.data !== undefined) {
            if (!a.data || typeof a.data !== 'object' || Array.isArray(a.data)) return { ok: false, error: 'data must be a JSON object' };
            if (JSON.stringify(a.data).length > DATA_LIMIT) return { ok: false, error: 'data is larger than 256 KB' };
            env.data = a.data;
        }
        if (a.files !== undefined) {
            if (!Array.isArray(a.files)) return { ok: false, error: 'files must be an array of {name, ref, type}' };
            env.files = [];
            for (const f of a.files) {
                if (!f || typeof f !== 'object') return { ok: false, error: 'each file must be {name, ref, type}' };
                if (!validName(f.name)) return { ok: false, error: `invalid name "${f.name}" (relative path, no "..", no empty segment, no leading "/", no "\\")` };
                // stage() writes `data` to <sender>/data.json: a file of that name would overwrite it or be overwritten.
                if (f.name === 'data.json') return { ok: false, error: 'the file name "data.json" is reserved for data (pass it as data, or rename the file)' };
                const r = parseRef(f.ref);
                if (r.error) return { ok: false, error: r.error };
                env.files.push({ name: f.name, ref: String(f.ref), type: String(f.type || '') });
            }
        }
        return { ok: true, envelope: env };
    }

    /**
     * A declared result (NodeOutput.fromBackend/fromScript) → envelope parts. Files keep their content. `ref` is
     * `node-output:/<path>`, unless `declared.refs[path]` (an optional map, e.g. the backend's uris) gives a ref.
     */
    function fromDeclared(declared) {
        const d = declared || {};
        const refs = d.refs || {};
        const files = Object.entries(d.files || {}).map(([path, content]) => ({
            name: path, ref: refs[path] || `node-output:/${path}`, type: /\.json$/i.test(path) ? 'application/json' : (/\.(md|txt)$/i.test(path) ? 'text/plain' : 'application/octet-stream'), content,
        }));
        return { text: d.summary || '', files };
    }

    /** Declared result + validated pass_on (its files already carry `content`). */
    function merge(declared, passOn) {
        const d = fromDeclared(declared);
        const p = passOn || {};
        const out = { text: (p.text !== undefined && p.text !== '') ? p.text : d.text };
        out.files = (p.files && p.files.length) ? p.files : d.files;
        if (p.data !== undefined) out.data = p.data;
        return out;
    }

    /** The reply's last non-empty line when it starts with `STOP:`, else null. */
    function isStop(text) {
        const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
        const last = lines[lines.length - 1];
        return last && last.startsWith('STOP:') ? last : null;
    }

    /** The pass_on tool result's `passed`: which parts went on (text flag, data keys, file names). */
    function passedSummary(env) {
        const e = env || {};
        const out = {};
        if (e.text !== undefined) out.text = true;
        if (e.data !== undefined) out.data = Object.keys(e.data);
        if (e.files !== undefined) out.files = e.files.map((f) => f.name);
        return out;
    }

    /** True when the envelope has data or files: the receiver then reads it as an explicit block. */
    function carriesParts(env) {
        return !!env && (env.data !== undefined || (Array.isArray(env.files) && env.files.length > 0));
    }

    function sizeOf(v) { return typeof v === 'string' ? v.length : (v && v.byteLength) || 0; }
    function kb(n) { return n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`; }

    /** The receiving node's input text for one sender. */
    function inputBlock(sender, env) {
        const e = env || {};
        const lines = [`Input from node "${sender}":`];
        if (e.text) lines.push(e.text);
        if (e.data !== undefined) lines.push(`data: ${JSON.stringify(e.data)} (also in ${INPUT_ROOT}/${safeName(sender)}/data.json)`);
        if (e.files && e.files.length) {
            const list = e.files.map((f) => `${f.name} (${f.type || 'unknown'}, ${kb(sizeOf(f.content))})`).join(', ');
            lines.push(`files (in ${INPUT_ROOT}/${safeName(sender)}/): ${list}`);
        }
        return lines.join('\n');
    }

    /** Files and data.json of one sender, keyed where the next node's scripts read them. */
    function stage(sender, env) {
        const e = env || {};
        const base = `${INPUT_ROOT}/${safeName(sender)}`;
        const out = {};
        for (const f of e.files || []) out[`${base}/${f.name}`] = f.content;
        if (e.data !== undefined) out[`${base}/data.json`] = JSON.stringify(e.data);
        return out;
    }

    /** What a tab shows of one envelope: [{title, kind:'text'|'json'|'files', value}]; nothing for an empty or missing one. */
    function tabModel(env) {
        const e = env || {};
        const out = [];
        if (e.text) out.push({ title: 'Text', kind: 'text', value: e.text });
        if (e.data !== undefined) out.push({ title: 'Data', kind: 'json', value: JSON.stringify(e.data, null, 2) });
        if (Array.isArray(e.files) && e.files.length) {
            out.push({ title: 'Files', kind: 'files', value: e.files.map((f) => ({ name: f.name, type: f.type || '', size: sizeOf(f.content), ref: f.ref || '', content: f.content })) });
        }
        return out;
    }

    root.NodeEnvelope = { tabModel, PROTOCOLS, DATA_LIMIT, INSTRUCTION_LINE, PASS_ON_REMINDER, pendingThen, continueMessage, passOnTool, parseRef, validate, fromDeclared, merge, isStop, inputBlock, stage, passedSummary, carriesParts };
    if (typeof module !== 'undefined' && module.exports) module.exports = root.NodeEnvelope;
})(typeof window !== 'undefined' && window ? window : globalThis);
