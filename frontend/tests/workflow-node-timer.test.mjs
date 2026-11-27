import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// The node timer on the canvas (startNodeTimer / stopNodeTimer). During a run the canvas can be redrawn (a save, the
// collaboration catch-up reload): the node's .node-timer element is then a new one. The timer must keep showing the
// elapsed time on the element that is on the page now, and a finished node keeps its final time after a redraw.
const read = (f) => readFileSync(new URL('../assets/js/' + f, import.meta.url), 'utf8');

function setup() {
    const intervals = [];
    const page = {};   // '#node-<id> .node-timer' -> element
    const el = () => ({ textContent: '0:00', classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); } } });
    const ctx = {
        console: { log() {}, warn() {}, error() {} },
        setInterval: (fn) => { intervals.push(fn); return intervals.length; },
        clearInterval: (i) => { intervals[i - 1] = null; },
        document: {
            querySelector: (sel) => {
                const m = /^#node-(\w+) \.node-timer$/.exec(sel);
                if (m) return page[m[1]] || null;
                const n = /^#node-(\w+)$/.exec(sel);
                return n && page[n[1]] ? { querySelector: () => page[n[1]] } : null;
            },
        },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(read('workflow-editor.js'), ctx);
    const ed = Object.create(ctx.WorkflowEditor.prototype);
    ed.dbNodeToDrawflowMap = {};
    let now = 1000;
    ctx.Date = class extends Date { static now() { return now; } };
    const tick = (ms) => { now += ms; intervals.forEach((f) => f && f()); };
    return { ed, page, el, tick };
}

test('a redrawn node keeps counting on its new timer element', () => {
    const { ed, page, el, tick } = setup();
    page['2'] = el();
    ed.startNodeTimer('2', '2');
    tick(3000);
    assert.equal(page['2'].textContent, '0:03');
    page['2'] = el();                     // the canvas is redrawn: a fresh 0:00 element
    tick(2000);
    assert.equal(page['2'].textContent, '0:05');
    assert.ok(page['2'].classList.set.has('node-timer-active'));
});

test('a node not drawn when its timer starts is counted once it appears', () => {
    const { ed, page, el, tick } = setup();
    ed.startNodeTimer('3', '3');          // the canvas is being rebuilt: no element yet
    tick(1000);
    page['3'] = el();
    tick(1000);
    assert.equal(page['3'].textContent, '0:02');
    ed.stopNodeTimer('3');
    assert.equal(page['3'].textContent, '0:02');
});

test('a finished node keeps its final time after a redraw', () => {
    const { ed, page, el, tick } = setup();
    page['1'] = el();
    ed.startNodeTimer('1', '1');
    tick(4000);
    ed.stopNodeTimer('1');
    page['1'] = el();                     // redrawn after it finished
    ed.restoreNodeTimers();
    assert.equal(page['1'].textContent, '0:04');
});
