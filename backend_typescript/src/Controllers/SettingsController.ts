import { sql } from 'kysely';
import { decisionProviderList, Rate } from '../Services/ProviderKinds';
import { packageAllowed } from '../Services/DecisionAccess';
import { DecisionProviders } from '../Services/DecisionProviders';
import { resolvePricing, PricingUnavailableError } from '../Services/PricingResolver';
import { db } from '../db/pools';
import { config } from '../config/env';
import { PackageResolver } from '../Services/PackageResolver';
import { ApiKeyCrypto } from '../Services/ApiKeyCrypto';
import { CopilotAccess } from '../Services/CopilotAccess';
import { Ctx, ControllerResult } from '../Support/Http';
import { phpAssoc, phpJsonDecodeAssoc } from '../Support/PhpJson';

/**
 * Mirrors src/Controllers/SettingsController.php — user-facing settings: API keys (encrypted),
 * model selections, per-provider system-prompt overrides, usage stats, phone status, storage and
 * auto-heal settings.
 *
 * Notes on faithful divergence:
 *  - Runtime DDL (ensure*TableExists / ensure*ColumnsExist) is NOT replicated — the schema already
 *    exists (parity-tracker #7). Queries assume the columns are present — including
 *    user_api_keys.base_url / chat_endpoint, which PHP's ensureApiKeysTableExists ALTERs in.
 *  - PackageResolver is not ported, so getKeys returns empty package_models/locked (fail-open),
 *    matching MCPServerController's treatment of the same missing dependency.
 *  - saveStorageSettings updates the DB faithfully but does NOT create the physical universalFS
 *    folder (filesystem side effect, out of scope) — folder_created is reported as false.
 */
export class SettingsController {
  // Canonical user data folder name — hardcoded across the project (skills root, Pyodide mounts,
  // workflow output paths). Mirrors SettingsController::OFFICIAL_USER_FOLDER.
  private static readonly OFFICIAL_USER_FOLDER = 'synergyAI';
  private static readonly VALID_PROVIDERS = ['claude', 'openai', 'gemini', 'grok', 'deepseek', 'kimi'];
  private static readonly VALID_STORAGE = ['local', 's3', 'gdrive', 'onedrive'];

  // Sealed under API_KEYS_SECRET (v2), else the legacy auth.jwt_secret format; the cipher itself
  // lives in ApiKeyCrypto (shared with PHP's).
  private encryptApiKey(plain: string): string {
    return ApiKeyCrypto.seal(plain, ApiKeyCrypto.keys(config));
  }

  /**
   * The usable key from storage: encrypted here, in the clear when set from gpt_admin.
   * '' = none (same rule as the chat path).
   */
  private decryptApiKey(stored: string | null): string {
    return ApiKeyCrypto.reveal(stored ?? '', ApiKeyCrypto.keys(config));
  }

  /** GET /api/v1/settings/phone */
  async getPhoneStatus(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const row = (await sql<{ phone: string | null }>`SELECT phone FROM users WHERE id = ${userId}`.execute(db)).rows[0];
    const phone = row?.phone ?? null;
    return { success: true, phone, has_phone: !!phone };
  }

  /** GET /api/v1/settings/usage */
  async getUsage(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const monthStart = `${currentMonth}-01`;

    const balances = (
      await sql<any>`
        SELECT provider, month_requests, month_tokens, month_cost_usd, total_requests, total_tokens,
               total_cost_usd, monthly_budget_usd, monthly_request_limit, current_month
        FROM llm_usage_balance WHERE user_id = ${userId}`.execute(db)
    ).rows;

    const transactionStats = (
      await sql<any>`
        SELECT provider, AVG(response_time_ms) as avg_response_time,
               SUM(prompt_tokens) as month_input_tokens, SUM(completion_tokens) as month_output_tokens,
               COUNT(*) as request_count
        FROM llm_usage_transactions
        WHERE user_id = ${userId} AND created_at >= ${monthStart}
        GROUP BY provider`.execute(db)
    ).rows;

    const statsMap: Record<string, any> = {};
    for (const s of transactionStats) {
      statsMap[s.provider] = {
        avg_response_time: s.avg_response_time,
        month_input_tokens: Number(s.month_input_tokens),
        month_output_tokens: Number(s.month_output_tokens),
      };
    }

    const byProvider: Record<string, any> = {};
    let totalCost = 0;
    let totalTokens = 0;
    let totalRequests = 0;
    for (const b of balances) {
      const stats = statsMap[b.provider] ?? {};
      byProvider[b.provider] = {
        month_requests: Number(b.month_requests),
        month_tokens: Number(b.month_tokens),
        month_input_tokens: stats.month_input_tokens ?? 0,
        month_output_tokens: stats.month_output_tokens ?? 0,
        month_cost_usd: Number(b.month_cost_usd),
        total_requests: Number(b.total_requests),
        total_tokens: Number(b.total_tokens),
        total_cost_usd: Number(b.total_cost_usd),
        budget_limit: Number(b.monthly_budget_usd),
        request_limit: Number(b.monthly_request_limit),
        avg_response_time: stats.avg_response_time ?? null,
      };
      totalCost += Number(b.month_cost_usd);
      totalTokens += Number(b.month_tokens);
      totalRequests += Number(b.month_requests);
    }

    const lifetime =
      (
        await sql<any>`
          SELECT COALESCE(SUM(prompt_tokens),0) as lifetime_input_tokens,
                 COALESCE(SUM(completion_tokens),0) as lifetime_output_tokens,
                 COALESCE(SUM(total_tokens),0) as lifetime_total_tokens,
                 COALESCE(SUM(cost_usd),0) as lifetime_cost_usd,
                 COUNT(*) as lifetime_requests
          FROM llm_usage_transactions WHERE user_id = ${userId}`.execute(db)
      ).rows[0] ?? {};

    const userRow =
      (await sql<{ plan: string | null; role: string | null }>`SELECT plan, role FROM users WHERE id = ${userId}`.execute(db)).rows[0] ?? {};

    const decisionKeys = await DecisionProviders.keys();
    const rates = await SettingsController.routerRates(decisionKeys);

    return {
      success: true,
      usage: {
        current_month: currentMonth,
        by_provider: phpAssoc(byProvider),
        // Rates for usage rows the model catalog does not price (decision providers),
        // read from the admin-editable system_llm_settings row.
        rates: phpAssoc(rates),
        totals: { cost_usd: totalCost, tokens: totalTokens, requests: totalRequests },
        lifetime: {
          input_tokens: Number(lifetime.lifetime_input_tokens ?? 0),
          output_tokens: Number(lifetime.lifetime_output_tokens ?? 0),
          total_tokens: Number(lifetime.lifetime_total_tokens ?? 0),
          cost_usd: Number(lifetime.lifetime_cost_usd ?? 0),
          requests: Number(lifetime.lifetime_requests ?? 0),
        },
        // What the free-trial quota counts: the same sum ChatController's checkFreeTrialQuota enforces
        // (llm_usage_balance, decision providers excluded). lifetime.total_tokens still counts all.
        quota_tokens_used: SettingsController.quotaTokensUsed(balances, decisionKeys),
        plan: (userRow as any).plan ?? 'free',
        role: (userRow as any).role ?? 'prospect',
        free_trial_quota: 50000,
        decision_providers: await SettingsController.decisionProviders(userId, rates),
      },
    };
  }

