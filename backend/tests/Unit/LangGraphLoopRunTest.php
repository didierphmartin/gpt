<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;

/**
 * Compiled LangGraph programs (single file and modular package) run on Flow: loops pass by pass as the editor runs
 * them, a join runs once after all its parents, and a loop that never takes its exit out stops at Max loop runs
 * with the editor's text. Runs the programs with the runner venv (LANGGRAPH_TEST_PYTHON overrides); no LLM.
 */
class LangGraphLoopRunTest extends TestCase
{
    private const VENV = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';

    private static function python(): string
    {
        return getenv('LANGGRAPH_TEST_PYTHON') ?: self::VENV;
    }

    protected function setUp(): void
    {
        if (!is_executable(self::python())) {
            self::markTestSkipped('runner venv python missing (' . self::python() . ')');
        }
    }

    private function generate(array $graph, array $options): array
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $wfRepo = $this->createMock(WorkflowRepository::class);
        $wfRepo->method('findById')->willReturn(new Workflow(['id' => 44, 'name' => 'Loop run', 'user_id' => '3']));
        $graphRepo = $this->createMock(WorkflowGraphRepository::class);
        $graphRepo->method('getGraph')->willReturn($graph);
        $agentRepo = $this->createMock(AgentRepository::class);
        $agentRepo->method('findById')->willReturn(null);
        return (new LangGraphGenerator($pdo, $wfRepo, $graphRepo, $agentRepo))->generate(44, '3', $options);
    }

    private static function loopGraph(): array
    {
        return json_decode((string) file_get_contents(__DIR__ . '/../fixtures/compiled/loop_workflow.json'), true, 512, JSON_THROW_ON_ERROR);
    }

    /**
     * Writes the program to a temp dir, runs it --once, and returns [exit code, console text, run events].
     * @return array{int, string, list<array>}
     */
    private function runProgram(array $gen): array
    {
        $dir = sys_get_temp_dir() . '/lgloop_' . bin2hex(random_bytes(4));
        mkdir($dir);
        $files = isset($gen['files']) ? array_column($gen['files'], 'code', 'path') : ['workflow.py' => $gen['code']];
        foreach ($files as $path => $code) {
            @mkdir(dirname("$dir/$path"), 0777, true);
            file_put_contents("$dir/$path", $code);
        }
        $cmd = 'cd ' . escapeshellarg($dir) . ' && RUNS_DIR=' . escapeshellarg("$dir/runs")
            . ' SYNERGYAI_SCRATCH_DIR=' . escapeshellarg("$dir/scratch") . ' '
            . escapeshellarg(self::python()) . ' workflow.py --once go 2>&1';
        exec($cmd, $out, $rc);
        $events = [];
        foreach (glob("$dir/runs/*.jsonl") ?: [] as $f) {
            foreach (file($f, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) as $line) {
                $events[] = json_decode($line, true);
            }
        }
        exec('rm -rf ' . escapeshellarg($dir));
        return [$rc, implode("\n", $out), $events];
    }

    /** @return array<string,int> node name -> node_start events */
    private static function starts(array $events): array
    {
        $n = [];
        foreach ($events as $ev) {
            if (($ev['type'] ?? '') === 'node_start') {
                $n[$ev['node_name']] = ($n[$ev['node_name']] ?? 0) + 1;
            }
        }
        return $n;
    }

    /** @return array<string,array{array}> */
    public static function forms(): array
    {
        return ['single file' => [[]], 'modular' => [['modular' => true]]];
    }

    /** @dataProvider forms */
    public function testTheLoopRunsPassByPassAndEndsWithTheExitOut(array $options): void
    {
        [$rc, $text, $events] = $this->runProgram($this->generate(self::loopGraph(), $options));
        self::assertSame(0, $rc, $text);
        self::assertMatchesRegularExpression('~FINAL OUTPUT\n=+\nenumerated a,b,c\n~', $text);
        $starts = self::starts($events);
        self::assertSame(4, $starts['Enum'] ?? 0, $text);
        self::assertSame(3, $starts['Work'] ?? 0, $text);
        self::assertSame(1, $starts['Output'] ?? 0, $text);
        $completes = array_values(array_filter($events, fn($e) => ($e['type'] ?? '') === 'node_complete'));
        self::assertCount(4 + 3 + 1 + 1, $completes, 'one node_complete per pass (Start included)');
        // Work received Enum's data, pass by pass, and handed it back through LOOP
        $work = array_values(array_filter($completes, fn($e) => $e['node_name'] === 'Work'));
        self::assertSame(['a', 'b', 'c'], array_map(fn($e) => json_decode($e['output'], true)['item'], $work));
        foreach (['1 of 3 · a', '2 of 3 · b', '3 of 3 · c'] as $at) {
            self::assertStringContainsString("[loop] ↻ Enum: $at", $text);
        }
        $done = end($events);
        self::assertSame('workflow_complete', $done['type']);
        self::assertTrue($done['success']);
    }

    /** @dataProvider forms */
    public function testALoopThatNeverEndsStopsAtMaxLoopRunsWithTheEditorText(array $options): void
    {
        $g = self::loopGraph();
        $g['nodes'][1]['config']['max_loop_runs'] = 2;
        [$rc, $text, $events] = $this->runProgram($this->generate($g, $options));
        self::assertNotSame(0, $rc, $text);
        $limit = 'Loop stopped: "Enum" ran 2 times, its Max loop runs. A loop ends when its code node takes the exit out of it '
            . '(here end), or, for a node that loops on itself, on the first pass with no output.';
        self::assertStringContainsString($limit, $text);
        self::assertStringNotContainsString('GraphRecursionError', $text);
        $starts = self::starts($events);
        self::assertSame(3, $starts['Enum'] ?? 0, 'two passes, then the refused third recorded as failed');
        self::assertSame(2, $starts['Work'] ?? 0);
        self::assertArrayNotHasKey('Output', $starts);
        $failed = array_values(array_filter($events, fn($e) => ($e['type'] ?? '') === 'node_complete' && $e['success'] === false));
        self::assertCount(1, $failed);
        self::assertSame('Enum', $failed[0]['node_name']);
        self::assertStringContainsString($limit, $failed[0]['error']);
        $done = end($events);
        self::assertSame('workflow_complete', $done['type']);
        self::assertFalse($done['success']);
        self::assertStringContainsString($limit, $done['error']);
    }

    /**
     * Review focus #1: D's parents finish at different depths (A at step 1, B at step 2). D runs once, after both,
     * and sees both parents' outputs.
     * @dataProvider forms
     */
    public function test_join_runs_once_after_both_parents(array $options): void
    {
        $code = fn(string $name, string $body) => ['id' => '', 'node_type' => 'code', 'config' => ['type' => 'code', 'name' => $name,
            'exits' => ['next'], 'mcp_servers' => [], 'timeout_s' => 30, 'code' => "def run(input, call_tool):\n    $body\n"]];
        $nodes = [
            ['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']],
            ['id' => '2'] + $code('A', "return 'from A'"),
            ['id' => '3'] + $code('B', "return 'from B after ' + input"),
            ['id' => '5'] + $code('D', "return 'D saw ' + ' | '.join(sorted(input.values())) if isinstance(input, dict) else 'D saw only ' + str(input)"),
            ['id' => '6', 'node_type' => 'output', 'config' => ['type' => 'output']],
        ];
        $e = fn($f, $t) => ['from' => $f, 'to' => $t, 'from_port' => 'output_1'];
        $g = ['nodes' => $nodes, 'edges' => [$e('1', '2'), $e('2', '3'), $e('2', '5'), $e('3', '5'), $e('5', '6')]];
        [$rc, $text, $events] = $this->runProgram($this->generate($g, $options));
        self::assertSame(0, $rc, $text);
        self::assertSame(1, self::starts($events)['D'] ?? 0, $text);
        self::assertMatchesRegularExpression('~FINAL OUTPUT\n=+\nD saw from A \| from B after from A\n~', $text);
    }

    /**
     * A loop head with two loops: LOOP is the envelope of the loop Flow keeps for the head (the last, as the editor's
     * heads.set), and its files are staged under that same sender's folder, with that sender's contents. The
     * analyzer gives both loops of a head the same closing node, so the plan is edited here: Start's link to Enum
     * stands for a first loop of Enum.
     */
    public function testALoopHeadWithTwoLoopsTakesLoopFromOneSender(): void
    {
        $dir = sys_get_temp_dir() . '/lgloop2_' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents("$dir/workflow.py", $this->generate(self::loopGraph(), [])['code']);
        file_put_contents("$dir/probe.py", <<<'PY'
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("lg_single", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
sys.modules["lg_single"] = mod
spec.loader.exec_module(mod)
g = mod.build_graph()
g.plan["loops"] = [{**g.plan["loops"][0], "from": "1"}] + g.plan["loops"]   # Enum (2): loops from Start, then from Work (3)
g.flow = mod.Flow(g.plan)
first = next(lp["from"] for lp in g.plan["loops"] if lp["head"] == "2")
kept = g.flow.heads["2"]["from"]
g.flow._envelopes[kept] = {"text": "back", "files": [{"name": "f.txt", "ref": "node-output:/f.txt", "type": "text/plain"}]}
g.contents = {kept: {"node-output:/f.txt": b"kept's file"}}
loop = json.loads(g._code_request("2", {"user_prompt": "go", "node_outputs": {}}))["loop"]
f = loop["files"][0]
print(json.dumps({"first": first, "kept": kept, "text": loop["text"], "path": f["path"], "content": open(f["path"]).read()}))
PY);
        exec('cd ' . escapeshellarg($dir) . ' && SYNERGYAI_SCRATCH_DIR=' . escapeshellarg("$dir/scratch") . ' '
            . escapeshellarg(self::python()) . ' probe.py workflow.py 2>&1', $out, $rc);
        exec('rm -rf ' . escapeshellarg($dir));
        self::assertSame(0, $rc, implode("\n", $out));
        $r = json_decode((string) end($out), true);
        self::assertSame(['1', '3'], [$r['first'], $r['kept']], 'the head keeps the last loop (heads.set)');
        self::assertSame('back', $r['text']);
        self::assertStringEndsWith('/input/Work/f.txt', $r['path'], 'staged under the sender LOOP came from');
        self::assertSame("kept's file", $r['content']);
    }
}
