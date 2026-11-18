<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\ChatController;

/**
 * A skill whose SKILL.md says `uses-mcp: true` works through MCP tools: its
 * turn declares the MCP tools beside run_skill_script, leaves tool_choice on
 * auto and raises the tool-round cap. Every other skill keeps the old turn
 * (run_skill_script + Task only, first call forced).
 */
final class SkillTurnMcpToolsTest extends TestCase
{
    private const MCP = [
        ['name' => 'mcp_codemap_list_programs', 'description' => 'd', 'input_schema' => ['type' => 'object', 'properties' => []]],
        ['name' => 'mcp_codemap_get_program', 'description' => 'd', 'input_schema' => ['type' => 'object', 'properties' => []]],
    ];

    private static function call(string $method, ...$args)
    {
        $m = new \ReflectionMethod(ChatController::class, $method);
        $m->setAccessible(true);
        return $m->invoke(null, ...$args);
    }

    private static function names(array $tools): array
    {
        return array_column($tools, 'name');
    }

    public function testMetadataCarriesTheFlagAndAllowsNoScriptOnlyWithIt(): void
    {
        $this->assertSame(
            ['dir_name' => 'app-map', 'scripts' => ['scripts/check_report.py'], 'uses_mcp' => true],
            self::call('sanitizeSkillMetadata', ['dir_name' => 'app-map', 'scripts' => ['scripts/check_report.py'], 'uses_mcp' => true])
        );
        $this->assertSame(
            ['dir_name' => 'mcp-only', 'scripts' => [], 'uses_mcp' => true],
            self::call('sanitizeSkillMetadata', ['dir_name' => 'mcp-only', 'scripts' => [], 'uses_mcp' => true])
        );
        $this->assertNull(self::call('sanitizeSkillMetadata', ['dir_name' => 'plain', 'scripts' => []]));
        $this->assertNull(self::call('sanitizeSkillMetadata', ['dir_name' => 'plain', 'scripts' => [], 'uses_mcp' => 'true']),
            'only a JSON boolean counts');
        $this->assertFalse(self::call('sanitizeSkillMetadata', ['dir_name' => 'html', 'scripts' => ['scripts/create.py']])['uses_mcp']);
    }

    public function testAvailableSkillsKeepAScriptlessMcpSkill(): void
    {
        $out = self::call('sanitizeAvailableSkills', [
            ['dir_name' => 'mcp-only', 'description' => 'Maps an app', 'scripts' => [], 'uses_mcp' => true],
            ['dir_name' => 'prompt-only', 'description' => 'x', 'scripts' => []],
            ['dir_name' => 'html', 'description' => 'HTML', 'scripts' => ['scripts/create.py']],
        ]);
        $this->assertSame(['mcp-only', 'html'], array_column($out, 'dir_name'));
        $this->assertSame([true, false], array_column($out, 'uses_mcp'));
    }

    public function testUsesMcpSkillTurnDeclaresMcpToolsAndLeavesToolChoiceAuto(): void
    {
        $meta = ['dir_name' => 'app-map', 'scripts' => ['scripts/check_report.py'], 'uses_mcp' => true];
        foreach (['claude', 'grok', 'deepseek'] as $provider) {
            $opts = ChatController::skillTurnToolOptions($meta, [], $provider, self::MCP, 40);
            $this->assertSame(['run_skill_script', 'Task', 'mcp_codemap_list_programs', 'mcp_codemap_get_program'], self::names($opts['tools']));
            $this->assertArrayNotHasKey('tool_choice', $opts, "{$provider}: not forced to run_skill_script");
            $this->assertSame(40, $opts['max_tool_rounds']);
            $this->assertSame($meta, $opts['skill_metadata']);
        }
    }

    public function testScriptlessUsesMcpSkillHasNoRunSkillScript(): void
    {
        $opts = ChatController::skillTurnToolOptions(['dir_name' => 'mcp-only', 'scripts' => [], 'uses_mcp' => true], [], 'claude', self::MCP, 40);
        $this->assertSame(['Task', 'mcp_codemap_list_programs', 'mcp_codemap_get_program'], self::names($opts['tools']));
    }

    public function testSkillWithoutTheFlagIsUnchanged(): void
    {
        $meta = ['dir_name' => 'html', 'scripts' => ['scripts/create.py'], 'uses_mcp' => false];
        $opts = ChatController::skillTurnToolOptions($meta, [], 'claude', self::MCP, 40);
        $this->assertSame(['run_skill_script', 'Task'], self::names($opts['tools']), 'MCP suppressed');
        $this->assertSame(['type' => 'function', 'function' => ['name' => 'run_skill_script']], $opts['tool_choice']);
        $this->assertArrayNotHasKey('max_tool_rounds', $opts);

        $this->assertSame('required', ChatController::skillTurnToolOptions($meta, [], 'DeepSeek', self::MCP, 40)['tool_choice']);

        // Once a run_skill_script result exists the model is on auto (discover_skill does not count).
        $after = [['role' => 'assistant', 'tool_calls' => [['function' => ['name' => 'run_skill_script']]]], ['role' => 'tool', 'name' => 'run_skill_script']];
        $this->assertArrayNotHasKey('tool_choice', ChatController::skillTurnToolOptions($meta, $after, 'claude', self::MCP, 40));
        $discover = [['role' => 'tool', 'name' => 'discover_skill']];
        $this->assertArrayHasKey('tool_choice', ChatController::skillTurnToolOptions($meta, $discover, 'claude', self::MCP, 40));
    }

    public function testRoutingListsTheMcpSkillWithoutAnEmptyEnum(): void
    {
        $skills = [
            ['dir_name' => 'mcp-only', 'description' => 'Maps an app', 'scripts' => [], 'uses_mcp' => true],
            ['dir_name' => 'html', 'description' => 'HTML', 'scripts' => ['scripts/create.py'], 'uses_mcp' => false],
        ];
        $run = self::call('buildMultiSkillTool', $skills);
        $this->assertSame(['html'], $run['input_schema']['properties']['dir_name']['enum']);
        $this->assertStringNotContainsString('mcp-only', $run['description']);

        $discover = self::call('buildDiscoverSkillTool', $skills);
        $this->assertSame(['mcp-only', 'html'], $discover['input_schema']['properties']['dir_name']['enum']);
        $this->assertStringContainsString('Skills that work with MCP tools', $discover['description']);
        $this->assertStringContainsString('mcp-only — Maps an app | scripts: none', $discover['description']);

        // Only scriptless skills: no run_skill_script at all.
        $this->assertNull(self::call('buildMultiSkillTool', [$skills[0]]));
    }
}