  /**
   * Tokens that count toward the quota: every provider's balance total except decision providers,
   * whose routing tokens are recorded but never capped.
   */
  static quotaTokensUsed(balances: Array<Record<string, any>>, decisionKeys: string[]): number {
    let sum = 0;
    for (const row of balances) {
      if (!decisionKeys.includes(String(row.provider ?? ''))) {
        sum += Math.trunc(Number(row.total_tokens ?? 0)) || 0;
      }
    }
    return sum;
  }

  /** A provider's per-1M rates as {input, output}, or null when its row has no price. */
  static async rateOf(provider: string): Promise<Rate> {
    try {
      const [input, output] = await resolvePricing(provider);
      return { input, output };
    } catch (e) {
      if (e instanceof PricingUnavailableError) return null;
      throw e;
    }
  }

  /** Rates for rows the model catalog does not price (decision providers), keyed by provider. */
  static async routerRates(decisionKeys: string[]): Promise<Record<string, Rate>> {
    const rates: Record<string, Rate> = {};
    for (const key of decisionKeys) rates[key] = await SettingsController.rateOf(key);
    return rates;
  }

  /** Enabled decision rows with a registered protocol that the user's plan allows, admin order. Never a key. */
  static async decisionProviders(userId: unknown, rates: Record<string, Rate>) {
    const rows = await DecisionProviders.rows();
    if (rows.length === 0) return [];
    return decisionProviderList(rows, await packageAllowed(userId), rates);
  }

  /** GET /api/v1/settings/keys */
  async getKeys(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;

    const keys = (
      await sql<{
        provider: string;
        api_key: string | null;
        system_prompt: string | null;
        base_url: string | null;
        created_at: string | null;
        updated_at: string | null;
      }>`
        SELECT provider, api_key, system_prompt, base_url, created_at, updated_at FROM user_api_keys WHERE user_id = ${userId}`.execute(db)
    ).rows;

    const result: Record<string, any> = {};
    const systemPrompts: Record<string, string> = {};
    const endpoints: Record<string, string> = {};
    for (const key of keys) {
      // The GitHub Copilot choice is a marker row, not a provider key.
      if (key.provider === CopilotAccess.PROVIDER) continue;
      const decrypted = this.decryptApiKey(key.api_key);
      const masked = decrypted ? '****' + decrypted.slice(-4) : null;
      result[key.provider] = { has_custom_key: !!decrypted, masked_key: masked, updated_at: key.updated_at };
      if (key.system_prompt) systemPrompts[key.provider] = key.system_prompt;
      // The user's own entry point; PHP applies it at chat time only with the user's own key
      // (ChatController::applyUserApiKeys).
      if (key.base_url) endpoints[key.provider] = key.base_url;
    }

    const modelRows = (
      await sql<{ provider: string; model: string }>`SELECT provider, model FROM user_model_selections WHERE user_id = ${userId}`.execute(db)
    ).rows;
    const models: Record<string, string> = {};
    for (const row of modelRows) {
      if (row.provider === CopilotAccess.PROVIDER) continue; // Settings → AI models shows it (GET /settings/copilot)
      models[row.provider] = row.model;
    }

    // Package model-lock: when the user is on the package's shared key (has_custom_key === false),
    // the package's default_model is authoritative and the user's saved selection is ignored on the
    // chat path. Frontend disables the dropdown for those providers and shows package_models[provider].
    // Mirrors ChatController/SettingsController.php's PackageResolver block (fail-open on error).
    const packageModels: Record<string, string> = {};
    const locked: Record<string, boolean> = {};
    try {
      const resolver = new PackageResolver();
      const userIdInt = /^\d+$/.test(String(userId)) ? Number(userId) : null;
      const pkg = await resolver.resolveForUser(userIdInt);
      const providersCfg = pkg.capabilities?.providers ?? [];
      if (providersCfg && typeof providersCfg === 'object') {
        for (const [providerKey, providerCfg] of Object.entries(providersCfg as Record<string, any>)) {
          if (!providerCfg || typeof providerCfg !== 'object' || !providerCfg.enabled) continue;
          const defaultModel = typeof providerCfg.default_model === 'string' ? providerCfg.default_model.trim() : '';
          if (defaultModel !== '') packageModels[providerKey] = defaultModel;
          const hasOwnKey = !!result[providerKey]?.has_custom_key;
          locked[providerKey] = !hasOwnKey;
        }
      }
    } catch {
      /* fail open — leave package_models/locked empty */
    }

    // Admin-set rates for the decision-model rows; null = unpriced.
    const rates = await SettingsController.routerRates(await DecisionProviders.keys());
    const decision_providers = await SettingsController.decisionProviders(userId, rates);

    // Each map is a PHP array: an empty one is [] on the wire, as PHP's json_encode writes it.
    return {
      success: true, keys: phpAssoc(result), models: phpAssoc(models), package_models: phpAssoc(packageModels),
      locked: phpAssoc(locked), system_prompts: phpAssoc(systemPrompts), endpoints: phpAssoc(endpoints),
      rates: phpAssoc(rates), decision_providers,
    };
  }

