/**
 * Models checked before a run (spec docs/superpowers/specs/2026-12-15-model-preflight-design.md): twin of
 * backend/src/AgentTeam/Services/ModelCheck.php and frontend/assets/js/model-check.js, same rules and texts. Every text
 * names the model and the provider it comes from. Nothing is replaced: problems refuse the run (GraphWorkflowRunner).
 *
 * An agent is {name, provider, model (null = the default), agent_type, routing_mode}, resolved as the run resolves it;
 * the providers are the /providers list (ProviderController.providers), null when unreadable.
 */
export interface CheckedAgent {
  name: string;
  provider?: string | null;
  model?: string | null;
  agent_type?: string | null;
  routing_mode?: string | null;
}

export interface ModelProblem {
  name: string | null;
  kind: 'copilot-off' | 'none' | 'needs' | 'model' | 'provider';
  provider: string | null;
  model: string | null;
}

export class ModelCheck {
  static readonly COPILOT = 'copilot';
  static readonly COPILOT_OFF = "GitHub Copilot isn't connected. Connect it in Settings → AI models.";
  static readonly NONE = 'No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.';

  static problems(agents: CheckedAgent[], providers: any[] | null): ModelProblem[] {
    if (providers === null) return [];
    const copilot = providers.find((p) => isObj(p) && p.name === ModelCheck.COPILOT) ?? null;
    const onCopilot = copilot !== null;
    const checked = agents.filter((a) => ModelCheck.usesLlm(a, onCopilot));
    const offline = onCopilot ? !truthy(copilot.available) : !providers.some((p) => isObj(p) && truthy(p.available));
    const out: ModelProblem[] = [];
    if (offline) {
      out.push({ name: null, kind: onCopilot ? 'copilot-off' : 'none', provider: null, model: null });
      for (const a of checked) out.push(ModelCheck.problem(a, 'needs'));
      return out;
    }
    for (const a of checked) {
      const model = ModelCheck.model(a);
      if (onCopilot) {
        const supported = Array.isArray(copilot.supported_models) ? copilot.supported_models : [];
        if (model !== null && !supported.includes(model)) out.push(ModelCheck.problem(a, 'model'));
        continue;
      }
      // Listed but not available. A provider absent from the list is not refused: the role package may hide one that
      // chat still runs.
      for (const p of providers) {
        if (isObj(p) && p.name === ModelCheck.provider(a) && !truthy(p.available)) out.push(ModelCheck.problem(a, 'provider'));
      }
    }
    return out;
  }

  static line(p: ModelProblem): string {
    const what = p.model !== null ? `model "${p.model}"` : 'the default model';
    switch (p.kind) {
      case 'copilot-off': return ModelCheck.COPILOT_OFF;
      case 'none': return ModelCheck.NONE;
      case 'needs': return `${p.name}: needs ${what} from ${p.provider}.`;
      case 'model': return `${p.name}: ${what} from ${p.provider} is not in your GitHub Copilot plan.`;
      case 'provider':
        return `${p.name}: ${what} from ${p.provider}: ${p.provider} is not connected. Add its key in Settings → AI models, or choose another provider.`;
      default: return '';
    }
  }

  static refusal(problems: ModelProblem[]): string {
    if (problems.length === 0) return '';
    return ["This workflow can't run yet:", ...problems.map((p) => '- ' + ModelCheck.line(p))].join('\n');
  }

  /**
   * Whether the run calls this agent's LLM. On Copilot every dispatcher routes with its model (no decision models); on
   * keys one with a decision routing mode, or none set (the first decision provider the plan allows), may not.
   */
  private static usesLlm(a: CheckedAgent, onCopilot: boolean): boolean {
    if ((a.agent_type ?? '') !== 'dispatcher' || onCopilot) return true;
    return (a.routing_mode ?? null) === 'llm';
  }

  private static provider(a: CheckedAgent): string {
    const p = String(a.provider ?? '');
    return p !== '' ? p : 'openai';
  }

  private static model(a: CheckedAgent): string | null {
    const m = a.model;
    return typeof m === 'string' && m !== '' ? m : null;
  }

  private static problem(a: CheckedAgent, kind: ModelProblem['kind']): ModelProblem {
    return { name: String(a.name ?? ''), kind, provider: ModelCheck.provider(a), model: ModelCheck.model(a) };
  }
}

function isObj(p: any): p is Record<string, any> {
  return p !== null && typeof p === 'object' && !Array.isArray(p);
}

/** PHP !empty(): false, 0, '', '0', null and [] are empty. */
function truthy(v: any): boolean {
  if (Array.isArray(v)) return v.length > 0;
  return !(v === undefined || v === null || v === false || v === 0 || v === '' || v === '0');
}
