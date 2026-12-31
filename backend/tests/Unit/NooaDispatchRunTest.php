<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Services\NOOAGenerator;
use AgentTeam\Services\DispatchRouting;
use AgentTeam\Services\PlaybookEmit;
use AgentTeam\Services\WorkflowGraphAnalyzer;

/**
 * A compiled NOOA dispatcher routes, passes on and fails as the interpreters do. Each layout's program runs from its
 * own command line in the runner venv with stub models (fixtures/nooa_dispatch_stub.py; nooa itself is stood in
 * there). NOOA_TEST_PYTHON names an interpreter with nooa and a2a installed to run against the real library.
 */
class NooaDispatchRunTest extends TestCase
{
    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';
    private const PROMPT = 'My laptop will not boot';
    private const FORCED = ['type' => 'function', 'function' => ['name' => 'route_to']];
    private const NO_ROUTE = 'Error: dispatcher "techBuddy" did not route the request. Expected a route_to call with target in [IT claims, Human resources].';

    /** @return array<string,array{string}> */
    public static function forms(): array
    {
        return ['single file' => ['single'], 'modular' => ['modular'], 'a2a' => ['a2a']];
    }

    /** nodes: id => [name, routing mode | 'agent' | 'playbook', unclear branch]; Start 1 and Output 9 are added. */
    private static function analyzed(array $nodes, string $links): array
    {
        $graph = ['nodes' => [['id' => '1', 'type' => 'start', 'config' => ['type' => 'start', 'prompt' => self::PROMPT]]], 'edges' => []];
        $agents = $playbooks = $decisions = [];
        foreach ($nodes as $id => [$name, $kind]) {
            $id = (string) $id;
            if ($kind === 'playbook') {
                $cfg = ['type' => 'playbook', 'name' => $name, 'playbook' => "Title: {$name}\nInstructions: Answer.\n",
                    'provider' => 'claude', 'model' => "m{$id}"];
            } else {
                $cfg = ['type' => 'agent', 'agent_name' => $name] + ($kind === 'agent' ? [] : ['agent_type' => 'dispatcher']);
                $agents[$id] = ['name' => $name, 'systemPrompt' => "You are {$name}.", 'provider' => 'claude', 'model' => "m{$id}",
                    'temperature' => 0.7, 'max_tokens' => 4096, 'tools' => [], 'skills' => [], 'skill_content' => '',
                    'output_schema_id' => null, 'documents' => []];
                if ($kind !== 'agent') {
                    $decisions[$id] = ['decision_question' => 'Who handles this?', 'routing_mode' => $kind,
                        'unclear_branch' => $nodes[$id][2] ?? '', 'min_confidence' => 0.6, 'decision' => $kind === 'jev'
                            ? [['provider' => 'jev', 'protocol' => 'typesafe', 'url' => 'http://127.0.0.1:9', 'model' => 'jev-latest',
                                'key_env' => 'JEV_API_KEY', 'url_env' => 'JEV_BASE_URL']] : []];
                }
            }
            $graph['nodes'][] = ['id' => $id, 'type' => $cfg['type'], 'config' => $cfg];
        }
        $graph['nodes'][] = ['id' => '9', 'type' => 'output', 'config' => ['type' => 'output']];
        foreach (explode(' ', $links) as $l) {
            [$from, $to] = explode('>', $l);
            $graph['edges'][] = ['from' => $from, 'to' => $to, 'from_port' => 'output_1'];
        }
        foreach ($graph['nodes'] as $n) {
            if ($n['type'] === 'playbook') {
                $playbooks[$n['id']] = PlaybookEmit::nodeData($n, [], [], '3');
            }
        }
        $analyzed = WorkflowGraphAnalyzer::analyzeGraph($graph);
        // As CompiledRuntimeEmit::analyze: decision facts for the dispatchers with a menu only.
        $decisions = array_intersect_key($decisions, WorkflowGraphAnalyzer::dispatchMenus($analyzed + ['agents' => $agents])['menus']);
        return array_merge($analyzed, [
            'workflow' => ['id' => 44, 'name' => 'Dispatcher demo'], 'generated_at' => '2026-01-01 00:00:00 UTC',
            'usedCatalog' => [], 'usedServers' => [], 'serverSlugs' => [], 'startPrompt' => self::PROMPT, 'startDocuments' => [],
            'agents' => $agents, 'playbooks' => $playbooks, 'decisions' => $decisions, 'code' => [],
        ]);
    }

    /** Start -> techBuddy -> IT claims | Human resources | a playbook -> Output */
    private static function desk(string $mode = 'llm', string $unclear = ''): array
    {
        return self::analyzed([2 => ['techBuddy', $mode, $unclear], 3 => ['IT claims', 'agent'], 4 => ['Human resources', 'agent'],
            5 => ['HR book', 'playbook']], '1>2 2>3 2>4 2>5 3>9 4>9 5>9');
    }