  /** POST /api/v1/settings/keys */
  async saveKeys(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const keys: Record<string, any> = ctx.body.keys ?? {};
    const models: Record<string, any> = ctx.body.models ?? {};
    const systemPrompts: Record<string, any> = ctx.body.system_prompts ?? {};
    // Per-provider entry points (base URL of a gateway that fronts several providers). Same
    // contract as system_prompts: '' clears, missing leaves untouched.
    const endpoints: Record<string, any> = ctx.body.endpoints ?? {};

    if (
      !Object.keys(keys).length &&
      !Object.keys(models).length &&
      !Object.keys(systemPrompts).length &&
      !Object.keys(endpoints).length
    ) {
      return { status_code: 400, success: false, error: 'No keys, models, system_prompts or endpoints provided' };
    }

    // Validate endpoints before writing anything, so a bad URL saves nothing.
    for (const [provider, url] of Object.entries(endpoints)) {
      const value = typeof url === 'string' ? url.trim() : '';
      if (value !== '' && !/^https?:\/\/[^\s/]+/i.test(value)) {
        return { status_code: 400, success: false, error: `Invalid endpoint for ${provider}: must start with http:// or https://` };
      }
    }

    const valid = SettingsController.VALID_PROVIDERS;
    // Decision-provider keys are stored like LLM keys, encrypted the same way, but have no model
    // choice and no system prompt.
    const validKey = [...valid, ...(await DecisionProviders.keys())];
    let savedCount = 0;
    for (const [provider, apiKey] of Object.entries(keys)) {
      if (!validKey.includes(provider)) continue;
      if (typeof apiKey !== 'string' || apiKey.trim() === '') continue;
      const encryptedKey = this.encryptApiKey(apiKey.trim());
      await sql`
        INSERT INTO user_api_keys (user_id, provider, api_key, created_at, updated_at)
        VALUES (${userId}, ${provider}, ${encryptedKey}, NOW(), NOW())
        ON DUPLICATE KEY UPDATE api_key = VALUES(api_key), updated_at = NOW()`.execute(db);
      savedCount++;
    }

    let modelCount = 0;
    for (const [provider, model] of Object.entries(models)) {
      if (!valid.includes(provider)) continue;
      if (typeof model !== 'string' || model.trim() === '') continue;
      await this.saveModelSelection(userId, provider, model.trim());
      modelCount++;
    }

    let promptCount = 0;
    for (const [provider, prompt] of Object.entries(systemPrompts)) {
      if (!valid.includes(provider)) continue;
      if (typeof prompt !== 'string') continue;
      const value = prompt.trim();
      const stored = value === '' ? null : value;
      await sql`
        INSERT INTO user_api_keys (user_id, provider, api_key, system_prompt, created_at, updated_at)
        VALUES (${userId}, ${provider}, '', ${stored}, NOW(), NOW())
        ON DUPLICATE KEY UPDATE system_prompt = VALUES(system_prompt), updated_at = NOW()`.execute(db);
      promptCount++;
    }

    // Save per-provider entry points, stored without a trailing slash since providers append
    // their own path.
    let endpointCount = 0;
    for (const [provider, url] of Object.entries(endpoints)) {
      // Decision providers too: they can sit behind a gateway (full URL).
      if (!validKey.includes(provider)) continue;
      if (typeof url !== 'string') continue;
      const value = url.trim().replace(/\/+$/, '');
      const stored = value === '' ? null : value;
      await sql`
        INSERT INTO user_api_keys (user_id, provider, api_key, base_url, created_at, updated_at)
        VALUES (${userId}, ${provider}, '', ${stored}, NOW(), NOW())
        ON DUPLICATE KEY UPDATE base_url = VALUES(base_url), updated_at = NOW()`.execute(db);
      endpointCount++;
    }

    return {
      success: true,
      message: `Saved ${savedCount} API key(s), ${modelCount} model(s), ${promptCount} system prompt(s), ${endpointCount} endpoint(s)`,
      saved_count: savedCount,
      model_count: modelCount,
      prompt_count: promptCount,
      endpoint_count: endpointCount,
    };
  }

