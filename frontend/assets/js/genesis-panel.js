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
    function genesisWorkflowStart(workflowId, prompt) {
        const runNo = ++_genRunSeq;
        (async () => {
            const label = `workflow #${workflowId} (skill run ${runNo})`;
            try {
                const ed = await ensureWorkflowEditor();
                if (!ed) {
                    toast(`Genesis run failed: workflow engine unavailable`, 'error');
                    return;
                }
                toast(`▶ Running ${label}…`, 'info');
                const run = await ed.runHeadless(Number(workflowId), String(prompt)) || {};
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

    /**
     * What a compiled snapshot (run.py) hands back to the page for the nodes
     * it cannot run in Python by itself, so they run as a canvas run runs them:
     * a code node in the editor's code worker (its harness, its MCP tool files),
     * a playbook node on the server's playbook endpoint with its gates in the
     * editor's gate modal. The methods come from a bare WorkflowEditor object
     * (the prototype only): no canvas, no panel switch, the chat stays on screen.
     */
    let snapEngine = null;
    function snapshotEngine() {
        if (!snapEngine) {
            if (!window.WorkflowEditor) throw new Error('workflow engine not loaded (refresh the app)');
            snapEngine = Object.create(window.WorkflowEditor.prototype);
        }
        return snapEngine;
    }

    // One snapshot run's code-node envelopes (text, data, files with their
    // contents) by node id: kept here because file contents may be bytes.
    const snapRuns = new Map();
    let snapSeq = 0;
    function snapshotBegin() { const id = ++snapSeq; snapRuns.set(id, {}); return id; }
    function snapshotEnd(id) { snapRuns.delete(Number(id)); }

    /** One code node: {node, parents (CodeNode.parentsFor shape), prompt, workflow_id} → {ok, route, output_text, error}. */
    async function snapshotRunCode(runId, reqJson) {
        const q = JSON.parse(reqJson);
        const d = q.node || {};
        const exits = d.exits || ['next'];
        const envs = snapRuns.get(Number(runId)) || {};
        const eng = snapshotEngine();
        let r;
        let received = [];
        if (d.code_component_missing) {
            r = window.CodeNode.failureResult(exits, `Code component ${d.code_component_id ? '#' + d.code_component_id + ' ' : ''}not found (node ${d.name || 'Code'}).`);
        } else {
            const { parents, inputFiles } = window.CodeNode.withEnvelopes(q.parents || [], envs);
            // _codeNodeExecute never throws: a timeout or worker failure comes back harness-shaped.
            r = await eng._codeNodeExecute({ ...window.CodeNode.runRequest(d, parents, q.prompt || '', q.workflow_id), inputFiles });
            let fromTools = [];
            try {
                fromTools = await eng._wfToolFiles(r.tool_files);
            } catch (e) {
                r = window.CodeNode.failureResult(exits, String((e && e.message) || e));
            }
            received = [...parents.flatMap((p) => (envs[p.id] && envs[p.id].files) || []), ...fromTools];
        }
        if (r.ok) {
            const made = window.CodeNode.envelopeFromRun(r, received, window.NodeEnvelope.DATA_LIMIT);
            if (made.error) r = { ok: false, error: made.error };
            else envs[String(d.id)] = made.envelope;
        }
        return JSON.stringify({ ok: !!r.ok, route: r.route || null, output_text: r.output_text ?? '', error: r.error || '' });
    }

    /** One playbook node: {node_config, prompt, parent_text, workflow_id} → {success, output, exit}. */
    async function snapshotRunPlaybook(reqJson) {
        const q = JSON.parse(reqJson);
        const cfg = q.node_config || {};
        const hasExits = Array.isArray(cfg.exits) && cfg.exits.length > 0;
        try {
            const resp = await fetch(window.apiUrl('/workflows/playbook-node/run'), {
                method: 'POST',
                headers: { ...hdrs(), 'Accept': 'text/event-stream' },
                body: JSON.stringify({ node_config: cfg, prompt: q.prompt || '',
                    ...(q.parent_text != null ? { parent_text: q.parent_text } : {}),
                    ...(q.workflow_id ? { workflow_id: Number(q.workflow_id) } : {}) }),
            });
            if (!resp.ok || !resp.body) throw new Error(`playbook run HTTP ${resp.status}`);
            const reader = resp.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            let final = null;
            read:
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                buf += decoder.decode(value, { stream: true });
                let sep;
                while ((sep = buf.indexOf('\n\n')) !== -1) {
                    const block = buf.slice(0, sep);
                    buf = buf.slice(sep + 2);
                    let type = 'message';
                    let data = '';
                    for (const line of block.split('\n')) {
                        if (line.startsWith('event:')) type = line.slice(6).trim();
                        else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).trim();
                    }
                    if (!data) continue;
                    let ev;
                    try { ev = JSON.parse(data); } catch (_) { continue; }
                    if (type === 'done') { final = ev; break read; }
                    if (type === 'error') throw new Error((ev && ev.error) || 'Playbook run failed');
                    // A human gate holds the server run until its answer is posted.
                    if (ev && ev.type === 'gate_request') {
                        const answer = await snapshotEngine()._showPlaybookGateModal(ev);
                        await fetch(window.apiUrl('/workflows/tool-result'), {
                            method: 'POST', headers: hdrs(),
                            body: JSON.stringify({ tool_call_id: ev.tool_call_id, ...answer }),
                        });
                    }
                }
            }
            if (!final) throw new Error('the playbook run ended without a result');
            // The server's output is already the run's transcript (PlaybookNodeRunner::renderTranscript).
            return JSON.stringify({ success: true, output: final.output || '', exit: final.exit || null });
        } catch (e) {
            const msg = String((e && e.message) || e);
            // As _runNodeAsPlaybookUnit: a node with exits reports the outcome-rule shape, an old node 'Error: ...'.
            let text = hasExits ? `Playbook failed: error:${msg.replace(/\s+/g, ' ').trim()}` : 'Error: ' + msg;
            if (cfg.playbook_source === 'input' || hasExits) {
                const job = window.PlaybookCollection.jobLine(q.parent_text);
                if (job) text += '\n\n' + job;
            }
            return JSON.stringify({ success: false, output: text, exit: 'failed' });
        }
    }

    window.genesisSnapshot = { begin: snapshotBegin, end: snapshotEnd, runCode: snapshotRunCode, runPlaybook: snapshotRunPlaybook };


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
     * What a code or playbook node needs to run as a canvas run runs it: the
     * code node's harness request fields (GET /workflows fills a component's
     * code in), the playbook's run config (by reference when it is linked).
     */
    function snapshotKindFields(type, cfg) {
        if (type === 'code') {
            return { code: cfg.code || '', exits: Array.isArray(cfg.exits) && cfg.exits.length ? cfg.exits : ['next'],
                mcp_servers: cfg.mcp_servers || [], timeout_s: cfg.timeout_s || 30, args: cfg.args || {},
                arg_decls: cfg.arg_decls || [], code_component_id: cfg.code_component_id || null,
                code_component_missing: !!cfg.code_component_missing };
        }
        if (type === 'playbook') {
            const pc = window.PlaybookCollection.runNodeConfig(cfg);
            return { exits: pc.exits || [], playbook_config: pc };
        }
        return {};
    }

    async function fetchWorkflowGraphSnapshot(wfId) {
        const r = await fetch(window.apiUrl(`/workflows/${wfId}`), { headers: hdrs() });
        if (!r.ok) throw new Error(`Could not load workflow ${wfId} (HTTP ${r.status}).`);
        const wf = (await r.json()).data || {};
        let g = wf.graph || {};
        if (typeof g === 'string') { try { g = JSON.parse(g); } catch (_) { g = {}; } }
        const nodes = (g.nodes || []).map((n) => {
            const cfg = n.config || {};
            const picked = window.SkillPick.normalize(cfg);
            const first = picked.filter((e) => e.order !== null && e.order !== undefined).sort((a, b) => a.order - b.order)[0];
            return {
                id: String(n.id),
                type: n.node_type || n.type || 'agent',
                name: cfg.agent_name || cfg.name || '',
                provider: cfg.agent_provider || cfg.provider || '',
                model: cfg.model || '',
                instructions: cfg.instructions || cfg.systemPrompt || '',
                skill: (first && first.dir_name) || '',
                skills: picked.map((e) => e.dir_name),
                // Full node fidelity — the browser engine sends these per
                // node; omitting them made snapshot agents run with default
                // token caps (shorter outputs) and without their MCP tools.
                max_tokens: (cfg.settings && cfg.settings.max_tokens) || null,
                temperature: (cfg.settings && typeof cfg.settings.temperature === 'number')
                    ? cfg.settings.temperature : null,
                tools: Array.isArray(cfg.tools) && cfg.tools.length ? cfg.tools : null,
                description: cfg.description || '',
                // Dispatcher routing, as the browser engine reads it (agent form
                // settings). Without these the snapshot ran a dispatcher as an
                // ordinary agent and fanned out to every branch.
                agent_type: cfg.agent_type || '',
                routing_mode: String((cfg.settings && cfg.settings.routing_mode) ?? '').trim(),
                min_confidence: window.DecisionRouting.minConfidence(cfg.settings),
                unclear_branch: String((cfg.settings && cfg.settings.unclear_branch) ?? '').trim(),
                ...snapshotKindFields(n.node_type || n.type, cfg),
            };
        });
        // [from, to, from_port]: a code or playbook node's exit k leaves on port output_k.
        const edges = (g.edges || g.connections || []).map((e) => [String(e.from), String(e.to), String(e.from_port || 'output_1')]);
        if (!nodes.length) throw new Error(`Workflow ${wfId} has no nodes to compile.`);
        return { workflow_id: wfId, name: wf.name || '', nodes, edges };
    }

    /** scripts list per bound skill (read off the local FS) — the snapshot
     * sends these as skill_metadata so /chat exposes run_skill_script. */
    async function collectSkillScripts(graph) {
        const out = {};
        if (!window.skillsFs) return out;
        for (const n of graph.nodes) {
            if (!n.skill || out[n.skill]) continue;
            try { out[n.skill] = await window.skillsFs.listSkillScripts(n.skill) || []; }
            catch (_) { out[n.skill] = []; }
        }
        return out;
    }

    function skillMd(p) {
        const params = p.parameter_schema
            ? '\n## Parameters\n' + Object.entries(p.parameter_schema).map(([k, v]) =>
                `- **${k}** (${(v && v.type) || 'string'})${v && v.default !== undefined ? ` — default: ${JSON.stringify(v.default)}` : ''}${v && v.examples ? ` — examples: ${JSON.stringify(v.examples)}` : ''}`
              ).join('\n') + '\n'
            : '';
        const wfId = workflowIdOf(p);
        const compiled = p.execution && p.execution.mode === 'compiled' ? p.execution : null;
        // L1 dispatcher contract. Interpreted: the skill executes the workflow
        // by reference through the browser engine (edits flow through).
        // Compiled: the skill runs a Python snapshot generated at promotion
        // time in the local Python runner (frozen; edits do NOT flow through).
        // Either way the model composes ONE plain-language instruction and
        // hands it to scripts/run.py via --prompt.
        let howToRun = '';
        if (wfId !== null && compiled) {
            howToRun = `\n## How to run\n\nThis skill runs a COMPILED Pyodide snapshot of workflow #${wfId} — the graph was frozen into \`scripts/run.py\` at promotion time and executes fully in the browser (agent turns via the backend, skills via the worker pool). Later edits to the workflow do NOT affect this skill; re-promote to refresh. No external runner is required.\n\nOn every invocation you MUST:\n1. Compose a single plain-language instruction for the workflow from the user's request, explicitly filling in the parameters documented above (use defaults when the user did not specify one).\n2. Call \`run_skill_script\` with script \`scripts/run.py\` and argv \`["--prompt", "<your composed instruction>"]\`.\n3. The script runs the whole workflow (a multi-agent run can take several minutes; that is normal), writes the final document to /outputs/ and announces it with a "wrote <path>" line — the platform renders that document (HTML or Markdown) for the user automatically.\n4. After it returns: give the user a SHORT 2-3 sentence summary and point to the rendered document. Do NOT re-paste the document body and do NOT invent results before the script returns.\n\nDo NOT attempt to perform the workflow's steps yourself.\n`;
        } else if (wfId !== null) {
            howToRun = `\n## How to run\n\nThis skill executes workflow #${wfId} by reference (edits in the workflow editor flow through automatically).\n\nOn every invocation you MUST:\n1. Compose a single plain-language instruction for the workflow from the user's request, explicitly filling in the parameters documented above (use defaults when the user did not specify one).\n2. Call \`run_skill_script\` with script \`scripts/run.py\` and argv \`["--prompt", "<your composed instruction>"]\`.\n3. The script starts the run and returns immediately; the full results are posted into the conversation automatically when the run completes. Tell the user the workflow is running — do NOT invent or predict results.\n\nDo NOT attempt to perform the workflow's steps yourself — the workflow engine runs them (a run may take several minutes; that is normal).\n`;
        }
        const execLine = compiled ? 'execution: compiled-pyodide\n' : (wfId !== null ? 'execution: interpreted\n' : '');
        return `---\nname: ${p.skill_name}\ndescription: ${String(p.description).replace(/\n/g, ' ')}\nfetches_urls: false\n${execLine}---\n\n# ${p.skill_name}\n\n${p.description}\n${params}${howToRun}\n## Provenance\n\nCreated by skill genesis (${wfId !== null ? (compiled ? 'L1 compiled Pyodide snapshot' : 'L1 workflow dispatcher') : 'L0'}) from ${p.source_ref || 'user material'} on ${new Date().toISOString().slice(0, 10)}.\n\n## Eval queries\n\n\`\`\`json\n${JSON.stringify(p.eval_queries || [], null, 2)}\n\`\`\`\n`;
    }

    /**
     * scripts/run.py for workflow-backed skills: submit the referenced
     * workflow with the composed prompt as its input variables and print the
     * outputs. Runs inside Pyodide — pyfetch + window proxies, same idioms as
     * skill-creator's improve_description.py (incl. asyncio.run and the
     * APP_CONFIG.API_BASE_URL base so PHP/Node backend selection is honored).
     */
    function runPyTemplate(p, wfId) {
        return `#!/usr/bin/env python3
"""Dispatcher for the '${p.skill_name}' skill.

Submits workflow #${wfId} with a caller-composed prompt and relays the
outputs. Generated by skill genesis (L1). The workflow reference is
canonical: edits made in the workflow editor apply automatically.
"""

import argparse
import asyncio
import json
import sys

from js import window

WORKFLOW_ID = ${wfId}


async def _run(prompt: str) -> int:
    # Fire-and-notify: start the run in the browser (full client-skill
    # bridge via the editor's runHeadless) and EXIT so the shared Pyodide
    # runtime is freed — the workflow's own agent skills may need it.
    # The final output is posted into the conversation when the run ends.
    starter = getattr(window, "genesisWorkflowStart", None)
    if starter is None:
        print("WORKFLOW RUN FAILED: genesis runtime not loaded (refresh the app)", file=sys.stderr)
        return 1
    info = json.loads(str(starter(WORKFLOW_ID, prompt)))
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

    /**
     * scripts/run.py for COMPILED workflow skills: a self-contained Pyodide
     * snapshot. The workflow's graph is frozen as JSON and executed by an
     * embedded asyncio engine that runs entirely IN THE BROWSER: agent nodes
     * call the backend /chat (same-origin — no CORS, keys stay server-side),
     * parallel layers via asyncio.gather, bound-skill tool calls through the
     * worker pool (window.chatApp._runViaPool). No external runner required.
     * The final output is returned directly as this script's stdout.
     */
    function pyodideSnapshotRunPy(p, wfId, graph, skillScripts) {
        const graphLit = JSON.stringify(JSON.stringify(graph));
        const scriptsLit = JSON.stringify(JSON.stringify(skillScripts || {}));
        return `#!/usr/bin/env python3
"""Compiled Pyodide snapshot of workflow #${wfId} ('${graph.name || p.skill_name}').

Generated by skill genesis (L1 compiled/pyodide). The graph below is FROZEN
at promotion time — later edits to the workflow do not apply; re-promote to
refresh. Runs fully in the browser: /chat for agent turns, the Pyodide
worker pool for skill tool calls, the page's code worker for code nodes,
the server's playbook endpoint for playbook nodes. Routing follows the
workflow engine: a dispatcher picks one branch, a code or playbook node's
exit picks its children, a failed node stops the chain.
"""

import argparse
import asyncio
import json
import sys

import js
from js import window
from pyodide.ffi import to_js
from pyodide.http import pyfetch

GRAPH = json.loads(${graphLit})
SKILL_SCRIPTS = json.loads(${scriptsLit})
SKILL_NAME = ${JSON.stringify(p.skill_name)}
MAX_ROUNDS = 8
TRIM = 4000


def _api(path):
    base = "/gpt/backend/api/v1"
    try:
        cfg = getattr(window, "APP_CONFIG", None)
        if cfg is not None and getattr(cfg, "API_BASE_URL", None):
            base = str(cfg.API_BASE_URL)
    except Exception:
        pass
    return base.rstrip("/") + path


async def _post_chat(body):
    resp = await pyfetch(
        _api("/chat"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + str(window.authManager.token),
        },
        body=json.dumps(body),
    )
    return json.loads(await resp.string())


async def _run_skill(inp, node):
    """Nested run_skill_script → the worker pool (parallel-safe, off the
    main runtime this snapshot occupies)."""
    chat_app = getattr(window, "chatApp", None)
    if chat_app is None or not hasattr(chat_app, "_runViaPool"):
        return {"success": False,
                "error": "skill bridge unavailable (snapshot must run on the main thread)"}
    dir_name = (inp.get("dir_name") or node.get("skill") or "").strip()
    req = {
        "dirName": dir_name,
        "script": inp.get("script"),
        "argv": inp.get("argv") or [],
        "inputFiles": inp.get("input_files") or None,
        "readOutputs": inp.get("read_outputs") or None,
    }
    try:
        res = await chat_app._runViaPool(to_js(req, dict_converter=js.Object.fromEntries))
        py = res.to_py() if hasattr(res, "to_py") else res
        outs = {}
        for k, v in (py.get("outputs") or {}).items():
            outs[k] = v[:TRIM] if isinstance(v, str) else "[binary output]"
        return {
            "success": (py.get("exitCode") or 0) == 0,
            "output": {
                "exit_code": py.get("exitCode") or 0,
                "stdout": (py.get("stdout") or "")[:TRIM],
                "log_messages": (py.get("stderr") or "")[:TRIM],
                "outputs": outs,
            },
        }
    except Exception as e:
        return {"success": False, "error": str(e)[:500]}


def _name(node):
    return node.get("name") or ("Agent " + node["id"])


def _default_instructions(node):
    """A blank node's role line (twin of _wfDefaultInstructions): it must not
    inherit the chat persona. Also the question a decision model is asked."""
    desc = (node.get("description") or "").strip()
    return ('You are "%s"%s, an agent in the workflow "%s". '
            "Handle the request you receive directly and completely, in the role your name implies."
            % (_name(node), (", " + desc) if desc else "", GRAPH.get("name") or ""))


def _dispatch_prompt(targets):
    return ("## Routing\\n"
            "You are a dispatcher. Your only job is to decide which ONE of these agents should handle the request:\\n"
            + "\\n".join("  - " + t["name"] for t in targets) + "\\n"
            "Read the request, then call the route_to function with target set to that agent's exact name "
            "(optionally add notes). You MUST call route_to — answering in prose does not route the request. "
            "Never call it more than once.")


def _dispatch_tool(targets):
    names = [t["name"] for t in targets]
    return {
        "name": "route_to",
        "description": ("REQUIRED tool to hand the request to exactly one downstream agent. Pick the agent whose "
                        "role matches the request. Available targets: %s. The chosen agent receives the original "
                        "request, plus your notes." % ", ".join(names)),
        "input_schema": {
            "type": "object",
            "properties": {
                "target": {"type": "string", "enum": names,
                           "description": "Name of the agent to route to. MUST be one of the listed values."},
                "notes": {"type": "string",
                          "description": "Optional short note for the target agent (what you understood, what to focus on)."},
            },
            "required": ["target"],
        },
    }


def _routed_prompt(target_name, from_name, notes):
    n = (notes or "").strip()
    return ("## Routed request\\n"
            'The dispatcher "%s" reviewed this request and routed it to you, "%s", '
            'because it falls under your responsibility. Handle it yourself as "%s". '
            "Do not redirect the requester to another department or agent, and do not ask who should handle it."
            % (from_name, target_name, target_name)
            + ("\\nNotes from the dispatcher: " + n if n else ""))


def _resolve_route(calls, targets):
    for c in calls or []:
        if c.get("name") != "route_to":
            continue
        inp = c.get("input") or c.get("arguments") or {}
        want = str(inp.get("target") or "").strip().lower()
        for t in targets:
            if t["name"].strip().lower() == want:
                return {"id": t["id"], "name": t["name"], "notes": str(inp.get("notes") or "").strip()}
    return None


async def _get_json(path):
    try:
        resp = await pyfetch(_api(path), method="GET",
                             headers={"Authorization": "Bearer " + str(window.authManager.token)})
        if not resp.ok:
            return None
        return json.loads(await resp.string())
    except Exception:
        return None


_DECISION_LIST = {}


async def _decision_list():
    """GET /dispatch/providers once per run; None when it cannot be read."""
    if "v" not in _DECISION_LIST:
        j = await _get_json("/dispatch/providers")
        _DECISION_LIST["v"] = None if (j is None or j.get("success") is False) else {
            "default": j.get("default"), "model_only": j.get("model_only") is True}
    return _DECISION_LIST["v"]


async def _routing_key(node):
    """DecisionRouting.effectiveKey: None = the model routes (route_to);
    a key = that decision provider only; "" = unset and the list unreadable."""
    saved = node.get("routing_mode") or ""
    if saved == "llm":
        return None
    lst = await _decision_list()
    if lst is not None and lst["model_only"]:
        return None
    key = saved if saved else (lst["default"] if lst is not None else "")
    return key  # a None default = no decision provider allowed = the model


async def _decision_route(key, node, text, targets):
    """POST /dispatch/route — the server holds the decision-model key."""
    body = {
        "provider": key,
        "request": text,
        "targets": [{"id": t["id"], "name": t["name"]} for t in targets],
        "question": _default_instructions(node),
        "min_confidence": node.get("min_confidence", 0.6),
    }
    try:
        resp = await pyfetch(
            _api("/dispatch/route"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " + str(window.authManager.token),
            },
            body=json.dumps(body),
        )
        try:
            j = json.loads(await resp.string())
        except Exception:
            j = None
        if not resp.ok or not j or j.get("success") is False:
            return {"outcome": "error", "target": None, "confidence": None,
                    "reason": (j and (j.get("message") or j.get("error"))) or ("HTTP %s" % resp.status)}
        return j
    except Exception as e:
        return {"outcome": "error", "target": None, "confidence": None, "reason": str(e)[:300]}


NOT_CLASSIFIED = ("unclear", "low_confidence")


async def _run_dispatcher(node, context, targets):
    """A dispatcher picks ONE branch (twin of the browser engine):
    {"output", "route": {id, name, notes}}, {"output", "halt": True} (a
    decision model did not route: no branch runs), {"output", "unrouted":
    True} (the model did not call route_to: the branches fan out) or
    {"output", "failed": True} (its model call failed: the chain stops)."""
    key = await _routing_key(node)
    if key is None:
        r = await _run_agent(node, context, targets=targets)
        if not r.get("ok", True):
            return {"output": r["text"], "failed": True}
        if "route" in r:
            route = r["route"]
            notes = route.get("notes") or ""
            return {"output": context + ("\\n\\n## Dispatcher notes\\n" + notes if notes else ""), "route": route}
        return {"output": "Error: dispatcher did not route the request. Expected route_to with target in [%s]."
                          % ", ".join(t["name"] for t in targets), "unrouted": True}
    jr = ({"outcome": "unavailable", "target": None, "confidence": None,
           "reason": "could not read the decision providers"}
          if key == "" else await _decision_route(key, node, context, targets))
    hit = None
    if jr.get("outcome") == "routed" and jr.get("target"):
        tid = str(jr["target"].get("id"))
        tname = jr["target"].get("name")
        hit = (next((t for t in targets if t["id"] == tid), None)
               or next((t for t in targets if t["name"] == tname), None))
    if hit is None and jr.get("outcome") in NOT_CLASSIFIED and node.get("unclear_branch"):
        hit = next((t for t in targets if t["name"] == node["unclear_branch"]), None)
    if hit is not None:
        # A decision model writes no notes: the child gets the dispatcher's input alone.
        return {"output": context, "route": {"id": hit["id"], "name": hit["name"], "notes": ""}}
    who = key or "decision model"
    why = "%s: %s" % (jr.get("outcome"), jr.get("reason") or "no reason given")
    label = "Not classified" if jr.get("outcome") in NOT_CLASSIFIED else "Error"
    return {"output": '%s: dispatcher "%s" did not route the request (%s: %s).' % (label, _name(node), who, why),
            "halt": True}


async def _run_agent(node, context, targets=None, routed_by=None):
    """One agent node = one /chat conversation, looping tool rounds until
    the model returns final text (mirrors the browser engine's chat-unit).
    Returns {"ok", "text"} (ok False = the node failed: the chain stops),
    or, with targets (an LLM dispatcher, which is offered route_to),
    {"route": ...} once the model calls it."""
    body_base = {
        "provider": node.get("provider") or "openai",
        "streaming": False,
        "verification_enabled": False,
        "compare_enabled": False,
    }
    if node.get("model"):
        body_base["model"] = node["model"]
    # Node instructions go in as the SYSTEM PROMPT (full authority) — same
    # as the browser engine — not concatenated into the user message.
    instructions = (node.get("instructions") or "").strip() or _default_instructions(node)
    if routed_by:
        instructions += "\\n\\n" + _routed_prompt(_name(node), routed_by["from"], routed_by["notes"])
    if targets:
        instructions += "\\n\\n" + _dispatch_prompt(targets)
        body_base["client_tools"] = [_dispatch_tool(targets)]
    body_base["system_prompt"] = instructions
    if node.get("max_tokens"):
        body_base["max_tokens"] = node["max_tokens"]
    if node.get("temperature") is not None:
        body_base["temperature"] = node["temperature"]
    if node.get("tools"):
        body_base["tools"] = node["tools"]
    if node.get("skill"):
        body_base["skill_metadata"] = {
            "dir_name": node["skill"],
            "scripts": SKILL_SCRIPTS.get(node["skill"]) or ["scripts/run.py"],
        }
    message = context
    history = []
    for _ in range(MAX_ROUNDS):
        body = dict(body_base)
        body["message"] = message
        body["conversation_history"] = history
        try:
            r = await _post_chat(body)
        except Exception as e:
            return {"ok": False, "text": "Error: " + str(e)[:400]}
        if r.get("success") is False:
            return {"ok": False, "text": "Error: " + str(r.get("error") or "chat call failed")[:400]}
        if r.get("pending_client_tool_call"):
            calls = r.get("pending_tool_calls") or []
            if targets and any(c.get("name") == "route_to" for c in calls):
                route = _resolve_route(calls, targets)
                if route is not None:
                    return {"route": route}
                return {"ok": True, "text": ""}  # route_to with no known target: not routed
            if message:
                history.append({"role": "user", "content": message})
            history.append({
                "role": "assistant",
                "content": r.get("text") or "",
                "tool_calls": [
                    {"id": c.get("id"), "name": c.get("name"), "input": c.get("input") or {}}
                    for c in calls
                ],
            })
            for c in calls:
                result = await _run_skill(c.get("input") or {}, node)
                history.append({
                    "role": "tool",
                    "tool_call_id": c.get("id"),
                    "name": c.get("name") or "run_skill_script",
                    "content": json.dumps(result),
                })
            message = ""
            continue
        return {"ok": True, "text": r.get("text") or ""}
    return {"ok": False, "text": "Error: did not finish within %d rounds" % MAX_ROUNDS}


def _children(nid):
    """Every child of a node, edge order, once each."""
    out = []
    for e in GRAPH["edges"]:
        if e[0] == nid and e[1] not in out:
            out.append(e[1])
    return out


def _exit_children(nid, exits, exit_name):
    """The children on one exit's port: exit k leaves on output_k (twin of CodeNode.targetsForExit)."""
    if exit_name not in exits:
        return []
    port = "output_%d" % (exits.index(exit_name) + 1)
    return [e[1] for e in GRAPH["edges"] if e[0] == nid and len(e) > 2 and e[2] == port]


def _targets(nid, nodes):
    """A dispatcher's branches: its downstream nodes other than Start/Output, in edge order."""
    return [{"id": c, "name": _name(nodes[c])} for c in _children(nid)
            if c in nodes and nodes[c]["type"] not in ("start", "output")]


def _skip_set(unchosen, from_id, nodes, incoming):
    """The unchosen branches plus what is reachable only through them. The
    chooser's links to the unchosen are dead, its other links live (twin of
    _wfSkipSet / DispatchRouting::skipSet)."""
    unchosen = set(unchosen)
    skipped = set()
    grew = True
    while grew:
        grew = False
        for nid in nodes:
            if nid in skipped:
                continue
            ups = incoming[nid]
            if ups and all(u in skipped or (u == from_id and nid in unchosen) for u in ups):
                skipped.add(nid)
                grew = True
    return skipped


def _failure_summary(name, output):
    """The run's answer when a node failed: "<name> failed: <its first error line>" (twin of CodeNode.failureSummary)."""
    first = next((l.strip() for l in str(output or "").split("\\n") if l.strip()), "")
    line = first[len("Error:"):].strip() if first.startswith("Error:") else first
    return "%s failed: %s" % (name, line) if line else "%s failed" % name


def _is_stop(text):
    """The reply's last non-empty line when it starts with STOP: (twin of NodeEnvelope.isStop)."""
    lines = [l.strip() for l in str(text or "").split("\\n") if l.strip()]
    return lines[-1] if lines and lines[-1].startswith("STOP:") else None


def _parents_for(nid, nodes, incoming, outputs, seen=None):
    """The parents that ran, as the code harness wants them; a dispatcher
    parent stands for its own parents (twin of CodeNode.parentsFor)."""
    seen = set() if seen is None else seen
    res = []
    for u in incoming[nid]:
        if nodes[u].get("agent_type") == "dispatcher":
            if u not in seen:
                seen.add(u)
                res.extend(_parents_for(u, nodes, incoming, outputs, seen))
            continue
        text = outputs.get(u)
        if not text:
            continue
        start = nodes[u]["type"] == "start"
        res.append({"id": u, "name": "start" if start else (nodes[u].get("name") or "node_" + u),
                    "text": str(text), "start": start})
    return res


def _first_parent_text(nid, nodes, incoming, outputs):
    for u in incoming[nid]:
        out = outputs.get(u)
        if not out:
            continue
        if nodes[u]["type"] == "start":
            return out
        return "## " + _name(nodes[u]) + "\\n" + out
    return None


def _bridge():
    b = getattr(window, "genesisSnapshot", None)
    if b is None:
        raise RuntimeError("genesis runtime not loaded (refresh the app)")
    return b


async def _run_code(run_id, node, parents, prompt):
    """A code node runs in the page's code worker, as on the canvas."""
    req = {"node": node, "parents": parents, "prompt": prompt, "workflow_id": GRAPH.get("workflow_id")}
    try:
        return json.loads(str(await _bridge().runCode(run_id, json.dumps(req))))
    except Exception as e:
        return {"ok": False, "error": "CodeNodeError: " + str(e)[:400]}


async def _run_playbook(node, ctx, parent_text):
    """A playbook node runs on the server's playbook endpoint; its gates open in the page."""
    req = {"node_config": node.get("playbook_config") or {}, "prompt": ctx, "parent_text": parent_text,
           "workflow_id": GRAPH.get("workflow_id")}
    try:
        return json.loads(str(await _bridge().runPlaybook(json.dumps(req))))
    except Exception as e:
        return {"success": False, "output": "Error: " + str(e)[:400], "exit": "failed"}


async def _run_graph(prompt):
    nodes = {n["id"]: n for n in GRAPH["nodes"]}
    incoming = {nid: [e[0] for e in GRAPH["edges"] if e[1] == nid] for nid in nodes}
    outputs = {}
    routed_by = {}   # target id → {from, notes} once a dispatcher chose it
    results = {}     # node id → (kind, result) of this round
    done = set()
    for n in GRAPH["nodes"]:
        if n["type"] == "start":
            outputs[n["id"]] = prompt
            done.add(n["id"])
    remaining = set(nodes) - done
    run_id = None
    if any(n["type"] == "code" for n in GRAPH["nodes"]):
        run_id = _bridge().begin()

    def _skip(ids, output_text=""):
        for s in ids:
            if s in done:
                continue
            outputs[s] = output_text if (output_text and nodes[s]["type"] == "output") else ""
            done.add(s)
            remaining.discard(s)

    def _stop_after(failed_id, summary):
        """A failed node stops the chain: every node reachable from it is
        skipped, and an Output cut off carries the summary (twin of _wfStopAfter)."""
        seen = {failed_id}
        walk = _children(failed_id)
        reach = []
        while walk:
            s = walk.pop()
            if s in seen:
                continue
            seen.add(s)
            walk.extend(_children(s))
            reach.append(s)
        _skip(reach, summary)

    def _route_exit(nid, exits, exit_name):
        """Only the children on the exit taken run (an exit with no link ends that branch)."""
        chosen = _exit_children(nid, exits, exit_name)
        _skip(_skip_set([c for c in _children(nid) if c not in chosen], nid, nodes, incoming))

    while remaining:
        ready = [nid for nid in remaining if all(u in done for u in incoming[nid])]
        if not ready:
            break  # cycle or orphan

        async def _run_one(nid):
            n = nodes[nid]
            parts = []
            raws = []
            for u in incoming[nid]:
                o = outputs.get(u, "")
                if not o:
                    continue
                raws.append(o)
                parts.append(o if nodes[u]["type"] == "start"
                             else "## " + (nodes[u].get("name") or u) + "\\n" + o)
            ctx = "\\n\\n".join(parts) or prompt
            if n["type"] == "output":
                # Single feeder → pass the document through RAW (no fan-in
                # label header polluting the final HTML/Markdown).
                outputs[nid] = raws[0] if len(raws) == 1 else ctx
                return
            if n["type"] == "code":
                r = await _run_code(run_id, n, _parents_for(nid, nodes, incoming, outputs), prompt)
                results[nid] = ("code", r)
                outputs[nid] = (r.get("output_text") or "") if r.get("ok") else "Error: " + (r.get("error") or "")
                return
            if n["type"] == "playbook":
                r = await _run_playbook(n, ctx, _first_parent_text(nid, nodes, incoming, outputs))
                results[nid] = ("playbook", r)
                outputs[nid] = r.get("output") or ""
                return
            targets = _targets(nid, nodes) if n.get("agent_type") == "dispatcher" else []
            if targets:
                res = await _run_dispatcher(n, ctx, targets)
                results[nid] = ("dispatch", res)
                outputs[nid] = res["output"]
                return
            r = await _run_agent(n, ctx, routed_by=routed_by.get(nid))
            results[nid] = ("agent", r)
            outputs[nid] = r.get("text") or ""

        await asyncio.gather(*[_run_one(nid) for nid in ready])
        for nid in ready:
            done.add(nid)
            remaining.discard(nid)
        for nid in ready:
            if nid not in results:
                continue
            kind, r = results.pop(nid)
            name = _name(nodes[nid])
            if kind == "code":
                # A failed code node stops the chain; else only the exit taken runs.
                if not r.get("ok"):
                    _stop_after(nid, _failure_summary(name, outputs[nid]))
                else:
                    _route_exit(nid, nodes[nid].get("exits") or ["next"], r.get("route"))
            elif kind == "playbook":
                exits = nodes[nid].get("exits") or []
                if exits:
                    # done / failed route like a code node's exits.
                    _route_exit(nid, exits, r.get("exit") or ("done" if r.get("success") else "failed"))
                elif not r.get("success"):
                    _stop_after(nid, _failure_summary(name, outputs[nid]))
            elif kind == "dispatch":
                if r.get("failed"):
                    _stop_after(nid, _failure_summary(name, outputs[nid]))
                elif r.get("route"):
                    # Only the chosen branch runs.
                    chosen = r["route"]["id"]
                    routed_by[chosen] = {"from": name, "notes": r["route"].get("notes") or ""}
                    _skip(_skip_set([c for c in _children(nid) if c != chosen], nid, nodes, incoming))
                elif r.get("halt"):
                    # A decision model did not route: none of its branches run,
                    # and an Output cut off carries the "did not route" message.
                    _skip(_skip_set(_children(nid), nid, nodes, incoming), r["output"])
                # unrouted (the model did not call route_to): the branches fan out.
            else:
                # A node fails on a failed turn or a reply whose last line starts with STOP:.
                stop = _is_stop(outputs[nid]) if r.get("ok") else None
                if not r.get("ok") or stop:
                    _stop_after(nid, _failure_summary(name, stop or outputs[nid]))
    if run_id is not None:
        _bridge().end(run_id)
    out_id = next((n["id"] for n in GRAPH["nodes"] if n["type"] == "output"), None)
    return outputs.get(out_id) or json.dumps(
        {nodes[k].get("name") or k: v for k, v in outputs.items()}, ensure_ascii=False)


def _looks_html(text):
    s = text.lstrip().lower()
    return s.startswith("<!doctype") or s.startswith("<html")


def main():
    ap = argparse.ArgumentParser(description="Run the compiled workflow snapshot.")
    ap.add_argument("--prompt", required=True,
                    help="Full plain-language instruction for the workflow run")
    args = ap.parse_args()
    final = asyncio.run(_run_graph(args.prompt))
    text = final if isinstance(final, str) else str(final)

    # Persist the workflow's OUTPUT DOCUMENT to /outputs/ and announce it
    # with a "wrote <path>" line: the platform reads announced files back
    # into the tool result and renders HTML/Markdown in the document pane —
    # the user sees the real document, not just the model's summary of it.
    import time as _time
    ext = "html" if _looks_html(text) else "md"
    out_path = "/outputs/%s_%s.%s" % (SKILL_NAME, _time.strftime("%Y-%m-%d_%H%M%S"), ext)
    try:
        with open(out_path, "w", encoding="utf-8") as f:
            f.write(text)
        print("wrote %s" % out_path)
    except Exception as e:
        print("could not write output document: %s" % e, file=sys.stderr)

    head = text[:1500]
    print(head)
    if len(text) > 1500:
        print("...[document continues — the full version is rendered for the user "
              "from %s; do NOT re-paste it]" % out_path)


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

        // Compiled: freeze the graph FIRST — if snapshot generation fails,
        // no half-built skill folder is left behind. The snapshot IS run.py:
        // a self-contained Pyodide program (graph JSON + asyncio engine)
        // that runs in the browser — no external runner involved.
        let snapshotPy = null;
        if (compiled) {
            const graph = await fetchWorkflowGraphSnapshot(wfId);
            const skillScripts = await collectSkillScripts(graph);
            snapshotPy = pyodideSnapshotRunPy(p, wfId, graph, skillScripts);
        }

        // Through skillsFs: the folder, or the skill store (a new skill there is private).
        const files = { 'SKILL.md': skillMd(p) };
        if (wfId !== null) files['scripts/run.py'] = compiled ? snapshotPy : runPyTemplate(p, wfId);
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

    window.genesisSystem = { showProposal, buildOne, dismiss, busy };
    window.__GENESIS_TEST__ = { pyodideSnapshotRunPy, fetchWorkflowGraphSnapshot };
})();
