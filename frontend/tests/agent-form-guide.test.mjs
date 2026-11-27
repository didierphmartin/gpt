import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const GUIDES = createRequire(import.meta.url)('../assets/js/agent-form-guide.js');
const lang = (l) => JSON.parse(readFileSync(new URL(`../assets/i18n/${l}.json`, import.meta.url), 'utf8'));
const get = (obj, key) => key.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const leaves = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? leaves(v, `${p}${k}.`) : [`${p}${k}`]));

// Each guide follows the tabs of its own form, in screen order (the Documentation tab itself has no page).
const TABS = {
  agent: ['settings', 'systemPrompt', 'schema', 'input', 'output', 'context', 'statistics', 'logs'],
  playbook: ['settings', 'playbook', 'mcpServers', 'input', 'output', 'context', 'statistics', 'logs'],
  code: ['settings', 'args', 'code', 'servers', 'srvsettings', 'tools', 'input', 'output', 'logs'],
};
const IMG = { agent: 'agent-guide', playbook: 'playbook-guide', code: 'code-guide' };

for (const [name, G] of Object.entries(GUIDES)) {
  for (const l of ['en', 'es', 'fr']) {
    test(`${name}: every guide key exists in ${l}.json`, () => {
      const j = lang(l);
      const missing = G.keys().filter((k) => typeof get(j, k) !== 'string' || !get(j, k).trim());
      assert.deepEqual(missing, []);
    });
    test(`${name}: ${l}.json has no orphan guide key`, () => {
      const have = leaves(get(lang(l), G.PREFIX.replace(/\.$/, ''))).map((k) => G.PREFIX + k);
      const known = new Set(G.keys());
      assert.deepEqual(have.filter((k) => !known.has(k)), []);
    });
    test(`${name}: ${l} texts use only the allowed tags`, () => {
      const j = lang(l);
      for (const k of G.keys().filter((x) => /\.(shows|does|default|reset|control)$/.test(x))) {
        const tags = [...get(j, k).matchAll(/<\/?([a-z0-9]+)/gi)].map((m) => m[1].toLowerCase());
        assert.deepEqual(tags.filter((t) => !['p', 'b', 'i', 'code', 'ul', 'li'].includes(t)), [], k);
      }
    });
  }

  test(`${name}: pages follow the tabs on screen`, () => assert.deepEqual(G.PAGE_IDS, TABS[name]));

  test(`${name}: tasks and related links point at real pages and sections`, () => {
    const sec = (p, s) => G.ALL_PAGES.find((x) => x.id === p)?.sections.some((x) => x.id === s);
    for (const t of G.TASKS) assert.ok(sec(t.page, t.section), `${t.id}`);
    for (const p of G.ALL_PAGES) for (const r of p.related) assert.ok(r.section ? sec(r.page, r.section) : G.PAGE_IDS.includes(r.page), `${p.id} -> ${r.page}`);
  });

  test(`${name}: html has a home, a page per tab, a section and a row id for everything`, () => {
    const out = G.html((k) => `[${k}]`, { typeDoc: '<i id="td">TYPEDOC</i>' });
    assert.ok(out.includes(`id="${G.homeId()}"`));
    assert.ok(out.includes('data-guide-root'));
    for (const p of G.ALL_PAGES) {
      assert.ok(out.includes(`id="${G.pageDomId(p.id)}"`), p.id);
      assert.ok(out.includes(`data-guide-page="${p.id}"`), `topic ${p.id}`);
      const img = p.id === 'workflow' ? 'workflow-guide' : IMG[name];
      assert.ok(out.includes(`src="assets/images/${img}/${p.id}.png"`), `screenshot ${p.id}`);
      for (const s of p.sections) {
        assert.ok(out.includes(`id="${G.sectionDomId(p.id, s.id)}"`), `${p.id}/${s.id}`);
        assert.ok(out.includes(`data-guide-target="${G.sectionDomId(p.id, s.id)}"`), `contents link ${p.id}/${s.id}`);
        for (const r of s.rows) assert.ok(out.includes(`id="${G.rowDomId(p.id, s.id, r)}"`), `${p.id}/${s.id}/${r}`);
      }
    }
    for (const t of G.TASKS) assert.ok(out.includes(`id="${G.ID}task-${t.id}"`), t.id);
    // the shared labels come from the agent guide's texts
    assert.ok(out.includes('[workflow.agentForm.guide.ui.readOnly]'));
    assert.ok(!/href=/.test(out), 'no links that change the URL');
    assert.ok(!/dashed|dotted/.test(out), 'solid borders only');
  });

  test(`${name}: text is at least 14px`, () => {
    const out = G.html((k) => k);
    const sizes = [...out.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]));
    assert.ok(sizes.length && sizes.every((s) => s >= 14), sizes.filter((s) => s < 14).join());
  });
}

