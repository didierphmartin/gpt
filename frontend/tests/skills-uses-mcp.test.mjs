// A skill whose SKILL.md says `uses-mcp: true` works through MCP tools: it is offered to
// auto-routing even with no script, and the chat turn sends it as skill_metadata with the flag.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const read = (f) => readFileSync(fileURLToPath(new URL(`../assets/js/${f}`, import.meta.url)), 'utf8');

function manager(fs = {}) {
  const document = { addEventListener() {}, getElementById: () => null };
  const localStorage = { getItem: () => null, setItem() {} };
  const window = { skillsFs: fs, authManager: { user: { id: 7 } }, document, localStorage };
  const ctx = vm.createContext({ window, document, localStorage, console });
  vm.runInContext(read('skills-manager.js'), ctx);
  const Cls = vm.runInContext('SkillsManager', ctx);
  return new Cls('/api', () => ({}), (k) => k);
}

const plain = (v) => JSON.parse(JSON.stringify(v));

test('loadLocalSkills reads uses-mcp from the frontmatter', async () => {
  const fs = {
    listSkills: async () => [
      { dirName: 'app-map', name: 'app-map', description: 'Maps a COBOL app', meta: { 'uses-mcp': 'true' } },
      { dirName: 'html', name: 'html', description: 'HTML', meta: {} },
    ],
    getSkillContent: async () => 'body',
    listSkillScripts: async (d) => (d === 'html' ? ['scripts/create.py'] : []),
    listSkillReferences: async () => [],
  };
  const rows = await manager(fs).loadLocalSkills();
  assert.deepEqual(plain(rows.map((r) => [r.dir_name, r.uses_mcp])), [['app-map', true], ['html', false]]);
});

test('getEnabledLocalSkills offers a scriptless uses-mcp skill, not a scriptless plain one', () => {
  const mgr = manager();
  mgr.skills = [
    { source: 'local', dir_name: 'app-map', scripts: [], uses_mcp: true },
    { source: 'local', dir_name: 'prompt-only', scripts: [] },
    { source: 'local', dir_name: 'html', scripts: ['scripts/create.py'] },
    { source: 'db', dir_name: 'server', scripts: [], uses_mcp: true },
  ];
  assert.deepEqual(plain(mgr.getEnabledLocalSkills().map((s) => s.dir_name)), ['app-map', 'html']);
});

test('chat sends skill_metadata for a scriptless uses-mcp skill, with the flag', () => {
  const src = read('chat.js');
  const fn = src.match(/    _skillMetadataFor\(skill\) \{[\s\S]*?\n    \}\n/)[0];
  const ctx = vm.createContext({});
  vm.runInContext(`const o = {${fn}}; this.f = (s) => o._skillMetadataFor(s);`, ctx);
  assert.deepEqual(plain(ctx.f({ dir_name: 'app-map', scripts: [], uses_mcp: true })), { dir_name: 'app-map', scripts: [], uses_mcp: true });
  assert.deepEqual(plain(ctx.f({ dir_name: 'html', scripts: ['scripts/create.py'] })), { dir_name: 'html', scripts: ['scripts/create.py'], uses_mcp: false });
  assert.equal(ctx.f({ dir_name: 'prompt-only', scripts: [] }), null);
  assert.equal(ctx.f(null), null);
  // The catalog sent to /chat carries the flag.
  assert.match(src, /uses_mcp: s\.uses_mcp === true,/);
});
