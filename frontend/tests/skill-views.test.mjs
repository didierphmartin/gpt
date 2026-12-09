import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const V = require('../assets/js/skill-views.js');

const md = (front) => `---\nname: s\ndescription: "d"\n${front}---\n\n# s\n`;

test('viewsOf reads the node-view declaration', () => {
    assert.deepEqual(V.viewsOf(md('node-view: {"tab": "Ontology", "file": "ontology.view.json"}\n')),
        [{ tab: 'Ontology', file: 'ontology.view.json' }]);
    assert.deepEqual(V.viewsOf(md('node-view: [{"tab": "A", "file": "a.json"}, {"tab": "B", "file": "b.json"}]\n')).map(v => v.tab), ['A', 'B']);
});

test('viewsOf: none, malformed or incomplete gives no view', () => {
    assert.deepEqual(V.viewsOf(md('')), []);
    assert.deepEqual(V.viewsOf(md('node-view: {tab: Ontology\n')), []);
    assert.deepEqual(V.viewsOf(md('node-view: {"tab": "X"}\n')), []);
    assert.deepEqual(V.viewsOf('no frontmatter'), []);
});

test('asText decodes bytes', () => {
    assert.equal(V.asText('é'), 'é');
    assert.equal(V.asText(new TextEncoder().encode('{"a":"é"}')), '{"a":"é"}');
    assert.equal(V.asText(null), null);
});

test('fileFrom finds the file by name or nested path', () => {
    const env = { files: [{ name: 'x.txt', content: 'x' }, { name: 'out/ontology.view.json', content: new TextEncoder().encode('{}') }] };
    assert.equal(V.fileFrom(env, 'ontology.view.json'), '{}');
    assert.equal(V.fileFrom(env, 'missing.json'), null);
    assert.equal(V.fileFrom(null, 'x.txt'), null);
});

test('viewModel: empty, bad, ok', () => {
    assert.equal(V.viewModel(null).state, 'empty');
    assert.equal(V.viewModel('{').state, 'bad');
    assert.equal(V.viewModel('{"title": "t"}').state, 'bad');
    const ok = V.viewModel(JSON.stringify({ title: 'T', graph: 'flowchart LR\n  n1["A"]\n', items: [{ label: 'A', text: 'a', lines: ['l'] }] }));
    assert.equal(ok.state, 'ok');
    assert.equal(ok.title, 'T');
    assert.equal(ok.items[0].lines[0], 'l');
});
