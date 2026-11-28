/**
 * Last run of a workflow node, cached in the user's granted folder (debug mode;
 * docs/superpowers/specs/2026-11-27-reuse-last-output-design.md).
 *
 * <root>/.last-run/<workflow id>/<node uid>/envelope.json + files/<name>. A new save replaces the node's folder.
 * Never under outputs/ (or any folder Pyodide mounts): a mount's syncfs() deletes on disk what the worker doesn't hold.
 * File contents live in files/, never inside the JSON (only a declared view's text is inline). Functions take the
 * root FileSystemDirectoryHandle. Optional extras (version 1, absent in older caches): `output`, the text the node
 * showed (its reply when it passed data only), and `declared`, its declared result {summary, view, viewText, files:
 * [paths]} -- the declared files' contents are the envelope's files of the same name -- and `route`, what a routing
 * node chose: {exit} for a node with exits, {to: [child node keys], notes} for a dispatcher (replayed on reuse).
 */
(function (root) {
    const TEXT_TYPE = /^text\/|json|xml|javascript|yaml|csv|markdown/i;

    function safeName(name) { return String(name || 'node').replace(/[^A-Za-z0-9._-]/g, '_'); }

    // One path-safe segment: never '.', '..' or empty, so a key cannot leave the node's folder.
    function safeKey(k) {
        const s = safeName(k);
        return (s === '.' || s === '..') ? '_' : s;
    }

    function nodeKey(node) {
        const d = (node && node.data) || {};
        return safeKey(d.uid ? d.uid : (d.name || (node && node.name)));
    }

    function dirParts(workflowId, key) { return ['.last-run', safeName(workflowId), safeKey(key)]; }

    function validName(n) {
        if (typeof n !== 'string' || !n || n.startsWith('/') || n.includes('\\')) return false;
        return n.split('/').every((s) => s && s !== '.' && s !== '..');
    }

    /** A declared result (NodeOutput shape) → its envelope.json form, or undefined (none, or an error). */
    function declaredMeta(d) {
        if (!d || typeof d !== 'object' || d.error) return undefined;
        const files = d.files || {};
        const viewText = d.viewText != null ? d.viewText : (d.view && typeof files[d.view] === 'string' ? files[d.view] : null);
        const out = { summary: d.summary || '', view: d.view || null, viewText, files: Object.keys(files) };
        if (d.refs && Object.keys(d.refs).length) out.refs = d.refs;
        return out;
    }

    function toCache(envelope, producedAt, extra) {
        const e = envelope || {};
        const files = {}, meta = [];
        for (const f of e.files || []) {
            const c = f.content == null ? '' : f.content;
            files[f.name] = c;
            meta.push({ name: f.name, ref: f.ref, type: f.type || (typeof c === 'string' ? 'text/plain' : 'application/octet-stream'),
                        size: typeof c === 'string' ? new TextEncoder().encode(c).length : c.byteLength });
        }
        const j = { version: 1, produced_at: producedAt };
        if (e.text !== undefined) j.text = e.text;
        if (e.data !== undefined) j.data = e.data;
        j.files = meta;
        const x = extra || {};
        if (x.output !== undefined && x.output !== null) j.output = String(x.output);
        const dec = declaredMeta(x.declared);
        if (dec) j.declared = dec;
        if (x.route && typeof x.route === 'object') j.route = x.route;
        return { json: JSON.stringify(j), files };
    }

    async function fromCache(jsonText, readFile) {
        const j = JSON.parse(jsonText);
        const out = { produced_at: j.produced_at };
        if (j.text !== undefined) out.text = j.text;
        if (j.data !== undefined) out.data = j.data;
        out.files = [];
        for (const m of j.files || []) {
            out.files.push({ name: m.name, ref: m.ref, type: m.type, content: await readFile(m.name, m) });
        }
        if (typeof j.output === 'string') out.output = j.output;
        if (j.declared && typeof j.declared === 'object') {
            const byName = new Map(out.files.map((f) => [f.name, f.content]));
            const files = {};
            for (const p of j.declared.files || []) if (byName.has(p)) files[p] = byName.get(p);
            out.declared = { summary: j.declared.summary || '', view: j.declared.view || null,
                             viewText: j.declared.viewText != null ? j.declared.viewText : null, files };
            if (j.declared.refs) out.declared.refs = j.declared.refs;
        }
        if (j.route && typeof j.route === 'object') out.route = j.route;
        return out;
    }

    async function walk(dir, parts, create) {
        let d = dir;
        for (const p of parts) d = await d.getDirectoryHandle(p, { create });
        return d;
    }

    async function writeFile(dir, name, content) {
        const fh = await dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        await w.write(content);
        await w.close();
    }

    async function writeTree(dir, c) {
        const filesDir = await dir.getDirectoryHandle('files', { create: true });
        for (const [name, content] of Object.entries(c.files)) {
            const segs = name.split('/');
            const leaf = segs.pop();
            await writeFile(await walk(filesDir, segs, true), leaf, content);
        }
        await writeFile(dir, 'envelope.json', c.json);   // last: a folder with envelope.json is complete
    }

    async function removeQuiet(parent, name) {
        try { await parent.removeEntry(name, { recursive: true }); }
        catch (e) { if (!e || e.name !== 'NotFoundError') throw e; }
    }

    // Safe replace without directory rename (not available everywhere): validate and build everything first,
    // write the new cache completely into <key>.tmp (envelope.json last), and only then replace <key>.
    // A failure while staging leaves <key> untouched; a failure in the final swap leaves a complete
    // <key>.tmp, which load falls back to.
    async function save(rootHandle, workflowId, key, envelope, now, extra) {
        for (const f of (envelope && envelope.files) || []) {
            if (!validName(f && f.name)) throw new Error('LastRun: invalid file name ' + JSON.stringify(f && f.name));
        }
        const parts = dirParts(workflowId, key);
        const k = parts[parts.length - 1];
        const at = new Date(now == null ? Date.now() : now).toISOString();
        const c = toCache(envelope, at, extra);
        const parent = await walk(rootHandle, parts.slice(0, -1), true);
        await removeQuiet(parent, k + '.tmp');
        await writeTree(await parent.getDirectoryHandle(k + '.tmp', { create: true }), c);
        await removeQuiet(parent, k);
        await writeTree(await parent.getDirectoryHandle(k, { create: true }), c);
        await removeQuiet(parent, k + '.tmp');
    }

    async function load(rootHandle, workflowId, key) {
        const parts = dirParts(workflowId, key);
        const r = await loadDir(rootHandle, parts);
        if (r) return r;
        return loadDir(rootHandle, parts.slice(0, -1).concat(parts[parts.length - 1] + '.tmp'));
    }

    async function loadDir(rootHandle, parts) {
        let dir, text;
        try {
            dir = await walk(rootHandle, parts, false);
            text = await (await (await dir.getFileHandle('envelope.json')).getFile()).text();
        } catch (e) {
            if (e && e.name === 'NotFoundError') return null;
            throw e;
        }
        return fromCache(text, async (name, m) => {
            const segs = name.split('/');
            const leaf = segs.pop();
            const d = await walk(await dir.getDirectoryHandle('files'), segs, false);
            const file = await (await d.getFileHandle(leaf)).getFile();
            const bytes = new Uint8Array(await file.arrayBuffer());
            if (!TEXT_TYPE.test((m && m.type) || '')) return bytes;
            try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
            catch (e) { return bytes; }
        });
    }

    const api = { nodeKey, dirParts, toCache, fromCache, save, load };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    root.LastRun = api;
})(typeof window !== 'undefined' && window ? window : globalThis);
