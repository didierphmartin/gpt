import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const P = createRequire(import.meta.url)('../assets/js/mcp-server-pick.js');

const tools = [
  { name: 'get_quote', type: 'builtin' },
  { name: 'mcp_issues', type: 'mcp', server: 'GitHub' },
  { name: 'mcp_prs', type: 'mcp', server: 'GitHub' },
  { name: 'mcp_x', type: 'mcp' },
];
test('groupTools groups by server', () => assert.deepEqual(P.groupTools(tools),
  { [P.BUILTIN]: ['get_quote'], GitHub: ['mcp_issues', 'mcp_prs'], [P.OTHER]: ['mcp_x'] }));
test('a partial pick ticks the server and saving expands it', () => {
  const g = P.groupTools(tools);
  assert.deepEqual(P.tickedServers(g, ['mcp_prs']), ['GitHub']);
  assert.deepEqual(P.toolsForServers(g, ['GitHub'], ['mcp_prs']), ['mcp_issues', 'mcp_prs']);
});
test('saved functions in no group survive while UNLISTED stays ticked', () => {
  const g = P.groupTools(tools);
  assert.deepEqual(P.tickedServers(g, ['mcp_gone']), [P.UNLISTED]);
  assert.deepEqual(P.toolsForServers(g, [P.UNLISTED], ['mcp_gone']), ['mcp_gone']);
  assert.deepEqual(P.toolsForServers(g, [], ['mcp_gone']), []);
});
test('agentRows order and noFunctions', () => {
  const rows = P.agentRows([{ name: 'Okta' }, { name: 'GitHub' }], P.groupTools(tools), ['mcp_gone']);
  assert.deepEqual(rows.map(r => r.key), [P.BUILTIN, 'Okta', 'GitHub', P.OTHER, P.UNLISTED]);
  assert.equal(rows[1].noFunctions, true);
  assert.match(P.gridHtml(rows.slice(-1), [], { esc: String, slug: String, labels: {} }), /title="mcp_gone"/);
});
test('agentRows: a group with no server is not yours; special tiles have no meta', () => {
  const g = P.groupTools([{ name: 'a', type: 'mcp', server: 'Gone' }, { name: 'b', type: 'builtin' }]);
  const rows = P.agentRows([], g, []);
  assert.deepEqual(rows.map(r => r.key), [P.BUILTIN, 'Gone']);
  assert.equal(rows[0].special, true);
  assert.equal(rows[0].meta, null);
  assert.equal(rows[1].meta, null);
  assert.ok(!rows[1].special);
});
test('gridHtml: 2 columns, disabled row, escaping', () => {
  const html = P.gridHtml([{ key: 'A<"b', label: 'A<"b', meta: {}, noFunctions: true }], [],
    { esc: s => String(s).replace(/</g, '&lt;').replace(/"/g, '&quot;'), slug: s => 'a_b', labels: { noFunctions: 'no functions' } });
  assert.match(html, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(html, /data-server="A&lt;&quot;b"[^>]*disabled/);
  assert.match(html, /no functions/);
  assert.doesNotMatch(html, /A<"b/);
});
test('gridHtml: badges, checked, special tile without slug, empty', () => {
  const opts = { esc: String, slug: s => 'slug_' + s, labels: { notYours: 'NY', disabled: 'DIS', mock: 'MOCK', empty: 'EMPTY' } };
  const html = P.gridHtml([
    { key: 'S', label: 'S', meta: { effective_on: false, is_mock: true, url: 'http://u' } },
    { key: 'G', label: 'G', meta: null },
    { key: P.BUILTIN, label: 'Built-in', meta: null, special: true },
  ], ['S'], opts);
  assert.match(html, /data-server="S" checked/);
  assert.match(html, /title="http:\/\/u"/);
  assert.match(html, /DIS/); assert.match(html, /MOCK/);
  assert.equal(html.match(/NY/g).length, 1);
  assert.equal(html.match(/<code/g).length, 2);
  assert.equal(P.gridHtml([], [], opts), '<p class="text-sm text-gray-400 italic">EMPTY</p>');
});
test('code-node rows render as today', () => {
  const html = P.gridHtml([
    { key: 'GitHub', label: 'GitHub', meta: { url: 'http://g', is_mock: true } },
    { key: 'Old', label: 'Old', meta: null },
  ], ['Old'], { esc: String, slug: s => s.toLowerCase(),
    labels: { notYours: 'not yours', disabled: 'disabled', mock: 'mock' } });
  assert.match(html, /title="http:\/\/g"/);
  assert.ok(html.includes('<code class="text-xs text-gray-400 truncate">github</code>'));
  assert.ok(html.includes('>mock<'));
  assert.ok(html.includes('>not yours<'));
  assert.ok(html.includes('data-server="Old" checked'));
  assert.doesNotMatch(html, /data-server="GitHub" checked/);
});
test('gridHtml: checkboxClass goes on every checkbox', () => {
  const html = P.gridHtml([{ key: 'S', label: 'S', meta: {} }], [], { esc: String, slug: String, labels: {}, checkboxClass: 'agent-server-checkbox' });
  assert.ok(html.includes('class="agent-server-checkbox w-3.5 h-3.5"'));
});
test('a server named constructor is not mistaken for an inherited property', () => {
  const g = P.groupTools([{ name: 'q', type: 'builtin' }]);
  const rows = P.agentRows([{ name: 'constructor' }], g, []);
  assert.equal(rows.find(r => r.key === 'constructor').noFunctions, true);
  assert.deepEqual(P.toolsForServers(g, ['constructor'], []), []);
  assert.deepEqual(P.groupTools([{ name: 'c', type: 'mcp', server: 'constructor' }]), { constructor: ['c'] });
});

// Playbooks: which MCP servers a playbook's bound instructions use (read-only ticks in its MCP Servers tab).
test('playbookUsage: bound actions from a Validate run win over saved tools', () => {
  const usage = P.playbookUsage({
    boundActions: [{ name: '#CreateAccount', target: 'Okta.create_user' }, { name: '#X', target: 'srv.a.b' }],
    savedTools: ['mcp_zzz'], catalog: [],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(usage)), {
    Okta: [{ fn: 'create_user', action: '#CreateAccount' }],
    srv: [{ fn: 'a.b', action: '#X' }],
  });
});

test('playbookUsage: saved tools map to servers through the catalog', () => {
  const usage = P.playbookUsage({
    boundActions: [],
    savedTools: ['mcp_create_user', 'mcp_lost', 'get_quote', 'mcp_create_user'],
    catalog: [{ name: 'mcp_create_user', server: 'Okta', description: 'd' }],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(usage)), {
    Okta: [{ fn: 'create_user', description: 'd' }],
    [P.OTHER]: [{ fn: 'lost' }],
  });
});

test('playbookRows: used servers that are not yours, then Other MCP', () => {
  const rows = P.playbookRows([{ name: 'Slack' }], { Okta: [{ fn: 'a' }], [P.OTHER]: [{ fn: 'b' }] });
  assert.deepEqual(rows.map((r) => r.key), ['Slack', 'Okta', P.OTHER]);
  assert.equal(rows[1].meta, null);
  assert.equal(rows[2].special, true);
});

test('gridHtml readOnly disables every checkbox', () => {
  const rows = [{ key: 'A', label: 'A', meta: {} }, { key: 'B', label: 'B', meta: {} }];
  const opts = { esc: String, slug: (s) => s, labels: {} };
  const ro = P.gridHtml(rows, ['A'], { ...opts, readOnly: true });
  assert.equal((ro.match(/<input[^>]*disabled/g) || []).length, 2);
  assert.equal((P.gridHtml(rows, ['A'], opts).match(/disabled/g) || []).length, 0);
});

test('resolveUsageServers: a playbook names servers by slug; they map to the user\'s servers', () => {
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  const usage = { okta: [{ fn: 'create_user' }], google_map: [{ fn: 'geo' }], ghost: [{ fn: 'x' }], [P.OTHER]: [{ fn: 'y' }] };
  const out = P.resolveUsageServers(usage, [{ name: 'Okta' }, { name: 'Google Map' }], slug);
  assert.deepEqual(Object.keys(out), ['Okta', 'Google Map', 'ghost', P.OTHER]);
  assert.deepEqual(out.Okta, [{ fn: 'create_user' }]);
});

test('gridHtml readOnly greys the names and drops the clickable look', () => {
  const rows = [{ key: 'A', label: 'A', meta: {} }];
  const opts = { esc: String, slug: (s) => s, labels: {} };
  const ro = P.gridHtml(rows, ['A'], { ...opts, readOnly: true });
  assert.match(ro, /<span class="text-sm text-gray-400 truncate">A<\/span>/);
  assert.doesNotMatch(ro, /cursor-pointer|hover:bg-gray-100/);
  const rw = P.gridHtml(rows, ['A'], opts);
  assert.match(rw, /<span class="text-sm text-gray-800 truncate">A<\/span>/);
  assert.match(rw, /cursor-pointer/);
});
