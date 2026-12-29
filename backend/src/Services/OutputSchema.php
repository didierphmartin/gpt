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
                'schema' => $inline['schema'],
            ];
        }
        if (isset($inline['type']) || isset($inline['properties'])) {
            return ['name' => 'output', 'description' => '', 'strict' => true, 'schema' => $inline];
        }
        return null;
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
            throw new \RuntimeException('Node "' . $nodeName . '": ' . self::unsupportedMessage(ucfirst(strtolower($provider))));
        }
    }

    /** Why a node with an output schema cannot run on this provider. */
    public static function unsupportedMessage(string $providerName): string
    {
        $name = trim($providerName) !== '' ? $providerName : 'This provider';
        return "{$name} can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.";
    }
}
