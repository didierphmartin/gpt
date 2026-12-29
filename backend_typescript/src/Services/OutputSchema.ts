/**
 * A node's output schema, as every run reads it (twin of PHP Services\OutputSchema).
 *
 * (divergence) No TS provider forces a schema yet (PHP/Python: Claude, OpenAI, Gemini). Until one does, a node
 * with an output schema fails with notSupportedHereMessage() instead of running with the schema silently ignored.
 * A provider that gains support sets `outputSchemaCapable = true` (see backend-parity-tracker).
 */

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
  deepseek: 'DeepSeek', grok: 'Grok', kimi: 'Kimi', glm: 'GLM', copilot: 'GitHub Copilot',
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

/** Why a node with an output schema cannot run on this provider, on this backend. */
export function outputSchemaUnsupportedMessage(providerName: string): string {
  const name = providerName.trim() !== '' ? providerName : 'This provider';
  return `${name} can't apply an output schema on this backend yet. Remove the node's output schema to run it here.`;
}

/** Throws the refusal when a schema is set and the provider cannot force it. */
export function assertOutputSchemaSupported(provider: unknown, providerKey: string, schema: unknown): void {
  if (schema && !outputSchemaSupportedBy(provider)) {
    throw new Error(outputSchemaUnsupportedMessage(providerLabel(providerKey)));
  }
}
