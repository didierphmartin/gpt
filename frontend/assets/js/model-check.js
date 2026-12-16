/**
 * Models checked before a run (spec docs/superpowers/specs/2026-12-15-model-preflight-design.md).
 * Every agent node the run reaches is checked against GET /providers, its provider and model resolved as the run
 * resolves them (_runNodeAsChatUnit): provider = agent_provider || provider || 'openai', model = model || null.
 * Nothing is ever replaced: problems refuse the run and show on the node; the form offers the closest model.
 * Every text names the model and the provider it comes from.
 */
(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.ModelCheck = api;
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const COPILOT = 'copilot';
    const COPILOT_OFF = "GitHub Copilot isn't connected. Connect it in Settings → AI models.";   // CopilotAccess::NOT_CONNECTED
    const NONE = 'No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.';

    // An LLM node: an agent (canvas name agent_<id>, data.type 'agent'; a used workflow's node named 'agent') or an
    // unconfigured template, which runs on the default model. Not a twin step, ingestion, realtime or any other kind.
    const LLM_TYPES = ['agent', 'agent-template'];
    const isAgent = (_id, node) => LLM_TYPES.includes(String(node?.data?.type || String(node?.name || '').replace(/_\d+$/, '')));
    const providerOf = (d) => String(d.agent_provider || d.provider || 'openai');
    const modelText = (m) => (m ? `model "${m}"` : 'the default model');

    /**
     * Whether the run calls this node's LLM. On keys a dispatcher with a decision routing mode, or none set (the first
     * decision provider the plan allows), may route without it; only routing_mode 'llm' is sure to call it.
     */
    function usesLlm(d, onCopilot) {
        // On Copilot every dispatcher routes with its own model (there are no decision models there).
        if (d.agent_type !== 'dispatcher' || onCopilot) return true;
        const mode = d.settings?.routing_mode;
        return mode === 'llm';
    }

    /**
     * The problems of a run, global ones first. `providers` is the /providers list, or null when it could not be
     * read (nothing is checked then). `reached` limits the check to those ids; `nameOf(id, node)` names a node;
     * `isLlmNode(id, node)` says which nodes call an LLM (the editor passes its own node kinds).
     */
    function problems(nodes, providers, { reached = null, nameOf = null, isLlmNode = isAgent } = {}) {
        if (!Array.isArray(providers)) return [];
        const copilot = providers.find((p) => p && p.name === COPILOT) || null;
        const onCopilot = !!copilot;
        const agents = [];
        for (const [id, node] of Object.entries(nodes || {})) {
            if (reached && !reached.has(String(id))) continue;
            if (!isLlmNode(String(id), node)) continue;
            const d = node.data || {};
            if (!usesLlm(d, onCopilot)) continue;
            agents.push({ id: String(id), name: nameOf ? nameOf(String(id), node) : String(d.agent_name || d.name || `Agent ${id}`),
                provider: providerOf(d), model: d.model ? String(d.model) : null });
        }
        const out = [];
        const offline = onCopilot ? !copilot.available : !providers.some((p) => p && p.available);
        if (offline) {
            out.push({ id: null, name: null, kind: onCopilot ? 'copilot-off' : 'none', provider: null, model: null });
            for (const a of agents) out.push({ ...a, kind: 'needs' });
            return out;
        }
        for (const a of agents) {
            if (onCopilot) {
                if (a.model && !(copilot.supported_models || []).includes(a.model)) out.push({ ...a, kind: 'model' });
            } else {
                // Listed but not available. A provider absent from the list is not refused: the role package may hide
                // one that chat still runs.
                const entry = providers.find((p) => p && p.name === a.provider);
                if (entry && !entry.available) out.push({ ...a, kind: 'provider' });
            }
        }
        return out;
    }

    function line(p) {
        switch (p.kind) {
            case 'copilot-off': return COPILOT_OFF;
            case 'none': return NONE;
            case 'needs': return `${p.name}: needs ${modelText(p.model)} from ${p.provider}.`;
            case 'model': return `${p.name}: ${modelText(p.model)} from ${p.provider} is not in your GitHub Copilot plan.`;
            case 'provider': return `${p.name}: ${modelText(p.model)} from ${p.provider}: ${p.provider} is not connected. Add its key in Settings → AI models, or choose another provider.`;
            default: return '';
        }
    }

    const refusal = (list) => (list && list.length ? ["This workflow can't run yet:", ...list.map((p) => `- ${line(p)}`)].join('\n') : '');

    /** The plan's model closest to `model`: longest shared prefix (3+ characters); a tie or no match goes to `pick`. */
    function closest(model, plan, pick) {
        const models = Array.isArray(plan) ? plan : [];
        const fallback = models.includes(pick) ? pick : (models[0] || '');
        const m = String(model || '');
        let best = 0, tied = [];
        for (const c of models) {
            let n = 0;
            while (n < m.length && n < c.length && m[n] === c[n]) n++;
            if (n > best) { best = n; tied = [c]; } else if (n === best) tied.push(c);
        }
        if (best < 3) return fallback;
        return tied.includes(pick) ? pick : tied[0];
    }

    const WARN_KEY = { model: 'notInPlan', provider: 'notConnected', needs: 'noModel' };
    /** The canvas warning for a node problem: an i18n key under workflow.modelCheck and its vars. */
    const nodeWarning = (p) => (WARN_KEY[p.kind]
        ? { key: `workflow.modelCheck.${WARN_KEY[p.kind]}`, vars: { model: p.model || '', provider: p.provider } } : null);

    return { problems, line, refusal, closest, nodeWarning, COPILOT_OFF, NONE };
});
