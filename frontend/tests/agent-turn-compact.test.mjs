import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const AgentTurn = createRequire(import.meta.url)('../assets/js/agent-turn.js');
const STAND = (kb) => `… [${kb} KB omitted: shown in an earlier round; run the call again if you need it]`;

const round = (n, content, args = '{}', extra = {}) => [
    { role: 'assistant', content: 'text' + n, reasoning_content: 'why' + n,
      tool_calls: [{ id: 'c' + n, type: 'function', function: { name: 'run_skill_script', arguments: args }, thought_signature: 'sig' + n }], ...extra },
    { role: 'tool', tool_call_id: 'c' + n, name: 'run_skill_script', content },
];
const big = (n) => 'x'.repeat(n);

test('the last 3 rounds are kept whole, older large results shortened', () => {
    const h = [{ role: 'user', content: 'go' }];
    for (let i = 1; i <= 5; i++) h.push(...round(i, String(i).repeat(10000)));
    const r = AgentTurn.compactForSend(h);
    assert.equal(r.compacted, 2);
    for (const idx of [2, 4]) {                     // tool turns of rounds 1-2
        const c = r.history[idx].content;
        assert.equal(c, h[idx].content.slice(0, 300) + STAND(10));
    }
    assert.deepEqual(r.history.slice(5), h.slice(5));
    assert.ok(r.sentChars < r.fullChars);
});

test('skill-script JSON stays JSON', () => {
    const res = JSON.stringify({ success: true, output: { exit_code: 0, stdout: big(9000), log_messages: '', outputs: {} } });
    const h = [...round(1, res), ...round(2, 'a'), ...round(3, 'b'), ...round(4, 'c')];
    const c = JSON.parse(AgentTurn.compactForSend(h).history[1].content);
    assert.equal(c.success, true);
    assert.equal(c.output.exit_code, 0);
    assert.equal(c.output.stdout, big(300) + STAND(9));
});

test('old input_files are shortened, arguments stay JSON', () => {
    const args = JSON.stringify({ script: 'scripts/place.py', argv: ['-i', '/scratch/answer.json'], input_files: { '/scratch/answer.json': big(6000) } });
    const h = [...round(1, 'ok', args), ...round(2, 'a'), ...round(3, 'b'), ...round(4, 'c')];
    const a = JSON.parse(AgentTurn.compactForSend(h).history[0].tool_calls[0].function.arguments);
    assert.equal(a.script, 'scripts/place.py');
    assert.deepEqual(a.argv, ['-i', '/scratch/answer.json']);
    assert.equal(a.input_files['/scratch/answer.json'], '[6 KB sent in an earlier round]');
});

test('short results, ids, names, signatures, reasoning and user turns are untouched', () => {
    const h = [{ role: 'user', content: big(5000) }, ...round(1, 'short'), ...round(2, big(5000)), ...round(3, 'b'), ...round(4, 'c'), ...round(5, 'd')];
    const r = AgentTurn.compactForSend(h).history;
    assert.deepEqual(r[0], h[0]);
    assert.deepEqual(r[1], h[1]);
    assert.deepEqual(r[2], h[2]);
    assert.deepEqual(r[3], h[3]);
    assert.equal(r[4].tool_call_id, 'c2');
    assert.equal(r[4].name, 'run_skill_script');
    assert.notEqual(r[4].content, h[4].content);
});

test('three rounds or fewer: unchanged', () => {
    const h = [{ role: 'user', content: 'go' }, ...round(1, big(9000)), ...round(2, big(9000)), ...round(3, big(9000))];
    const r = AgentTurn.compactForSend(h);
    assert.deepEqual(r.history, h);
    assert.equal(r.compacted, 0);
});

test('the input is not mutated', () => {
    const h = [];
    for (let i = 1; i <= 5; i++) h.push(...round(i, big(9000), JSON.stringify({ input_files: { f: big(5000) } })));
    const copy = JSON.parse(JSON.stringify(h));
    AgentTurn.compactForSend(h);
    assert.deepEqual(h, copy);
});

test('old arguments that cannot be shortened per string become a JSON stub', () => {
    const args = JSON.stringify({ items: Array.from({ length: 300 }, (_, i) => 'item' + i) });
    assert.ok(args.length > 2000);
    const h = [...round(1, 'ok', args), ...round(2, 'a'), ...round(3, 'b'), ...round(4, 'c')];
    const a = JSON.parse(AgentTurn.compactForSend(h).history[0].tool_calls[0].function.arguments);
    assert.match(a._omitted, /^\[\d+ KB sent in an earlier round\]$/);
});

test('ids reused in every round: only the old rounds are shortened', () => {
    const h = [];
    for (let i = 1; i <= 5; i++) {
        const r = round(i, big(9000));
        r[0].tool_calls[0].id = 'call_0'; r[1].tool_call_id = 'call_0';
        h.push(...r);
    }
    const r = AgentTurn.compactForSend(h);
    assert.equal(r.compacted, 2);
    assert.deepEqual(r.history.slice(4), h.slice(4));
    assert.notEqual(r.history[1].content, h[1].content);
    assert.notEqual(r.history[3].content, h[3].content);
});
