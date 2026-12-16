import { db } from '../db/pools';
import { Ctx, ControllerResult } from '../Support/Http';
import { ToolsManager } from '../Services/ToolsManager';
import { MCPToolsLoader } from '../Services/MCPToolsLoader';
import { SearchFunctions } from '../Functions/SearchFunctions';
import { LLMProviderResolver } from '../Services/LLMProviderResolver';
import { chatProviderRows } from '../Services/ProviderKinds';
import { PackageResolver } from '../Services/PackageResolver';
import { CopilotAccess } from '../Services/CopilotAccess';
import { AgentDelegationFunctions } from '../AgentTeam/AgentDelegationFunctions';
import { phpEmpty } from '../Playbook/php';

/** Mirrors src/Controllers/ProviderController.php (the provider picker's data source). */
export class ProviderController {
  private readonly toolsManager: ToolsManager;

  constructor() {
    this.toolsManager = new ToolsManager();
    SearchFunctions.register(this.toolsManager);
  }

  private parseJson(v: any): any {
    if (v == null) return null;
    if (typeof v === 'object') return v;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }

  private async getProvidersFromDatabase(): Promise<any[]> {
    const rows = await db
      .selectFrom('system_llm_settings')
      .selectAll()
      .where('enabled', '=', 1)
      .orderBy('sort_order')
      .orderBy('display_name')
      .execute();
    // Router rows (Jev) store a key here but cannot chat: never offer them.
    return chatProviderRows(rows).map((r) => ({
      name: r.provider_key,
      display_name: r.display_name,
      model: r.model,
      available: true,
      supported_models: this.parseJson(r.supported_models) ?? [],
      max_tokens: Number(r.max_tokens),
      api_format: r.api_format,
    }));
  }

  /**
   * The provider names the caller's package enables (providers[name].enabled truthy), or null when the
   * package has no providers entry ("show everything"). Mirrors resolvePackageAllowedProviders.
   */
  private async resolvePackageAllowedProviders(userId: number | null): Promise<string[] | null> {
    try {
      const pkg: any = await new PackageResolver().resolveForUser(userId);
      const providers = pkg?.capabilities?.providers ?? null;
      if (providers === null || typeof providers !== 'object') return null;
      return Object.entries(providers)
        .filter(([, cfg]: [string, any]) => cfg !== null && typeof cfg === 'object' && !phpEmpty(cfg.enabled))
        .map(([name]) => name);
    } catch (e: any) {
      console.error('[ProviderController] Package allowlist resolution failed: ' + (e?.message ?? e));
      return null;
    }
  }

  /**
   * The providers the user may pick, as GET /providers lists them (Copilot plan only, or the enabled providers the
   * role package allows, marked with the user's own keys). Also what a server run checks its models against
   * (GraphWorkflowRunner.setProviderList, spec 2026-12-15-model-preflight-design). Mirrors ProviderController::providers.
   */
  async providers(userId: number | null): Promise<any[]> {
    return (await this.providerState(userId)).providers;
  }

  private async providerState(userId: any): Promise<{ providers: any[]; userHasCustomKeys: boolean; userEnabledProviders: string[] }> {
    const userIdForPackage = userId !== null && userId !== undefined && /^\d+$/.test(String(userId)) ? Number(userId) : null;
    // A GitHub Copilot user is offered the Copilot plan only: never a key provider (and no package filter).
    const copilot = await CopilotAccess.isRouted(CopilotAccess.userId(userId));
    let allProviders = copilot ? [await this.copilotProvider(CopilotAccess.userId(userId))] : await this.getProvidersFromDatabase();

    // Package-based allowlist: keep only providers the caller's role-based package has enabled.
    const allowedProviders = copilot ? null : await this.resolvePackageAllowedProviders(userIdForPackage);
    if (allowedProviders !== null) allProviders = allProviders.filter((p) => allowedProviders.includes(p.name ?? ''));

    let userHasCustomKeys = false;
    let userEnabledProviders: string[] = [];
    if (userId) {
      const keys = await db
        .selectFrom('user_api_keys')
        .select('provider')
        .where('user_id', '=', userId)
        .where('api_key', 'is not', null)
        .where('api_key', '!=', '')
        .execute();
      userEnabledProviders = keys.map((k) => k.provider);
      userHasCustomKeys = userEnabledProviders.length > 0;
    }

    const providers = allProviders.map((p) => {
      const user_has_key = userEnabledProviders.includes(p.name);
      return { ...p, user_has_key, available: userHasCustomKeys ? p.available || user_has_key : p.available };
    });
    return { providers, userHasCustomKeys, userEnabledProviders };
  }