test('only the agent guide has the type box (with Change the type)', () => {
  const html = (G) => G.html((k) => `[${k}]`, { typeDoc: '<i id="td">TYPEDOC</i>' });
  assert.ok(html(GUIDES.agent).includes('id="td"') && html(GUIDES.agent).includes('id="agent-guide-change-type"'));
  for (const G of [GUIDES.playbook, GUIDES.code]) assert.ok(!html(G).includes('id="td"') && !html(G).includes('change-type'));
});

test('the three guides have distinct ids and prefixes', () => {
  const gs = Object.values(GUIDES);
  assert.equal(new Set(gs.map((g) => g.ID)).size, gs.length);
  assert.equal(new Set(gs.map((g) => g.PREFIX)).size, gs.length);
});

test('the agent guide is about the agent node: playbook texts only point to the playbook guide', () => {
  for (const l of ['en', 'es', 'fr']) {
    const j = lang(l);
    const naming = GUIDES.agent.keys().filter((k) => k.startsWith(GUIDES.agent.PREFIX) && /playbook/i.test(get(j, k)));
    assert.deepEqual(naming.sort(), ['workflow.agentForm.guide.pages.settings.sections.identity.rows.type.does',
      'workflow.agentForm.guide.pages.settings.sections.identity.shows'], l);
  }
});

test('workflow-editor.js uses all three guides and reads guide keys only through them', () => {
  const src = readFileSync(new URL('../assets/js/workflow-editor.js', import.meta.url), 'utf8');
  const used = [...src.matchAll(/workflow\.(?:agentForm\.guide|playbookGuide|codeGuide)\.[\w.]+/g)].map((m) => m[0]);
  const known = new Set(Object.values(GUIDES).flatMap((g) => g.keys()));
  assert.deepEqual(used.filter((k) => !known.has(k)), []);
  for (const g of ['AgentFormGuide', 'PlaybookGuide', 'CodeNodeGuide']) assert.ok(src.includes(`window.${g}.html(`), g);
  assert.ok(src.includes('data-guide-page') && src.includes('guideTarget'));
});

const WF = 'workflow.workflowGuide.';
test('every guide opens with the same workflow topic, first on the home page', () => {
  const html = (G) => G.html((k) => `[${k}]`);
  for (const G of Object.values(GUIDES)) {
    assert.equal(G.ALL_PAGES[0].id, 'workflow');
    const out = html(G);
    assert.ok(out.indexOf(`id="${G.ID}topic-workflow"`) < out.indexOf(`id="${G.ID}topic-settings"`), G.ID);
    assert.ok(out.includes(`[${WF}pages.workflow.sections.passOn.shows]`) && out.includes(`[${WF}pages.workflow.sections.compaction.shows]`));
  }
  const wfKeys = (G) => G.keys().filter((k) => k.startsWith(WF)).sort();
  assert.deepEqual(wfKeys(GUIDES.playbook), wfKeys(GUIDES.agent));
  assert.deepEqual(wfKeys(GUIDES.code), wfKeys(GUIDES.agent));
});

for (const l of ['en', 'es', 'fr']) {
  test(`${l}.json has no orphan workflow-topic key, and it covers typed data, compaction and the four node types`, () => {
    const j = lang(l);
    const have = leaves(get(j, WF.replace(/\.$/, ''))).map((k) => WF + k);
    const known = new Set(GUIDES.agent.keys());
    assert.deepEqual(have.filter((k) => !known.has(k)), []);
    const pass = get(j, WF + 'pages.workflow.sections.passOn.shows');
    for (const w of ['<code>text</code>', '<code>data</code>', '<code>files</code>', 'pass_on', 'mcp-resource://', 'node-output:/']) assert.ok(pass.includes(w), w);
    assert.ok(get(j, WF + 'pages.workflow.sections.compaction.shows').includes('2'), 'compaction numbers');
    const types = get(j, WF + 'pages.workflow.sections.nodeTypes.shows');
    for (const w of ['Playbook', 'Dispatcher', 'run(input, call_tool)']) assert.ok(types.includes(w), w);
  });
}
