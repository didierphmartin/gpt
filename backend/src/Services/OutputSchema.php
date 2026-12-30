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

    /** Keywords whose value is a JSON object of names, each mapped to a sub-schema. */
    private const NAME_MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];

    /** Keywords whose value is one sub-schema (an empty one, {}, means "anything"). */
    private const SUB_SCHEMAS = ['items', 'additionalProperties', 'additionalItems', 'not', 'if', 'then', 'else',
        'contains', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems'];

    /** Keywords whose value is a list of sub-schemas. */
    private const SCHEMA_LISTS = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];

    /**
     * The schema with its empty objects restored: json_decode(..., true) turns {} into [], and a provider then
     * receives e.g. "properties": [] or "items": [] (invalid). Every place that holds a schema or a map of
     * schemas gets stdClass back for an empty one, so it encodes as {} again. Other keywords are left as they are
     * ("required": [] and "enum": [] are lists).
     */
    private static function objects(array $schema): array
    {
        foreach ($schema as $k => $v) {
            if (!is_array($v)) {
                continue;
            }
            if (in_array($k, self::NAME_MAPS, true)) {
                $schema[$k] = $v === [] ? new \stdClass() : array_map(fn($sub) => self::sub($sub), $v);
            } elseif (in_array($k, self::SUB_SCHEMAS, true)) {
                $schema[$k] = array_is_list($v) && $v !== [] ? array_map(fn($sub) => self::sub($sub), $v) : self::sub($v);
            } elseif (in_array($k, self::SCHEMA_LISTS, true) && array_is_list($v)) {
                $schema[$k] = array_map(fn($sub) => self::sub($sub), $v);
            }
        }
        return $schema;
    }

    /** One sub-schema: {} back for an empty one, its own keywords repaired otherwise; true/false stay. */
    private static function sub(mixed $v): mixed
    {
        if (!is_array($v)) {
            return $v;
        }
        return $v === [] ? new \stdClass() : self::objects($v);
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
     * A saved one that is not found (or not the user's) refuses the compile, naming $nodeName: the program never
     * runs without it.
     */
    public static function ofNode(array $config, ?\PDO $db = null, ?int $userId = null, string $nodeName = 'node'): ?array
    {
        if ((string) ($config['agent_type'] ?? '') === 'dispatcher') {
            return null;   // a dispatcher's answer is its route: its schema is never applied
        }
        if ($inline = self::normalize($config['output_schema'] ?? null)) {
            return $inline;
        }
        if (!empty($config['output_schema_id']) && $db !== null) {
            $schema = (new \AgentTeam\Services\WorkflowSchemaRepository($db))->findById((int) $config['output_schema_id']);
            if ($schema && ($userId === null || $schema->getUserId() === $userId)) {
                return self::normalize($schema->toOutputSchema());
            }
            throw new \RuntimeException(self::missingSavedMessage($nodeName, $config['output_schema_id']));
        }
        return null;
    }

    /** Why a compile stops on a node naming a saved output schema that is not found among the user's. */
    public static function missingSavedMessage(string $nodeName, mixed $id): string
    {
        return 'Node "' . $nodeName . '": saved output schema #' . (is_scalar($id) ? (string) $id : json_encode($id))
            . " was not found among your schemas. Pick another one in the node's form, or remove it.";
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

    /** What the finishing turn asks: the answer, unchanged in content, in the schema. */
    public const FINISH_PROMPT = 'Give the answer below as JSON that follows the required output schema. '
        . 'Keep its content; add nothing and leave nothing out.';

    /** The node's answer is already JSON (an object or a list), as a forced schema returns it. */
    public static function isJson(string $text): bool
    {
        $t = trim($text);
        if ($t === '' || ($t[0] !== '{' && $t[0] !== '[')) {
            return false;
        }
        json_decode($t);
        return json_last_error() === JSON_ERROR_NONE;
    }

    /**
     * A reply that ended in prose although the node has a schema (a provider forces the schema only on a turn
     * without other tools; workflow nodes carry tools such as pass_on): one more turn, without tools, gives that
     * answer in the schema. A reply waiting on a client tool is not final, and a JSON reply is kept. Throws when
     * the provider still gives no JSON: the node fails, it never passes on prose as its structured output.
     */
    public static function finish(object $provider, array $response, array $schema, array $baseOptions = []): array
    {
        if (!empty($response['pending_client_tool_call']) || self::isJson((string) ($response['text'] ?? ''))) {
            return $response;
        }
        $options = [
            'system_prompt' => self::FINISH_PROMPT,
            'tools' => [],
            'output_schema' => $schema,
            'memory' => false,
        ] + array_intersect_key($baseOptions, array_flip(['provider', 'user_id', 'max_tokens', 'temperature']));
        $done = $provider->chat((string) ($response['text'] ?? ''), [], $options);
        $text = (string) ($done['text'] ?? '');
        if (!self::isJson($text)) {
            throw new \RuntimeException("The model did not give its answer in the node's output schema \""
                . ($schema['name'] ?? 'output') . '".');
        }
        $response['text'] = $text;
        foreach (['input_tokens', 'output_tokens', 'prompt_tokens', 'completion_tokens'] as $k) {
            if (isset($done['usage'][$k]) && is_numeric($done['usage'][$k])) {
                $response['usage'][$k] = (int) ($response['usage'][$k] ?? 0) + (int) $done['usage'][$k];
            }
        }
        return $response;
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