  /** DELETE /api/v1/settings/keys */
  async clearKeys(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    // Provider keys only: the GitHub Copilot choice and its model stay (Settings → AI models).
    const delKeys = await sql`DELETE FROM user_api_keys WHERE user_id = ${userId} AND provider <> ${CopilotAccess.PROVIDER}`.execute(db);
    const delModels = await sql`DELETE FROM user_model_selections WHERE user_id = ${userId} AND provider <> ${CopilotAccess.PROVIDER}`.execute(db);
    const deletedCount = Number(delKeys.numAffectedRows ?? 0);
    const modelDeletedCount = Number(delModels.numAffectedRows ?? 0);
    return { success: true, message: `Cleared ${deletedCount} API key(s) and ${modelDeletedCount} model selection(s)` };
  }

  /** Upsert the user's model for provider (user_model_selections). */
  private async saveModelSelection(userId: unknown, provider: string, model: string): Promise<void> {
    await sql`
      INSERT INTO user_model_selections (user_id, provider, model, updated_at)
      VALUES (${userId}, ${provider}, ${model}, NOW())
      ON DUPLICATE KEY UPDATE model = VALUES(model), updated_at = NOW()`.execute(db);
  }

  // --- Settings → AI models: provider keys or GitHub Copilot (own settings only) ----------

  /**
   * GET /settings/copilot → {available, chosen, connected, login, models, model_ids, model}; only
   * {available: false, chosen} where the install does not offer Copilot. Never a token.
   */
  async getCopilot(ctx: Ctx): Promise<ControllerResult> {
    const userId = CopilotAccess.userId(ctx.user_id);
    if (userId === null) return SettingsController.notSignedIn();
    const chosen = await CopilotAccess.isChosen(userId);
    if (!CopilotAccess.isAvailable()) {
      // Not offered here: no bridge call; `chosen` lets a user switched before switch back.
      return { success: true, available: false, chosen, status_code: 200 };
    }
    // Asked whatever the choice (Copilot is offered only to one person's install): someone choosing Copilot
    // must see the sign-in and the plan's models before the first Save.
    const [, health] = await this.copilotBridge('GET', '/health');
    const connected = health !== null && !phpEmptyValue(health.signed_in);
    const modelIds = connected ? (await CopilotAccess.models()) ?? [] : [];
    return {
      success: true,
      available: true,
      chosen,
      connected,
      login: connected && typeof health?.login === 'string' ? health.login : null,
      models: connected ? Math.trunc(Number(health?.models ?? modelIds.length)) || 0 : 0,
      model_ids: modelIds,
      model: await CopilotAccess.selectedModel(userId),
      status_code: 200,
    };
  }

  /** POST /settings/copilot {chosen: bool, model?: string}: the user's choice and their default Copilot model. */
  async saveCopilot(ctx: Ctx): Promise<ControllerResult> {
    const userId = CopilotAccess.userId(ctx.user_id);
    if (userId === null) return SettingsController.notSignedIn();
    const body = ctx.body ?? {};
    if (typeof body.chosen !== 'boolean') return { success: false, error: 'chosen must be true or false', status_code: 400 };
    const raw = body.model ?? null;
    if (raw !== null && typeof raw !== 'string') return { success: false, error: 'model must be a string', status_code: 400 };
    // Switching back to provider keys is always allowed.
    if (body.chosen && !CopilotAccess.isAvailable()) return SettingsController.notAvailable();
    await CopilotAccess.choose(userId, body.chosen);
    const model = String(raw ?? '').trim();
    if (model !== '') await this.saveModelSelection(userId, CopilotAccess.PROVIDER, model);
    return { success: true, chosen: body.chosen, status_code: 200 };
  }

  /** POST /settings/copilot/connect: start GitHub's device sign-in → {user_code, verification_uri, expires_in}. */
  async startCopilotConnect(ctx: Ctx): Promise<ControllerResult> {
    if (CopilotAccess.userId(ctx.user_id) === null) return SettingsController.notSignedIn();
    if (!CopilotAccess.isAvailable()) return SettingsController.notAvailable();
    const [status, body] = await this.copilotBridge('POST', '/auth/device/start');
    if (status !== 200 || body === null || typeof body.user_code !== 'string') return SettingsController.bridgeFailed(body);
    return {
      success: true,
      user_code: body.user_code,
      verification_uri: String(body.verification_uri ?? ''),
      expires_in: Math.trunc(Number(body.expires_in ?? 0)) || 0,
      status_code: 200,
    };
  }

  /** GET /settings/copilot/connect: the sign-in's state → {state: pending|connected|failed, login?, models?, reason?}. */
  async copilotConnectStatus(ctx: Ctx): Promise<ControllerResult> {
    if (CopilotAccess.userId(ctx.user_id) === null) return SettingsController.notSignedIn();
    if (!CopilotAccess.isAvailable()) return SettingsController.notAvailable();
    return SettingsController.signInState(...(await this.copilotBridge('GET', '/auth/device/status')));
  }

