<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\ModelCheck;
use PHPUnit\Framework\TestCase;

/**
 * Models checked before a run, on the server (spec 2026-12-15-model-preflight-design): the twin of
 * frontend/assets/js/model-check.js, same rules and the same texts, each naming the model and its provider.
 */
final class ModelCheckTest extends TestCase
{
    private static function a(string $name, ?string $provider = 'openai', ?string $model = null, array $more = []): array
    {
        return array_merge(['name' => $name, 'provider' => $provider ?? 'openai', 'model' => $model, 'agent_type' => 'worker', 'routing_mode' => null], $more);
    }

    private static function copilot(array $models): array
    {
        return [['name' => 'copilot', 'available' => $models !== [], 'supported_models' => $models, 'model' => $models[0] ?? null]];
    }

    public function testAListThatCannotBeReadChecksNothing(): void
    {
        self::assertSame([], ModelCheck::problems([self::a('W', 'openai', 'gpt-4o')], null));
        self::assertSame('', ModelCheck::refusal([]));
    }

    public function testCopilotModelOutsideThePlan(): void
    {
        $list = ModelCheck::problems([self::a('Writer', 'openai', 'gpt-4o'), self::a('Plain'), self::a('Ok', 'openai', 'gpt-5.2')], self::copilot(['gpt-5.2']));
        self::assertSame("This workflow can't run yet:\n- Writer: model \"gpt-4o\" from openai is not in your GitHub Copilot plan.", ModelCheck::refusal($list));
    }

    public function testCopilotNotConnectedListsWhatEachNodeNeeds(): void
    {
        $list = ModelCheck::problems([self::a('Writer', 'claude', 'claude-opus-4'), self::a('Plain')], [['name' => 'copilot', 'available' => false, 'supported_models' => []]]);
        self::assertSame(implode("\n", [
            "This workflow can't run yet:",
            "- GitHub Copilot isn't connected. Connect it in Settings → AI models.",
            '- Writer: needs model "claude-opus-4" from claude.',
            '- Plain: needs the default model from openai.',
        ]), ModelCheck::refusal($list));
    }

    public function testKeysProviderNotConnected(): void
    {
        $list = ModelCheck::problems([self::a('Writer', 'claude', 'claude-opus-4'), self::a('Ok')],
            [['name' => 'openai', 'available' => true], ['name' => 'claude', 'available' => false]]);
        self::assertSame(["Writer: model \"claude-opus-4\" from claude: claude is not connected. Add its key in Settings → AI models, or choose another provider."],
            array_map([ModelCheck::class, 'line'], $list));
        // Not in the list: the role package may hide a provider that chat still runs, so it is not refused.
        self::assertSame([], ModelCheck::problems([self::a('G', 'gemini')], [['name' => 'openai', 'available' => true]]));
    }

    public function testKeysNothingConnected(): void
    {
        $list = ModelCheck::problems([self::a('Writer', 'openai', 'gpt-4o')], []);
        self::assertSame(['No AI model is connected. Add a provider key or connect GitHub Copilot in Settings → AI models.', 'Writer: needs model "gpt-4o" from openai.'],
            array_map([ModelCheck::class, 'line'], $list));
    }

    public function testADecisionRoutedDispatcherIsNotChecked(): void
    {
        $d = fn(?string $mode) => self::a('Router', 'claude', 'x', ['agent_type' => 'dispatcher', 'routing_mode' => $mode]);
        $keys = [['name' => 'openai', 'available' => true], ['name' => 'claude', 'available' => false]];
        self::assertSame([], ModelCheck::problems([$d('jev')], $keys));
        self::assertSame([], ModelCheck::problems([$d(null)], $keys));
        self::assertCount(1, ModelCheck::problems([$d('llm')], $keys));
        self::assertCount(1, ModelCheck::problems([$d(null)], self::copilot(['gpt-5.2'])));
        self::assertCount(1, ModelCheck::problems([$d('jev')], self::copilot(['gpt-5.2'])));   // Copilot routes with the model
    }
}
