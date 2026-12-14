import { sql } from 'kysely';
import { db } from '../db/pools';
import { config } from '../config/env';
import { ProviderConfig } from '../Contracts/types';
import { Edition, EditionConfig } from './Edition';
import { RobotAccount } from './RobotAccount';
import { CopilotChoiceUnknownError } from './CopilotChoiceUnknownError';

export { CopilotChoiceUnknownError };

/** The part of the config the Copilot choice reads (PHP $config keys of the same names). */
export type CopilotConfig = EditionConfig & {
  copilot_dev_shared_signin?: boolean;
  copilot_bridge_url?: string | null;
};

/**
 * A call GitHub Copilot cannot serve (embeddings, live voice), refused for a user who chose Copilot.
 * The message is written for the user (CopilotAccess.NO_EMBEDDINGS / NO_VOICE): show it as is.
 * Mirrors backend/src/Exceptions/CopilotRefusedException.php.
 */
export class CopilotRefusedError extends Error {}

/** A routed call with no model known: refused, never guessed (PHP ProviderException "No model is set ..."). */
export class CopilotNoModelError extends Error {}

/**
 * The per-user choice "reach the models through GitHub Copilot". Mirrors backend/src/Services/CopilotAccess.php.
 *
 * Stored as an enabled `user_api_keys` row with provider 'copilot' and an empty api_key (no schema change).
 * When chosen on an install that offers it, every chat call goes to the copilot bridge (OpenAI-compatible,
 * `/v1`) with the model the named provider would have used. Strict: no fallback to any provider key.
 *
 * PHP routes inside LLMManager (routeAllTo: one cloned copilot provider per name). The TS call paths resolve
 * one provider config per call, so the routing is `route()`: the copilot config for that call, or null for a
 * user on provider keys.
 */
export class CopilotAccess {
  static readonly PROVIDER = 'copilot';

  static readonly NOT_CONNECTED = "GitHub Copilot isn't connected. Connect it in Settings → AI models.";
  static readonly NO_EMBEDDINGS = 'Not available with GitHub Copilot: Copilot does not offer embeddings.';
  static readonly NO_VOICE = 'Not available with GitHub Copilot: Copilot does not offer live voice.';
  static readonly NOT_AVAILABLE = 'GitHub Copilot is available in the individual edition.';
  static readonly NO_DECISION_PROVIDERS = 'Not available with GitHub Copilot: dispatchers route with their own model through Copilot.';

  private static readonly DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8792';
  private static readonly MODELS_TTL_MS = 600_000;

  /** The bridge's model ids per bridge URL (10 minutes; a failure is never cached). */
  private static modelCache: Record<string, { at: number; models: string[] }> = {};

  /**
   * Whether this install offers GitHub Copilot. The bridge holds ONE sign-in for the whole install, so only
   * the individual edition (one person) has it; a developer can opt in on another edition with
   * COPILOT_DEV_SHARED_SIGNIN=1 (config copilot_dev_shared_signin), knowing every user then shares that one
   * GitHub account.
   */
  static isAvailable(cfg: CopilotConfig = config): boolean {
    if (Edition.isIndividual(CopilotAccess.withEdition(cfg)) || cfg.copilot_dev_shared_signin === true) return true;
    return process.env.COPILOT_DEV_SHARED_SIGNIN === '1';
  }

  /**
   * cfg with `edition` from GPT_EDITION when it has none: a config stripped of its edition must not read as
   * "not individual" (that would send a Copilot user to provider keys). PHP withEdition.
   */
  private static withEdition(cfg: CopilotConfig): CopilotConfig {
    if (Object.prototype.hasOwnProperty.call(cfg, 'edition')) return cfg;
    return { ...cfg, edition: process.env.GPT_EDITION ?? '' };
  }