  /** POST /settings/copilot/token {token}: sign in with a pasted fine-grained token (Copilot Requests). */
  async setCopilotToken(ctx: Ctx): Promise<ControllerResult> {
    if (CopilotAccess.userId(ctx.user_id) === null) return SettingsController.notSignedIn();
    if (!CopilotAccess.isAvailable()) return SettingsController.notAvailable();
    const token = ctx.body?.token ?? null;
    if (typeof token !== 'string' || token.trim() === '') return { success: false, error: 'token is required', status_code: 400 };
    const out = SettingsController.signInState(...(await this.copilotBridge('POST', '/auth/token', { token: token.trim() })));
    if (typeof out.reason === 'string') out.reason = out.reason.split(token.trim()).join('***');
    return out;
  }

  /** POST /settings/copilot/disconnect: sign the bridge out. */
  async disconnectCopilot(ctx: Ctx): Promise<ControllerResult> {
    if (CopilotAccess.userId(ctx.user_id) === null) return SettingsController.notSignedIn();
    if (!CopilotAccess.isAvailable()) return SettingsController.notAvailable();
    return SettingsController.signInState(...(await this.copilotBridge('POST', '/auth/logout')));
  }

  /**
   * GET /settings/copilot/package-token → {token}: the bridge's sign-in, for the editor to write into a
   * compiled Copilot program's own .env (COPILOT_GITHUB_TOKEN). Only for the signed-in user whose calls go
   * through Copilot; null when the bridge holds none it can hand out (not signed in, or a device login whose
   * token file was not found). Never logged; the bridge's body is never relayed; never cached (no-store).
   */
  async copilotPackageToken(ctx: Ctx): Promise<ControllerResult> {
    const userId = CopilotAccess.userId(ctx.user_id);
    if (userId === null) return SettingsController.notSignedIn();
    if (!(await CopilotAccess.isRouted(userId))) {
      return { success: false, error: 'Only for a user who reaches the models through GitHub Copilot.', status_code: 403 };
    }
    const [status, body] = await this.copilotBridge('GET', '/auth/token');
    if (status !== 200 || body === null) {
      return { success: false, error: 'The GitHub Copilot service is not reachable. Start it, then try again.', status_code: 502 };
    }
    const token = body.token ?? null;
    return {
      success: true,
      token: typeof token === 'string' && token !== '' ? token : null,
      status_code: 200,
      http_headers: { 'Cache-Control': 'no-store' },
    };
  }

  private static notAvailable(): ControllerResult {
    return { success: false, error: CopilotAccess.NOT_AVAILABLE, status_code: 403 };
  }

  private static notSignedIn(): ControllerResult {
    return { success: false, error: 'Authentication required', status_code: 401 };
  }

  /** The bridge's sign-in answer, field by field (never its whole body: no token can pass). */
  private static signInState(status: number, body: Record<string, any> | null): ControllerResult {
    const state = body?.state ?? null;
    if (status !== 200 || !['pending', 'connected', 'failed'].includes(state)) return SettingsController.bridgeFailed(body);
    CopilotAccess.forgetModels();
    const out: ControllerResult = { success: true, state, status_code: 200 };
    if (state === 'connected') {
      out.login = typeof body?.login === 'string' ? body.login : null;
      out.models = Math.trunc(Number(body?.models ?? 0)) || 0;
    }
    if (typeof body?.reason === 'string') out.reason = body.reason;
    return out;
  }

  private static bridgeFailed(body: Record<string, any> | null): ControllerResult {
    const message = body?.error?.message ?? body?.detail ?? null;
    return {
      success: false,
      error: typeof message === 'string' && message !== '' ? message : 'The GitHub Copilot service is not reachable. Start it, then try again.',
      status_code: 502,
    };
  }

