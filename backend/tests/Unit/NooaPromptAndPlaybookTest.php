<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\NOOAGenerator;

/** A node's prompt reaches the model as written; a failed playbook runs nothing after it; several Outputs. */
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

    /**
     * start -> A (3) -> Output 10, start -> B (4) -> Output 9; with $dispatch, a dispatcher (2) picks A or B.
     * The Output first by number (9) is not the first as text.
     */
    private static function twoOutputs(bool $dispatch): array
    {
        $a = self::promptAnalyzed('p');
        $node = fn(string $id, string $type, array $config = []) => ['id' => $id, 'type' => $type, 'config' => $config];
        $a['byId'] = ['1' => $node('1', 'start'), '3' => $node('3', 'agent'), '4' => $node('4', 'agent'),
            '10' => $node('10', 'output'), '9' => $node('9', 'output')];
        $a['agents'] = ['3' => self::agent('A', 'A'), '4' => self::agent('B', 'B')];
        $from = '1';
        $a['edges'] = [];
        $a['parents'] = ['10' => ['3'], '9' => ['4']];
        if ($dispatch) {
            $a['byId']['2'] = $node('2', 'agent', ['agent_type' => 'dispatcher']);
            $a['agents']['2'] = self::agent('D', 'D');
            $a['parents']['2'] = ['1'];
            $a['edges'][] = ['from' => '1', 'to' => '2'];
            $from = '2';
        }
        foreach ([[$from, '3'], [$from, '4'], ['3', '10'], ['4', '9']] as [$f, $t]) {
            $a['edges'][] = ['from' => $f, 'to' => $t];
        }
        $a['parents']['3'] = [$from];
        $a['parents']['4'] = [$from];
        $a['layers'] = $dispatch ? [['1'], ['2'], ['3', '4'], ['10', '9']] : [['1'], ['3', '4'], ['10', '9']];
        $a['order'] = array_merge(...$a['layers']);
        return $a;
    }

    /** start -> PB (2) -> Output $pb, start -> B (3) -> Output $b; with $join, B and PB both feed Output $pb only. */
    private static function playbookAndAgent(string $pb, string $b, bool $join = false): array
    {
        $a = self::playbookAnalyzed();
        $a['byId'] = ['1' => $a['byId']['1'], '2' => $a['byId']['2'], '3' => $a['byId']['3'],
            $pb => ['id' => $pb, 'type' => 'output', 'config' => []]];
        $a['parents'] = ['2' => ['1'], '3' => ['1'], $pb => $join ? ['2', '3'] : ['2']];
        if (!$join) {
            $a['byId'][$b] = ['id' => $b, 'type' => 'output', 'config' => []];
            $a['parents'][$b] = ['3'];
        }
        $a['edges'] = [['from' => '1', 'to' => '2'], ['from' => '1', 'to' => '3']];
        foreach ($a['parents'] as $to => $froms) {
            foreach ((string) $to === '2' || (string) $to === '3' ? [] : $froms as $from) {
                $a['edges'][] = ['from' => $from, 'to' => (string) $to];
            }
        }
        $outs = $join ? [$pb] : [$pb, $b];
        $a['layers'] = [['1'], ['2', '3'], $outs];
        $a['order'] = array_merge(...$a['layers']);
        return $a;
    }

    public function testAnOutputCutOffByAFailureAnswersWithIt(): void
    {
        $failure = "Playbook 'PB' failed, so the nodes after it did not run.";
        foreach (['cut off first' => [self::playbookAndAgent('9', '10'), true],
                  'cut off second' => [self::playbookAndAgent('10', '9'), false],
                  'join' => [self::playbookAndAgent('9', '10', true), true]] as $case => [$analyzed, $fails]) {
            foreach (self::programs($analyzed) as $layout => $code) {
                $answer = self::check('run', $code, 'failed')['answer'];
                $fails ? $this->assertStringStartsWith($failure, $answer, "{$case} {$layout}")
                    : $this->assertSame('answer of 3', $answer, "{$case} {$layout}");
            }
        }
        foreach (self::programs(self::playbookAndAgent('10', '9')) as $layout => $code) {
            $res = self::check('run', $code, 'failed', json_encode(['texts' => ['3' => '']]));
            $this->assertStringStartsWith($failure, $res['answer'], $layout);
        }
    }

    /** The single file and the A2A orchestrator of an analysis. */
    private static function programs(array $analyzed): array
    {
        $pkg = NOOAGenerator::a2aPackage($analyzed + ['mlflowTracing' => false], [], '/nonexistent');
        return ['single' => NOOAGenerator::emitNooa($analyzed),
            'a2a' => array_column($pkg['files'], 'code', 'path')['orchestrator.py']];
    }

    private static function answer(string $code, array $options): string
    {
        return self::check('run', $code, 'resolved', json_encode((object) $options))['answer'];
    }

    public function testTwoOutputsBothReached(): void
    {
        foreach (self::programs(self::twoOutputs(false)) as $layout => $code) {
            $this->assertSame('answer of 4', self::answer($code, []), $layout);
            $this->assertSame('answer of 3', self::answer($code, ['texts' => ['4' => '']]), $layout);
            $this->assertSame('', self::answer($code, ['texts' => ['3' => '', '4' => '']]), $layout);
        }
    }

    public function testTwoOutputsOnAlternativeBranches(): void
    {
        foreach (self::programs(self::twoOutputs(true)) as $layout => $code) {
            $this->assertSame('answer of 3', self::answer($code, ['route' => '3']), $layout);
            $this->assertSame('answer of 4', self::answer($code, ['route' => '4']), $layout);
            $this->assertSame('', self::answer($code, ['route' => '3', 'texts' => ['3' => '']]), $layout);
            $this->assertSame('Error: not routed', self::answer($code, []), $layout);
        }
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
