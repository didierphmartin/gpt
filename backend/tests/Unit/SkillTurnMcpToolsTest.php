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

    private const STEP = ['dir_name' => 'docx', 'scripts' => ['scripts/create.py'], 'uses_mcp' => false];
    private const CATALOGUE = [['dir_name' => 'pdf', 'description' => 'PDF', 'scripts' => ['scripts/create.py'], 'uses_mcp' => false]];
    private const RAN = [['role' => 'tool', 'name' => 'run_skill_script']];

    public function testNoCatalogueKeepsTodaysOptions(): void
    {
        $this->assertSame(
            ChatController::skillTurnToolOptions(self::STEP, [], 'claude', self::MCP, 40),
            ChatController::skillTurnToolOptions(self::STEP, [], 'claude', self::MCP, 40, [], null)
        );
    }

    public function testStepWithCatalogueDeclaresDiscoverAndEnumeratedRunScript(): void
    {
        $opts = ChatController::skillTurnToolOptions(self::STEP, [], 'claude', self::MCP, 40, self::CATALOGUE, false);
        $this->assertSame(['discover_skill', 'run_skill_script', 'Task'], self::names($opts['tools']));
        $run = $opts['tools'][1];
        $this->assertSame(['docx', 'pdf'], $run['input_schema']['properties']['dir_name']['enum']);
        $this->assertSame(self::CATALOGUE, $opts['available_skills']);
        $this->assertSame(self::STEP, $opts['skill_metadata']);
        $this->assertSame(['type' => 'function', 'function' => ['name' => 'run_skill_script']], $opts['tool_choice']);
        $this->assertSame('required', ChatController::skillTurnToolOptions(self::STEP, [], 'grok', self::MCP, 40, self::CATALOGUE, false)['tool_choice']);
    }

    public function testStepScriptDoneStopsForcing(): void
    {
        $opts = ChatController::skillTurnToolOptions(self::STEP, [], 'claude', self::MCP, 40, self::CATALOGUE, true);
        $this->assertArrayNotHasKey('tool_choice', $opts);
    }

    public function testStepScriptDoneFalseForcesDespiteEarlierRounds(): void
    {
        $opts = ChatController::skillTurnToolOptions(self::STEP, self::RAN, 'claude', self::MCP, 40, self::CATALOGUE, false);
        $this->assertArrayHasKey('tool_choice', $opts);
        // Unknown (null): the history scan decides, as today.
        $this->assertArrayNotHasKey('tool_choice', ChatController::skillTurnToolOptions(self::STEP, self::RAN, 'claude', self::MCP, 40, self::CATALOGUE, null));
    }

    public function testMcpStepWithCatalogueKeepsMcpToolsAndAuto(): void
    {
        $meta = ['dir_name' => 'app-map', 'scripts' => [], 'uses_mcp' => true];
        $opts = ChatController::skillTurnToolOptions($meta, [], 'claude', self::MCP, 40, self::CATALOGUE, false);
        $this->assertSame(['discover_skill', 'run_skill_script', 'Task', 'mcp_codemap_list_programs', 'mcp_codemap_get_program'], self::names($opts['tools']));
        $this->assertArrayNotHasKey('tool_choice', $opts);
        $this->assertSame(40, $opts['max_tool_rounds']);
    }

    public function testCatalogueOnlyTurnKeepsMcpToolsAndNeverForces(): void
    {
        $opts = ChatController::catalogueTurnToolOptions(self::CATALOGUE, self::MCP);
        $this->assertSame(['discover_skill', 'run_skill_script', 'mcp_codemap_list_programs', 'mcp_codemap_get_program'], self::names($opts['tools']));
        $this->assertArrayNotHasKey('tool_choice', $opts);
        $this->assertSame(self::CATALOGUE, $opts['available_skills']);
    }

    public function testRegularTurnWithNoNewFieldsIsTodaysOptions(): void
    {
        $o = ChatController::regularTurnToolOptions(self::STEP, [], false, [], null, [], 'claude', self::MCP, 40);
        $this->assertSame(['run_skill_script', 'Task'], self::names($o['tools']));
        $this->assertSame(['type' => 'function', 'function' => ['name' => 'run_skill_script']], $o['tool_choice']);
        $this->assertSame(self::STEP, $o['skill_metadata']);
        // Any earlier tool round (not only run_skill_script) lifts the forcing, as before.
        $o = ChatController::regularTurnToolOptions(self::STEP, [], false, [], null, [['role' => 'tool', 'name' => 'discover_skill']], 'claude', self::MCP, 40);
        $this->assertArrayNotHasKey('tool_choice', $o);
        $this->assertSame([], ChatController::regularTurnToolOptions(null, [], false, [], null, [], 'claude', [], 40));
        $this->assertSame(self::MCP, ChatController::regularTurnToolOptions(null, [], false, [], null, [], 'claude', self::MCP, 40)['tools']);
        $o = ChatController::regularTurnToolOptions(null, self::CATALOGUE, false, [], null, [], 'claude', self::MCP, 40);
        $this->assertSame(['run_skill_script', 'mcp_codemap_list_programs', 'mcp_codemap_get_program'], self::names($o['tools']));
    }

    public function testRegularTurnStepWithCatalogueIsCombined(): void
    {
        $o = ChatController::regularTurnToolOptions(self::STEP, self::CATALOGUE, false, self::CATALOGUE, false, self::RAN, 'claude', self::MCP, 40);
        $this->assertSame(['discover_skill', 'run_skill_script', 'Task'], self::names($o['tools']));
        $this->assertSame(['docx', 'pdf'], $o['tools'][1]['input_schema']['properties']['dir_name']['enum']);
        $this->assertArrayHasKey('tool_choice', $o);
        $o = ChatController::regularTurnToolOptions(self::STEP, self::CATALOGUE, false, self::CATALOGUE, true, [], 'claude', self::MCP, 40);
        $this->assertArrayNotHasKey('tool_choice', $o);
    }

    public function testRegularTurnStepDoneWithoutCatalogue(): void
    {
        $o = ChatController::regularTurnToolOptions(self::STEP, [], false, [], true, [], 'claude', self::MCP, 40);
        $this->assertArrayNotHasKey('tool_choice', $o);
        $o = ChatController::regularTurnToolOptions(self::STEP, [], false, [], false, self::RAN, 'claude', self::MCP, 40);
        $this->assertArrayHasKey('tool_choice', $o);
    }

    public function testRegularTurnCatalogueOnlyHasDiscoverRunAndMcp(): void
    {
        $o = ChatController::regularTurnToolOptions(null, self::CATALOGUE, true, self::CATALOGUE, null, [], 'claude', self::MCP, 40);
        $this->assertSame(['discover_skill', 'run_skill_script', 'mcp_codemap_list_programs', 'mcp_codemap_get_program'], self::names($o['tools']));
        $this->assertArrayNotHasKey('tool_choice', $o);
    }

    /** What the provider receives: the turn's options through the workflow allow-list (tools_filter). */
    private static function offered(array $opts, array $filter = []): array
    {
        $opts['tools_filter'] = $filter;
        return self::names(\Quantis\AIPortfolioAssistant\AIPortfolioAssistant::resolveToolsForRequest(
            [['name' => 'serpapi_search']], $opts['tools'] ?? [], $opts
        ));
    }

    public function testCatalogueOnlyTurnSurvivesTheWorkflowFilter(): void
    {
        $o = ChatController::regularTurnToolOptions(null, self::CATALOGUE, true, self::CATALOGUE, null, [], 'claude', self::MCP, 40);
        $this->assertSame(['discover_skill', 'run_skill_script'], self::offered($o));
        $this->assertSame(['discover_skill', 'run_skill_script', 'mcp_codemap_get_program'], self::offered($o, ['mcp_codemap_get_program']));
    }

    public function testStepWithCatalogueTurnSurvivesTheWorkflowFilter(): void
    {
        $o = ChatController::regularTurnToolOptions(self::STEP, self::CATALOGUE, false, self::CATALOGUE, false, [], 'claude', self::MCP, 40);
        $this->assertSame(['discover_skill', 'run_skill_script', 'Task'], self::offered($o));
    }

    public function testNoSkillTurnWithEmptyFilterHasNoSkillTools(): void
    {
        $o = ChatController::regularTurnToolOptions(null, [], false, [], null, [], 'claude', self::MCP, 40);
        $this->assertSame([], self::offered($o));
    }

    public function testCatalogueSkillDescriptionsReachTheModel(): void
    {
        $cat = [
            ['dir_name' => 'pdf', 'description' => 'Makes PDF files', 'scripts' => ['scripts/create.py'], 'uses_mcp' => false],
            ['dir_name' => 'app-map', 'description' => 'Maps an app', 'scripts' => [], 'uses_mcp' => true],
        ];
        $o = ChatController::regularTurnToolOptions(null, $cat, true, $cat, null, [], 'claude', [], 40);
        $byName = array_column($o['tools'], null, 'name');
        // discover_skill lists the skills that work through MCP tools (they may have no script to list elsewhere);
        $this->assertStringContainsString('app-map — Maps an app', $byName['discover_skill']['description']);
        $this->assertSame(['pdf', 'app-map'], $byName['discover_skill']['input_schema']['properties']['dir_name']['enum']);
        // run_skill_script's catalogue lists the script skills with their description.
        $this->assertStringContainsString('pdf — Makes PDF files', $byName['run_skill_script']['description']);
    }

    public function testStepSkillHasADescriptionInTheCatalogue(): void
    {
        $o = ChatController::regularTurnToolOptions(self::STEP, self::CATALOGUE, false, self::CATALOGUE, false, [], 'claude', self::MCP, 40);
        $run = $o['tools'][1]['description'];
        $this->assertStringNotContainsString('docx — (no description)', $run);
        $this->assertStringContainsString("docx — this step's skill", $run);
    }
}
