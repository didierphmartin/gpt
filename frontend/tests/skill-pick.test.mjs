import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const S = createRequire(import.meta.url)('../assets/js/skill-pick.js');
const e = (dir_name, order, name) => ({ dir_name, name, id: 'local:' + dir_name, source: 'local', order });

test('normalize reads old bound_skill as order 1', () => assert.deepEqual(
  S.normalize({ bound_skill: { dir_name: 'docx', name: 'DOCX', id: 'local:docx', source: 'local' } }),
  [{ dir_name: 'docx', name: 'DOCX', id: 'local:docx', source: 'local', order: 1 }]));
test('normalize prefers skills, drops bad and duplicate entries', () => {
  const r = S.normalize({ skills: [{ dir_name: 'a', order: 2 }, { dir_name: 'b', order: null }, { dir_name: 'a', order: 1 }, { name: 'x' }], bound_skill: { dir_name: 'z' } });
  assert.deepEqual(r.map((x) => [x.dir_name, x.order]), [['a', 2], ['b', null]]);
});
test('normalize coerces order', () => {
  const r = S.normalize({ skills: [{ dir_name: 'a', order: '3' }, { dir_name: 'b', order: 0 }] });
  assert.deepEqual(r.map((x) => x.order), [3, null]);
  assert.deepEqual(S.normalize({}), []);
});
test('numbered and checked', () => {
  const l = [e('a', 7), e('b', null), e('c', 1), e('d', 3)];
  assert.deepEqual(S.numbered(l).map((x) => x.dir_name), ['c', 'd', 'a']);
  assert.deepEqual(S.checked(l).map((x) => x.dir_name), ['b']);
});
test('duplicateOrders', () => assert.deepEqual(S.duplicateOrders([e('a', 1), e('b', 1), e('c', 2)]), new Set(['a', 'b'])));
test('nextBoxState', () => {
  const n = S.nextBoxState;
  assert.equal(n(null, { type: 'click' }), 'check');
  assert.equal(n('check', { type: 'click' }), null);
  assert.equal(n(2, { type: 'click' }), null);
  assert.equal(n(null, { type: 'digit', d: 2 }), 2);
  assert.equal(n(1, { type: 'digit', d: 2 }), 12);
  assert.equal(n(12, { type: 'digit', d: 3 }), 3);
  assert.equal(n(null, { type: 'digit', d: 0 }), null);
  assert.equal(n(5, { type: 'clear' }), null);
});
test('toEntries', () => {
  const by = new Map(['a', 'b', 'p'].map((d) => [d, { name: d.toUpperCase(), id: 'local:' + d, source: 'local' }]));
  const r = S.toEntries(new Map([['p', 'check'], ['b', 2], ['a', 1]]), by);
  assert.deepEqual(r.map((x) => [x.dir_name, x.order]), [['a', 1], ['b', 2], ['p', null]]);
});
test('cardLine', () => {
  assert.equal(S.cardLine([e('a', 1, 'A'), e('b', 5, 'B'), e('c', null, 'C'), e('d', null, 'D')]), '① A → ② B · + C, D');
  assert.equal(S.cardLine([]), '');
});
test('attachments', () => {
  assert.equal(S.attachmentPath('../../etc/pass wd.docx'), '/scratch/attachments/pass wd.docx');
  assert.equal(S.attachmentPath(''), '/scratch/attachments/attachment');
  assert.equal(S.attachmentsLine(['/scratch/attachments/a.docx', '/scratch/attachments/b.pdf']), 'Attached to this node: /scratch/attachments/a.docx, /scratch/attachments/b.pdf');
  assert.equal(S.attachmentsLine([]), '');
});
test('gridHtml', () => {
  const labels = { missing: 'MISSING', duplicate: 'DUP', dupes: new Set(['a']) };
  const rows = [{ key: 'f', label: 'Folder', folder: true }, { key: 'a', label: 'A', title: 't' }, { key: 'b', label: 'B', missing: true }];
  const h = S.gridHtml(rows, new Map([['a', 'check']]), { esc: String, labels });
  assert.match(h, /grid-column: 1 \/ -1/);
  assert.match(h, /value="✓"/);
  assert.match(h, /MISSING/);
  assert.equal((h.match(/DUP/g) || []).length, 1);
});