    /** @return array{int, string, list<array>} exit code, console output, the stub's log */
    private function program(array $analyzed, string $form, array $env, string $flags = ''): array
    {
        $py = getenv('NOOA_TEST_PYTHON') ?: self::VENV;
        if (!is_executable($py)) {
            self::markTestSkipped("runner venv python missing ({$py})");
        }
        $files = match ($form) {
            'single' => ['workflow.py' => NOOAGenerator::emitNooa($analyzed)],
            'modular' => self::modular($analyzed),
            'a2a' => array_column(NOOAGenerator::a2aPackage($analyzed + ['mlflowTracing' => false], [], '/nonexistent')['files'], 'code', 'path'),
        };
        $dir = sys_get_temp_dir() . '/nooadispatch_' . bin2hex(random_bytes(4));
        mkdir($dir);
        $head = 'import sys; sys.path.insert(0, ' . json_encode(dirname(__DIR__) . '/fixtures', JSON_UNESCAPED_SLASHES) . '); '
            . "import nooa_dispatch_stub\n";
        $stub = 'nooa_dispatch_stub.install(sys.modules[__name__], sys.modules.get("common"))' . "\n\n";
        foreach ($files as $path => $code) {
            @mkdir(dirname("$dir/$path"), 0777, true);
            if (str_ends_with($path, '.py') && $path !== 'api.py') {
                // Before the program's first nooa import (and after any `from __future__`); the stubs go in at its end.
                if (preg_match('/^(import|from) (?!__future__)/m', $code, $m, PREG_OFFSET_CAPTURE)) {
                    $code = substr_replace($code, $head, $m[0][1], 0);
                }
                $code = str_replace('if __name__ == "__main__":', $stub . 'if __name__ == "__main__":', $code);
            }
            file_put_contents("$dir/$path", $code);
        }
        $env += ['STUB_LOG' => "$dir/stub.jsonl", 'RUNS_DIR' => "$dir/runs", 'A2A_BASE_PORT' => (string) random_int(20000, 40000),
                 'JEV_API_KEY' => 'k', 'ANTHROPIC_API_KEY' => 'k'];
        $set = implode(' ', array_map(fn($k, $v) => $k . '=' . escapeshellarg($v), array_keys($env), $env));
        $entry = $form === 'a2a' ? 'orchestrator.py' : 'workflow.py';
        exec('cd ' . escapeshellarg($dir) . " && env {$set} " . escapeshellarg($py) . " {$entry} "
            . escapeshellarg(self::PROMPT) . " {$flags} < /dev/null 2>&1", $out, $rc);
        $log = is_file("$dir/stub.jsonl") ? array_map(fn($l) => json_decode($l, true), file("$dir/stub.jsonl")) : [];
        exec('rm -rf ' . escapeshellarg($dir));
        return [$rc, implode("\n", $out), $log];
    }

    private static function modular(array $analyzed): array
    {
        $analyzed['package'] = true;
        [$workflow, $common, $nodes] = NOOAGenerator::packageFiles($analyzed);
        return ['workflow.py' => $workflow, 'common.py' => $common] + array_column($nodes, 'code', 'path');
    }

    private static function turns(array $log): array
    {
        return array_values(array_filter($log, fn($l) => isset($l['node'])));
    }

    private static function turnOf(array $log, string $node): ?array
    {
        return array_values(array_filter(self::turns($log), fn($l) => $l['node'] === $node))[0] ?? null;
    }

    private static function ran(array $log): array
    {
        return array_column(self::turns($log), 'node');
    }

    private static function assertInstructionEndsWith(string $end, array $turn): void
    {
        self::assertStringEndsWith($end, $turn['system']);
    }

    private static function routeTo(string $target, string $notes = ''): string
    {
        return json_encode(['target' => $target, 'notes' => $notes]);
    }

    /** @dataProvider forms */
    public function testGrokAndDeepSeekAreToldOnlyThatAToolIsRequired(string $form): void
    {
        foreach (['grok', 'deepseek'] as $provider) {
            $a = self::desk();
            $a['agents']['2']['provider'] = $provider;
            [$rc, $out, $log] = $this->program($a, $form, ['STUB_ROUTE' => self::routeTo('IT claims')]);
            self::assertSame(0, $rc, $out);
            self::assertSame('required', self::turnOf($log, '2')['choice']);
        }
    }

