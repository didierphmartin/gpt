import { ChatOptions, ProviderConfig } from '../Contracts/types';
import { CompletionResponse, OpenAICompatibleProvider, ProviderError, guzzleHttpErrorMessage } from './OpenAICompatibleProvider';
import { DeepSeekProvider } from './DeepSeekProvider';
import { CopilotAccess } from '../Services/CopilotAccess';

/**
 * Mirrors src/Providers/CustomProvider.php: the generic OpenAI-compatible handler for every
 * system_llm_settings provider without a dedicated class (glm, gamma4, any future row). It needs a
 * base_url (the factory refuses a row without one, as PHP never registers it), sends tool_choice
 * 'auto' whenever tools go out, streams only when the row enables streaming, keeps streamed
 * reasoning_content for continuations, and caps small self-hosted endpoints with a short timeout.
 * GLM runs with thinking disabled unless the agent switch is 'on'.
 */
export class CustomProvider extends OpenAICompatibleProvider {
  /** Fallback total-request timeout (seconds). */
  static readonly DEFAULT_TIMEOUT = 600;
  /** Per-provider total-timeout overrides (seconds) for small/flaky self-hosted endpoints. */
  static readonly PROVIDER_TIMEOUTS: Record<string, number> = { gamma4: 90 };
  protected readonly name: string;
  private readonly displayName: string;
  private readonly baseUrl: string;
  private readonly chatEndpoint: string;
  private readonly supportsTools: boolean;
  private thinkingOverride: 'on' | 'off' | null = null;

  constructor(config: ProviderConfig) {
    super(config, { streaming: false });
    this.name = config.provider_key;
    this.displayName = config.display_name || config.provider_key.charAt(0).toUpperCase() + config.provider_key.slice(1);
    this.baseUrl = (config.base_url ?? '').replace(/\/+$/, '');
    this.chatEndpoint = config.chat_endpoint || '/chat/completions';
    this.supportsTools = config.supports_tools ?? true;
  }

  isAvailable(): boolean {
    return this.baseUrl !== '';
  }

  protected progressPrefix(): string {
    return this.displayName;
  }

  protected url(): string {
    return this.baseUrl + this.chatEndpoint;
  }

  protected timeoutMs(): number {
    return (CustomProvider.PROVIDER_TIMEOUTS[this.name] ?? CustomProvider.DEFAULT_TIMEOUT) * 1000;
  }

