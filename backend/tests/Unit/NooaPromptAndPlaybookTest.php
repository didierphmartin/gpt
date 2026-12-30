<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\NOOAGenerator;

/** A node's prompt reaches the model as written; a failed playbook runs nothing after it. */
final class NooaPromptAndPlaybookTest extends TestCase
{
    private const PROMPT = "  Reply as {\"a\": 1}.\n    Indented {1+1}, {{x}}, a lone { and\n    a lone } \\ \"\"\"q\"\"\"\n\ttab\n";

    /** start -> A -> output. */
    private static function promptAnalyzed(string $prompt): array
    {
        return [
            'workflow' => ['id' => 7, 'name' => 'Prompts'],
            'byId' => [
                '1' => ['id' => '1', 'type' => 'start', 'config' => []],
                '2' => ['id' => '2', 'type' => 'agent', 'config' => []],
                '3' => ['id' => '3', 'type' => 'output', 'config' => []],
            ],
            'layers' => [['1'], ['2'], ['3']],
            'parents' => ['2' => ['1'], '3' => ['2']],
            'startNodeId' => '1',
            'agents' => ['2' => self::agent('A', $prompt)],
            'usedCatalog' => [], 'usedServers' => [], 'startPrompt' => 'go', 'startDocuments' => [],
            'outputStorageEnabled' => false, 'outputFolder' => null,
        ];
    }

    /** start -> PB (only "done" wired) -> B -> output. */
    private static function playbookAnalyzed(): array
    {
        $a = self::promptAnalyzed('p');
        $a['byId'] = [
            '1' => ['id' => '1', 'type' => 'start', 'config' => []],
            '2' => ['id' => '2', 'type' => 'playbook', 'config' => ['exits' => ['done', 'failed']]],
            '3' => ['id' => '3', 'type' => 'agent', 'config' => []],
            '4' => ['id' => '4', 'type' => 'output', 'config' => []],
        ];
        $a['layers'] = [['1'], ['2'], ['3'], ['4']];
        $a['order'] = ['1', '2', '3', '4'];
        $a['edges'] = [['from' => '1', 'to' => '2'], ['from' => '2', 'to' => '3'], ['from' => '3', 'to' => '4']];
        $a['parents'] = ['2' => ['1'], '3' => ['2'], '4' => ['3']];
        $a['agents'] = ['3' => self::agent('B', 'B')];
        $a['playbooks'] = ['2' => ['display' => 'PB', 'title' => 'PB', 'instructions' => 'do', 'actions' => [],
            'approvers' => [], 'policy' => [], 'writes_enabled' => false, 'provider' => 'claude', 'model' => 'm',
            'temperature' => 0.7, 'max_tokens' => 100, 'thinking' => null]];
        return $a;
    }

    private static function agent(string $name, string $prompt): array
    {
        return ['name' => $name, 'systemPrompt' => $prompt, 'provider' => 'claude', 'model' => 'm',
            'temperature' => null, 'max_tokens' => null, 'tools' => [], 'skill_content' => '', 'skills' => [],
            'documents' => []];
    }

    private static function check(string $mode, string $code, string ...$args): array
    {
        $tmp = tempnam(sys_get_temp_dir(), 'nooa_chk_');
        file_put_contents($tmp, $code);
        $cmd = 'python3 ' . escapeshellarg(dirname(__DIR__) . '/fixtures/compiler/nooa_checks.py') . ' ' . $mode . ' '
            . escapeshellarg($tmp) . ' ' . implode(' ', array_map('escapeshellarg', $args));
        exec($cmd . ' 2>&1', $out, $rc);
        @unlink($tmp);
        self::assertSame(0, $rc, implode("\n", $out));
        return json_decode((string) end($out), true);
    }

    public function testPromptReachesTheModelAsWritten(): void
    {
        foreach ([self::PROMPT, 'only a closing } brace', "  plain\n    indented\n"] as $prompt) {
            $code = NOOAGenerator::emitNooa(self::promptAnalyzed($prompt));
            $this->assertSame(['A' => $prompt], self::check('prompts', $code));
        }
    }

    public function testFailedPlaybookRunsNothingAfterIt(): void
    {
        $code = NOOAGenerator::emitNooa(self::playbookAnalyzed());
        foreach (['failed', 'running'] as $status) {
            $res = self::check('run', $code, $status);
            $this->assertSame(['2'], $res['ran']);
            $this->assertSame(['2' => 'failed'], $res['exits']);
            $this->assertStringStartsWith("Playbook 'PB' failed, so the nodes after it did not run.", $res['answer']);
        }
        $res = self::check('run', $code, 'resolved');
        $this->assertSame(['2', '3'], $res['ran']);
        $this->assertSame('answer of 3', $res['answer']);
    }

    public function testFailedPlaybookRunsNothingAfterItInA2A(): void
    {
        $pkg = NOOAGenerator::a2aPackage(self::playbookAnalyzed() + ['mlflowTracing' => false], [], '/nonexistent');
        $files = array_column($pkg['files'], 'code', 'path');
        $res = self::check('run', $files['orchestrator.py'], 'failed');
        $this->assertSame(['2'], $res['ran']);
        $this->assertStringStartsWith("Playbook 'PB' failed", $res['answer']);
        $this->assertSame(['2', '3'], self::check('run', $files['orchestrator.py'], 'resolved')['ran']);
    }
}