  /**
   * One call to the copilot bridge's sign-in service: [HTTP status (0 = unreachable), decoded JSON object
   * body or null]. Nothing of it is logged (GET /auth/token answers with the sign-in itself).
   */
  private async copilotBridge(method: 'GET' | 'POST', path: string, json: Record<string, any> | null = null): Promise<[number, Record<string, any> | null]> {
    // device/start waits for GitHub's code, as does signing in with a pasted token; the others answer at once.
    const timeout = path === '/auth/device/start' || (method === 'POST' && path === '/auth/token') ? 60_000 : 10_000;
    const headers: Record<string, string> = { Accept: 'application/json' };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeout) };
    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(json ?? {});
    }
    try {
      const res = await fetch(CopilotAccess.bridgeUrl() + path, init);
      let body: any = null;
      try {
        body = JSON.parse(await res.text());
      } catch {
        body = null;
      }
      return [res.status, body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null];
    } catch {
      return [0, null];
    }
  }

  // --- Auto-heal settings -----------------------------------------------------------------

  private healDefaults() {
    return {
      heal_mode: 'off',
      heal_daily_budget_usd: 5.0,
      heal_per_heal_ceiling_usd: 1.0,
      heal_proposer_provider: 'claude',
      heal_eval_provider: 'kimi',
      heal_judge_provider: 'kimi',
      heal_max_iterations: 3,
      heal_runs_per_query: 3,
    } as Record<string, any>;
  }

  /** GET /api/v1/settings/heal */
  async getHealSettings(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };
    const defaults = this.healDefaults();
    try {
      const row =
        (
          await sql<any>`
            SELECT heal_mode, heal_daily_budget_usd, heal_per_heal_ceiling_usd, heal_proposer_provider,
                   heal_eval_provider, heal_judge_provider, heal_max_iterations, heal_runs_per_query
            FROM users WHERE id = ${userId}`.execute(db)
        ).rows[0] ?? {};
      const s = { ...defaults };
      for (const [k, def] of Object.entries(defaults)) {
        if (row[k] !== undefined && row[k] !== null) {
          s[k] = typeof def === 'number' ? (Number.isInteger(def) ? parseInt(row[k], 10) : parseFloat(row[k])) : String(row[k]);
        }
      }
      return { success: true, settings: s };
    } catch (e: any) {
      return { success: true, settings: defaults };
    }
  }

  /** POST /api/v1/settings/heal */
  async saveHealSettings(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const b = ctx.body ?? {};
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };
    const valid = SettingsController.VALID_PROVIDERS;
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    const mode = ['off', 'ask', 'auto'].includes(b.heal_mode) ? b.heal_mode : 'off';
    const evalP = valid.includes(b.heal_eval_provider) ? b.heal_eval_provider : 'kimi';
    const proposer = valid.includes(b.heal_proposer_provider) ? b.heal_proposer_provider : 'claude';
    const judge = valid.includes(b.heal_judge_provider) ? b.heal_judge_provider : 'kimi';
    const budget = clamp(Number(b.heal_daily_budget_usd ?? 5.0) || 0, 0, 1000);
    const ceiling = clamp(Number(b.heal_per_heal_ceiling_usd ?? 1.0) || 0, 0, 1000);
    const iters = clamp(parseInt(b.heal_max_iterations ?? 3, 10) || 3, 1, 10);
    const runs = clamp(parseInt(b.heal_runs_per_query ?? 3, 10) || 3, 1, 5);

    try {
      await sql`
        UPDATE users SET heal_mode = ${mode}, heal_daily_budget_usd = ${budget}, heal_per_heal_ceiling_usd = ${ceiling},
               heal_proposer_provider = ${proposer}, heal_eval_provider = ${evalP}, heal_judge_provider = ${judge},
               heal_max_iterations = ${iters}, heal_runs_per_query = ${runs} WHERE id = ${userId}`.execute(db);
      return {
        success: true,
        settings: {
          heal_mode: mode,
          heal_daily_budget_usd: budget,
          heal_per_heal_ceiling_usd: ceiling,
          heal_proposer_provider: proposer,
          heal_eval_provider: evalP,
          heal_judge_provider: judge,
          heal_max_iterations: iters,
          heal_runs_per_query: runs,
        },
      };
    } catch (e: any) {
      return { status_code: 500, success: false, error: 'Save failed' };
    }
  }

  // --- Skill-genesis settings (promotion mode + cost guards) ------------------------------
  // Spec: docs/specs/2026-07-14-skill-genesis-design.md §8 (L0 subset).
  // Default mode 'off' = the system only lists proposals a user creates manually; it never spends.

  private genesisDefaults() {
    return {
      genesis_mode: 'off', // off | suggest | ask | auto
      genesis_daily_budget_usd: 3.0,
      genesis_per_skill_ceiling_usd: 1.5,
      genesis_max_skills_per_week: 2,
      genesis_reflection_provider: 'kimi',
    } as Record<string, any>;
  }

  /** GET /api/v1/settings/genesis */
  async getGenesisSettings(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };
    const defaults = this.genesisDefaults();
    // PHP casts by the default's type (is_int vs is_float); JS can't tell 3.0 from 3, so the
    // USD fields are listed explicitly to keep their decimals.
    const floatKeys = new Set(['genesis_daily_budget_usd', 'genesis_per_skill_ceiling_usd']);
    try {
      const row =
        (
          await sql<any>`
            SELECT genesis_mode, genesis_daily_budget_usd, genesis_per_skill_ceiling_usd,
                   genesis_max_skills_per_week, genesis_reflection_provider
            FROM users WHERE id = ${userId}`.execute(db)
        ).rows[0] ?? {};
      const s = { ...defaults };
      for (const [k, def] of Object.entries(defaults)) {
        if (row[k] !== undefined && row[k] !== null) {
          s[k] = typeof def === 'number' ? (floatKeys.has(k) ? parseFloat(row[k]) : parseInt(row[k], 10)) : String(row[k]);
        }
      }
      return { success: true, settings: s };
    } catch (e: any) {
      return { success: true, settings: defaults };
    }
  }

  /** POST /api/v1/settings/genesis */
  async saveGenesisSettings(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const b = ctx.body ?? {};
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };
    // NB: genesis accepts a wider provider list than heal (glm/gamma4) — mirrors PHP.
    const valid = ['claude', 'openai', 'gemini', 'grok', 'deepseek', 'kimi', 'glm', 'gamma4'];
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

    const mode = ['off', 'suggest', 'ask', 'auto'].includes(b.genesis_mode) ? b.genesis_mode : 'off';
    const prov = valid.includes(b.genesis_reflection_provider) ? b.genesis_reflection_provider : 'kimi';
    const budget = clamp(Number(b.genesis_daily_budget_usd ?? 3.0) || 0, 0, 1000);
    const ceiling = clamp(Number(b.genesis_per_skill_ceiling_usd ?? 1.5) || 0, 0, 1000);
    // 0 is a legal value (min bound), so NaN-guard instead of `|| default`.
    const weeklyRaw = parseInt(b.genesis_max_skills_per_week ?? 2, 10);
    const weekly = clamp(Number.isNaN(weeklyRaw) ? 0 : weeklyRaw, 0, 50);

    try {
      await sql`
        UPDATE users SET genesis_mode = ${mode}, genesis_daily_budget_usd = ${budget},
               genesis_per_skill_ceiling_usd = ${ceiling}, genesis_max_skills_per_week = ${weekly},
               genesis_reflection_provider = ${prov} WHERE id = ${userId}`.execute(db);
      return {
        success: true,
        settings: {
          genesis_mode: mode,
          genesis_daily_budget_usd: budget,
          genesis_per_skill_ceiling_usd: ceiling,
          genesis_max_skills_per_week: weekly,
          genesis_reflection_provider: prov,
        },
      };
    } catch (e: any) {
      return { status_code: 500, success: false, error: 'Save failed' };
    }
  }

  // --- Avatar / voice provider settings ----------------------------------------------------

  /**
   * GET /api/v1/settings/providers — mirrors SettingsController.php::getProviderSettings.
   * Per-category (avatar|voice) enabled flag + configured providers (key presence, settings JSON,
   * enabled, which one is active). ensure*TableExists DDL is NOT replicated (tables exist).
   */
  async getProviderSettings(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;

    // Category-level enabled settings.
    const categoryRows = (
      await sql<{ category: string; enabled: number }>`
        SELECT category, enabled FROM user_category_settings WHERE user_id = ${userId}`.execute(db)
    ).rows;

    const categoryEnabled: Record<string, boolean> = { avatar: true, voice: true };
    for (const row of categoryRows) categoryEnabled[row.category] = !!Number(row.enabled);

    // Provider-level settings.
    const rows = (
      await sql<any>`
        SELECT category, provider, api_key, settings, is_active, enabled
        FROM user_provider_settings
        WHERE user_id = ${userId}`.execute(db)
    ).rows;

    const result: Record<string, any> = {
      avatar: { active: null, enabled: categoryEnabled.avatar, providers: {} },
      voice: { active: null, enabled: categoryEnabled.voice, providers: {} },
    };

    for (const row of rows) {
      // PHP: $row['settings'] ? json_decode($row['settings'], true) : null -- a decoded {} is [] on the wire.
      const settings = row.settings && row.settings !== '0' ? phpJsonDecodeAssoc(row.settings) : null;
      // PHP auto-vivifies another category but answers only avatar and voice.
      const bucket = result[row.category] ?? (result[row.category] = { providers: {} });
      bucket.providers[row.provider] = {
        has_key: !!row.api_key,
        settings,
        enabled: row.enabled !== undefined && row.enabled !== null ? !!Number(row.enabled) : true,
      };
      if (Number(row.is_active) === 1) bucket.active = row.provider;
    }

    // An empty providers map is [] on the wire, as PHP's json_encode writes it.
    return {
      success: true,
      avatar: { ...result.avatar, providers: phpAssoc(result.avatar.providers) },
      voice: { ...result.voice, providers: phpAssoc(result.voice.providers) },
      status_code: 200,
    };
  }

  /**
   * POST /api/v1/settings/provider — mirrors SettingsController.php::saveProvider.
   * Upserts one provider row; a blank/absent api_key on update keeps the stored key.
   */
  async saveProvider(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const input = ctx.body ?? {};

    const category = input.category ?? '';
    const provider = input.provider ?? '';
    const apiKey = input.api_key ?? null;
    let settings = input.settings ?? null;

    if (!['avatar', 'voice'].includes(category)) {
      return { success: false, error: 'Invalid category. Must be "avatar" or "voice"', status_code: 400 };
    }

    const validAvatarProviders = ['did', 'anam', 'heygen', 'tavus'];
    const validVoiceProviders = ['gemini', 'grok', 'hume', 'elevenlabs'];

    if (category === 'avatar' && !validAvatarProviders.includes(provider)) {
      return { success: false, error: 'Invalid avatar provider', status_code: 400 };
    }
    if (category === 'voice' && !validVoiceProviders.includes(provider)) {
      return { success: false, error: 'Invalid voice provider', status_code: 400 };
    }

    // Encrypt API key if provided.
    let encryptedKey: string | null = null;
    if (typeof apiKey === 'string' && apiKey.trim() !== '') {
      encryptedKey = this.encryptApiKey(apiKey.trim());
    }

    // Parse settings if string (invalid JSON → null, json_decode parity).
    if (typeof settings === 'string') {
      try {
        settings = JSON.parse(settings);
      } catch {
        settings = null;
      }
    }
    const settingsJson = settings ? JSON.stringify(settings) : null;

    // Check if record exists.
    const existing = (
      await sql<{ id: number }>`SELECT id, api_key FROM user_provider_settings
             WHERE user_id = ${userId} AND category = ${category} AND provider = ${provider}`.execute(db)
    ).rows[0];

    if (existing) {
      if (encryptedKey !== null) {
        await sql`UPDATE user_provider_settings
                  SET api_key = ${encryptedKey}, settings = ${settingsJson}, updated_at = NOW()
                  WHERE user_id = ${userId} AND category = ${category} AND provider = ${provider}`.execute(db);
      } else {
        await sql`UPDATE user_provider_settings
                  SET settings = ${settingsJson}, updated_at = NOW()
                  WHERE user_id = ${userId} AND category = ${category} AND provider = ${provider}`.execute(db);
      }
    } else {
      await sql`INSERT INTO user_provider_settings
                (user_id, category, provider, api_key, settings, is_active, created_at, updated_at)
                VALUES (${userId}, ${category}, ${provider}, ${encryptedKey}, ${settingsJson}, 0, NOW(), NOW())`.execute(db);
    }

    return { success: true, message: `Provider '${provider}' saved for ${category}`, status_code: 200 };
  }

  /**
   * POST /api/v1/settings/provider/active — mirrors SettingsController.php::setActiveProvider.
   * Marks one provider active within a category (avatar|voice), deactivating its siblings.
   * ensureProviderSettingsTableExists DDL is NOT replicated (user_provider_settings exists).
   * NB: PHP returns 400 (not 404) when the provider row is absent — mirrored faithfully.
   */
  async setActiveProvider(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const input = ctx.body ?? {};

    const category = input.category ?? '';
    const provider = input.provider ?? '';

    if (!['avatar', 'voice'].includes(category)) {
      return { success: false, error: 'Invalid category. Must be "avatar" or "voice"', status_code: 400 };
    }

    if (!provider) {
      return { success: false, error: 'Provider is required', status_code: 400 };
    }

    // Verify the provider exists for this user.
    const existing = (
      await sql<{ id: number }>`SELECT id FROM user_provider_settings
             WHERE user_id = ${userId} AND category = ${category} AND provider = ${provider}`.execute(db)
    ).rows[0];

    if (!existing) {
      return { success: false, error: `Provider '${provider}' not configured for ${category}`, status_code: 400 };
    }

    // Deactivate all providers in this category for this user.
    await sql`UPDATE user_provider_settings SET is_active = 0
              WHERE user_id = ${userId} AND category = ${category}`.execute(db);

    // Activate the selected provider.
    await sql`UPDATE user_provider_settings SET is_active = 1, updated_at = NOW()
              WHERE user_id = ${userId} AND category = ${category} AND provider = ${provider}`.execute(db);

    return { success: true, message: `Active ${category} provider set to '${provider}'`, status_code: 200 };
  }

  /**
   * DELETE /api/v1/settings/provider — mirrors SettingsController.php::deleteProvider.
   * Category/provider come from the request body; deleting an unconfigured provider still 200s
   * (deleted: false) — mirrored faithfully.
   */
  async deleteProvider(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const input = ctx.body ?? {};

    const category = input.category ?? '';
    const provider = input.provider ?? '';

    if (!['avatar', 'voice'].includes(category)) {
      return { success: false, error: 'Invalid category. Must be "avatar" or "voice"', status_code: 400 };
    }

    if (!provider) {
      return { success: false, error: 'Provider is required', status_code: 400 };
    }

    const res = await sql`DELETE FROM user_provider_settings
              WHERE user_id = ${userId} AND category = ${category} AND provider = ${provider}`.execute(db);
    const deleted = Number(res.numAffectedRows ?? 0) > 0;

    return {
      success: true,
      message: deleted
        ? `Provider '${provider}' deleted from ${category}`
        : `Provider '${provider}' was not configured for ${category}`,
      deleted,
      status_code: 200,
    };
  }

  // --- Storage settings -------------------------------------------------------------------

  /** GET /api/v1/settings/storage */
  async getStorageSettings(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };

    const user =
      (await sql<{ storage_provider: string | null; storage_folder: string | null }>`SELECT storage_provider, storage_folder FROM users WHERE id = ${userId}`.execute(db)).rows[0] ??
      ({} as any);

    // Auto-correct stale rows to the canonical folder name (DB only; physical folder creation
    // on the storage provider is not ported — see class note).
    let folder = user.storage_folder ?? '';
    if (folder !== SettingsController.OFFICIAL_USER_FOLDER) {
      await sql`UPDATE users SET storage_folder = ${SettingsController.OFFICIAL_USER_FOLDER} WHERE id = ${userId}`.execute(db);
      folder = SettingsController.OFFICIAL_USER_FOLDER;
    }

    return {
      success: true,
      data: { provider: user.storage_provider ?? 'local', folder, available_providers: ['local', 's3', 'gdrive', 'onedrive'] },
    };
  }

  /** POST /api/v1/settings/storage */
  async saveStorageSettings(ctx: Ctx): Promise<ControllerResult> {
    const userId = ctx.user_id;
    const body = ctx.body ?? {};
    if (!userId) return { status_code: 401, success: false, error: 'Authentication required' };

    const provider = body.provider ?? 'local';
    let folder = String(body.folder ?? '').trim();
    if (!SettingsController.VALID_STORAGE.includes(provider)) {
      return { status_code: 400, success: false, error: 'Invalid storage provider' };
    }
    // Force the canonical folder name (silent normalization, matching PHP).
    if (folder !== SettingsController.OFFICIAL_USER_FOLDER) folder = SettingsController.OFFICIAL_USER_FOLDER;

    try {
      await sql`UPDATE users SET storage_provider = ${provider}, storage_folder = ${folder} WHERE id = ${userId}`.execute(db);
      // Physical universalFS folder creation is not ported (filesystem side effect, out of scope).
      return { success: true, message: 'Storage settings saved', data: { provider, folder, folder_created: false } };
    } catch (e: any) {
      return { status_code: 500, success: false, error: e?.message ?? 'Save failed' };
    }
  }
}

/** PHP empty() for a decoded JSON value. */
function phpEmptyValue(v: unknown): boolean {
  return v === undefined || v === null || v === false || v === 0 || v === '' || v === '0' || (Array.isArray(v) && v.length === 0);
}
