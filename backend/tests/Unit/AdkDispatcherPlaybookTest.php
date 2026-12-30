<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\ADKGenerator;
use AgentTeam\Services\CodeNodeEmit;
use AgentTeam\Services\PlaybookEmit;
use AgentTeam\Services\WorkflowGraphAnalyzer;

/** Dispatchers and playbook exits on ADK: the compiled program runs on google-adk with a fake model (the runner venv). */
class AdkDispatcherPlaybookTest extends TestCase
{
    private const DRIVER = __DIR__ . '/../fixtures/adk_fake_llm_run.py';

    /** nodes: id => 'start' | 'output' | 'agent' | 'dispatcher' | 'playbook' | 'playbook-exits'; edges [from, to, port]. */
    private static function analyzed(array $nodes, array $edges): array
    {
        $graph = ['nodes' => [], 'edges' => []];
        foreach ($nodes as $id => $kind) {
            $id = (string) $id;
            $cfg = match ($kind) {
                'start' => ['type' => 'start', 'prompt' => 'GO'],
                'output' => ['type' => 'output'],
                'agent' => ['type' => 'agent', 'agent_name' => "Agent{$id}"],
                'dispatcher' => ['type' => 'agent', 'agent_name' => "Disp{$id}", 'agent_type' => 'dispatcher'],
                default => ['type' => 'playbook', 'name' => "PB{$id}", 'playbook' => "Title: Reset\nInstructions: Say hello.\n",
                    'provider' => 'claude', 'model' => 'm'] + ($kind === 'playbook-exits' ? ['exits' => ['done', 'failed']] : []),
            };
            $graph['nodes'][] = ['id' => $id, 'type' => $cfg['type'], 'config' => $cfg];
        }
        foreach ($edges as $e) {
            $graph['edges'][] = ['from' => (string) $e[0], 'to' => (string) $e[1], 'from_port' => 'output_' . ($e[2] ?? 1)];
        }
        $a = array_merge(WorkflowGraphAnalyzer::analyzeGraph($graph), [
            'workflow' => ['id' => 9, 'name' => 'disp'], 'generated_at' => '2026-01-01 00:00:00 UTC',
            'usedCatalog' => [], 'usedServers' => [], 'startPrompt' => 'GO', 'startDocuments' => [],
            'agents' => [], 'playbooks' => [],
        ]);
        foreach ($graph['nodes'] as $n) {
            $id = $n['id'];
            if ($n['type'] === 'agent') {
                $a['agents'][$id] = ['name' => $n['config']['agent_name'], 'systemPrompt' => "You are {$n['config']['agent_name']}",
                    'provider' => 'claude', 'model' => 'm', 'temperature' => null, 'max_tokens' => null, 'tools' => [],
                    'skill_content' => '', 'output_schema_id' => null, 'documents' => []];
            } elseif ($n['type'] === 'playbook') {
                $a['playbooks'][$id] = PlaybookEmit::nodeData($n, [], [], '3');
                if (!empty($n['config']['exits'])) {
                    $a['playbookExits'][$id] = CodeNodeEmit::exitTargets($id, $n['config']['exits'], $graph['edges']);
                }
            }
        }
        return $a;
    }

    /** Runs the compiled program: replies by node id, playbooks "resolved" | "failed". */
    private function runCompiled(array $analyzed, array $replies = [], string $playbooks = 'resolved'): array
    {
        $dir = sys_get_temp_dir() . '/adkdp_' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents("$dir/main.py", ADKGenerator::emitAdk($analyzed));
        return $this->runFile($dir, 'main.py', $replies, $playbooks);
    }

    private function runFile(string $dir, string $script, array $replies, string $playbooks): array
    {
        $py = (getenv('HOME') ?: '') . '/Documents/synergyAI/python/.venv/bin/python';
        if (!is_file($py) || (exec(escapeshellarg($py) . ' -c "import google.adk" 2>&1', $o, $rc) !== false && $rc !== 0)) {
            self::markTestSkipped('no runner venv with google-adk');
        }
        $opts = json_encode(['replies' => (object) $replies, 'playbooks' => $playbooks]);
        exec('cd ' . escapeshellarg($dir) . ' && ' . escapeshellarg($py) . ' ' . escapeshellarg(self::DRIVER) . ' ' . $script . ' '
            . escapeshellarg($opts) . ' 2>&1', $out, $code);
        $line = preg_grep('/^RESULT /', $out);
        self::assertSame(0, $code, implode("\n", $out));
        return json_decode(substr((string) end($line), 7), true);
    }

    private function runA2A(array $analyzed, array $replies): string
    {
        $pkg = ADKGenerator::a2aPackage($analyzed);
        $dir = sys_get_temp_dir() . '/adkdpa_' . bin2hex(random_bytes(4));
        foreach ($pkg['files'] as $f) {
            is_dir(dirname("$dir/{$f['path']}")) || mkdir(dirname("$dir/{$f['path']}"), 0777, true);
            file_put_contents("$dir/{$f['path']}", $f['code']);
        }
        return $this->runFile($dir, 'orchestrator.py', $replies, 'resolved')['final'];
    }

