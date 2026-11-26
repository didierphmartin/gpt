<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\WorkflowGraphAnalyzer;
use PHPUnit\Framework\TestCase;

/** A node's skills: numbered steps in run order for the compilers, checked ones apart. */
final class WorkflowGraphAnalyzerSkillsTest extends TestCase
{
    public function testNumberedStepsRunInOrderAndCheckedOnesAreApart(): void
    {
        $c = ['skills' => [['dir_name' => 'b', 'order' => 2], ['dir_name' => 'p', 'order' => null], ['dir_name' => 'a', 'order' => 1]]];
        self::assertSame([['dir' => 'a', 'order' => 1], ['dir' => 'b', 'order' => 2]], WorkflowGraphAnalyzer::skillsFromConfig($c));
        self::assertSame([['dir' => 'p']], WorkflowGraphAnalyzer::checkedSkillsFromConfig($c));
    }

    public function testBoundSkillReadsAsStepOne(): void
    {
        $c = ['bound_skill' => ['dir_name' => 'docx']];
        self::assertSame([['dir' => 'docx', 'order' => 1]], WorkflowGraphAnalyzer::skillsFromConfig($c));
        self::assertSame([], WorkflowGraphAnalyzer::checkedSkillsFromConfig($c));
    }

    public function testSkillsWinOverBoundSkillEvenWhenOnlyChecked(): void
    {
        $c = ['bound_skill' => ['dir_name' => 'old'], 'skills' => [['dir_name' => 'p', 'order' => null]], 'skill_content' => 'x'];
        self::assertSame([], WorkflowGraphAnalyzer::skillsFromConfig($c));
        self::assertSame([['dir' => 'p']], WorkflowGraphAnalyzer::checkedSkillsFromConfig($c));
    }

    public function testInlineLegacyOnlyWhenNoStructuredSkills(): void
    {
        self::assertSame([['inline' => 'x']], WorkflowGraphAnalyzer::skillsFromConfig(['skill_content' => 'x']));
        self::assertSame([], WorkflowGraphAnalyzer::checkedSkillsFromConfig(['skill_content' => 'x']));
    }

    public function testNormalisingDropsBadEntriesAndDuplicates(): void
    {
        $c = ['skills' => [['dir_name' => 'a', 'order' => '3'], ['dir_name' => 'a', 'order' => 1], ['name' => 'x'], 'junk', ['dir_name' => 'z', 'order' => 0]]];
        self::assertSame([['dir' => 'a', 'order' => 3]], WorkflowGraphAnalyzer::skillsFromConfig($c));
        self::assertSame([['dir' => 'z']], WorkflowGraphAnalyzer::checkedSkillsFromConfig($c));
    }

    public function testAnalyzedAgentsKeepTheCompilersShapeWithoutOrder(): void
    {
        $c = ['bound_skill' => ['dir_name' => 'docx']];
        self::assertSame([['dir' => 'docx']], WorkflowGraphAnalyzer::compilerSkills($c));
    }
}
