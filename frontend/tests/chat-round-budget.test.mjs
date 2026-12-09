// The client-tool round cap: 10 by default; a skill raises it with max_tool_rounds in its SKILL.md, up to 200.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const src = readFileSync(fileURLToPath(new URL('../assets/js/chat.js', import.meta.url)), 'utf8');
const fn = src.match(/    _resolveRoundBudget\(ctx, payload\) \{[\s\S]*?\n    \}\n/)[0];

function budget(skills) {
  const ctx = vm.createContext({ window: { skillsManager: { skills } }, console: { log() {} } });
  vm.runInContext(`const o = {${fn}}; this.f = (c, p) => o._resolveRoundBudget(c, p);`, ctx);
  return ctx.f;
}

const SKILLS = [{ dir_name: 'build-ontology', max_tool_rounds: 160 }, { dir_name: 'html', max_tool_rounds: null }];

test('a dropped skill (a short copy without the budget) gets its budget from the skill list', () => {
  const f = budget(SKILLS);
  const dropped = { id: 'x', name: 'build-ontology', dir_name: 'build-ontology', scripts: ['scripts/draft.py'] };
  assert.equal(f({ activeSkill: dropped }, { tool_calls: [{ name: 'run_skill_script', input: { script: 'scripts/draft.py' } }] }), 160);
});

test('the default is 10 and the ceiling 200', () => {
  assert.equal(budget(SKILLS)({ activeSkill: { dir_name: 'html' } }, { tool_calls: [] }), 10);
  assert.equal(budget([{ dir_name: 'big', max_tool_rounds: 5000 }])({ activeSkill: { dir_name: 'big' } }, { tool_calls: [] }), 200);
});

test('a skill named in a tool call raises it too', () => {
  assert.equal(budget(SKILLS)({}, { tool_calls: [{ input: { dir_name: 'build-ontology' } }] }), 160);
});