    private static function called(array $run): array
    {
        return array_values(array_map('strval', array_column($run['calls'], 'node')));
    }

    private static function callOf(array $run, string $node): array
    {
        return array_values(array_filter($run['calls'], fn($c) => (string) $c['node'] === $node))[0];
    }

    /** Start -> Disp2 -> Agent3 | Agent4 -> Output */
    private static function plain(): array
    {
        return self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'agent', 4 => 'agent', 9 => 'output'],
            [[1, 2], [2, 3], [2, 4], [3, 9], [4, 9]]);
    }

    public function testChosenChildGetsTheRequestNotTheDispatchersReply(): void
    {
        $run = $this->runCompiled(self::plain(), ['2' => "Agent4\nbe brief"]);
        self::assertSame(['2', '4'], self::called($run));
        $child = self::callOf($run, '4');
        self::assertStringContainsString("THE REQUEST\n\n## Dispatcher notes\nbe brief", $child['instruction']);
        self::assertStringContainsString('THE REQUEST', $child['contents']);
        self::assertStringContainsString('The dispatcher "Disp2" reviewed this request and routed it to you, "Agent4"', $child['instruction']);
        self::assertStringContainsString('Notes from the dispatcher: be brief', $child['instruction']);
    }

    /** Start -> Disp2 -> Disp3 | Agent4; Disp3 -> Agent5 | Agent6 */
    public function testNestedDispatcher(): void
    {
        $a = self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'dispatcher', 4 => 'agent', 5 => 'agent', 6 => 'agent', 9 => 'output'],
            [[1, 2], [2, 3], [2, 4], [3, 5], [3, 6], [4, 9], [5, 9], [6, 9]]);
        $code = ADKGenerator::emitAdk($a);
        self::assertStringContainsString('sub_agents=[node_2, node_3__dispatch, node_4]', $code);
        self::assertLessThan(strpos($code, 'node_2__dispatch = '), strpos($code, 'node_3__dispatch = '));
        $run = $this->runCompiled($a, ['2' => 'Disp3', '3' => 'Agent6']);
        self::assertSame(['2', '3', '6'], self::called($run));
        self::assertStringContainsString('THE REQUEST', self::callOf($run, '6')['instruction']);
        self::assertSame('answer of 6', $run['final']);
        self::assertSame(['2', '4'], self::called($this->runCompiled($a, ['2' => 'Agent4'])));
    }

    /** Start -> Disp2 and Disp3; Agent5 is on both menus: it runs once, when one of them chose it. */
    public function testBranchSharedByTwoDispatchers(): void
    {
        $a = self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'dispatcher', 4 => 'agent', 5 => 'agent', 6 => 'agent', 9 => 'output'],
            [[1, 2], [1, 3], [2, 4], [2, 5], [3, 5], [3, 6], [4, 9], [5, 9], [6, 9]]);
        $run = $this->runCompiled($a, ['2' => 'Agent5', '3' => 'Agent6']);
        $called = self::called($run);
        sort($called);
        self::assertSame(['2', '3', '5', '6'], $called);
        self::assertStringContainsString('routed it to you, "Agent5"', self::callOf($run, '5')['instruction']);
        $called = self::called($this->runCompiled($a, ['2' => 'Agent4', '3' => 'Agent6']));
        sort($called);
        self::assertSame(['2', '3', '4', '6'], $called);
    }

    /** A playbook is not a branch (as in the editor): a dispatcher with only playbooks is a plain agent. */
    public function testDispatcherWithOnlyPlaybookBranches(): void
    {
        $a = self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'playbook', 4 => 'playbook'], [[1, 2], [2, 3], [2, 4]]);
        $code = ADKGenerator::emitAdk($a);
        self::assertStringNotContainsString('__dispatch', $code);
        self::assertStringNotContainsString('You are a DISPATCHER', $code);
        $run = $this->runCompiled($a);
        self::assertSame(['2'], self::called($run));
        self::assertEqualsCanonicalizing(['PB3', 'PB4'], array_column($run['playbooks'], 'name'));
    }

    public function testPlaybookBesideAgentBranchesIsSkippedOnceARouteIsTaken(): void
    {
        $a = self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'agent', 4 => 'playbook', 9 => 'output'],
            [[1, 2], [2, 3], [2, 4], [3, 9], [4, 9]]);
        $run = $this->runCompiled($a, ['2' => 'Agent3']);
        self::assertSame(['2', '3'], self::called($run));
        self::assertSame([], $run['playbooks']);
    }

    /** Start -> PB3 (done / failed) -- done -> Agent4 -> Output */
    public function testFailedPlaybookDoesNotRunItsDoneChildren(): void
    {
        $a = self::analyzed([1 => 'start', 3 => 'playbook-exits', 4 => 'agent', 9 => 'output'], [[1, 3], [3, 4, 1], [4, 9]]);
        $failed = $this->runCompiled($a, [], 'failed');
        self::assertCount(1, $failed['playbooks']);
        self::assertSame([], self::called($failed));
        self::assertSame('', $failed['final']);
        $done = $this->runCompiled($a);
        self::assertSame(['4'], self::called($done));
        self::assertStringContainsString('# Playbook: PB3 (resolved)', self::callOf($done, '4')['instruction']);
    }

    public function testFailedPlaybookDoesNotReachAnOutputOnItsDoneExit(): void
    {
        $a = self::analyzed([1 => 'start', 3 => 'playbook-exits', 9 => 'output'], [[1, 3], [3, 9, 1]]);
        self::assertSame('', $this->runCompiled($a, [], 'failed')['final']);
        self::assertStringContainsString('# Playbook: PB3', $this->runCompiled($a)['final']);
    }

    /** Start -> Disp2 -> Agent3 -> Output8 | Agent4 -> Output9 */
    private static function alternativeOutputs(): array
    {
        return self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'agent', 4 => 'agent', 8 => 'output', 9 => 'output'],
            [[1, 2], [2, 3], [2, 4], [3, 8], [4, 9]]);
    }

    /** Start -> Agent2 -> Output10; Start -> Agent3 -> Output9: both reached, 9 comes before 10. */
    private static function bothOutputs(): array
    {
        return self::analyzed([1 => 'start', 2 => 'agent', 3 => 'agent', 10 => 'output', 9 => 'output'],
            [[1, 2], [1, 3], [2, 10], [3, 9]]);
    }

    /** Start -> Disp2 -> Output7 directly, and -> Agent3 -> Output8 */
    private static function outputOnTheDispatcher(): array
    {
        return self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'agent', 7 => 'output', 8 => 'output'],
            [[1, 2], [2, 7], [2, 3], [3, 8]]);
    }

    public function testTwoOutputsOnAlternativeBranches(): void
    {
        self::assertSame('answer of 4', $this->runCompiled(self::alternativeOutputs(), ['2' => 'Agent4'])['final']);
        self::assertSame('answer of 3', $this->runCompiled(self::alternativeOutputs(), ['2' => 'Agent3'])['final']);
        self::assertStringContainsString('did not route', $this->runCompiled(self::alternativeOutputs(), ['2' => 'nobody'])['final']);
    }

    public function testTwoOutputsBothReachedAnswerTheFirstByIdThatAnswered(): void
    {
        self::assertSame('answer of 3', $this->runCompiled(self::bothOutputs())['final']);
        self::assertSame('answer of 2', $this->runCompiled(self::bothOutputs(), ['3' => ''])['final']);
        self::assertSame('', $this->runCompiled(self::bothOutputs(), ['2' => '', '3' => ''])['final']);
    }

    public function testAnOutputOnADispatchersLinkDoesNotCountOnceARouteIsTaken(): void
    {
        self::assertSame('answer of 3', $this->runCompiled(self::outputOnTheDispatcher(), ['2' => 'Agent3'])['final']);
    }

    /** The A2A orchestrator on canned node answers (a dispatcher's reply is the child id it routes to). */
    public function testA2AAnswerFollowsTheSameRule(): void
    {
        $alt = self::alternativeOutputs();
        self::assertSame('answer of 4', $this->runA2A($alt, ['2' => '4']));
        self::assertSame('answer of 3', $this->runA2A($alt, ['2' => '3']));
        self::assertSame('not routed', $this->runA2A($alt, ['2' => '']));
        self::assertSame('answer of 3', $this->runA2A(self::bothOutputs(), []));
        self::assertSame('answer of 2', $this->runA2A(self::bothOutputs(), ['3' => '']));
        self::assertSame('answer of 3', $this->runA2A(self::outputOnTheDispatcher(), ['2' => '3']));
    }

    public function testA2ARefusesNodesAfterPlaybookExitsAndKeepsPlaybooksOffMenus(): void
    {
        $a = self::analyzed([1 => 'start', 3 => 'playbook-exits', 4 => 'agent'], [[1, 3], [3, 4, 1]]);
        try {
            ADKGenerator::a2aPackage($a);
            self::fail('expected a refusal');
        } catch (\RuntimeException $e) {
            self::assertStringContainsString('Playbook node "PB3": nodes after its exits are not supported', $e->getMessage());
        }
        $pkg = ADKGenerator::a2aPackage(self::analyzed([1 => 'start', 2 => 'dispatcher', 3 => 'playbook'], [[1, 2], [2, 3]]));
        $server = array_column($pkg['files'], 'code', 'path')['servers/2_disp2.py'];
        self::assertStringContainsString('"kind": "agent"', $server);
    }
}