  protected requestHeaders(): Record<string, string> {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey !== '') h.Authorization = 'Bearer ' + this.apiKey;
    return h;
  }

  protected toolsSupported(): boolean {
    return this.supportsTools;
  }

  protected initialToolChoice(): string {
    return 'auto';
  }

  protected prepareMessage(): string {
    return `Preparing ${this.displayName} request...`;
  }

  protected connectMessage(): string {
    return `Connecting to ${this.displayName} API...`;
  }

  protected afterToolsMessage(): string {
    return `Processing ${this.displayName} response...`;
  }

  protected beginCall(opts: ChatOptions): void {
    const t = opts.thinking;
    this.thinkingOverride = t === 'on' || t === 'off' ? t : null;
  }

  protected capturesReasoning(): boolean {
    return true;
  }

  protected extractTextResponse(response: CompletionResponse): string {
    const message = response?.choices?.[0]?.message ?? {};
    if (message.reasoning_content) {
      return message.content ? message.content : message.reasoning_content;
    }
    return message.content ?? '';
  }

  protected buildMessages(opts: ChatOptions, systemPrompt: string): any[] {
    const messages = [{ role: 'system', content: systemPrompt }, ...this.historyMessages(opts)];
    if (this.isToolResultContinuation(messages, opts, false)) return messages;
    messages.push({ role: 'user', content: opts.message ?? '' });
    return messages;
  }

  protected buildPayload(messages: any[], tools: any[], streaming: boolean): Record<string, any> {
    const isDeepSeekV4 = this.name === 'deepseek' && DeepSeekProvider.isThinkingModel(this.model);
    const payload: Record<string, any> = { model: this.model, max_tokens: this.maxTokens, messages };
    if (isDeepSeekV4) payload.thinking = { type: this.thinkingOverride === 'off' ? 'disabled' : 'enabled' };
    else payload.temperature = this.temperature;
    // GLM defaults to heavy reasoning; answer directly unless the agent switch turns thinking on.
    if (this.name === 'glm') payload.thinking = { type: this.thinkingOverride === 'on' ? 'enabled' : 'disabled' };
    if (tools.length && this.supportsTools) {
      payload.tools = this.convertToOpenAITools(tools);
      payload.tool_choice = 'auto';
    }
    if (streaming) {
      payload.stream = true;
      payload.stream_options = { include_usage: true };
    }
    return payload;
  }

  protected transportError(e: any): Error {
    // The copilot bridge gave no answer (down): the user's words, not a socket error.
    if (this.name === CopilotAccess.PROVIDER) return new ProviderError(CopilotAccess.NOT_CONNECTED, 503, this.name);
    return super.transportError(e);
  }

  protected httpError(status: number, reason: string, body: string): never {
    if (this.name === CopilotAccess.PROVIDER) throw CustomProvider.copilotError(status, reason, body, this.url());
    if (status === 429) throw ProviderError.rateLimited(this.name);
    if (status === 401) throw ProviderError.authenticationFailed(this.name);
    throw ProviderError.apiError(this.name, guzzleHttpErrorMessage('POST', this.url(), status, reason, body), status);
  }

  /** The copilot bridge reports a failure after the 200 (allowance exhausted, rate limit) as an error frame. */
  protected throwsOnStreamError(): boolean {
    return this.name === CopilotAccess.PROVIDER;
  }

  /** The copilot bridge always ends a successful stream with [DONE]: EOF without it is a cut connection. */
  protected streamCutError(): ProviderError | null {
    if (this.name !== CopilotAccess.PROVIDER) return null;
    return new ProviderError('The GitHub Copilot connection ended before the reply finished. Try again.', 502, CopilotAccess.PROVIDER);
  }

  /**
   * A `data: {"error": {...}}` frame from the copilot bridge: its message as is (already scrubbed and written for
   * the user, no "Stream error: " prefix), 400 for a request error, else 502. Mirrors CustomProvider::copilotStreamError.
   */
  protected streamError(error: any): ProviderError {
    if (this.name !== CopilotAccess.PROVIDER) return super.streamError(error);
    const message = error !== null && typeof error === 'object' ? String(error.message ?? '') : String(error);
    const status = error !== null && typeof error === 'object' && error.type === 'invalid_request_error' ? 400 : 502;
    return new ProviderError(message !== '' ? message : 'GitHub Copilot stopped the reply without saying why.', status, CopilotAccess.PROVIDER);
  }

  /**
   * The copilot bridge's failures, for the user: not signed in (401) → NOT_CONNECTED; any other answer →
   * the bridge's own error text as is (e.g. `model "x" is not in this Copilot plan`). Mirrors
   * CustomProvider::copilotError (the bridge down is transportError).
   */
  private static copilotError(status: number, reason: string, body: string, url: string): ProviderError {
    if (status === 401) return new ProviderError(CopilotAccess.NOT_CONNECTED, 503, CopilotAccess.PROVIDER);
    let decoded: any = null;
    try {
      decoded = JSON.parse(body);
    } catch {
      decoded = null;
    }
    const message = decoded !== null && typeof decoded === 'object' ? decoded.error?.message ?? decoded.detail ?? null : null;
    if (typeof message !== 'string' || message === '') {
      return ProviderError.apiError(CopilotAccess.PROVIDER, guzzleHttpErrorMessage('POST', url, status, reason, body), status);
    }
    return new ProviderError(message, status, CopilotAccess.PROVIDER);
  }
}