  /**
   * Whether userId's calls go through Copilot: chosen, on an install that offers it.
   * @throws CopilotChoiceUnknownError the choice could not be read (never "keys" by default)
   */
  static async isRouted(userId: number | null, cfg: CopilotConfig = config): Promise<boolean> {
    return CopilotAccess.isAvailable(cfg) && (await CopilotAccess.isChosen(userId, cfg));
  }

  /**
   * Whether userId chose GitHub Copilot (an enabled 'copilot' row). On the individual edition (one person per
   * install) the robot has no choice of its own: it follows the person, read here, so a robot created after
   * the choice is routed too.
   * @throws CopilotChoiceUnknownError the database could not answer: fail closed, never keys
   */
  static async isChosen(userId: number | null, cfg: CopilotConfig = config): Promise<boolean> {
    if (userId === null) return false;
    try {
      const rows = Edition.isIndividual(CopilotAccess.withEdition(cfg)) && userId === (await RobotAccount.id())
        ? (await sql<any>`SELECT 1 AS one FROM user_api_keys WHERE provider = ${CopilotAccess.PROVIDER} AND enabled = 1 AND user_id <> ${userId} LIMIT 1`.execute(db)).rows
        : (await sql<any>`SELECT 1 AS one FROM user_api_keys WHERE user_id = ${userId} AND provider = ${CopilotAccess.PROVIDER} AND enabled = 1 LIMIT 1`.execute(db)).rows;
      return rows.length > 0;
    } catch (e: any) {
      console.error('[CopilotAccess] isChosen failed: ' + (e?.message ?? e));
      throw new CopilotChoiceUnknownError(e);
    }
  }

  /**
   * Turn the choice on or off for userId: that user's row only. The robot follows the person on the individual
   * edition when the choice is read (isChosen), never by a copied row.
   */
  static async choose(userId: number, on: boolean): Promise<void> {
    await sql`DELETE FROM user_api_keys WHERE user_id = ${userId} AND provider = ${CopilotAccess.PROVIDER}`.execute(db);
    if (on) {
      await sql`INSERT INTO user_api_keys (user_id, provider, api_key, enabled) VALUES (${userId}, ${CopilotAccess.PROVIDER}, '', 1)`.execute(db);
    }
  }

  /** The app's copilot bridge, without the /v1 suffix. */
  static bridgeUrl(cfg: CopilotConfig = config): string {
    const url = cfg.copilot_bridge_url ?? (process.env.COPILOT_BRIDGE_URL || CopilotAccess.DEFAULT_BRIDGE_URL);
    return String(url).replace(/\/+$/, '');
  }

