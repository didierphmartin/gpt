import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'os';
import { installFakeDb } from './support/fakeDb';
import { chatHandler, chatTables, settingsRow } from './support/chatDb';
import { ClaudeProvider } from '../src/Providers/ClaudeProvider';
import { OpenAIProvider } from '../src/Providers/OpenAIProvider';
import { GeminiProvider } from '../src/Providers/GeminiProvider';
import { AgentRunner } from '../src/AgentTeam/AgentRunner';
import { GraphWorkflowRunner } from '../src/AgentTeam/GraphWorkflowRunner';
import { ChatController } from '../src/Controllers/ChatController';
import { FINISH_PROMPT, normalizeOutputSchema } from '../src/Services/OutputSchema';

/**
 * A node's output schema at run time on the TS backend, as PHP applies it (ClaudeProvider / OpenAIProvider /
 * GeminiProvider request building, AgentRunner::run, ChatController::handleRegularChat, GraphWorkflowRunner).
 * Fake fetch, fake providers and a fake database: no network, no MySQL.
 */

const SCHEMA = normalizeOutputSchema({ name: 'memo', schema: { type: 'object', properties: { title: { type: ['string', 'null'] } }, required: ['title'], additionalProperties: false } })!;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** fetch answers `replies` in order and records every request body. */
function fakeFetch(replies: any[]): any[] {
  const seen: any[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    seen.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response(JSON.stringify(replies.shift()), { status: 200 });
  }) as any;
  return seen;
}

const cfg = (k: string) => ({ provider_key: k, api_key: 'k', model: 'm', base_url: 'https://' + k + '.test', chat_endpoint: '', api_format: 'x', max_tokens: 100, temperature: 0, system_prompt: 'persona' });
const oneTool = { getToolDefinitions: () => [{ name: 'lookup', description: 'Look up', input_schema: { type: 'object', properties: {} } }], execute: async () => ({}), hasFunction: () => true, isMCPTool: () => false };

// ---- providers ----

test('Claude forces the schema tool when it has no other tool, and answers its input as JSON', async () => {
  const seen = fakeFetch([{ content: [{ type: 'tool_use', id: 't1', name: 'memo', input: { title: 'Lunch' } }], usage: { input_tokens: 3, output_tokens: 2 } }]);
  const out = await new ClaudeProvider(cfg('claude') as any).chat({ message: 'hi', conversation_history: [], output_schema: SCHEMA });
  assert.equal(out.text, '{"title":"Lunch"}');
  assert.ok(!out.pending_client_tool_call);
  assert.deepEqual(seen[0].body.tools, [{ name: 'memo', description: '', input_schema: SCHEMA.schema }]);
  assert.deepEqual(seen[0].body.tool_choice, { type: 'tool', name: 'memo' });
});

