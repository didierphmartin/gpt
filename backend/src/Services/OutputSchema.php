<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Services;

use Quantis\AIPortfolioAssistant\Contracts\OutputSchemaCapable;

/**
 * A node's output schema, as every run reads it: server runs, the editor's run (/chat) and the compilers.
 */
final class OutputSchema
{
    /**
     * The schema a node holds inline, as { name, description, strict, schema }; null when it has none.
     * Takes { name, schema } (the editor's builder) or a bare JSON Schema (top-level type / properties).
     */
    public static function normalize(mixed $inline): ?array
    {
        if (!is_array($inline) || $inline === []) {
            return null;
        }
        if (isset($inline['schema']) && is_array($inline['schema'])) {
            return [
                'name' => (string) ($inline['name'] ?? 'output') ?: 'output',
                'description' => (string) ($inline['description'] ?? ''),
                'strict' => (bool) ($inline['strict'] ?? true),
                'schema' => self::objects($inline['schema']),
            ];
        }
        if (isset($inline['type']) || isset($inline['properties'])) {
            return ['name' => 'output', 'description' => '', 'strict' => true, 'schema' => self::objects($inline)];
        }
        return null;
    }

    /** Keywords whose value is a JSON object of names (an empty one decodes to [] in PHP and must stay {}). */
    private const NAME_MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];

    /**
     * The schema with its empty objects restored: json_decode(..., true) turns {} into [], and a provider then
     * receives "properties": [] (invalid). Empty name maps become stdClass, so they encode as {} again.
     */
    private static function objects(array $schema): array
    {
        foreach ($schema as $k => $v) {
            if (!is_array($v)) {
                continue;
            }
            if (in_array($k, self::NAME_MAPS, true)) {
                $schema[$k] = $v === [] ? new \stdClass() : array_map(fn($sub) => is_array($sub) ? self::objects($sub) : $sub, $v);
            } elseif (array_is_list($v)) {
                $schema[$k] = array_map(fn($sub) => is_array($sub) && !array_is_list($sub) ? self::objects($sub) : $sub, $v);
            } else {
                $schema[$k] = self::objects($v);
            }
        }
        return $schema;
    }

    public static function supportedBy(object $provider): bool
    {
        return $provider instanceof OutputSchemaCapable;
    }

    /** By provider key (the agent form's provider), for compilers that hold no provider instance. */
    public static function supportedByKey(string $provider): bool
    {
        $class = \Quantis\AIPortfolioAssistant\Providers\ProviderRequestFactory::classFor($provider);
        return $class !== null && is_subclass_of($class, OutputSchemaCapable::class);
    }

    /**
     * A node's schema for a compiler: its inline schema, else the saved one it names (output_schema_id, the user's own).
     */
    public static function ofNode(array $config, ?\PDO $db = null, ?int $userId = null): ?array
    {
        if ($inline = self::normalize($config['output_schema'] ?? null)) {
            return $inline;
        }
        if (!empty($config['output_schema_id']) && $db !== null) {
            $schema = (new \AgentTeam\Services\WorkflowSchemaRepository($db))->findById((int) $config['output_schema_id']);
            if ($schema && ($userId === null || $schema->getUserId() === $userId)) {
                return $schema->toOutputSchema();
            }
        }
        return null;
    }

    /** A compile refuses a node with an output schema on a provider that cannot force it, as a run fails it. */
    public static function refuseUnsupported(?array $schema, string $provider, string $nodeName): void
    {
        if ($schema !== null && !self::supportedByKey($provider)) {
            throw new \RuntimeException('Node "' . $nodeName . '": ' . self::unsupportedMessage($provider));
        }
    }

    /** Why a node with an output schema cannot run on this provider. */
    public static function unsupportedMessage(string $providerName): string
    {
        $name = trim($providerName) !== '' ? self::label($providerName) : 'This provider';
        return "{$name} can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.";
    }

    /**
     * The refusal for a run: $requested is the node's provider, $provider the object that would answer. With
     * GitHub Copilot chosen every provider is routed to it, so the message names Copilot, not the node's provider.
     */
    public static function refusal(string $requested, object $provider): string
    {
        if ($provider instanceof \Quantis\AIPortfolioAssistant\Contracts\AIProviderInterface
            && strtolower($provider->getName()) === CopilotAccess::PROVIDER
            && strtolower(trim($requested)) !== CopilotAccess::PROVIDER) {
            return self::label($requested) . " runs through GitHub Copilot here, which can't apply an output schema. "
                . "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.";
        }
        return self::unsupportedMessage($requested);
    }

    /** A compile in GitHub Copilot mode refuses a node with an output schema: the bridge cannot apply it. */
    public static function copilotCompileRefusal(string $nodeName): string
    {
        return 'Node "' . $nodeName . "\" has an output schema, but this program would run through GitHub Copilot, which can't apply one. "
            . "Remove the node's output schema, or compile with your own Claude, OpenAI or Gemini key instead of Copilot.";
    }

    /** A provider key as people read it (claude -> Claude, openai -> OpenAI); any other name keeps its spelling, capitalised. */
    public static function label(string $provider): string
    {
        $key = strtolower(trim($provider));
        return [
            'claude' => 'Claude', 'anthropic' => 'Claude', 'openai' => 'OpenAI', 'gemini' => 'Gemini', 'google' => 'Gemini',
            'deepseek' => 'DeepSeek', 'grok' => 'Grok', 'kimi' => 'Kimi', 'glm' => 'GLM', CopilotAccess::PROVIDER => 'GitHub Copilot',
        ][$key] ?? ucfirst(trim($provider));
    }
}
