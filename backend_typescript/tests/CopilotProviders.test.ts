import { test, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { installCopilotDb, COPILOT_SCHEMA, CopilotSqlite } from './support/copilotDb';
import { fakeServer, fixed, closeAll } from './support/fakeHttp';
import { CopilotAccess } from '../src/Services/CopilotAccess';
import { ProviderController } from '../src/Controllers/ProviderController';
import { ChatController } from '../src/Controllers/ChatController';
import { GraphWorkflowRunner } from '../src/AgentTeam/GraphWorkflowRunner';
import { resolvePricing, PricingUnavailableError } from '../src/Services/PricingResolver';
import { config } from '../src/config/env';

/**
 * Twin of backend/tests/Unit/CopilotProvidersTest.php. Model pickers and cost under GitHub Copilot:
 * /providers offers a Copilot user one provider, "GitHub Copilot", with the bridge's models; Copilot has
 * no per-token price (the plan pays), so a workflow node costs 0.
 */

const USER = 7;
const OTHER = 8;
const MODELS = '{"object":"list","data":[{"id":"auto","object":"model","owned_by":"github-copilot"},{"id":"claude-sonnet-5.5","object":"model","owned_by":"github-copilot"}]}';
const saved = { url: (config as any).copilot_bridge_url, dev: config.copilot_dev_shared_signin, edition: config.edition };
let d: CopilotSqlite;

beforeEach(async () => {
  (config as any).copilot_dev_shared_signin = true;
  (config as any).edition = '';
  CopilotAccess.forgetModels();
  d = installCopilotDb(COPILOT_SCHEMA + `
    CREATE TABLE system_llm_settings (provider_key TEXT, display_name TEXT, api_key TEXT, model TEXT, supported_models TEXT,
      base_url TEXT, chat_endpoint TEXT, max_tokens INTEGER, api_format TEXT, protocol TEXT, enabled INTEGER, sort_order INTEGER,
      price_input_per_1m REAL NULL, price_output_per_1m REAL NULL);`);
  d.exec(`INSERT INTO users (id, email, role, kind) VALUES (${USER}, 'me@x', 'user', 'user'), (${OTHER}, 'you@x', 'user', 'user')`);
  d.exec(`INSERT INTO system_llm_settings (provider_key, display_name, model, supported_models, max_tokens, api_format, enabled, sort_order, price_input_per_1m, price_output_per_1m)
    VALUES ('claude', 'Anthropic Claude', 'claude-sonnet-5.5', '["claude-sonnet-5.5"]', 8192, 'anthropic', 1, 1, 3, 15)`);
  await CopilotAccess.choose(USER, true);
});

afterEach(() => {
  (config as any).copilot_bridge_url = saved.url;
  (config as any).copilot_dev_shared_signin = saved.dev;
  (config as any).edition = saved.edition;
  CopilotAccess.forgetModels();
});

after(closeAll);

async function list(bridgeUrl: string, userId: number): Promise<any> {
  (config as any).copilot_bridge_url = bridgeUrl;
  const out = await new ProviderController().list({ method: 'GET', uri: '/', headers: {}, query: {}, body: {}, user_id: userId, auth_type: 'jwt', params: {}, remote_addr: '' });
  assert.equal(out.success, true, String(out.error ?? ''));
  return out;
}

test('/providers lists only Copilot for a Copilot user', async () => {
  const bridge = await fakeServer(fixed(200, MODELS));
  const out = await list(bridge.url, USER);
  assert.equal(out.providers.length, 1);
  const p = out.providers[0];
  assert.equal(p.name, 'copilot');
  assert.equal(p.display_name, 'GitHub Copilot');
  assert.deepEqual(p.supported_models, ['auto', 'claude-sonnet-5.5']);
  assert.equal(p.available, true);
  // No pick stored: the first model the plan lists, which the picker shows.
  assert.equal(p.model, 'auto');
  assert.deepEqual(bridge.requests.map((r) => r.path), ['/v1/models']);

  // Cached per process: a second list does not ask the bridge again.
  await list(bridge.url, USER);
  assert.equal(bridge.requests.length, 1);
});

test('the Copilot model is the user\'s pick', async () => {
  const bridge = await fakeServer(fixed(200, MODELS));
  d.exec(`INSERT INTO user_model_selections VALUES (${USER}, 'copilot', 'claude-sonnet-5.5', NULL)`);
  const p = (await list(bridge.url, USER)).providers[0];
  assert.equal(p.name, 'copilot');
  assert.equal(p.model, 'claude-sonnet-5.5');
});

test('bridge down: not connected, and never cached', async () => {
  const bridge = await fakeServer(fixed(401, '{"error":{"message":"not signed in"}}'));
  const out = await list(bridge.url, USER);
  assert.equal(out.providers.length, 1);
  const p = out.providers[0];
  assert.equal(p.name, 'copilot');
  assert.deepEqual(p.supported_models, []);
  assert.equal(p.available, false);
  assert.equal(p.error, CopilotAccess.NOT_CONNECTED);

  await list(bridge.url, USER);
  assert.equal(bridge.requests.length, 2, 'a failure is never cached');
});

test('/providers is unchanged for a keys user', async () => {
  const bridge = await fakeServer(fixed(200, MODELS));
  const out = await list(bridge.url, OTHER);
  assert.deepEqual(out.providers.map((p: any) => p.name), ['claude']);
  assert.deepEqual(bridge.requests, []);
});

test('the chat model goes to the copilot provider only', () => {
  assert.equal(CopilotAccess.withRequestModel('copilot', 'gpt-5.2'), 'gpt-5.2');
  assert.equal(CopilotAccess.withRequestModel('copilot', ' gpt-5.2 '), 'gpt-5.2');
  // Another provider's request or a missing model: nothing.
  assert.equal(CopilotAccess.withRequestModel('claude', 'gpt-5.2'), null);
  assert.equal(CopilotAccess.withRequestModel('copilot', ''), null);
  assert.equal(CopilotAccess.withRequestModel('copilot', null), null);
});

test('a Copilot verifier with another model is another LLM', () => {
  const other = (ChatController as any).isOtherLlm;
  assert.equal(other('copilot', 'auto', 'copilot', 'gpt-5.2'), true);
  assert.equal(other('copilot', 'auto', 'copilot', 'auto'), false);
  assert.equal(other('copilot', 'auto', 'copilot', null), false);
  // Keys users: the provider alone, as before.
  assert.equal(other('claude', null, 'gemini', null), true);
  assert.equal(other('claude', null, 'claude', 'x'), false);
});

test('Copilot has no price; a node run through it shows none', async () => {
  // Even a stray catalog row does not give Copilot a price.
  d.exec(`INSERT INTO system_llm_settings (provider_key, display_name, enabled, price_input_per_1m, price_output_per_1m) VALUES ('copilot', 'x', 0, 1, 1)`);
  await assert.rejects(resolvePricing('copilot'), (e: any) => e instanceof PricingUnavailableError && /Copilot/.test(e.message));
  // Null, not 0 ("$0.00"), whatever provider the node names (CopilotNodeCost covers the events and the trace).
  const runner: any = new GraphWorkflowRunner({});
  runner.copilot = true;
  assert.equal(await runner.computeNodeCost('copilot', 1200, 300), null);
  assert.equal(await runner.computeNodeCost('claude', 1200, 300), null);
  runner.copilot = false;
  assert.equal(await runner.computeNodeCost('copilot', 1200, 300), null);
});
