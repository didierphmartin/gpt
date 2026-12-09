// A skill-store row carries almost no frontmatter (only uses-mcp): the manager takes the rest from the SKILL.md it
// fetches anyway, so keys like max_tool_rounds and context-references work in the Docker editions too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (f) => readFileSync(fileURLToPath(new URL(`../assets/js/${f}`, import.meta.url)), 'utf8');

function manager(fs) {
  const document = { addEventListener() {}, getElementById: () => null };
  const localStorage = { getItem: () => null, setItem() {} };
  const window = { skillsFs: fs, authManager: { user: { id: 7 } }, document, localStorage };
  const ctx = vm.createContext({ window, document, localStorage, console });
  vm.runInContext(read('skills-manager.js'), ctx);
  return new (vm.runInContext('SkillsManager', ctx))('/api', () => ({}), (k) => k);
}

test('a store row gets its frontmatter from the SKILL.md', async () => {
  const fs = {
    listSkills: async () => [{ dirName: 'build-ontology', name: 'build-ontology', description: 'd', meta: {}, source: 'store' }],
    getSkillDoc: async () => ({ meta: { max_tool_rounds: '160', 'context-references': 'references/answer.md' }, body: 'body' }),
    getSkillFile: async (d, rel) => (rel === 'references/answer.md' ? 'ANSWER RULES' : null),
    listSkillScripts: async () => ['scripts/draft.py'],
    listSkillReferences: async () => [],
  };
  const [row] = await manager(fs).loadLocalSkills();
  assert.equal(row.max_tool_rounds, 160);
  assert.match(row.skill_content, /^body/);
  assert.match(row.skill_content, /ANSWER RULES/);
});

test('the row\'s own keys win over the SKILL.md\'s', async () => {
  const fs = {
    listSkills: async () => [{ dirName: 'a', name: 'a', description: '', meta: { 'uses-mcp': 'true' } }],
    getSkillDoc: async () => ({ meta: { 'uses-mcp': 'false' }, body: '' }),
    listSkillScripts: async () => [],
    listSkillReferences: async () => [],
  };
  const [row] = await manager(fs).loadLocalSkills();
  assert.equal(row.uses_mcp, true);
});