test('gridHtml: a pencil on each library skill opens its form, none on a missing one', () => {
  const rows = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B', missing: true }];
  const h = S.gridHtml(rows, new Map(), { esc: String, labels: { missing: 'M', duplicate: 'D', edit: 'Open the skill' } });
  assert.equal((h.match(/class="skill-edit/g) || []).length, 1);
  assert.match(h, /data-skill-edit="a"/);
  assert.match(h, /title="Open the skill"/);
  assert.doesNotMatch(h, /data-skill-edit="b"/);
  const none = S.gridHtml(rows, new Map(), { esc: String, labels: { missing: 'M', duplicate: 'D' } });
  assert.doesNotMatch(none, /skill-edit/);               // no edit label: no pencil (other grids)
});

const lib = [
  { dir_name: 'pdf', name: 'PDF', description: 'make a pdf', group: null },
  { dir_name: 'office/docx', name: 'DOCX', description: 'word files', group: 'office' },
  { dir_name: 'office/xlsx', name: 'XLSX', description: 'sheets', group: 'office' },
  { dir_name: 'agents/plan', name: 'Plan', description: 'plans', category: 'agents' },
];
test('gridRows: top-level skills first, then a folder header per group, then missing entries', () => {
  const rows = S.gridRows(lib, ['gone', 'pdf'], '');
  assert.deepEqual(rows.map((r) => r.folder ? '#' + r.label : r.key + (r.missing ? '!' : '')),
    ['pdf', '#agents', 'agents/plan', '#office', 'office/docx', 'office/xlsx', 'gone!']);
  assert.equal(rows.find((r) => r.key === 'office/docx').title, 'office/docx — word files');
});
test('gridRows: a search keeps matching rows and their folder header only', () => {
  const rows = S.gridRows(lib, [], 'SHEET');
  assert.deepEqual(rows.map((r) => r.folder ? '#' + r.label : r.key), ['#office', 'office/xlsx']);
});
test('gridRows: a missing entry shows its saved name', () => {
  const rows = S.gridRows([], [{ dir_name: 'gone', name: 'Gone skill' }], '');
  assert.deepEqual(rows, [{ key: 'gone', label: 'Gone skill', title: 'gone', missing: true }]);
});

test('attachmentPaths gives same-name documents distinct paths, in order', () => {
  assert.deepEqual(S.attachmentPaths(['a.docx', 'b.pdf', 'a.docx', 'dir/a.docx', 'README', 'README']), [
    '/scratch/attachments/a.docx', '/scratch/attachments/b.pdf', '/scratch/attachments/a (2).docx',
    '/scratch/attachments/a (3).docx', '/scratch/attachments/README', '/scratch/attachments/README (2)']);
  // a real "a (2).docx" is not overwritten by a generated one
  assert.deepEqual(S.attachmentPaths(['a (2).docx', 'a.docx', 'a.docx']), [
    '/scratch/attachments/a (2).docx', '/scratch/attachments/a.docx', '/scratch/attachments/a (3).docx']);
  assert.deepEqual(S.attachmentPaths([]), []);
});
test('openSection: servers by default, skills when the node has skills and no server', () => {
  assert.equal(S.openSection({ skills: 0, servers: 0 }), 'servers');
  assert.equal(S.openSection({ skills: 2, servers: 1 }), 'servers');
  assert.equal(S.openSection({ skills: 1, servers: 0 }), 'skills');
  assert.equal(S.openSection({ skills: 1, servers: 0, skillsHidden: true }), 'servers');
  assert.equal(S.openSection({ skills: 1, servers: 0, open: 'servers' }), 'servers');
  assert.equal(S.openSection({ skills: 0, servers: 3, open: 'skills' }), 'skills');
  assert.equal(S.openSection({ skills: 0, servers: 3, open: 'skills', skillsHidden: true }), 'servers');
  assert.equal(S.openSection(), 'servers');
});