  /** GET /api/v1/providers */
  async list(ctx: Ctx): Promise<ControllerResult> {
    try {
      const userId = ctx.user_id;
      const userIdForPackage = userId !== null && userId !== undefined && /^\d+$/.test(String(userId)) ? Number(userId) : null;
      const { providers, userHasCustomKeys, userEnabledProviders } = await this.providerState(userId);

      // Built-in function names + the GLOBAL MCP servers' tool names the package allows (PHP loads
      // with no user, so private servers are not listed) + the delegation tools.
      const functions = this.toolsManager.getRegisteredFunctions();
      try {
        const mcpAllowlist = await new PackageResolver().allowedMcpServers(userIdForPackage);
        const mcp = new MCPToolsLoader();
        await mcp.loadToolsForUser(userIdForPackage !== null ? String(userIdForPackage) : null, mcpAllowlist);
        for (const name of mcp.getTools().keys()) functions.push(name);
      } catch (e: any) {
        console.error('ProviderController: Failed to load MCP tools: ' + (e?.message ?? e));
      }
      for (const name of AgentDelegationFunctions.getToolNames()) functions.push(name);

      return {
        success: true,
        providers,
        current_provider: null,
        user_has_custom_keys: userHasCustomKeys,
        user_enabled_providers: userEnabledProviders,
        functions,
        function_count: functions.length,
      };
    } catch (e: any) {
      return { status_code: 500, success: false, error: e?.message ?? 'Internal error' };
    }
  }

  /**
   * The one provider a GitHub Copilot user picks from: the plan's models in the bridge's order, `model` =
   * the user's pick when the plan has it, else the first listed (what the picker shows and the chat sends).
   * Bridge down or not signed in: no models, unavailable, and why. Mirrors ProviderController::copilotProvider.
   */
  private async copilotProvider(userId: number | null): Promise<Record<string, any>> {
    const models = await CopilotAccess.models();
    const selected = await CopilotAccess.selectedModel(userId);
    const entry: Record<string, any> = {
      name: CopilotAccess.PROVIDER,
      display_name: 'GitHub Copilot',
      model: selected !== null && (models ?? []).includes(selected) ? selected : models?.[0] ?? null,
      available: (models ?? []).length > 0,
      supported_models: models ?? [],
      api_format: 'openai',
    };
    if (models === null) entry.error = CopilotAccess.NOT_CONNECTED;
    return entry;
  }

  /** POST /api/v1/providers and /api/v1/providers/switch — validate the provider exists. */
  async switch(ctx: Ctx): Promise<ControllerResult> {
    const newProvider = ctx.body.provider ?? null;
    if (!newProvider) {
      return { status_code: 400, success: false, error: 'Provider name is required' };
    }
    // A GitHub Copilot user: every provider name resolves to the bridge (PHP LLMManager::routeAllTo).
    const routed = await CopilotAccess.isRouted(CopilotAccess.userId(ctx.user_id));
    const cfg = routed ? true : await LLMProviderResolver.getProviderConfig(newProvider);
    if (!cfg) {
      return { status_code: 400, success: false, error: `Provider '${newProvider}' is not available` };
    }
    return { success: true, message: `Switched to provider: ${newProvider}`, current_provider: newProvider };
  }
}
