/**
 * Shared agent turn-loop helpers. ONE place for the provider-correct
 * tool-round continuation format so chat AND the workflow build identical
 * conversation_history — no drift, no per-surface provider bugs (this is what
 * fixed Gemini: thought_signature must be echoed back on the replayed turn).
 */
(function () {
    'use strict';

    const AgentTurn = {
        /**
         * Build the assistant tool-use turn + the role:'tool' result turns for
         * one completed round of tool calls. Standard multi-tool protocol that
         * works across Anthropic (content blocks), OpenAI (tool_calls array) and
         * Gemini (functionCall/functionResponse — needs the per-call
         * thought_signature preserved and the function name on each tool turn).
         *
         * @param {Array<{call:{id:string,name:string,input:*,thought_signature?:string}, toolResultPayload:*}>} results
         * @param {string} assistantText  text the model emitted alongside the calls
         * @returns {{assistantTurn:object, toolResultTurns:object[]}}
         */
        buildToolRoundTurns(results, assistantText, assistantReasoning = '') {
            const list = Array.isArray(results) ? results : [];
            const assistantToolCalls = list.map(({ call }) => ({
                id: call.id,
                type: 'function',
                function: {
                    name: call.name,
                    arguments: (typeof call.input === 'string') ? call.input : JSON.stringify(call.input || {}),
                },
                // Gemini 2.5+ requires this opaque per-call signature to be
                // preserved when the tool_use turn is replayed. Others ignore it.
                ...(call.thought_signature ? { thought_signature: call.thought_signature } : {}),
            }));
            const toolResultTurns = list.map(({ call, toolResultPayload }) => ({
                role: 'tool',
                tool_call_id: call.id,
                name: call.name, // Gemini matches functionResponse by name
                content: (typeof toolResultPayload === 'string') ? toolResultPayload : JSON.stringify(toolResultPayload),
            }));
            return {
                // reasoning_content: DeepSeek thinking mode must see it again on the replay.
                assistantTurn: { role: 'assistant', content: assistantText || '', tool_calls: assistantToolCalls,
                    ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}) },
                toolResultTurns,
            };
        },

        /**
         * The history a workflow node sends: the last `keepRounds` tool rounds whole, older rounds with large
         * tool results and large call arguments (e.g. input_files) in short form, so a node that loops over many
         * items does not re-send every earlier item's bundle each round. Returns a new array; the input is not
         * touched. User turns, assistant text, ids, names, signatures and reasoning are never changed.
         */
        compactForSend(history, { keepRounds = 3, maxChars = 2000 } = {}) {
            const src = Array.isArray(history) ? history : [];
            const HEAD = 300;
            const kb = (n) => Math.ceil(n / 1024);
            const headOf = (str) => str.slice(0, HEAD);
            const shortResult = (str) => headOf(str) + `… [${kb(str.length)} KB omitted: shown in an earlier round; run the call again if you need it]`;
            const shortArg = (str) => `[${kb(str.length)} KB sent in an earlier round]`;
            const walk = (v, fn) => {
                if (typeof v === 'string') return v.length > maxChars ? fn(v) : v;
                if (Array.isArray(v)) return v.map(x => walk(x, fn));
                if (v && typeof v === 'object') {
                    const o = {};
                    for (const k of Object.keys(v)) o[k] = walk(v[k], fn);
                    return o;
                }
                return v;
            };
            const shorten = (str, fn, whole) => {
                if (typeof str !== 'string' || str.length <= maxChars) return str;
                try {
                    const parsed = JSON.parse(str);
                    if (parsed && typeof parsed === 'object') {
                        const out = JSON.stringify(walk(parsed, fn));
                        if (out.length < str.length) return out;
                    }
                } catch (e) { /* not JSON: shorten as plain text */ }
                return whole(str);
            };
            // Call arguments must stay valid JSON: shorten big strings, else a JSON stub.
            const shortArgs = (str) => {
                if (typeof str !== 'string' || str.length <= maxChars) return str;
                try {
                    const parsed = JSON.parse(str);
                    if (parsed && typeof parsed === 'object') {
                        const out = JSON.stringify(walk(parsed, shortArg));
                        if (out.length <= maxChars) return out;
                    }
                } catch (e) { /* fall through to the stub */ }
                return JSON.stringify({ _omitted: shortArg(str) });
            };
            const isRound = (t) => t && t.role === 'assistant' && Array.isArray(t.tool_calls) && t.tool_calls.length > 0;
            const roundIdx = [];
            src.forEach((t, i) => { if (isRound(t)) roundIdx.push(i); });
            const oldRounds = roundIdx.slice(0, Math.max(0, roundIdx.length - keepRounds));
            const oldAssistant = new Set(oldRounds);
            const size = (t) => (typeof t.content === 'string' ? t.content.length : 0)
                + (Array.isArray(t.tool_calls) ? t.tool_calls.reduce((n, c) => n + String(c.function?.arguments || '').length, 0) : 0);
            let fullChars = 0, sentChars = 0, compacted = 0;
            const changedRounds = new Set();
            // Tool turns belong to the round of the assistant turn before them (ids may repeat across rounds).
            let curRound = -1;
            const out = src.map((t, i) => {
                fullChars += size(t);
                let r = t;
                if (!t || t.role !== 'tool') curRound = oldAssistant.has(i) ? i : -1;
                if (oldAssistant.has(i)) {
                    const calls = t.tool_calls.map(c => {
                        const a = shortArgs(c.function?.arguments);
                        return a === c.function?.arguments ? c : { ...c, function: { ...c.function, arguments: a } };
                    });
                    if (calls.some((c, k) => c !== t.tool_calls[k])) { r = { ...t, tool_calls: calls }; changedRounds.add(i); }
                } else if (t && t.role === 'tool' && curRound >= 0) {
                    const c = shorten(t.content, shortResult, shortResult);
                    if (c !== t.content) { r = { ...t, content: c }; changedRounds.add(curRound); }
                }
                sentChars += size(r);
                return r;
            });
            compacted = changedRounds.size;
            return { history: out, compacted, sentChars, fullChars, keptRounds: keepRounds };
        },

        /**
         * The turn's rounds so far plus this one (a new array): what a follow-up replays after the user
         * message, so the model keeps every earlier result of the same turn, not only the last round.
         */
        appendRound(turnRounds, results, assistantText, assistantReasoning = '') {
            const { assistantTurn, toolResultTurns } =
                AgentTurn.buildToolRoundTurns(results, assistantText, assistantReasoning);
            return [...(Array.isArray(turnRounds) ? turnRounds : []), assistantTurn, ...toolResultTurns];
        },
    };

    if (typeof window !== 'undefined') window.AgentTurn = AgentTurn;
    if (typeof module === 'object' && module.exports) module.exports = AgentTurn;
})();
