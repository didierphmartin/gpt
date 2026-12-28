/**
 * Skill-genesis orchestrator — L0 (manual on-ramps).
 * Spec: gpt/docs/specs/2026-07-14-skill-genesis-design.md §6.
 *
 * window.genesisSystem.showProposal(promotion):
 *   renders the approval overlay (name, description, eval count, merge hint,
 *   parameter table when present) → on approve: POST /genesis/authorize →
 *   buildOne() → POST /genesis/record.
 *
 * The BUILD is local: write skills/<name>/SKILL.md via window.skillsFs (the
 *   catalog lives in the user's local FS — the server never touches it).
 * The server gate (GenesisController) is authoritative for spend.
 *
 * Merge promotions (p.is_merge === true): skill_name === merge_target, an
 *   EXISTING skill. Building one must NOT overwrite that skill's folder —
 *   instead we drop an eval-cases sidecar file into it and record the
 *   outcome as 'merged' rather than 'born'.
 */
(function () {
    'use strict';

    // i18n.t() key-echo-aware fallback: window.i18n.t() returns the key itself
    // (not empty/null) when a key is missing from the translation file, so a
    // bare `|| d` never fires. Mirror workflow-editor.js's tWithFallback().
    const t = (k, d) => {
        const v = window.i18n && window.i18n.t && window.i18n.t(k);
        return (!v || v === k) ? d : v;
    };
    const tok = () => (localStorage.getItem('token') || (window.authManager && window.authManager.token) || '');
    const hdrs = () => ({ 'Authorization': `Bearer ${tok()}`, 'Content-Type': 'application/json' });
    // Flat estimate for an L0 build (write + optional short harden pass).
    const BUILD_ESTIMATE_USD = 0.25;

    /**
     * HTML escape helper — prevents stored XSS by converting LLM-derived
     * strings to safe HTML entities before interpolation into innerHTML.
     */
    function esc(s) { const d = document.createElement('div'); d.textContent = String(s == null ? '' : s); return d.innerHTML; }

    (function injectStyles() {
        if (document.getElementById('genesis-panel-styles')) return;
        const st = document.createElement('style');
        st.id = 'genesis-panel-styles';
        st.textContent = `
        .gen-ov-backdrop{position:fixed;inset:0;z-index:300;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,.5)}
        .gen-ov{background:#fff;border-radius:14px;box-shadow:0 20px 60px rgba(0,0,0,.3);width:min(520px,94vw);max-height:86vh;overflow:auto;padding:20px}
        .gen-ov h3{font-size:16px;font-weight:700;color:#1e293b;margin:0 0 6px}
        .gen-ov-name{font-family:ui-monospace,monospace;font-size:13px;color:#4f46e5;margin:0 0 8px}
        .gen-ov-desc{font-size:13px;color:#475569;margin:0 0 12px;white-space:pre-wrap}
        .gen-ov-meta{display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:#64748b;margin:0 0 12px}
        .gen-ov-merge{font-size:12px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:8px;margin:0 0 12px}
        .gen-ov table{width:100%;border-collapse:collapse;font-size:12px;margin:0 0 12px}
        .gen-ov th,.gen-ov td{border:1px solid #e2e8f0;padding:4px 8px;text-align:left}
        .gen-ov-actions{display:flex;justify-content:flex-end;gap:8px}
        .gen-ov-actions button{padding:8px 16px;border-radius:8px;font-size:13px;font-weight:600;cursor:pointer;border:none}
        .gen-btn-dismiss{background:#fff;border:1px solid #cbd5e1!important;color:#475569}
        .gen-btn-approve{background:#4f46e5;color:#fff}
        .gen-btn-approve[disabled]{opacity:.6;cursor:default}
        .gen-ov-exec{margin:12px 0;padding:10px;border:1px solid #e5e7eb;border-radius:8px;background:#f9fafb}
        .gen-ov-exec-title{font-weight:600;font-size:13px;margin-bottom:6px;color:#374151}
        .gen-exec-opt{display:flex;gap:8px;align-items:flex-start;font-size:12.5px;color:#374151;margin:4px 0;cursor:pointer}
        .gen-exec-opt input{margin-top:2px}
        .gen-exec-hint{margin:6px 0 0;font-size:11px;color:#6b7280}
        #genesis-toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%) translateY(20px);z-index:320;background:#1e293b;color:#fff;padding:10px 16px;border-radius:10px;font-size:13px;opacity:0;transition:all .2s;pointer-events:none;max-width:80vw}
        #genesis-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
        #genesis-toast.genesis-toast-error{background:#b91c1c}
        #genesis-toast.genesis-toast-ok{background:#15803d}
        .gen-busy, .gen-busy *{cursor:progress !important}
        #gen-cursor-spin{position:fixed;z-index:400;width:16px;height:16px;border:2.5px solid #4f46e5;border-top-color:transparent;border-radius:50%;animation:gen-spin .7s linear infinite;pointer-events:none;left:-100px;top:-100px}
        @keyframes gen-spin{to{transform:rotate(360deg)}}`;
        document.head.appendChild(st);
    })();

    // Mouse-attached busy indicator — the reflection call takes 10-60s with no
    // intermediate progress events, so a spinner riding beside the cursor (plus
    // cursor:progress) keeps "something is happening" visible the whole time.
    // Used by every on-ramp (chat, workflow toolbar/menu, prompt library).
    let busyEl = null, busyMove = null;
    function busy(on) {
        if (on) {
            if (busyEl) return;
            document.documentElement.classList.add('gen-busy');
            busyEl = document.createElement('div');
            busyEl.id = 'gen-cursor-spin';
            document.body.appendChild(busyEl);
            busyMove = (e) => {
                busyEl.style.left = (e.clientX + 14) + 'px';
                busyEl.style.top = (e.clientY + 14) + 'px';
            };
            document.addEventListener('mousemove', busyMove);
        } else {
            document.documentElement.classList.remove('gen-busy');
            if (busyMove) document.removeEventListener('mousemove', busyMove);
            if (busyEl) busyEl.remove();
            busyEl = null;
            busyMove = null;
        }
    }

    /** Human-readable, actionable message for a gate refusal reason. */
    function reasonMessage(d) {
        const r = (d && (d.reason || d.error)) || 'not allowed';
        const defaults = {
            mode_off: 'Skill promotion is turned off — enable it in Settings → Auto → Skill promotion',
            suggest_only: "Promotion mode is 'Suggest' (list only) — switch to Ask or Auto in Settings → Auto to build",
            over_budget: 'Daily skill-promotion budget reached — raise it in Settings → Auto or try tomorrow',
            weekly_throttle: 'Weekly new-skill limit reached — raise it in Settings → Auto',
            over_ceiling: 'Estimated cost exceeds the per-skill ceiling in Settings → Auto',
        };
        return defaults[r] ? t(`genesis.reason.${r}`, defaults[r]) : r;
    }

    // Self-contained toast — heal-panel.js does NOT expose .toast on
    // window.healSystem (only { scan, healOne, autoAfterRun }), so this
    // mirrors heal-panel's own toast idiom (markup/classes) rather than
    // delegating to a method that doesn't exist.
    let toastEl = null;
    function toast(msg, kind) {
        if (!toastEl) {
            toastEl = document.createElement('div');
            toastEl.id = 'genesis-toast';
            document.body.appendChild(toastEl);
        }
        toastEl.textContent = msg;
        toastEl.className = `genesis-toast-${kind || 'info'} show`;
        clearTimeout(toastEl._t);
        toastEl._t = setTimeout(() => { toastEl.className = toastEl.className.replace(' show', ''); }, 4000);
    }

    /**
     * Workflow runner for dispatcher scripts (run.py delegates here via the
     * Pyodide js proxy). Uses the editor's runHeadless, which now runs the
     * graph BROWSER-DRIVEN (each node a chat unit, skills on the worker
     * pool) — the same engine as the canvas Run button. A bare server POST
     * /run would return empty outputs for skill-using agents, and the old
     * server run-stream + bridge path serialized skills behind 300s waits.
     */
    async function ensureWorkflowEditor() {
        if (window.workflowEditor && window.workflowEditor.loadWorkflow) return window.workflowEditor;
        if (window.agentTeamsPanel && window.agentTeamsPanel.show) window.agentTeamsPanel.show();
        for (let i = 0; i < 20; i++) {
            if (window.workflowEditor && window.workflowEditor.loadWorkflow) return window.workflowEditor;
            await new Promise(r => setTimeout(r, 100));
        }
        return null;
    }

    /**
     * Fire-and-notify: START the run and return immediately. run.py holds the
     * SERIALIZED main Pyodide queue while it executes — if it awaited the whole
     * workflow, any agent-node skill that falls back from the worker pool to
     * the main runner would deadlock behind it (and even the happy path would
     * hog the runtime for minutes). So the dispatcher exits right after start;
     * when the workflow completes, the output is posted into the conversation.
     */
    let _genRunSeq = 0;
    function genesisWorkflowStart(workflowId, prompt, frozenJson = null) {
        const runNo = ++_genRunSeq;
        // A compiled skill's frozen copy (JSON text): run instead of the current version.
        const frozen = frozenJson ? JSON.parse(String(frozenJson)) : null;
        (async () => {
            const label = `${frozen ? 'compiled copy of ' : ''}workflow #${workflowId} (skill run ${runNo})`;
            try {
                const ed = await ensureWorkflowEditor();
                if (!ed) {
                    toast(`Genesis run failed: workflow engine unavailable`, 'error');
                    return;
                }
                toast(`▶ Running ${label}…`, 'info');
                const run = await ed.runHeadless(Number(workflowId), String(prompt), { frozen }) || {};
                const result = run.result;
                // runHeadless resolves with result:null when the stream ended on a
                // workflow_error (e.g. a bridge skill timeout) instead of
                // workflow_complete — that is a FAILURE, not an empty success.
                if (!result || result.success === false) {
                    const note = `⚠️ **Workflow #${workflowId} did not complete cleanly.** `
                        + 'It may have hit a skill timeout or node error — check the Workflows panel '
                        + 'for per-node states. Any report files already written to your outputs '
                        + 'folder are still valid.';
                    if (window.chatApp && typeof window.chatApp.addMessage === 'function') {
                        window.chatApp.addMessage('assistant', note);
                    } else {
                        toast(`${label} did not complete cleanly`, 'error');
                    }
                    return;
                }
                const output = (typeof result.output === 'string' && result.output.trim())
                    ? result.output
                    : (run.outputs ? JSON.stringify(run.outputs, null, 2) : '(no final output text — check your outputs folder for written reports)');
                const meta = [
                    result.nodes_executed ? `${result.nodes_executed} nodes` : null,
                    result.response_time_ms ? `${Math.round(result.response_time_ms / 1000)}s` : null,
                ].filter(Boolean).join(', ');
                const summary = `🧬 **Workflow #${workflowId} completed**${meta ? ` (${meta})` : ''}\n\n` + output;
                if (window.chatApp && typeof window.chatApp.addMessage === 'function') {
                    window.chatApp.addMessage('assistant', summary);
                } else {
                    toast(`${label} completed`, 'ok');
                }
            } catch (e) {
                const msg = String((e && e.message) || e);
                if (window.chatApp && typeof window.chatApp.addMessage === 'function') {
                    window.chatApp.addMessage('assistant', `⚠️ Genesis ${label} failed: ${msg}`);
                } else {
                    toast(`Genesis run failed: ${msg}`, 'error');
                }
            }
        })();
        return JSON.stringify({ started: true, run: runNo });
    }
    window.genesisWorkflowStart = genesisWorkflowStart;


    /** Workflow-backed promotion? (class 2 rows carry source_ref 'workflow:<id>') */
    function workflowIdOf(p) {
        const m = /^workflow:(\d+)$/.exec(p.source_ref || '');
        return m ? Number(m[1]) : null;
    }

    /**
     * Freeze a workflow's graph for the Pyodide-compiled snapshot. Distills
     * GET /workflows/{id} `graph` into the minimal node/edge shape the
     * embedded Python engine executes: agent nodes carry name, provider,
     * model, instructions, bound-skill dir and dispatcher routing settings;
     * edges are [from, to] pairs.
     */
    /**
     * Freeze a workflow for a compiled skill: GET /workflows/{id} exactly as
     * the editor loads it (the server has already filled in each linked code
     * component's code and each playbook's text). The skill hands this copy
     * to the editor's own engine (runHeadless with `frozen`), so a compiled
     * skill behaves exactly as an interpreted one -- loops, code nodes,
     * dispatchers, playbooks, failures -- only on the workflow as it was.
     */
    async function fetchFrozenWorkflow(wfId) {
        const r = await fetch(window.apiUrl(`/workflows/${wfId}`), { headers: hdrs() });
        if (!r.ok) throw new Error(`Could not load workflow ${wfId} (HTTP ${r.status}).`);
        const wf = (await r.json()).data || {};
        if (!(wf.graph && Array.isArray(wf.graph.nodes) && wf.graph.nodes.length)) {
            throw new Error(`Workflow ${wfId} has no nodes to compile.`);
        }
        return wf;
    }

    /**
     * The description as a strict-YAML double-quoted scalar ("agents: A, B"
     * is a mapping error unquoted, PyYAML refuses it). Our own readers
     * (skills-fs.js, SkillStore PHP/TS/Python) strip one outer quote pair and
     * unescape nothing, so the value must need no escapes: " becomes ' and
     * \\ becomes /, newlines become spaces.
     */
    function yamlDescription(d) {
        return '"' + String(d == null ? '' : d).replace(/\r?\n/g, ' ').replace(/"/g, "'").replace(/\\/g, '/') + '"';
    }

    function skillMd(p) {
        const params = p.parameter_schema
            ? '\n## Parameters\n' + Object.entries(p.parameter_schema).map(([k, v]) =>
                `- **${k}** (${(v && v.type) || 'string'})${v && v.default !== undefined ? ` — default: ${JSON.stringify(v.default)}` : ''}${v && v.examples ? ` — examples: ${JSON.stringify(v.examples)}` : ''}`
              ).join('\n') + '\n'
            : '';
        const wfId = workflowIdOf(p);
        const compiled = p.execution && p.execution.mode === 'compiled' ? p.execution : null;
        // L1 dispatcher contract. Both modes run the workflow on the editor's
        // own engine (runHeadless), so they behave the same. Interpreted: the
        // current workflow, by reference (edits flow through). Compiled: the
        // copy frozen into scripts/run.py at promotion time (edits do NOT flow
        // through). Either way the model composes ONE plain-language
        // instruction and hands it to scripts/run.py via --prompt.
        let howToRun = '';
        if (wfId !== null) {
            const which = compiled
                ? `This skill runs a COMPILED copy of workflow #${wfId}: the workflow was frozen into \`scripts/run.py\` at promotion time and runs on the same engine as the workflow editor. Later edits to the workflow do NOT affect this skill; re-promote to refresh.`
                : `This skill executes workflow #${wfId} by reference (edits in the workflow editor flow through automatically).`;
            // Only a skill with a Parameters section may point the model at it.
            const fillIn = params
                ? ', explicitly filling in the parameters documented above (use defaults when the user did not specify one)'
                : '';
            howToRun = `\n## How to run\n\n${which}\n\nOn every invocation you MUST:\n1. Compose a single plain-language instruction for the workflow from the user's request${fillIn}.\n2. Call \`run_skill_script\` with script \`scripts/run.py\` and argv \`["--prompt", "<your composed instruction>"]\`.\n3. The script starts the run and returns immediately; the full results are posted into the conversation automatically when the run completes. Tell the user the workflow is running — do NOT invent or predict results.\n\nDo NOT attempt to perform the workflow's steps yourself — the workflow engine runs them (a run may take several minutes; that is normal).\n`;
        }
        const execLine = compiled ? 'execution: compiled\n' : (wfId !== null ? 'execution: interpreted\n' : '');
        return `---\nname: ${p.skill_name}\ndescription: ${yamlDescription(p.description)}\nfetches_urls: false\n${execLine}---\n\n# ${p.skill_name}\n\n${p.description}\n${params}${howToRun}\n## Provenance\n\nCreated by skill genesis (${wfId !== null ? (compiled ? 'L1 compiled workflow copy' : 'L1 workflow dispatcher') : 'L0'}) from ${p.source_ref || 'user material'} on ${new Date().toISOString().slice(0, 10)}.\n\n## Eval queries\n\n\`\`\`json\n${JSON.stringify(p.eval_queries || [], null, 2)}\n\`\`\`\n`;
    }

    /**
     * scripts/run.py for workflow-backed skills: start the workflow on the
     * editor's engine with the composed prompt; the outputs are posted into
     * the conversation when the run ends. frozen (compiled mode): the
     * workflow as GET /workflows/{id} served it at promotion time, embedded
     * here and run instead of the current version.
     */
    function runPyTemplate(p, wfId, frozen = null) {
        const about = frozen
            ? `Runs a COMPILED copy of workflow #${wfId}, frozen below at promotion
time, on the workflow editor's own engine. Later edits to the workflow
do not apply; re-promote to refresh.`
            : `Runs workflow #${wfId} by reference on the workflow editor's engine:
edits made in the workflow editor apply automatically.`;
        return `#!/usr/bin/env python3
"""Dispatcher for the '${p.skill_name}' skill. Generated by skill genesis (L1).

${about}
"""

import argparse
import asyncio
import json
import sys

from js import window

WORKFLOW_ID = ${wfId}
# The frozen workflow (compiled mode), as JSON text; None = the current version.
FROZEN = ${frozen ? JSON.stringify(JSON.stringify(frozen)) : 'None'}


async def _run(prompt: str) -> int:
    # Fire-and-notify: start the run in the browser (full client-skill
    # bridge via the editor's runHeadless) and EXIT so the shared Pyodide
    # runtime is freed — the workflow's own agent skills may need it.
    # The final output is posted into the conversation when the run ends.
    starter = getattr(window, "genesisWorkflowStart", None)
    if starter is None:
        print("WORKFLOW RUN FAILED: genesis runtime not loaded (refresh the app)", file=sys.stderr)
        return 1
    info = json.loads(str(starter(WORKFLOW_ID, prompt, FROZEN)))
    if not info.get("started"):
        print(f"WORKFLOW RUN FAILED: {json.dumps(info)[:300]}", file=sys.stderr)
        return 1
    print(f"Workflow #{WORKFLOW_ID} STARTED in the background (run {info.get('run')}).")
    print("The full results will be posted into this conversation automatically when the "
          "run completes (a multi-agent run can take several minutes).")
    print("Tell the user the workflow is running and that results will follow — "
          "do NOT invent or predict the results.")
    return 0


def main():
    ap = argparse.ArgumentParser(description="Run the referenced workflow with a composed prompt.")
    ap.add_argument("--prompt", required=True,
                    help="Full plain-language instruction for the workflow run")
    args = ap.parse_args()
    sys.exit(asyncio.run(_run(args.prompt)))


if __name__ == "__main__":
    main()
`;
    }

    /** Local-FS connection check — getStatus() returns { state, handle, name },
     * NOT a `.connected` flag; 'granted' is the only usable state. */
    async function requireLocalFs() {
        // The skill store (Docker app) needs no local folder.
        if (window.skillsFs && await window.skillsFs.mode() === 'volume') return;
        if (!window.localFs) {
            throw new Error('Local skills folder is not connected (Skills panel → connect folder).');
        }
        const status = await window.localFs.getStatus();
        if (!status || status.state !== 'granted') {
            throw new Error('Local skills folder is not connected (Skills panel → connect folder).');
        }
    }

    /** Write skills/<name>/SKILL.md (+ scripts/run.py for workflow-backed skills). */
    async function writeSkillFolder(p) {
        await requireLocalFs();
        const wfId = workflowIdOf(p);
        const compiled = p.execution && p.execution.mode === 'compiled' && wfId !== null ? p.execution : null;

        // Compiled: freeze the workflow FIRST — if that fails, no half-built
        // skill folder is left behind. run.py carries the frozen copy.
        const frozen = compiled ? await fetchFrozenWorkflow(wfId) : null;

        // Through skillsFs: the folder, or the skill store (a new skill there is private).
        const files = { 'SKILL.md': skillMd(p) };
        if (wfId !== null) files['scripts/run.py'] = runPyTemplate(p, wfId, frozen);
        await window.skillsFs.writeSkillFiles(p.skill_name, files);
        return p.skill_name;
    }

    /**
     * Merge promotions target an EXISTING skill (skill_name === merge_target).
     * Never overwrite that skill's folder — just drop an eval-cases sidecar
     * file into it. The skill must already exist; a missing one is a clear,
     * surfaced failure.
     */
    async function writeMergeEvals(p) {
        await requireLocalFs();
        if (!(await window.skillsFs.skillExists(p.merge_target))) {
            throw new Error(`Existing skill folder "skills/${p.merge_target}" was not found — cannot add eval cases.`);
        }
        const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, ''); // YYYYMMDD
        await window.skillsFs.writeSkillFile(p.merge_target, `genesis_evals_${stamp}.json`,
            JSON.stringify(p.eval_queries || [], null, 2));
        return p.merge_target;
    }

    async function buildOne(p) {
        // 1. authorize (server gate is authoritative)
        let r = await fetch(window.apiUrl('/genesis/authorize'), {
            method: 'POST', headers: hdrs(),
            body: JSON.stringify({ promotion_id: p.id, estimate_usd: BUILD_ESTIMATE_USD, approved: true }),
        });
        let d = await r.json();
        if (!d.success || !d.allowed) {
            toast(`${t('genesis.buildFailed', 'Skill creation failed')}: ${reasonMessage(d)}`, 'error');
            return false;
        }
        // 2. build locally — merge promotions add a sidecar to an existing
        //    skill instead of writing/overwriting a SKILL.md folder.
        let outcome = 'failed'; let skillDir = null;
        try {
            if (p.is_merge) {
                skillDir = await writeMergeEvals(p);
                outcome = 'merged';
            } else {
                skillDir = await writeSkillFolder(p);
                outcome = 'born';
            }
        } catch (e) {
            console.error('[genesis] build failed:', e);
            toast(`${t('genesis.buildFailed', 'Skill creation failed')}: ${e.message}`, 'error');
        }
        // 3. record (spend ~0 for the local write; the reflection was already paid)
        await fetch(window.apiUrl('/genesis/record'), {
            method: 'POST', headers: hdrs(),
            body: JSON.stringify({ promotion_id: p.id, actual_usd: 0, outcome, skill_dir: skillDir }),
        }).catch(() => {});
        if (outcome === 'born' || outcome === 'merged') {
            toast(outcome === 'merged'
                ? `${t('genesis.merged', 'Eval cases added')}: ${skillDir}`
                : `${t('genesis.built', 'Skill created')}: ${skillDir}`, 'ok');
            if (window.skillsManager && typeof window.skillsManager.loadTree === 'function') {
                window.skillsManager.loadTree().catch(() => {});
            }
        }
        return outcome === 'born' || outcome === 'merged';
    }

    async function dismiss(id) {
        await fetch(window.apiUrl(`/genesis/promotions/${id}/dismiss`), { method: 'POST', headers: hdrs() })
            .catch(() => {});
    }

    function showProposal(p) {
        if (!p) { toast(t('genesis.noProcedure', 'No repeatable procedure found in this conversation.'), 'info'); return; }
        document.querySelectorAll('.gen-ov-backdrop').forEach(el => el.remove());
        const paramRows = p.parameter_schema
            ? Object.entries(p.parameter_schema).map(([k, v]) =>
                `<tr><td>${esc(k)}</td><td>${esc((v && v.type) || 'string')}</td><td>${esc(Array.isArray(v && v.examples) ? v.examples.join(', ') : (v && v.examples ? String(v.examples) : ''))}</td></tr>`).join('')
            : '';
        const approveLabel = p.is_merge
            ? t('genesis.approveMerge', 'Add eval cases to existing skill')
            : t('genesis.approveBuild', 'Create skill');
        const back = document.createElement('div');
        back.className = 'gen-ov-backdrop';
        back.innerHTML = `
        <div class="gen-ov">
            <h3>${t('genesis.proposalTitle', 'Skill proposal')}</h3>
            <p class="gen-ov-name">${esc(p.skill_name)}</p>
            <p class="gen-ov-desc">${esc(p.description)}</p>
            <div class="gen-ov-meta">
                <span>${(p.eval_queries || []).length} eval queries</span>
                ${p.rationale ? `<span>${esc(p.rationale)}</span>` : ''}
            </div>
            ${p.merge_target ? `<div class="gen-ov-merge">${t('genesis.mergeHint', 'Overlaps existing skill:')} <b>${esc(p.merge_target)}</b></div>` : ''}
            ${paramRows ? `<table><thead><tr><th>Parameter</th><th>Type</th><th>Examples</th></tr></thead><tbody>${paramRows}</tbody></table>` : ''}
            ${(workflowIdOf(p) !== null && !p.is_merge) ? `
            <div class="gen-ov-exec">
                <div class="gen-ov-exec-title">${t('genesis.execTitle', 'Execution')}</div>
                <label class="gen-exec-opt">
                    <input type="radio" name="gen-exec-mode" value="interpreted" checked>
                    <span><b>${t('genesis.execInterpreted', 'Interpreted')}</b> — ${t('genesis.execInterpretedDesc', 'runs the live workflow through the workflow engine; later edits to the workflow apply automatically')}</span>
                </label>
                <label class="gen-exec-opt">
                    <input type="radio" name="gen-exec-mode" value="compiled">
                    <span><b>${t('genesis.execCompiled', 'Compiled')}</b> — ${t('genesis.execCompiledDesc', 'Freezes the workflow into a Python snapshot; later edits to the workflow do not apply. This script will be used by SKILL.md')}</span>
                </label>
                <p class="gen-exec-hint">${t('genesis.execCompiledHint', 'The snapshot runs fully in the browser (agents via the backend, skills via the worker pool) — no external runner needed. Re-promote the workflow to refresh the snapshot.')}</p>
            </div>` : ''}
            <div class="gen-ov-actions">
                <button class="gen-btn-dismiss">${t('genesis.dismiss', 'Dismiss')}</button>
                <button class="gen-btn-approve">${approveLabel}</button>
            </div>
        </div>`;
        back.querySelector('.gen-btn-dismiss').addEventListener('click', async () => {
            await dismiss(p.id); back.remove();
        });
        back.querySelector('.gen-btn-approve').addEventListener('click', async (e) => {
            e.target.disabled = true;
            const mode = back.querySelector('input[name="gen-exec-mode"]:checked')?.value || 'interpreted';
            p.execution = { mode: mode === 'compiled' ? 'compiled' : 'interpreted' };
            const ok = await buildOne(p);
            if (ok) back.remove(); else e.target.disabled = false;
        });
        // Clicking the backdrop must NOT silently cancel the promotion —
        // that pattern ate three promotion attempts in one afternoon (form
        // opened → outside click → dismissed with no feedback → user's
        // tests kept running the stale skill). The overlay closes only via
        // its explicit buttons; a backdrop click just pulses the card.
        back.addEventListener('click', (e) => {
            if (e.target === back) {
                const card = back.querySelector('.gen-ov');
                if (card) {
                    card.style.transition = 'transform .1s';
                    card.style.transform = 'scale(1.02)';
                    setTimeout(() => { card.style.transform = ''; }, 120);
                }
            }
        });
        document.body.appendChild(back);
    }

    /**
     * After every browser run of a saved workflow (workflow-editor.js): the
     * run is recorded server-side, and once the workflow recurs (3 runs in
     * 30 days, server-counted) the server returns a proposal — once per
     * workflow. What happens next is the promotion mode:
     *   suggest → a note only (Suggest never builds), ask → the proposal
     *   dialog, auto → built as an interpreted skill (the gate still applies
     *   budget, weekly limit and ceiling; a refusal is toasted, and the
     *   proposal stays for "Promote to skill…").
     * Fire-and-forget: a failure here never touches the run.
     */
    async function afterWorkflowRun({ workflowId, input, output, success, response_time_ms } = {}) {
        if (!workflowId) return null;
        let d;
        try {
            const r = await fetch(window.apiUrl('/genesis/workflow-runs'), {
                method: 'POST', headers: hdrs(),
                body: JSON.stringify({ workflow_id: Number(workflowId), input: String(input || ''),
                    output: String(output || ''), success: !!success, response_time_ms: response_time_ms || 0 }),
            });
            d = await r.json();
        } catch (e) {
            console.warn('[genesis] run not recorded:', e);
            return null;
        }
        const p = d && d.success ? d.promotion : null;
        if (!p) return null;
        const fill = (s) => s.replace('{name}', p.skill_name).replace('{runs}', d.runs).replace('{days}', d.days);
        if (d.mode === 'suggest') {
            toast(fill(t('genesis.recurSuggest', '"{name}" ran {runs} times in {days} days: it could become a skill. Set Settings → Auto → Skill promotion to Ask or Auto to create it.')), 'info');
        } else if (d.mode === 'auto') {
            p.execution = { mode: 'interpreted' };
            await buildOne(p); // a refusal (budget, weekly limit, ceiling) is toasted there
        } else {
            showProposal(p);
        }
        return d;
    }

    window.genesisSystem = { showProposal, buildOne, dismiss, busy, afterWorkflowRun };
    window.__GENESIS_TEST__ = { runPyTemplate, fetchFrozenWorkflow, genesisWorkflowStart, skillMd };
})();
