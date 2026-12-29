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

    /** Why a node with an output schema cannot run on this provider. */
    public static function unsupportedMessage(string $providerName): string
    {
        $name = trim($providerName) !== '' ? $providerName : 'This provider';
        return "{$name} can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.";
    }
}
