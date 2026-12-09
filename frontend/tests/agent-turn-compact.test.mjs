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

test('the results of the last 2 rounds are kept whole, older large results shortened', () => {
    const h = [{ role: 'user', content: 'go' }];
    for (let i = 1; i <= 5; i++) h.push(...round(i, String(i).repeat(10000)));
    const r = AgentTurn.compactForSend(h);
    assert.equal(r.compacted, 3);
    for (const idx of [2, 4, 6]) {                  // tool turns of rounds 1-3
        const c = r.history[idx].content;
        assert.equal(c, h[idx].content.slice(0, 300) + STAND(10));
    }
    assert.deepEqual(r.history.slice(7), h.slice(7));
    assert.ok(r.sentChars < r.fullChars);
});

test('skill-script JSON stays JSON', () => {
    const res = JSON.stringify({ success: true, output: { exit_code: 0, stdout: big(9000), log_messages: '', outputs: {} } });
    const h = [...round(1, res), ...round(2, 'a'), ...round(3, 'b')];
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
    const h = [{ role: 'user', content: big(5000) }, ...round(1, 'short'), ...round(2, big(5000)), ...round(3, 'b'), ...round(4, 'c')];
    const r = AgentTurn.compactForSend(h).history;
    assert.deepEqual(r[0], h[0]);
    assert.deepEqual(r[1], h[1]);
    assert.deepEqual(r[2], h[2]);
    assert.deepEqual(r[3], h[3]);
    assert.equal(r[4].tool_call_id, 'c2');
    assert.equal(r[4].name, 'run_skill_script');
    assert.notEqual(r[4].content, h[4].content);
});

test('two rounds or fewer, small arguments: unchanged', () => {
    const h = [{ role: 'user', content: 'go' }, ...round(1, big(9000)), ...round(2, big(9000))];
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
    const h = [...round(1, 'ok', args), ...round(2, 'a')];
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
    assert.equal(r.compacted, 3);
    assert.deepEqual(r.history.slice(6), h.slice(6));
    assert.notEqual(r.history[1].content, h[1].content);
    assert.notEqual(r.history[5].content, h[5].content);
});

test('a translate loop: the bundle stays for the round that answers it, the written code only for its own round', () => {
    // round 1: next.py -> big bundle; round 2: place.py with big code -> short result; round 3: next.py -> big bundle
    const code = JSON.stringify({ script: 'scripts/place.py', argv: ['-i', '/scratch/a.json'], input_files: { '/scratch/a.json': big(8000) } });
    const h = [{ role: 'user', content: 'go' }, ...round(1, big(9000)), ...round(2, 'PLACED', code), ...round(3, big(9000))];
    const r = AgentTurn.compactForSend(h).history;
    assert.notEqual(r[2].content, h[2].content);                 // round 1 bundle: answered, shortened
    const a = JSON.parse(r[3].tool_calls[0].function.arguments);  // round 2 code: placed, shortened
    assert.equal(a.input_files['/scratch/a.json'], '[8 KB sent in an earlier round]');
    assert.equal(r[4].content, 'PLACED');
    assert.deepEqual(r.slice(5), h.slice(5));                      // round 3 whole
});

test('a refused place: the bundle and the refused code stay whole to write the fix', () => {
    const code = JSON.stringify({ input_files: { '/scratch/a.json': big(8000) } });
    const h = [{ role: 'user', content: 'go' }, ...round(1, big(9000)), ...round(2, 'PLACE_REFUSED: bad', code)];
    const r = AgentTurn.compactForSend(h).history;
    assert.deepEqual(r, h);
});

// The prompt cache reads a request's prefix only when it is byte-identical to the previous request's: what was sent
// stays as it was sent, and older rounds are shortened in one pass only when that saves enough to be worth a new
// cache write.
const prefixOf = (a, b) => b.slice(0, a.length).every((t, i) => JSON.stringify(t) === JSON.stringify(a[i]));

test('a translate loop sends each call with the previous call as its prefix, until a pass saves enough', () => {
    const code = JSON.stringify({ input_files: { '/scratch/a.json': big(8000) } });
    const h = [{ role: 'user', content: 'go' }, ...round(1, big(60000)), ...round(2, 'PLACED item 1 ' + big(3000), code)];
    let state = null, sent = [];
    const send = () => { state = AgentTurn.stableForSend(state, h, { minSave: 20000 }); sent.push(state.history); };
    send();                                             // the answer to item 1 was placed
    h.push(...round(3, big(60000)));                    // next.py: item 2's bundle
    send();
    assert.equal(sent[1][2].content.length < 1000, true);         // item 1's bundle shortened: it saves 60 KB
    h.push(...round(4, 'INVALID: fix it', code));       // the answer to item 2, refused
    send();
    assert.ok(prefixOf(sent[1], sent[2]), 'a pass saving under 20 KB is not made: the cached prefix holds');
    assert.equal(sent[2][6].content, big(60000));                 // item 2's bundle whole, to write the fix
    h.push(...round(5, 'PLACED item 2'));
    send();                                             // item 2 placed: its bundle goes in one pass
    assert.ok(prefixOf(sent[2].slice(0, 4), sent[3]));            // what comes before it stays as sent
    assert.equal(sent[3][6].content.length < 1000, true);
});

test('a history that is not the one sent before starts over', () => {
    const h1 = [{ role: 'user', content: 'a' }, ...round(1, 'x')];
    const s1 = AgentTurn.stableForSend(null, h1);
    const h2 = [{ role: 'user', content: 'b' }];
    assert.deepEqual(AgentTurn.stableForSend(s1, h2).history, h2);
});
