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

    /** Done: its own script exited 0 (skill with scripts, not uses-mcp); otherwise the reply did not fail. */
    function stepDone({ hasScripts, usesMcp, stepDir, calls, finalFailed }) {
        if (hasScripts && !usesMcp) return ownCalls(stepDir, calls).some((c) => c && c.exitCode === 0);
        return !finalFailed;
    }

    /** The step's own script was called (any exit): sent as skill_step_done, it lifts the forced run_skill_script. */
    const stepAttempted = ({ stepDir, calls }) => ownCalls(stepDir, calls).length > 0;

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

    return { stepDone, stepAttempted, stepError, stepLog, discoverResult };
});
