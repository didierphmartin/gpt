/**
 * Last run of a workflow node, cached in the user's granted folder (debug mode;
 * docs/superpowers/specs/2026-11-27-reuse-last-output-design.md).
 *
 * outputs/.last-run/<workflow id>/<node uid>/envelope.json + files/<name>. A new save replaces the node's folder.
 * File contents live in files/, never inside the JSON. Functions take the root FileSystemDirectoryHandle.
 */
(function (root) {
    const TEXT_TYPE = /^text\/|json|xml|javascript|yaml|csv|markdown/i;

    function safeName(name) { return String(name || 'node').replace(/[^A-Za-z0-9._-]/g, '_'); }

    function nodeKey(node) {
        const d = (node && node.data) || {};
        return d.uid ? String(d.uid) : safeName(d.name || (node && node.name));
    }

    function dirParts(workflowId, key) { return ['outputs', '.last-run', String(workflowId), key]; }

    function toCache(envelope, producedAt) {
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

    async function save(rootHandle, workflowId, key, envelope, now) {
        const parts = dirParts(workflowId, key);
        const parent = await walk(rootHandle, parts.slice(0, -1), true);
        try { await parent.removeEntry(key, { recursive: true }); }
        catch (e) { if (!e || e.name !== 'NotFoundError') throw e; }
        const dir = await parent.getDirectoryHandle(key, { create: true });
        const at = new Date(now == null ? Date.now() : now).toISOString();
        const c = toCache(envelope, at);
        const filesDir = await dir.getDirectoryHandle('files', { create: true });
        for (const [name, content] of Object.entries(c.files)) {
            const segs = name.split('/');
            const leaf = segs.pop();
            await writeFile(await walk(filesDir, segs, true), leaf, content);
        }
        await writeFile(dir, 'envelope.json', c.json);
    }

    async function load(rootHandle, workflowId, key) {
        let dir, text;
        try {
            dir = await walk(rootHandle, dirParts(workflowId, key), false);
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
            return TEXT_TYPE.test((m && m.type) || '') ? await file.text() : new Uint8Array(await file.arrayBuffer());
        });
    }

    const api = { nodeKey, dirParts, toCache, fromCache, save, load };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    root.LastRun = api;
})(typeof window !== 'undefined' && window ? window : globalThis);
