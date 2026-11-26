/**
 * The rules of a node's numbered skill steps in the editor run: when a step counts as done, when its script has
 * been tried (what lifts the backend's forcing), the step's log line and error, and the local answer to a
 * discover_skill call over the node's checked (✓) skills. Pure; workflow-editor.js does the calls and the DOM.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.SkillSteps = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    // A script call without dir_name is the step's own (the single-skill run_skill_script has no dir_name).
    const ownCalls = (stepDir, calls) => (calls || []).filter((c) => !c || !c.dir_name || c.dir_name === stepDir);

    /**
     * Who a script run belongs to, as recorded in `calls`: a checked (✓) skill's dir_name, or null = the step's own.
     * The single-skill run_skill_script has no dir_name enum, so a model naming another folder (or a grouped skill's
     * leaf) is the step's run, as it always was; only a ✓ skill's run must not count for the step.
     */
    const runOwner = (inputDir, catalogueDirs, stepDir) =>
        (inputDir && inputDir !== stepDir && catalogueDirs && catalogueDirs.has(inputDir) ? inputDir : null);

    /** Done: its own script exited 0 (skill with scripts, not uses-mcp); otherwise the reply did not fail. */
    function stepDone({ hasScripts, usesMcp, stepDir, calls, finalFailed }) {
        if (hasScripts && !usesMcp) return ownCalls(stepDir, calls).some((c) => c && c.exitCode === 0);
        return !finalFailed;
    }

    /** The step's own script was called (any exit): sent as skill_step_done, it lifts the forced run_skill_script. */
    const stepAttempted = ({ stepDir, calls }) => ownCalls(stepDir, calls).length > 0;

    /** Why a step with scripts is not done: its last own script's exit (and stderr), or that it never ran. */
    function stepFailReason({ stepDir, calls }) {
        const own = ownCalls(stepDir, calls);
        const lastRun = own[own.length - 1];
        if (!lastRun) return 'its script was not run';
        const err = String(lastRun.stderr || '').trim().slice(0, 300);
        return `script exited ${lastRun.exitCode}${err ? ': ' + err : ''}`;
    }

    const stepError = (k, dirName, reason) => `Error: step ${k} (${dirName}): ${reason}`;
    const stepLog = (k, n, dirName) => `step ${k}/${n} ${dirName}`;

    /** Tool result of discover_skill: a checked skill's SKILL.md body; never replaces the step's own skill. */
    function discoverResult({ catalogue, stepDir, dirName }) {
        const hit = (catalogue || []).find((s) => s.dir_name === dirName);
        if (hit) {
            return {
                success: true,
                dir_name: dirName,
                note: `SKILL.md body for "${dirName}". Follow it; run its scripts with run_skill_script and dir_name "${dirName}". Do NOT call discover_skill again for "${dirName}".`,
                skill_md: hit.content || '',
            };
        }
        if (stepDir && dirName === stepDir) {
            return { success: true, dir_name: dirName, note: `"${dirName}" is this step's skill; its SKILL.md is already in your instructions.` };
        }
        const names = (catalogue || []).map((s) => s.dir_name).join(', ') || '(none)';
        return { success: false, dir_name: dirName, error: `Unknown skill "${dirName}". Available: ${names}.` };
    }

    return { runOwner, stepDone, stepAttempted, stepFailReason, stepError, stepLog, discoverResult };
});