    /** @dataProvider forms */
    public function testTheChosenChildIsToldWhoSentItAndTheNotesAndThePlaybookNeverRuns(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(), $form, ['STUB_ROUTE' => self::routeTo('it claims', 'it is the vpn')]);
        self::assertSame(0, $rc, $out);
        self::assertSame(['2', '3'], self::ran($log), 'one forced turn, then the chosen child only');
        $chooser = self::turnOf($log, '2');
        self::assertSame(self::FORCED, $chooser['choice']);
        self::assertSame(['route_to'], $chooser['tools']);
        self::assertSame(['IT claims', 'Human resources'], $chooser['enum']);
        self::assertStringNotContainsString('ALONE on the first line', $chooser['system']);
        self::assertStringContainsString("## Routing\nYou are a dispatcher.", $chooser['system']);
        self::assertStringNotContainsString('HR book', $chooser['system']);
        $child = self::turnOf($log, '3');
        self::assertInstructionEndsWith("\n\n" . DispatchRouting::routedPrompt('IT claims', 'techBuddy', 'it is the vpn'), $child);
        self::assertStringContainsString(self::PROMPT . "\n\n## Dispatcher notes\nit is the vpn", $child['system'] . $child['contents']);
        self::assertStringNotContainsString('[stub] playbook', $out);
    }

    /** @dataProvider forms */
    public function testAReplyThatNamesABranchWithoutRouteToFailsTheRun(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(), $form, ['STUB_REPLY' => json_encode(['## Routing' => 'IT claims handles this.'])]);
        self::assertSame(1, $rc, $out);
        self::assertStringContainsString(self::NO_ROUTE, $out);
        self::assertSame(['2'], self::ran($log), 'no branch ran');
        self::assertStringNotContainsString('Traceback', $out);
        self::assertStringNotContainsString('Error: Error', $out);
        self::assertStringNotContainsString('RuntimeError: Error', $out);
    }

    /** @dataProvider forms */
    public function testACallWithoutAKnownTargetFailsTheRunAfterOneTurn(string $form): void
    {
        foreach (['{}', self::routeTo('Payroll')] as $args) {
            [$rc, $out, $log] = $this->program(self::desk(), $form, ['STUB_ROUTE' => $args]);
            self::assertSame(1, $rc, $out);
            self::assertStringContainsString(self::NO_ROUTE, $out);
            self::assertSame(['2'], self::ran($log));
        }
    }

    /** @dataProvider forms */
    public function testAModelThatFailsFailsTheRun(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk(), $form, ['STUB_RAISE' => 'no key here']);
        self::assertSame(1, $rc, $out);
        self::assertStringContainsString('Error: no key here', $out);
        self::assertSame(['2'], self::ran($log));
    }

    /** @dataProvider forms */
    public function testADecisionModelThatFailsFailsTheRun(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk('jev'), $form, ['STUB_JEV' => 'raise']);
        self::assertSame(1, $rc, $out);
        self::assertStringContainsString('Error: dispatcher "techBuddy" did not route the request (jev: error: router down).', $out);
        self::assertSame([], self::ran($log), 'no branch ran');
    }

    /** @dataProvider forms */
    public function testNotClassifiedIsTheAnswerOrGoesToTheUnclearBranch(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk('jev'), $form, ['STUB_JEV' => 'unclear']);
        self::assertSame(0, $rc, $out);
        self::assertStringContainsString('Not classified: dispatcher "techBuddy" did not route the request (jev: unclear: the request names no branch).', $out);
        self::assertSame([], self::ran($log), 'no branch ran');
        [$rc, $out, $log] = $this->program(self::desk('jev', 'Human resources'), $form, ['STUB_JEV' => 'unclear']);
        self::assertSame(0, $rc, $out);
        self::assertSame(['4'], self::ran($log), $out);
    }

    /** @dataProvider forms */
    public function testTheDecisionModelReadsTheRequestAloneAfterStart(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::desk('jev'), $form, ['STUB_JEV' => 'IT claims']);
        self::assertSame(0, $rc, $out);
        self::assertSame(self::PROMPT, $log[0]['jev']);
        self::assertInstructionEndsWith(DispatchRouting::routedPrompt('IT claims', 'techBuddy', ''), self::turnOf($log, '3'));
    }

    /** @dataProvider forms */
    public function testTheDecisionModelReadsTheInterpretersTaskText(string $form): void
    {
        $a = self::analyzed([6 => ['Alpha', 'agent'], 2 => ['techBuddy', 'jev'], 3 => ['IT claims', 'agent'],
            4 => ['Human resources', 'agent']], '1>6 6>2 2>3 2>4 3>9 4>9');
        [$rc, $out, $log] = $this->program($a, $form, ['STUB_JEV' => 'IT claims', 'STUB_REPLY' => json_encode(['You are Alpha.' => 'a summary'])]);
        self::assertSame(0, $rc, $out);
        self::assertSame("Do your job on the following input:\n\n## Alpha\na summary",
            array_values(array_filter($log, fn($l) => isset($l['jev'])))[0]['jev']);
    }

    /** A dispatcher beside another node of its layer: the failure comes out of a layer with two nodes. */
    public function testAFailureInAParallelLayerEndsTheSameWay(): void
    {
        $a = self::analyzed([2 => ['techBuddy', 'llm'], 3 => ['IT claims', 'agent'], 4 => ['Human resources', 'agent'],
            6 => ['Alpha', 'agent']], '1>2 1>6 2>3 2>4 3>9 4>9 6>9');
        [$rc, $out] = $this->program($a, 'single', []);
        self::assertSame(1, $rc, $out);
        self::assertStringContainsString("=== WORKFLOW STOPPED ===\n" . self::NO_ROUTE, $out);
        self::assertStringNotContainsString('Traceback', $out);
    }

    /** @dataProvider forms */
    public function testADispatcherWithNoBranchOnItsMenuIsAPlainAgent(string $form): void
    {
        $a = self::analyzed([2 => ['techBuddy', 'llm'], 5 => ['HR book', 'playbook']], '1>2 2>5 5>9');
        [$rc, $out, $log] = $this->program($a, $form, []);
        self::assertSame(0, $rc, $out);
        self::assertNull(self::turnOf($log, '2')['choice'], 'no menu, no forced call');
        self::assertStringNotContainsString('## Routing', self::turnOf($log, '2')['system']);
        self::assertStringContainsString('[stub] playbook HR book', $out, 'its playbook child runs as usual');
    }

    /** Start -> [workflow B: its entry -> techBuddy -> IT claims | Human resources -> its exit] -> Output */
    private static function nested(string $mode): array
    {
        $a = self::desk($mode);
        $graph = ['1' => ['id' => '1', 'type' => 'start', 'config' => ['type' => 'start']]];
        $step = fn(string $id, string $role) => ['id' => $id, 'type' => 'passthrough', 'config' => ['type' => 'passthrough',
            'role' => $role, 'name' => 'W', 'workflow_name' => 'B', 'entry_id' => '6', 'documents' => [], 'host_id' => 8, 'path' => []]];
        $a['byId']['6'] = $step('6', 'entry');
        $a['byId']['7'] = $step('7', 'exit');
        unset($a['byId']['5'], $a['playbooks']['5']);
        foreach (['2', '3', '4'] as $id) {
            $a['byId'][$id]['config'] += ['workflow_name' => 'B', 'prompt_from' => '6', 'host_id' => 8, 'path' => []];
        }
        $links = [['1', '6'], ['6', '2'], ['2', '3'], ['2', '4'], ['3', '7'], ['4', '7'], ['7', '9']];
        $a['edges'] = array_map(fn($l) => ['from' => $l[0], 'to' => $l[1]], $links);
        $a['parents'] = ['6' => ['1'], '2' => ['6'], '3' => ['2'], '4' => ['2'], '7' => ['3', '4'], '9' => ['7']];
        $a['layers'] = [['1'], ['6'], ['2'], ['3', '4'], ['7'], ['9']];
        $a['order'] = array_merge(...$a['layers']);
        return $a;
    }

    /** @dataProvider forms */
    public function testADispatcherThatFailsInsideAWorkflowStepEndsWithTheSameBanner(string $form): void
    {
        [$rc, $out] = $this->program(self::nested('llm'), $form, ['STUB_REPLY' => json_encode(['## Routing' => 'IT claims handles this.'])]);
        self::assertSame(1, $rc, $out);
        self::assertStringContainsString('Workflow "B" failed at "techBuddy": dispatcher "techBuddy" did not route the request.', $out);
        self::assertStringNotContainsString('Traceback', $out);
    }

    /** @dataProvider forms */
    public function testAfterAWorkflowEntryTheDecisionModelReadsTheRequestAlone(string $form): void
    {
        [$rc, $out, $log] = $this->program(self::nested('jev'), $form, ['STUB_JEV' => 'IT claims']);
        self::assertSame(0, $rc, $out);
        self::assertSame(self::PROMPT, $log[0]['jev']);
        self::assertSame(['3'], self::ran($log));
    }

    public function testAQuietPackageRunFailsWithoutOutput(): void
    {
        [$rc, $out] = $this->program(self::desk(), 'modular', ['STUB_RAISE' => 'no key here'], '--quiet');
        self::assertSame(1, $rc, $out);
        self::assertStringNotContainsString('Traceback', $out);
    }

    public function testAProgramWithoutADispatcherHasNoRoutingCode(): void
    {
        $a = self::analyzed([3 => ['IT claims', 'agent']], '1>3 3>9');
        $code = NOOAGenerator::emitNooa($a) . implode('', self::modular($a));
        foreach (['route_to', 'DispatcherFailed', 'ROUTED_WORDS', 'WithJsonSchema', 'nooa.unifiedllm.unifiedllm'] as $word) {
            self::assertStringNotContainsString($word, $code);
        }
    }
}
