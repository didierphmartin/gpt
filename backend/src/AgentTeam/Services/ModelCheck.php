<?php

declare(strict_types=1);

namespace AgentTeam\Services;

/**
 * Models checked before a run (spec docs/superpowers/specs/2026-12-15-model-preflight-design.md): the server twin of
 * frontend/assets/js/model-check.js, same rules and texts. Every text names the model and the provider it comes from.
 * Nothing is replaced: problems refuse the run (GraphWorkflowRunner).
 *
 * An agent is ['name', 'provider', 'model' (null = the default), 'agent_type', 'routing_mode'], resolved as the run
 * resolves it; the providers are the /providers list (ProviderController::providersFor), null when unreadable.
 */
final class ModelCheck
{
    public const COPILOT = 'copilot';
    public const COPILOT_OFF = "GitHub Copilot isn't connected. Connect it in Settings → AI models.";
    public const NONE = 'No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.';

    /**
     * @param list<array> $agents
     * @param list<array>|null $providers
     * @return list<array{name: ?string, kind: string, provider: ?string, model: ?string}>
     */
    public static function problems(array $agents, ?array $providers): array
    {
        if ($providers === null) {
            return [];
        }
        $copilot = null;
        foreach ($providers as $p) {
            if (is_array($p) && ($p['name'] ?? null) === self::COPILOT) {
                $copilot = $p;
                break;
            }
        }
        $onCopilot = $copilot !== null;
        $checked = array_values(array_filter($agents, fn(array $a) => self::usesLlm($a, $onCopilot)));
        $offline = $onCopilot ? empty($copilot['available'])
            : !in_array(true, array_map(fn($p) => is_array($p) && !empty($p['available']), $providers), true);
        $out = [];
        if ($offline) {
            $out[] = ['name' => null, 'kind' => $onCopilot ? 'copilot-off' : 'none', 'provider' => null, 'model' => null];
            foreach ($checked as $a) {
                $out[] = self::problem($a, 'needs');
            }
            return $out;
        }
        foreach ($checked as $a) {
            $model = self::model($a);
            if ($onCopilot) {
                if ($model !== null && !in_array($model, $copilot['supported_models'] ?? [], true)) {
                    $out[] = self::problem($a, 'model');
                }
                continue;
            }
            // Listed but not available. A provider absent from the list is not refused: the role package may hide
            // one that chat still runs.
            foreach ($providers as $p) {
                if (is_array($p) && ($p['name'] ?? null) === self::provider($a) && empty($p['available'])) {
                    $out[] = self::problem($a, 'provider');
                }
            }
        }
        return $out;
    }

    public static function line(array $p): string
    {
        $what = $p['model'] !== null ? "model \"{$p['model']}\"" : 'the default model';
        return match ($p['kind']) {
            'copilot-off' => self::COPILOT_OFF,
            'none' => self::NONE,
            'needs' => "{$p['name']}: needs {$what} from {$p['provider']}.",
            'model' => "{$p['name']}: {$what} from {$p['provider']} is not in your GitHub Copilot plan.",
            'provider' => "{$p['name']}: {$what} from {$p['provider']}: {$p['provider']} is not connected. Add its key in Settings → AI models, or choose another provider.",
            default => '',
        };
    }

    public static function refusal(array $problems): string
    {
        if ($problems === []) {
            return '';
        }
        return implode("\n", array_merge(["This workflow can't run yet:"], array_map(fn($p) => '- ' . self::line($p), $problems)));
    }

    /**
     * Whether the run calls this agent's LLM. On Copilot every dispatcher routes with its model (no decision models);
     * on keys one with a decision routing mode, or none set (the first decision provider the plan allows), may not.
     */
    private static function usesLlm(array $a, bool $onCopilot): bool
    {
        if (($a['agent_type'] ?? '') !== 'dispatcher' || $onCopilot) {
            return true;
        }
        return ($a['routing_mode'] ?? null) === 'llm';
    }

    private static function provider(array $a): string
    {
        $p = (string) ($a['provider'] ?? '');
        return $p !== '' ? $p : 'openai';
    }

    private static function model(array $a): ?string
    {
        $m = $a['model'] ?? null;
        return is_string($m) && $m !== '' ? $m : null;
    }

    private static function problem(array $a, string $kind): array
    {
        return ['name' => (string) ($a['name'] ?? ''), 'kind' => $kind, 'provider' => self::provider($a), 'model' => self::model($a)];
    }
}