  /** A request's user id as the choice is stored (an int), or null for guests and 'demo-user'. */
  static userId(raw: unknown): number | null {
    if (typeof raw === 'number') return Number.isFinite(raw) && Math.trunc(raw) > 0 ? Math.trunc(raw) : null;
    if (typeof raw === 'string' && /^\s*[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?\s*$/.test(raw)) {
      const n = Math.trunc(Number(raw));
      return n > 0 ? n : null;
    }
    return null;
  }

  /** Throws message (NO_EMBEDDINGS / NO_VOICE) when userId's calls go through Copilot, which cannot serve that call. */
  static async refuseIfChosen(userId: number | null, message: string, cfg: CopilotConfig = config): Promise<void> {
    if (await CopilotAccess.isRouted(userId, cfg)) throw new CopilotRefusedError(message);
  }

  /**
   * The provider config of one call to the bridge (PHP CopilotAccess::apply's `providers.copilot` block):
   * the model verbatim, no key (the bridge holds the sign-in).
   */
  static providerConfig(model: string, cfg: CopilotConfig = config, limits: { max_tokens?: number; temperature?: number } = {}): ProviderConfig {
    return {
      provider_key: CopilotAccess.PROVIDER,
      api_key: '',
      model,
      base_url: CopilotAccess.bridgeUrl(cfg) + '/v1',
      chat_endpoint: '/chat/completions',
      api_format: 'openai',
      max_tokens: limits.max_tokens ?? 4096,
      temperature: limits.temperature ?? 0.7,
      system_prompt: null,
      display_name: 'GitHub Copilot',
      streaming: true,
      supports_tools: true,
    };
  }

  /**
   * The model a call names a provider with, the way LLMManager::routeAllTo picks it: the call's own, else
   * the named provider's configured model. Null when neither is known: refused, never guessed.
   */
  static modelFor(callModel: string | null | undefined, namedModel: string | null | undefined): string | null {
    const own = String(callModel ?? '').trim();
    if (own !== '') return own;
    const named = String(namedModel ?? '');
    return named !== '' ? named : null;
  }

  /**
   * The bridge config for one call when userId's calls go through Copilot, else null (provider keys).
   * `named` is the config the named provider would have used (its model counts when the call names none;
   * the name 'copilot' has no model of its own). No model known: CopilotNoModelError naming the provider.
   */
  static async route(
    userId: number | null,
    name: string,
    named: ProviderConfig | null,
    callModel: string | null = null,
    cfg: CopilotConfig = config,
    limits: { max_tokens?: number; temperature?: number } = {},
  ): Promise<ProviderConfig | null> {
    if (!(await CopilotAccess.isRouted(userId, cfg))) return null;
    const own = name.toLowerCase() === CopilotAccess.PROVIDER ? null : named?.model ?? null;
    const model = CopilotAccess.modelFor(callModel, own);
    if (model === null) throw new CopilotNoModelError(`No model is set for provider '${name}'`);
    // As PHP's routed copy (a clone of the copilot provider): the bridge's own limits unless the call sets them.
    return CopilotAccess.providerConfig(model, cfg, limits);
  }

  /**
   * The model a request names for provider 'copilot' (the user's pick in the model picker), for this call.
   * Any other provider or an empty model: null. Mirrors CopilotAccess::withRequestModel.
   */
  static withRequestModel(provider: string | null, model: unknown): string | null {
    const m = typeof model === 'string' ? model.trim() : '';
    return provider === CopilotAccess.PROVIDER && m !== '' ? m : null;
  }

  /**
   * The Copilot plan's model ids, in the bridge's order (GET /v1/models), cached per process for 10 minutes
   * per bridge URL. Null when the bridge is down or not signed in; a failure is never cached.
   */
  static async models(cfg: CopilotConfig = config): Promise<string[] | null> {
    const base = CopilotAccess.bridgeUrl(cfg);
    const hit = CopilotAccess.modelCache[base];
    if (hit && Date.now() - hit.at < CopilotAccess.MODELS_TTL_MS) return hit.models;
    let data: unknown = null;
    try {
      const res = await fetch(base + '/v1/models', { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (res.status === 200) data = JSON.parse(await res.text())?.data ?? null;
    } catch {
      data = null;
    }
    if (data === null || typeof data !== 'object') return null;
    const ids: string[] = [];
    for (const m of Object.values(data as Record<string, any>)) {
      if (m && typeof m === 'object' && typeof m.id === 'string' && m.id !== '') ids.push(m.id);
    }
    CopilotAccess.modelCache[base] = { at: Date.now(), models: ids };
    return ids;
  }

  /** Drop the cached model lists (tests, and after a sign-in change). */
  static forgetModels(): void {
    CopilotAccess.modelCache = {};
  }

  /** The Copilot model userId picked in Settings (user_model_selections), or null. */
  static async selectedModel(userId: number | null): Promise<string | null> {
    if (userId === null) return null;
    try {
      const row = (await sql<any>`SELECT model FROM user_model_selections WHERE user_id = ${userId} AND provider = ${CopilotAccess.PROVIDER} LIMIT 1`.execute(db)).rows[0];
      const model = row?.model;
      return typeof model === 'string' && model !== '' ? model : null;
    } catch {
      return null;
    }
  }
}
