<?php

declare(strict_types=1);

namespace AgentTeam\Services;

/**
 * Digital Twin Step nodes, server side. PHP twin of frontend/assets/js/twin-step.js:
 * before a run each Step row is lowered into a node type the runner already executes.
 */
final class TwinStep
{
    /**
     * Python source for a tool step: the harness injects the filled args as the global ARGS.
     * call_tool takes the server's slug; mcp_servers keeps its name.
     */
    public static function toolCode(array $run): string
    {
        $flags = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE;
        return "def run(input, call_tool):\n    return call_tool("
            . json_encode(CodeNodeEmit::slug((string) ($run['server'] ?? '')), $flags) . ', ' . json_encode($run['tool'] ?? null, $flags)
            . ", ARGS)\n";
    }

    /** Lowers a workflow_nodes row; non-step rows come back unchanged. */
    public static function lower(array $node): array
    {
        if (($node['node_type'] ?? null) !== 'step') {
            return $node;
        }
        $config = $node['config'] ?? [];
        $run = $config['run'] ?? null;

        [$type, $extra] = is_array($run)
            ? match ($run['kind'] ?? null) {
                'code' => (function () use ($run): array {
                    unset($run['kind']);
                    // A Step has one output port: one exit, whatever run.exits says.
                    $run['exits'] = ['done'];
                    return ['code', $run];
                })(),
                'component' => ['code', [
                    'code_component_id' => $run['code_component_id'] ?? null,
                    'args' => $run['args'] ?? null,
                ]],
                'tool' => ['code', [
                    'code' => self::toolCode($run),
                    'mcp_servers' => [$run['server'] ?? null],
                    'args' => $run['args'] ?? null,
                    'exits' => ['done'],
                ]],
                'workflow', 'process' => ['workflow', ['workflow_id' => $run['workflow_id'] ?? null]],
                default => ['twin-pause', []],
            }
            : ['twin-pause', []];

        $node['node_type'] = $type;
        $node['config'] = array_merge($config, $extra, ['type' => $type]);
        return $node;
    }

    public static function lowerGraph(array $graph): array
    {
        $graph['nodes'] = array_map([self::class, 'lower'], $graph['nodes'] ?? []);
        return $graph;
    }

    /** Names of the Step rows with no run (documentation steps: a person does them), in graph order. */
    public static function undocumentedSteps(array $graph): array
    {
        $names = [];
        foreach ($graph['nodes'] ?? [] as $n) {
            if (($n['node_type'] ?? null) === 'step' && !is_array(($n['config'] ?? [])['run'] ?? null)) {
                $names[] = trim((string) ($n['config']['name'] ?? '')) ?: "node {$n['id']}";
            }
        }
        return $names;
    }

    public static function tagEnvelope(?array $env, string $tag): array
    {
        $e = $env ?? [];
        return match ($tag) {
            'file' => ['text' => '', 'data' => null, 'files' => $e['files'] ?? []],
            'data' => ['text' => $e['text'] ?? '', 'data' => $e['data'] ?? null, 'files' => []],
            default => ['text' => '', 'data' => null, 'files' => []],
        };
    }
}
