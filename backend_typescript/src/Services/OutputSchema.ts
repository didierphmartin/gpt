/**
 * A node's output schema, as every run reads it (twin of PHP Services\OutputSchema): server runs and the
 * editor's run (/chat). Only Claude, OpenAI and Gemini can apply one (`outputSchemaCapable = true`, PHP's
 * OutputSchemaCapable marker); any other provider fails the node instead of ignoring the schema.
 *
 * (divergence) PHP's OutputSchema::objects() ({} decoded as [] repair) has no TS twin: JSON.parse keeps {}.
 */
import type { ChatOptions, ChatResult } from '../Contracts/types';

/** CopilotAccess.PROVIDER, without importing CopilotAccess (it pulls in the database pools). */
const COPILOT = 'copilot';

/** The schema a node holds inline, as { name, description, strict, schema }; null when it has none. */
export function normalizeOutputSchema(inline: unknown): Record<string, any> | null {
  if (!inline || typeof inline !== 'object' || Array.isArray(inline) || Object.keys(inline).length === 0) return null;
  const v = inline as Record<string, any>;
  if (v.schema && typeof v.schema === 'object' && !Array.isArray(v.schema)) {
    return {
      name: String(v.name || 'output'),
      description: String(v.description ?? ''),
      strict: Boolean(v.strict ?? true),
      schema: v.schema,
    };
  }
  if (v.type !== undefined || v.properties !== undefined) return { name: 'output', description: '', strict: true, schema: v };
  return null;
}

const LABELS: Record<string, string> = {
  claude: 'Claude', anthropic: 'Claude', openai: 'OpenAI', gemini: 'Gemini', google: 'Gemini',
  deepseek: 'DeepSeek', grok: 'Grok', kimi: 'Kimi', glm: 'GLM', [COPILOT]: 'GitHub Copilot',
};

/** A provider key as people read it (claude -> Claude, openai -> OpenAI); any other name keeps its spelling, capitalised. */
export function providerLabel(provider: string): string {
  const key = (provider ?? '').trim().toLowerCase();
  const name = (provider ?? '').trim();
  return LABELS[key] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

export function outputSchemaSupportedBy(provider: unknown): boolean {
  return !!provider && (provider as { outputSchemaCapable?: boolean }).outputSchemaCapable === true;
}

/** Why a node with an output schema cannot run on this provider. */
export function outputSchemaUnsupportedMessage(providerName: string): string {
  const name = (providerName ?? '').trim() !== '' ? providerLabel(providerName) : 'This provider';
  return `${name} can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.`;
}

/**
 * The refusal for a run: `requested` is the node's provider, `provider` the object that would answer. With
 * GitHub Copilot chosen every provider is routed to it, so the message names Copilot, not the node's provider.
 */
export function outputSchemaRefusal(requested: string, provider: unknown): string {
  const answering = provider && typeof (provider as any).getName === 'function' ? String((provider as any).getName()) : '';
  if (answering.toLowerCase() === COPILOT && (requested ?? '').trim().toLowerCase() !== COPILOT) {
    return providerLabel(requested) + " runs through GitHub Copilot here, which can't apply an output schema. "
      + "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.";
  }
  return outputSchemaUnsupportedMessage(requested);
}

/** A refusal the caller explains as it is (PHP ProviderException::explained(..., 400) in ChatController). */
export class OutputSchemaRefusedError extends Error {
  readonly statusCode = 400;
}

/** Throws the refusal when a schema is set and the provider cannot force it. */
export function assertOutputSchemaSupported(provider: unknown, requested: string, schema: unknown): void {
  if (schema && !outputSchemaSupportedBy(provider)) {
    throw new OutputSchemaRefusedError(outputSchemaRefusal(requested, provider));
  }
}

/** What the finishing turn asks: the answer, unchanged in content, in the schema. */
export const FINISH_PROMPT = 'Give the answer below as JSON that follows the required output schema. '
  + 'Keep its content; add nothing and leave nothing out.';

/** The node's answer is already JSON (an object or a list), as a forced schema returns it. */
export function isJson(text: string): boolean {
  const t = (text ?? '').trim();
  if (t === '' || (t[0] !== '{' && t[0] !== '[')) return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

/**
 * A reply that ended in prose although the node has a schema (a provider forces the schema only on a turn
 * without other tools; workflow nodes carry tools such as pass_on): one more turn, without tools, gives that
 * answer in the schema. A reply waiting on a client tool is not final, and a JSON reply is kept. Throws when
 * the provider still gives no JSON: the node fails, it never passes on prose as its structured output.
 * No memory block and no skill text ride on that turn (PHP 'memory' => false).
 */
export async function finishOutputSchema(
  provider: { chat(opts: ChatOptions): Promise<ChatResult> },
  response: ChatResult,
  schema: Record<string, any>,
  baseOptions: Partial<ChatOptions> = {},
): Promise<ChatResult> {
  if (response.pending_client_tool_call || isJson(String(response.text ?? ''))) return response;
  const options: ChatOptions = {
    message: String(response.text ?? ''),
    conversation_history: [],
    system_prompt: FINISH_PROMPT,
    no_tools: true,
    output_schema: schema,
  };
  for (const k of ['user_id', 'max_tokens', 'temperature'] as const) {
    if (baseOptions[k] !== undefined) (options as any)[k] = baseOptions[k];
  }
  const done = await provider.chat(options);
  const text = String(done?.text ?? '');
  if (!isJson(text)) {
    throw new Error(`The model did not give its answer in the node's output schema "${schema?.name ?? 'output'}".`);
  }
  const usage: Record<string, any> = { ...(response.usage ?? {}) };
  for (const k of ['input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens']) {
    const v = (done?.usage as any)?.[k];
    if (v !== undefined && v !== null && v !== '' && !isNaN(Number(v))) usage[k] = Math.trunc(Number(usage[k] ?? 0)) + Math.trunc(Number(v));
  }
  return { ...response, text, usage: usage as ChatResult['usage'] };
}
