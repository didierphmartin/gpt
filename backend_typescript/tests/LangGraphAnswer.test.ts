/**
 * Port of backend/tests/Unit/LangGraphAnswerTest.php: the answer of a compiled run with several Output nodes is the
 * editor's (the first Output node by id), and two of them finishing in the same step do not crash the program. The
 * programs run in the runner venv (LANGGRAPH_TEST_PYTHON overrides) with every agent stubbed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, constants as fsConstants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { execLines, makeGenerator, PHP_FIXTURES, sqlite } from './support/lgFixturesB';

const PYTHON = process.env.LANGGRAPH_TEST_PYTHON || '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
function hasPython(): boolean {
  try { accessSync(PYTHON, fsConstants.X_OK); return true; } catch { return false; }
}

/** Start(1), agents by id ("Triage" and "Sorter" are dispatchers), Output nodes, links "from>to". */
function graph(agents: [number, string][], outputs: number[], links: string): any {
  return {
    nodes: [
      { id: '1', node_type: 'start', config: { type: 'start', prompt: 'go' } },
      ...agents.map(([id, name]) => ({ id: String(id), node_type: '', config: {
        type: 'agent-template', agent_name: name, agent_type: ['Triage', 'Sorter'].includes(name) ? 'dispatcher' : 'standard',
        instructions: `You are ${name}.`, agent_provider: 'claude', model: 'claude-sonnet-4-5',
        tools: [], settings: { temperature: 0.7, max_tokens: 4096 } } })),
      ...outputs.map((id) => ({ id: String(id), node_type: 'output', config: { type: 'output' } })),
    ],
    edges: links.split(' ').map((l) => { const [from, to] = l.split('>'); return { from, to, from_port: 'output_1' }; }),
  };
}

async function answer(g: any, form: string, route = ''): Promise<string> {
  sqlite([
    'CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)',
    'CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)',
    'CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)',
  ]);
  const options = form === 'modular' ? { modular: true } : form === 'a2a' ? { a2a: true } : {};
  const gen: any = await makeGenerator({ workflow: { id: 44, name: 'Answer run', user_id: '3' }, graph: g }).generate(44, '3', options);
  const dir = mkdtempSync(path.join(tmpdir(), 'lganswer-'));
  try {
    for (const f of gen.files ?? [{ path: 'workflow.py', code: gen.code }]) {
      mkdirSync(path.dirname(path.join(dir, f.path)), { recursive: true });
      writeFileSync(path.join(dir, f.path), f.code);
    }
    const [rc, lines] = execLines([PYTHON, path.join(PHP_FIXTURES, 'lg_answer_probe.py'), form, dir, route],
      { RUNS_DIR: path.join(dir, 'runs') }, { cwd: dir });
    assert.equal(rc, 0, lines.join('\n'));
    return JSON.parse(lines[lines.length - 1].slice(7)).output;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const form of ['single', 'modular', 'a2a']) {
  const t = (name: string, fn: () => Promise<void>) => test(`${name} (${form})`, { skip: !hasPython() }, fn);
  t('two outputs in the same step answer with the first by id', async () => {
    assert.equal(await answer(graph([[2, 'Alice'], [3, 'Bob']], [9, 8], '1>2 1>3 2>9 3>8'), form), 'from Bob');
  });
  t('a later output does not replace the first by id', async () => {
    assert.equal(await answer(graph([[2, 'Alice'], [3, 'Bob']], [8, 9], '1>2 2>8 2>3 3>9'), form), 'from Alice');
  });
  t('when the first output branch is not taken the output that ran answers', async () => {
    const g = graph([[2, 'Triage'], [3, 'Alice'], [4, 'Bob']], [8, 9], '1>2 2>3 2>4 3>8 4>9');
    assert.equal(await answer(g, form, 'Alice'), 'from Alice');
    assert.equal(await answer(g, form, 'Bob'), 'from Bob');
  });
  t('two dispatchers that do not classify leave the first message', async () => {
    const g = graph([[2, 'Triage'], [3, 'Sorter'], [4, 'Alice'], [5, 'Bob'], [6, 'Carol'], [7, 'Dan']], [8, 9], '1>2 1>3 2>4 2>5 3>6 3>7 4>8 5>8 6>9 7>9');
    assert.equal(await answer(g, form), 'Not classified: dispatcher "Triage" did not route the request.');
  });
}