test('Claude beside other tools gets the schema tool and a prompt hint, not a forced choice', async () => {
  const seen = fakeFetch([{ content: [{ type: 'text', text: 'prose' }], usage: {} }]);
  const p = new ClaudeProvider(cfg('claude') as any).setFunctionExecutor(oneTool as any);
  await p.chat({ message: 'hi', conversation_history: [], output_schema: SCHEMA });
  assert.deepEqual(seen[0].body.tools.map((t: any) => t.name), ['lookup', 'memo']);
  assert.equal(seen[0].body.tool_choice, undefined);
  assert.match(seen[0].body.system[0].text, /## Output format\nWhen you have your final answer, you MUST call the `memo` tool with your output formatted according to its schema\. Do not respond with plain text — your final action must be calling this tool\.$/);
});

test('Claude without a schema sends no schema tool', async () => {
  const seen = fakeFetch([{ content: [{ type: 'text', text: 'ok' }], usage: {} }]);
  await new ClaudeProvider(cfg('claude') as any).chat({ message: 'hi', conversation_history: [] });
  assert.equal(seen[0].body.tools, undefined);
});

test('OpenAI sends the schema as response_format', async () => {
  const seen = fakeFetch([{ choices: [{ message: { content: '{"title":"x"}' }, finish_reason: 'stop' }], usage: {} }]);
  await new OpenAIProvider(cfg('openai') as any).chat({ message: 'hi', conversation_history: [], output_schema: SCHEMA });
  assert.deepEqual(seen[0].body.response_format, { type: 'json_schema', json_schema: { name: 'memo', description: '', strict: true, schema: SCHEMA.schema } });
});

test('Gemini sends responseSchema without tools, sanitized for Gemini', async () => {
  const seen = fakeFetch([{ candidates: [{ content: { parts: [{ text: '{"title":"x"}' }] } }] }]);
  await new GeminiProvider(cfg('gemini') as any).chat({ message: 'hi', conversation_history: [], output_schema: SCHEMA });
  assert.equal(seen[0].body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(seen[0].body.generationConfig.responseSchema, { type: 'OBJECT', properties: { title: { type: 'STRING' } }, required: ['title'] });
});

test('Gemini beside tools puts the schema in the system prompt instead', async () => {
  const seen = fakeFetch([{ candidates: [{ content: { parts: [{ text: '{"title":"x"}' }] } }] }]);
  const sse: any = { send: () => {}, isAborted: false };
  await new GeminiProvider(cfg('gemini') as any).setFunctionExecutor(oneTool as any).streamChat({ message: 'hi', conversation_history: [], output_schema: SCHEMA }, sse);
  assert.equal(seen[0].body.generationConfig.responseSchema, undefined);
  assert.ok(seen[0].body.tools);
  assert.ok(seen[0].body.systemInstruction.parts[0].text.endsWith('## Required output format\nYour final response MUST be a single JSON object that conforms to this JSON Schema (no prose, no markdown):\n'
    + JSON.stringify(SCHEMA.schema)));
});

test('the finishing turn sends no tools', async () => {
  const seen = fakeFetch([{ content: [{ type: 'tool_use', id: 't1', name: 'memo', input: { title: 'x' } }], usage: {} }]);
  const p = new ClaudeProvider(cfg('claude') as any).setFunctionExecutor(oneTool as any);
  await p.chat({ message: 'prose', conversation_history: [], output_schema: SCHEMA, no_tools: true, client_tools: [{ name: 'pass_on' }] });
  assert.deepEqual(seen[0].body.tools.map((t: any) => t.name), ['memo']);
  assert.deepEqual(seen[0].body.tool_choice, { type: 'tool', name: 'memo' });
});

// ---- AgentRunner.run ----

/** An AgentRunner whose provider is `provider` and whose execution rows are kept in memory. */
function runnerWith(provider: any) {
  const runner: any = new AgentRunner();
  runner.createExecution = async () => 1;
  runner.completeExecution = async () => {};
  runner.failExecution = async () => {};
  runner.resolveProvider = async () => provider;
  runner.setupFunctionExecutor = async () => [];
  return runner as AgentRunner;
}
const AGENT: any = { id: 1, name: 'Writer', agentType: 'worker', provider: 'claude', model: 'm', enabled: true };

function fakeProvider(replies: any[], extra: Record<string, any> = { outputSchemaCapable: true }) {
  const calls: any[] = [];
  return { calls, getName: () => 'claude', setFunctionExecutor() { return this; }, chat: async (o: any) => (calls.push(o), replies.shift()), ...extra };
}
const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2, function_calls: 0 };

test('AgentRunner passes the schema to the provider', async () => {
  const p = fakeProvider([{ text: '{"title":"x"}', usage }]);
  const out = await runnerWith(p).run(AGENT, 'write', [], 7, { output_schema: SCHEMA });
  assert.equal(out.success, true);
  assert.equal(out.text, '{"title":"x"}');
  assert.equal(p.calls.length, 1);
  assert.deepEqual(p.calls[0].output_schema, SCHEMA);
});

test('AgentRunner runs the finishing turn on a prose answer', async () => {
  const p = fakeProvider([{ text: 'The title is x.', usage }, { text: '{"title":"x"}', usage }]);
  const out = await runnerWith(p).run(AGENT, 'write', [], 7, { output_schema: SCHEMA });
  assert.equal(out.success, true);
  assert.equal(out.text, '{"title":"x"}');
  assert.equal(p.calls[1].message, 'The title is x.');
  assert.equal(p.calls[1].system_prompt, FINISH_PROMPT);
  assert.equal(p.calls[1].no_tools, true);
  assert.equal(p.calls[1].user_id, 7);
  assert.equal(out.usage.input_tokens, 2);
});

test('AgentRunner fails the node when the finishing turn still gives no JSON', async () => {
  const p = fakeProvider([{ text: 'prose', usage }, { text: 'still prose', usage }]);
  const out = await runnerWith(p).run(AGENT, 'write', [], 7, { output_schema: SCHEMA });
  assert.equal(out.success, false);
  assert.equal(out.error, "The model did not give its answer in the node's output schema \"memo\".");
});

test('AgentRunner keeps a pending client tool call as it is', async () => {
  const p = fakeProvider([{ text: '', usage, pending_client_tool_call: true, pending_tool_calls: [{ id: 'a', name: 'run_skill_script', input: {} }] }]);
  const out = await runnerWith(p).run(AGENT, 'write', [], 7, { output_schema: SCHEMA });
  assert.equal(out.pending_client_tool_call, true);
  assert.equal(p.calls.length, 1);
});

test('AgentRunner refuses a schema on a provider that cannot force it', async () => {
  const p = fakeProvider([], { getName: () => 'kimi' });
  const out = await runnerWith(p).run({ ...AGENT, provider: 'kimi' }, 'write', [], 7, { output_schema: SCHEMA });
  assert.equal(out.success, false);
  assert.equal(out.error, "Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.");
  assert.equal(p.calls.length, 0);
});

test('AgentRunner names Copilot when GitHub Copilot answers', async () => {
  const p = fakeProvider([], { getName: () => 'copilot' });
  const out = await runnerWith(p).run(AGENT, 'write', [], 7, { output_schema: SCHEMA });
  assert.equal(out.error, "Claude runs through GitHub Copilot here, which can't apply an output schema. "
    + "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.");
  assert.equal(p.calls.length, 0);
});

test('AgentRunner without a schema runs any provider and sends none', async () => {
  const p = fakeProvider([{ text: 'prose', usage }], { getName: () => 'kimi' });
  const out = await runnerWith(p).run({ ...AGENT, provider: 'kimi' }, 'write', [], 7, { output_schema: null });
  assert.equal(out.success, true);
  assert.equal(out.text, 'prose');
  assert.equal(p.calls[0].output_schema, undefined);
});

// ---- GraphWorkflowRunner ----

function graphRunner(model: { run: (...a: any[]) => Promise<any> }) {
  installFakeDb(() => []);
  const runner: any = new GraphWorkflowRunner({ workflow_runs_dir: os.tmpdir() });
  runner.agentRunner = model;
  runner.workflowName = 'Desk';
  runner.graphNodes = {
    1: { id: 1, node_type: 'agent', config: {} },
    2: { id: 2, node_type: 'agent', config: { agent_name: 'Billing' } },
    3: { id: 3, node_type: 'agent', config: { agent_name: 'Sales' } },
  };
  runner.emitNodeEvent = () => {};
  return runner;
}

test('a dispatcher never applies its schema', async () => {
  const contexts: any[] = [];
  const runner = graphRunner({
    run: async (...a: any[]) => (contexts.push(a[4]), {
      success: true, pending_client_tool_call: true, usage,
      pending_tool_calls: [{ name: 'route_to', input: { target: 'Sales', notes: '' } }],
    }),
  });
  const node = { id: 1, node_type: 'agent', agent_id: null, config: {
    agent_name: 'Router', agent_type: 'dispatcher', provider: 'openai', model: 'm', instructions: 'Route.', tools: [],
    settings: { routing_mode: 'llm' }, output_schema: SCHEMA,
  } };
  const out = await runner.executeAgentNode(node, 7, 'I was charged twice.', [{ from_node_id: 1, to_node_id: 2 }, { from_node_id: 1, to_node_id: 3 }], []);
  assert.equal(out.route.name, 'Sales');
  assert.equal(contexts[0].output_schema, null);
});

test('a worker node carries its schema and keeps the JSON answer as structured output', async () => {
  const contexts: any[] = [];
  const runner = graphRunner({ run: async (...a: any[]) => (contexts.push(a[4]), { success: true, text: '{"title":"x"}', usage }) });
  const node = { id: 1, node_type: 'agent', agent_id: null, config: {
    agent_name: 'Writer', agent_type: 'worker', provider: 'openai', model: 'm', instructions: 'Write.', tools: [], output_schema: SCHEMA,
  } };
  const out = await runner.executeAgentNode(node, 7, 'Write a memo.', [], []);
  assert.deepEqual(contexts[0].output_schema, SCHEMA);
  assert.deepEqual(out.structured, { title: 'x' });
  assert.equal(out.schema_name, 'memo');
});

// ---- ChatController (/chat, the editor's run) ----

class FakeRes {
  statusCode = 200;
  jsonBody: any;
  status(c: number) {
    this.statusCode = c;
    return this;
  }
  json(b: any) {
    this.jsonBody = b;
    return this;
  }
  setHeader() {}
  on() {
    return this;
  }
}

async function chat(provider: string, body: Record<string, any>) {
  installFakeDb(chatHandler(chatTables({ settings: [settingsRow(provider)], users: { 7: { role: 'user', plan: 'pro' } } })));
  const res = new FakeRes();
  const req: any = { method: 'POST', path: '/api/v1/chat', headers: {}, query: {}, user_id: 7, auth_type: 'jwt', params: {}, socket: {},
    body: { provider, memory: false, message: 'Write a memo.', ...body } };
  await new ChatController().chat(req, res as any);
  return res;
}

test('/chat forces the schema on OpenAI and runs the finishing turn on prose', async () => {
  const seen = fakeFetch([
    { choices: [{ message: { content: 'The title is x.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } },
    { choices: [{ message: { content: '{"title":"x"}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
  ]);
  const res = await chat('openai', { output_schema: SCHEMA });
  assert.equal(res.statusCode, 200);
  assert.equal(res.jsonBody.text, '{"title":"x"}');
  assert.equal(seen.length, 2);
  assert.equal(seen[0].body.response_format.json_schema.name, 'memo');
  assert.equal(seen[1].body.tools, undefined);
  assert.match(seen[1].body.messages[0].content, /Give the answer below as JSON that follows the required output schema\./);
  assert.equal(seen[1].body.messages[1].content, 'The title is x.');
});

test('/chat refuses a schema on a provider that cannot force it (400, said as it is)', async () => {
  const seen = fakeFetch([]);
  const res = await chat('kimi', { output_schema: SCHEMA });
  assert.equal(res.statusCode, 400);
  assert.deepEqual(res.jsonBody, { success: false, error: "Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema." });
  assert.equal(seen.length, 0);
});

test('/chat without a schema is unchanged', async () => {
  const seen = fakeFetch([{ choices: [{ message: { content: 'prose' }, finish_reason: 'stop' }], usage: {} }]);
  const res = await chat('openai', {});
  assert.equal(res.jsonBody.text, 'prose');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].body.response_format, undefined);
});
