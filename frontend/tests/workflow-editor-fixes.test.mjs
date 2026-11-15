import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// workflow-editor.js is a browser script (it ends with window.WorkflowEditor = …).
// Load it into a bare context and call its methods on an object made from the
// prototype, with a fake Drawflow editor, so no DOM or constructor is needed.
const src = readFileSync(new URL('../assets/js/workflow-editor.js', import.meta.url), 'utf8');
function loadEditorClass(documentStub) {
    const ctx = { console, document: documentStub, confirm: () => true };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    return ctx.WorkflowEditor;
}

const noDom = { getElementById: () => null, querySelector: () => null };

test('saving the storage settings keeps the Output node data', () => {
    const WorkflowEditor = loadEditorClass(noDom);
    const nodes = { 7: { name: 'output', data: { type: 'output', keep: 'me' } } };
    const calls = [];
    const ed = Object.create(WorkflowEditor.prototype);
    ed.editor = {
        drawflow: { drawflow: { Home: { data: nodes } } },
        updateNodeDataFromId: (id, data) => { calls.push([id, data]); nodes[id].data = data; },
        updateConnectionNodes: () => {},
    };
    ed.createOutputNodeHtml = () => '<div>output</div>';

    ed.updateOutputNodeDisplay();

    assert.deepEqual(nodes[7].data, { type: 'output', keep: 'me' });
    assert.equal(calls.length, 0, 'the node data must not be replaced');
});

test('Delete on an unsaved workflow clears the canvas (no missing clearCanvas)', () => {
    const WorkflowEditor = loadEditorClass(noDom);
    // Both delete handlers (workflow and audio info boxes) must call a method
    // that exists; clearCanvas() never did.
    assert.equal(src.includes('this.clearCanvas('), false, 'clearCanvas() is not defined anywhere');
    assert.equal(typeof WorkflowEditor.prototype.clearWorkflow, 'function');
});
