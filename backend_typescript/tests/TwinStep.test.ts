import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TwinStep } from '../src/AgentTeam/TwinStep';

/** Twin of backend/tests/Unit/TwinStepTest.php. */
const TOOL_CODE = 'def run(input, call_tool):\n    return call_tool("sql_server", "call_proc", ARGS)\n';
const step = (config: any) => ({ id: 1, node_type: 'step', config });

test('testNullRunLowersToPause', () => {
  const n = TwinStep.lower(step({ name: 'A', doc: 'x', run: null }));
  assert.equal(n.node_type, 'twin-pause');
  assert.equal(n.config.type, 'twin-pause');
  assert.equal(n.config.doc, 'x');
});

test('testNonStepUntouched', () => {
  const row = { id: 2, node_type: 'agent', config: { a: 1 } };
  assert.deepEqual(TwinStep.lower(row), row);
});

test('testUnknownKindLowersToPause', () => {
  assert.equal(TwinStep.lower(step({ run: { kind: 'zzz' } })).node_type, 'twin-pause');
});

test('testCodeKind', () => {
  const n = TwinStep.lower(step({ name: 'C', run: { kind: 'code', code: 'x', exits: ['a', 'b'] } }));
  assert.equal(n.node_type, 'code');
  assert.equal(n.config.type, 'code');
  assert.equal(n.config.code, 'x');
  assert.deepEqual(n.config.exits, ['done']);
  assert.ok(!('kind' in n.config));
  const d = TwinStep.lower(step({ run: { kind: 'code', code: 'x' } }));
  assert.deepEqual(d.config.exits, ['done']);
});

test('testComponentKind', () => {
  const n = TwinStep.lower(step({ run: { kind: 'component', code_component_id: 7, args: { a: 1 } } }));
  assert.equal(n.node_type, 'code');
  assert.equal(n.config.code_component_id, 7);
  assert.deepEqual(n.config.args, { a: 1 });
});

test('testToolKind', () => {
  const n = TwinStep.lower(step({ run: { kind: 'tool', server: 'SQL Server', tool: 'call_proc', args: { p: 1 } } }));
  assert.equal(n.node_type, 'code');
  assert.equal(n.config.code, TOOL_CODE);
  assert.deepEqual(n.config.mcp_servers, ['SQL Server']);
  assert.deepEqual(n.config.args, { p: 1 });
  assert.deepEqual(n.config.exits, ['done']);
});

test('testWorkflowAndProcess', () => {
  for (const k of ['workflow', 'process']) {
    const n = TwinStep.lower(step({ run: { kind: k, workflow_id: 9 } }));
    assert.equal(n.node_type, 'workflow');
    assert.equal(n.config.workflow_id, 9);
  }
});

test('testLowerGraph', () => {
  const g = TwinStep.lowerGraph({ nodes: [step({ run: null }), { id: 3, node_type: 'agent', config: {} }], edges: [1] });
  assert.equal(g.nodes[0].node_type, 'twin-pause');
  assert.equal(g.nodes[1].node_type, 'agent');
  assert.deepEqual(g.edges, [1]);
});

test('testToolCodeParity', () => {
  assert.equal(TwinStep.toolCode({ server: 'SQL Server', tool: 'call_proc' }), TOOL_CODE);
});

test('testTagEnvelope', () => {
  const e = { text: 't', data: 1, files: [1] };
  assert.deepEqual(TwinStep.tagEnvelope(e, 'file'), { text: '', data: null, files: [1] });
  assert.deepEqual(TwinStep.tagEnvelope({ text: 't' }, 'file').files, []);
  assert.deepEqual(TwinStep.tagEnvelope(e, 'data'), { text: 't', data: 1, files: [] });
  assert.deepEqual(TwinStep.tagEnvelope({ text: 't' }, 'data'), { text: 't', data: null, files: [] });
  assert.deepEqual(TwinStep.tagEnvelope({ text: 't' }, 'trigger'), { text: '', data: null, files: [] });
  assert.deepEqual(TwinStep.tagEnvelope(null, 'file'), { text: '', data: null, files: [] });
  assert.deepEqual(TwinStep.tagEnvelope(e, 'bogus'), { text: '', data: null, files: [] });
});

test('undocumentedSteps names the null-run steps in graph order', () => {
  const g = { nodes: [{ id: 1, node_type: 'step', config: { name: ' Review ', run: null } },
    { id: 2, node_type: 'step', config: { name: 'Do', run: { kind: 'code' } } },
    { id: 3, node_type: 'step', config: { run: null } }, { id: 4, node_type: 'agent', config: {} }] };
  assert.deepEqual(TwinStep.undocumentedSteps(g), ['Review', 'node 3']);
});

test('undocumentedSteps counts a list-valued run as documented, as PHP is_array does; lower still pauses on it', () => {
  const g = { nodes: [{ id: 1, node_type: 'step', config: { name: 'L', run: [1, 2] } }] };
  assert.deepEqual(TwinStep.undocumentedSteps(g), []);
  assert.equal(TwinStep.lower(g.nodes[0]).node_type, 'twin-pause');
});
