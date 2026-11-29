/**
 * How the /outputs mount syncs with the user's outputs/ folder (main thread: pyodide-runner.js; worker: pyodide.worker.js).
 *
 * Pyodide 0.27.7's nativefs (mountNativeFS) reads the folder only when it mounts, and its write-back
 * (syncfs(false) -> reconcile(mount, memory, disk)) removes every file on disk the memory does not hold.
 * A pool worker or the main thread mounts outputs/ once and keeps it, so a write-back deleted whatever
 * another worker wrote there since (wf9: one node's backend/ removed the other's client/), and a script
 * did not see what earlier scripts wrote from other workers.
 *
 * - install(FS, mountpoint): for that mount, a write-back never removes a file or folder on disk.
 *   The price: a script's own deletes under outputs/ are not carried to disk either. Other nativefs
 *   mounts (skill folders, the skills root) keep the stock behaviour.
 * - repopulate(FS, mountpoint): re-read that one mount from disk (call it before each script).
 *
 * Patches the Pyodide instance at runtime; the vendored Pyodide files are never edited.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.OutputsSync = factory();
}(typeof self !== 'undefined' ? self : this, function () {
    const KEEP = Symbol.for('synergyai.outputsSync.keepRemote');

    function install(FS, mountpoint) {
        const nfs = FS.filesystems.NATIVEFS_ASYNC;
        if (!nfs) throw new Error('this Pyodide has no nativefs (FS.filesystems.NATIVEFS_ASYNC)');
        if (!nfs[KEEP]) {
            const keep = nfs[KEEP] = new Set();
            const reconcile = nfs.reconcile;
            // nativefs syncfs calls reconcile through this object, so replacing the property is enough.
            nfs.reconcile = function (mount, src, dst) {
                if (dst && dst.type === 'remote' && keep.has(mount.mountpoint)) {
                    const entries = Object.create(null);
                    for (const k of Object.keys(dst.entries)) if (src.entries[k]) entries[k] = dst.entries[k];
                    dst = { ...dst, entries };   // remote-only entries dropped: nothing to remove
                }
                return reconcile.call(this, mount, src, dst);
            };
        }
        nfs[KEEP].add(mountpoint);
    }

    /** The nativefs mount object at `mountpoint`, or null. */
    function mountAt(FS, mountpoint) {
        let node;
        try { node = FS.lookupPath(mountpoint, { follow_mount: false }).node; } catch { return null; }
        const m = node && node.mounted;
        return m && m.type === FS.filesystems.NATIVEFS_ASYNC ? m : null;
    }

    /** Re-read the nativefs mount at `mountpoint` from disk (only that mount); a no-op when nothing is mounted there. */
    function repopulate(FS, mountpoint) {
        const mount = mountAt(FS, mountpoint);
        if (!mount) return Promise.resolve();
        return new Promise((resolve, reject) => {
            mount.type.syncfs(mount, true, (err) => (err ? reject(err) : resolve()));
        });
    }

    return { install, repopulate };
}));
