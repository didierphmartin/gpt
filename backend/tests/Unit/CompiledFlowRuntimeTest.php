<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\CompiledRuntimeEmit;
use AgentTeam\Services\WorkflowGraphAnalyzer as A;
use PHPUnit\Framework\TestCase;

/**
 * The editor runner's scheduling rules (readiness, loops, skips, Max loop runs) as the compiled programs carry them:
 * WorkflowGraphAnalyzer::flowPlan() bakes the plan, CompiledRuntimeEmit::flowBlock() runs it (system python3).
 * Ports the scenarios of frontend/tests/workflow-loop-run.test.mjs, with a sequential runner standing in for LangGraph.
 */
final class CompiledFlowRuntimeTest extends TestCase
{
    /** The editor's text (workflow-loops.js:126-129), copied verbatim. */
    private static function limitText(string $head, int $n, string $exit): string
    {
        return "Loop stopped: \"{$head}\" ran {$n} times, its Max loop runs. "
            . "A loop ends when its code node takes the exit out of it (here {$exit}), or, for a node that loops on itself, "
            . "on the first pass with no output. Check why it did not end (the last pass's input and output are in the node's window), "
            . "or raise Max loop runs in the node's Settings if the work really needs more passes.";
    }

    /**
     * A {nodes, edges} graph. $nodes: id => [type, name, config extra]; $edges: [from, to, port = 1].
     */
    private static function graph(array $nodes, array $edges): array
    {
        $ns = [];
        foreach ($nodes as $id => [$type, $name]) {
            $extra = $nodes[$id][2] ?? [];
            $ns[] = ['id' => (string) $id, 'node_type' => $type, 'config' => ['name' => $name] + $extra];
        }
        $es = array_map(fn($e) => ['from' => (string) $e[0], 'to' => (string) $e[1], 'from_port' => 'output_' . ($e[2] ?? 1)], $edges);
        return ['nodes' => $ns, 'edges' => $es];
    }

    private static function plan(array $graph): array
    {
        return A::flowPlan(A::analyzeGraph($graph), $graph['edges']);
    }

    /** WF10's editor shape (workflow-loop-run.test.mjs): Start -> Model -> Enumerator(item -> Process -> back; end -> Design) -> Output. */
    private static function wf10Editor(array $enum = []): array
    {
        return self::graph([
            1 => ['start', 'Start'], 2 => ['agent', 'Model'],
            3 => ['code', 'Enumerator', ['exits' => ['item', 'end']] + $enum],
            4 => ['agent', 'Process'], 5 => ['agent', 'Design'], 6 => ['output', 'Output'],
        ], [[1, 2], [2, 3], [3, 4, 1], [4, 3], [3, 5, 2], [5, 6]]);
    }

    /**
     * Runs $snippet after the handoff and flow blocks, with PLAN (the graph's plan), FLOW = Flow(PLAN) and simulate():
     * a sequential runner that runs what Flow releases, in order. act(nid, k) -> (ok, exit | [ids] | None, envelope).
     * The snippet prints one JSON value, returned decoded.
     */
    private function py(array $plan, string $snippet): mixed
    {
        $dir = sys_get_temp_dir() . '/flow-' . bin2hex(random_bytes(4));
        mkdir($dir);
        $file = $dir . '/t.py';
        $prelude = <<<'PY'
import json as _j
PLAN = _j.loads(__PLAN__)
FLOW = Flow(PLAN)


def nm(nid):
    return PLAN["nodes"][nid]["name"]


def simulate(act, flow=None, limit=500):
    flow = flow or FLOW
    order, passes, queue = [], {}, list(flow.start())
    while queue and len(order) < limit:
        nid = queue.pop(0)
        err = flow.begin(nid)
        if err is not None:
            order.append(nm(nid) + "!")
            queue += flow.finish(nid, ok=False, chosen=None, envelope=None, error=err)
            continue
        passes[nid] = passes.get(nid, 0) + 1
        order.append(nm(nid))
        ok, route, env = act(nid, passes[nid])
        chosen = route if isinstance(route, list) or route is None else (PLAN["nodes"][nid]["exit_targets"] or {}).get(route, [])
        queue += flow.finish(nid, ok=ok, chosen=chosen, envelope=env, error="" if ok else "failed")
    return order


def text(t):
    return (True, None, {"text": t})

PY;
        $prelude = str_replace('__PLAN__', json_encode(json_encode($plan)), $prelude);
        file_put_contents($file, CompiledRuntimeEmit::handoffBlock() . "\n\n" . CompiledRuntimeEmit::flowBlock() . "\n\n" . $prelude . "\n" . $snippet . "\n");
        $out = [];
        exec('python3 ' . escapeshellarg($file) . ' 2>&1', $out, $rc);
        @unlink($file);
        @rmdir($dir);
        self::assertSame(0, $rc, implode("\n", $out));
        return json_decode(implode("\n", $out), true);
    }

    /** The WF10 enumerator: three items, the item number read back from the LOOP Process passed ("done <n>"). */
    private const ENUM_ACTS = <<<'PY'
def enum_act(nid, k):
    loop = FLOW.loop_value(nid)
    n = int(loop["text"].split(" ")[-1]) if loop else 0
    return (True, "end", {"text": "all done"}) if n >= 3 else (True, "item", {"text": f"item {n + 1}"})


def act(nid, k, process=None):
    if nm(nid) == "Enumerator":
        return enum_act(nid, k)
    if nm(nid) == "Process":
        return process(k) if process else text(f"done {k}")
    return text(nm(nid) + " out")

PY;

    // ---- workflow-loop-run.test.mjs ----

    public function testTheLoopRunsProcessThreeTimesTheEnumeratorFourThenDesignAndOutputOnce(): void
    {
        $r = $this->py(self::plan(self::wf10Editor()), self::ENUM_ACTS . <<<'PY'
order = simulate(act)
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "failed": FLOW.failed()}))
PY);
        self::assertSame(['Start', 'Model', 'Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator', 'Process',
            'Enumerator', 'Design', 'Output'], $r['order']);
        self::assertSame(['4'], $r['skipped'], 'Process is skipped by end; Design is not skipped by item');
        self::assertSame([], $r['failed']);
    }

    public function testTheEnumeratorGetsProcessEnvelopeAsLoopNoneOnItsFirstPass(): void
    {
        $r = $this->py(self::plan(self::wf10Editor()), self::ENUM_ACTS . <<<'PY'
seen = []
def spy(nid, k):
    if nm(nid) == "Enumerator":
        seen.append({"loop": FLOW.loop_value(nid), "parents": FLOW.reached_parents(nid)})
    return act(nid, k)
simulate(spy)
print(_j.dumps(seen))
PY);
        self::assertCount(4, $r);
        self::assertNull($r[0]['loop']);
        self::assertSame('done 1', $r[1]['loop']['text']);
        self::assertSame('done 3', $r[3]['loop']['text']);
        self::assertSame(['2'], $r[1]['parents'], 'Process is not one of its parents: only Model is');
    }

    public function testMaxLoopRunsTwoFailsTheRunWithTheLimitErrorOnTheEnumerator(): void
    {
        $r = $this->py(self::plan(self::wf10Editor(['max_loop_runs' => 2])), self::ENUM_ACTS . <<<'PY'
order = simulate(act)
print(_j.dumps({"order": order, "failed": FLOW.failed(), "skipped": FLOW.skipped(), "limit": Flow.limit_error("Enumerator", 2, "end")}))
PY);
        $msg = self::limitText('Enumerator', 2, 'end');
        self::assertSame($msg, $r['limit']);
        self::assertSame(['Start', 'Model', 'Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator!'], $r['order']);
        self::assertSame([['3', $msg]], $r['failed']);
        self::assertNotContains('Design', $r['order'], 'Design never runs');
        self::assertContains('5', $r['skipped']);
        self::assertContains('6', $r['skipped']);
    }

    public function testAStopFromProcessOnItemTwoFailsTheRunAndDesignNeverRuns(): void
    {
        $r = $this->py(self::plan(self::wf10Editor()), self::ENUM_ACTS . <<<'PY'
order = simulate(lambda nid, k: act(nid, k, process=lambda k: (False, None, None) if k == 2 else text(f"done {k}")))
print(_j.dumps({"order": order, "failed": FLOW.failed(), "skipped": FLOW.skipped()}))
PY);
        self::assertSame(['Start', 'Model', 'Enumerator', 'Process', 'Enumerator', 'Process'], $r['order']);
        self::assertSame([['4', 'failed']], $r['failed']);
        self::assertSame(['5', '6'], $r['skipped']);
    }

    public function testATwoAgentCycleIsRefusedBeforeAnyNodeRuns(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['agent', 'A'], 3 => ['agent', 'B'], 4 => ['output', 'Output']],
            [[1, 2], [2, 3], [3, 2], [3, 4]]);
        $this->expectExceptionMessage(A::LOOP_NEEDS . ': A, B');
        self::plan($g);
    }

    public function testAGraphWithNoLoopKeepsItsOrderAndSkips(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['code', 'Gate', ['exits' => ['a', 'b']]], 3 => ['agent', 'X'],
            4 => ['agent', 'Y'], 5 => ['output', 'Output']], [[1, 2], [2, 3, 1], [2, 4, 2], [3, 5], [4, 5]]);
        $r = $this->py(self::plan($g), <<<'PY'
order = simulate(lambda nid, k: (True, "a", {"text": "go a"}) if nm(nid) == "Gate" else text(nm(nid) + " out"))
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "parents": FLOW.reached_parents("5")}))
PY);
        self::assertSame(['Start', 'Gate', 'X', 'Output'], $r['order']);
        self::assertSame(['4'], $r['skipped']);
        self::assertSame(['3'], $r['parents']);
    }

    /** Start -> Gate(a -> Model -> WF10 loop -> Design; b -> Other) -> Output (fed by Design and Other). */
    private static function gatedWf10(): array
    {
        $g = self::wf10Editor();
        $g['nodes'][] = ['id' => '7', 'node_type' => 'code', 'config' => ['name' => 'Gate', 'exits' => ['a', 'b']]];
        $g['nodes'][] = ['id' => '8', 'node_type' => 'agent', 'config' => ['name' => 'Other']];
        $g['edges'] = array_values(array_filter($g['edges'], fn($e) => $e['from'] !== '1'));
        foreach ([[1, 7, 1], [7, 2, 1], [7, 8, 2], [8, 6, 1]] as $e) {
            $g['edges'][] = ['from' => (string) $e[0], 'to' => (string) $e[1], 'from_port' => 'output_' . $e[2]];
        }
        return $g;
    }

    public function test_untaken_branch_skips_the_loop(): void
    {
        $r = $this->py(self::plan(self::gatedWf10()), self::ENUM_ACTS . <<<'PY'
order = simulate(lambda nid, k: (True, "b", {"text": "go b"}) if nm(nid) == "Gate" else act(nid, k))
print(_j.dumps({"order": order, "skipped": sorted(FLOW.skipped()), "failed": FLOW.failed()}))
PY);
        self::assertSame(['Start', 'Gate', 'Other', 'Output'], $r['order']);
        self::assertSame(['2', '3', '4', '5'], $r['skipped'], 'the loop (Enumerator, Process), Model and Design are skipped, not the Output');
        self::assertSame([], $r['failed'], 'the run ends normally');
    }

    /** The editor would wait forever here: a skipped loop head never routes, so its exit-out child kept waiting. */
    public function testASkippedLoopHeadDoesNotHoldBackAChildAnotherParentFeeds(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 7 => ['code', 'Gate', ['exits' => ['a', 'b']]],
            3 => ['code', 'Enumerator', ['exits' => ['item', 'end']]], 4 => ['agent', 'Process'], 8 => ['agent', 'Other'],
            6 => ['output', 'Output']], [[1, 7], [7, 3, 1], [7, 8, 2], [3, 4, 1], [4, 3], [3, 6, 2], [8, 6]]);
        $r = $this->py(self::plan($g), self::ENUM_ACTS . <<<'PY'
order = simulate(lambda nid, k: (True, "b", {"text": "go b"}) if nm(nid) == "Gate" else act(nid, k))
print(_j.dumps({"order": order, "skipped": sorted(FLOW.skipped())}))
PY);
        self::assertSame(['Start', 'Gate', 'Other', 'Output'], $r['order']);
        self::assertSame(['3', '4'], $r['skipped']);
    }

    public function testABrokenLoopStartDoesNotReachIsLeftOut(): void
    {
        $g = self::wf10Editor();
        $g['nodes'][] = ['id' => '7', 'node_type' => 'agent', 'config' => ['name' => 'A']];
        $g['nodes'][] = ['id' => '8', 'node_type' => 'agent', 'config' => ['name' => 'B']];
        $g['edges'][] = ['from' => '7', 'to' => '8', 'from_port' => 'output_1'];
        $g['edges'][] = ['from' => '8', 'to' => '7', 'from_port' => 'output_1'];
        $plan = self::plan(A::reachableGraph($g));
        self::assertArrayNotHasKey('7', (array) $plan['nodes']);
        $r = $this->py($plan, self::ENUM_ACTS . 'print(_j.dumps(simulate(act)))');
        self::assertSame('Output', end($r));
        self::assertNotContains('A', $r);
    }

    public function testEachPassIntoTheLoopReportsPositionCountAndLabelElseItsPassNumber(): void
    {
        $r = $this->py(self::plan(self::wf10Editor()), self::ENUM_ACTS . <<<'PY'
def run(with_data):
    global FLOW
    FLOW = Flow(PLAN)
    seen = []
    def a(nid, k):
        r = act(nid, k)
        if with_data and nm(nid) == "Enumerator" and r[1] == "item":
            loop = FLOW.loop_value(nid)
            n = int(loop["text"].split(" ")[-1]) if loop else 0
            r = (True, "item", {"data": {"position": n, "count": 3, "label": f"  REC-{n + 1}\n "}})
        return r
    fin = FLOW.finish
    def spy(nid, **kw):
        out = fin(nid, **kw)
        p = FLOW.progress(nid)
        if p is not None:
            seen.append([nm(nid), p["pass"], p["position"], p["count"], p["label"]])
        return out
    FLOW.finish = spy
    simulate(a)
    return seen
print(_j.dumps([run(True), run(False)]))
PY);
        self::assertSame([['Enumerator', 1, 1, 3, 'REC-1'], ['Enumerator', 2, 2, 3, 'REC-2'], ['Enumerator', 3, 3, 3, 'REC-3']], $r[0]);
        self::assertSame([['Enumerator', 1, null, null, ''], ['Enumerator', 2, null, null, ''], ['Enumerator', 3, null, null, '']], $r[1]);
    }

    // ---- added for the compiled programs ----

    public function test_join_runs_once_after_both_parents(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['agent', 'A'], 3 => ['agent', 'B'], 4 => ['agent', 'C'],
            5 => ['agent', 'C2'], 6 => ['agent', 'D']], [[1, 2], [2, 3], [2, 4], [4, 5], [3, 6], [5, 6]]);
        $r = $this->py(self::plan($g), 'print(_j.dumps(simulate(lambda nid, k: text(nm(nid)))))');
        self::assertSame(['Start', 'A', 'B', 'C', 'C2', 'D'], $r);
    }

    /** wf10 (plan Task 1): Start->Model; Model->{Enumerator, Design, Template}; Design->{Client, Enumerator}; Enumerator item->Process, end->Backend; Process->Enumerator. */
    private static function wf10(array $enum = []): array
    {
        return self::graph([
            1 => ['start', 'Start'], 2 => ['agent', 'Model'], 3 => ['code', 'Enumerator', ['exits' => ['item', 'end']] + $enum],
            4 => ['agent', 'Process'], 5 => ['agent', 'Design'], 6 => ['agent', 'Template'], 7 => ['agent', 'Client'],
            8 => ['agent', 'Backend'], 9 => ['output', 'Output'],
        ], [[1, 2], [2, 3], [2, 5], [2, 6], [5, 7], [5, 3], [3, 4, 1], [3, 8, 2], [4, 3], [8, 9], [7, 9]]);
    }

    public function test_wf10_shape(): void
    {
        $r = $this->py(self::plan(self::wf10()), self::ENUM_ACTS . <<<'PY'
order = simulate(act)
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "failed": FLOW.failed(), "parents": FLOW.reached_parents("3")}))
PY);
        $o = $r['order'];
        $loop = array_values(array_filter($o, fn($n) => in_array($n, ['Enumerator', 'Process', 'Backend'], true)));
        self::assertSame(['Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator', 'Process', 'Enumerator', 'Backend'], $loop);
        foreach (['Start', 'Model', 'Design', 'Template', 'Client', 'Output'] as $once) {
            self::assertSame(1, count(array_keys($o, $once, true)), $once);
        }
        self::assertGreaterThan(array_search('Design', $o, true), array_search('Enumerator', $o, true), 'the Enumerator waits for Design');
        $lastEnum = max(array_keys($o, 'Enumerator', true));
        self::assertGreaterThan($lastEnum, array_search('Backend', $o, true));
        self::assertSame('Output', end($o));
        self::assertSame(['2', '5'], $r['parents']);
        self::assertSame([], $r['failed']);
    }

    public function test_limit_stops_with_the_editor_text(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['code', 'Enum', ['exits' => ['item', 'end'], 'max_loop_runs' => 3]],
            3 => ['agent', 'Work'], 4 => ['agent', 'After'], 5 => ['output', 'Output']],
            [[1, 2], [2, 3, 1], [3, 2], [2, 4, 2], [4, 5]]);
        $r = $this->py(self::plan($g), <<<'PY'
errs = []
_begin = FLOW.begin
def spy(nid):
    e = _begin(nid)
    if e is not None:
        errs.append(e)
    return e
FLOW.begin = spy
order = simulate(lambda nid, k: (True, "item", {"text": "again"}) if nm(nid) == "Enum" else text(nm(nid)))
print(_j.dumps({"order": order, "errs": errs, "failed": FLOW.failed(), "skipped": FLOW.skipped(), "guard": FLOW.guard_limit()}))
PY);
        $msg = self::limitText('Enum', 3, 'end');
        self::assertStringStartsWith('Loop stopped: "Enum" ran 3 times, its Max loop runs.', $msg);
        self::assertSame([$msg], $r['errs']);
        self::assertSame(['Start', 'Enum', 'Work', 'Enum', 'Work', 'Enum', 'Work', 'Enum!'], $r['order']);
        self::assertSame([['2', $msg]], $r['failed']);
        self::assertSame(['3', '4', '5'], $r['skipped'], 'nothing after it runs');
        self::assertSame(100 + 3 * 2, $r['guard']);
    }

    public function test_code_self_loop_ends_on_exit_out(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['code', 'Poll', ['exits' => ['again', 'done']]], 3 => ['output', 'Output']],
            [[1, 2], [2, 2, 1], [2, 3, 2]]);
        $plan = self::plan($g);
        self::assertSame([['head' => '2', 'from' => '2', 'members' => ['2'], 'exit_out' => 'done']], $plan['loops']);
        $r = $this->py($plan, <<<'PY'
order = simulate(lambda nid, k: (True, "again" if k < 3 else "done", {"text": f"poll {k}"}) if nm(nid) == "Poll" else text("out"))
loops = []
f = Flow(PLAN)
f.start(); f.finish("1", ok=True, chosen=None, envelope=None)
f.begin("2"); f.finish("2", ok=True, chosen=["2"], envelope={"text": "p1"})
loops.append(f.loop_value("2"))
print(_j.dumps({"order": order, "failed": FLOW.failed(), "skipped": FLOW.skipped(), "loops": loops,
  "after_out": f.finish("2", ok=True, chosen=["3"], envelope={"text": "p2"}), "again": f.finish("3", ok=True, chosen=None, envelope=None)}))
PY);
        self::assertSame(['Start', 'Poll', 'Poll', 'Poll', 'Output'], $r['order'], 'it ends when it takes its exit out');
        self::assertSame([], $r['failed']);
        self::assertSame([], $r['skipped']);
        self::assertSame([['text' => 'p1']], $r['loops']);
        self::assertSame(['3'], $r['after_out'], 'the exit out releases Output and does not rearm Poll');
        self::assertSame([], $r['again']);
    }

    public function test_concurrent_finish_releases_join_once(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['agent', 'A'], 3 => ['agent', 'B'], 4 => ['agent', 'C'], 5 => ['agent', 'D']],
            [[1, 2], [2, 3], [2, 4], [3, 5], [4, 5]]);
        $r = $this->py(self::plan($g), <<<'PY'
import sys
sys.setswitchinterval(1e-6)
bad = []
for i in range(1500):
    f = Flow(PLAN)
    assert f.start() == ["1"]
    assert f.finish("1", ok=True, chosen=None, envelope=None) == ["2"]
    assert f.finish("2", ok=True, chosen=None, envelope=None) == ["3", "4"]
    bar = threading.Barrier(2)
    out = []
    def go(n):
        bar.wait()
        out.append(f.finish(n, ok=True, chosen=None, envelope={"text": n}))
    ts = [threading.Thread(target=go, args=(n,)) for n in ("3", "4")]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    got = [x for r in out for x in r]
    if got != ["5"]:
        bad.append(got)
print(_j.dumps(bad[:5]))
PY);
        self::assertSame([], $r, 'D is returned exactly once');
    }

    public function testADispatcherSkipsItsUnchosenChildrenAndAnOutputAnotherBranchFeedsRuns(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['agent', 'Router', ['agent_type' => 'dispatcher']],
            3 => ['agent', 'Billing'], 4 => ['agent', 'Support'], 5 => ['output', 'Output']],
            [[1, 2], [2, 3], [2, 4], [2, 5], [3, 5], [4, 5]]);
        $plan = self::plan($g);
        self::assertSame(['3', '4'], $plan['nodes']->{'2'}['dispatch']);
        self::assertNull($plan['nodes']->{'3'}['dispatch']);
        $r = $this->py($plan, <<<'PY'
order = simulate(lambda nid, k: (True, ["4"], {"text": "route"}) if nm(nid) == "Router" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped()}))
PY);
        self::assertSame(['Start', 'Router', 'Support', 'Output'], $r['order']);
        self::assertSame(['3'], $r['skipped']);
    }

    public function testAPlaybookWithExitsRoutesLikeACodeNode(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['playbook', 'Book', ['exits' => ['done', 'failed']]],
            3 => ['agent', 'Next'], 4 => ['agent', 'Fix'], 5 => ['playbook', 'Plain']],
            [[1, 2], [2, 3, 1], [2, 4, 2], [1, 5]]);
        $plan = self::plan($g);
        self::assertEquals((object) ['done' => ['3'], 'failed' => ['4']], $plan['nodes']->{'2'}['exit_targets']);
        self::assertNull($plan['nodes']->{'5'}['exit_targets']);
        $r = $this->py($plan, <<<'PY'
order = simulate(lambda nid, k: (True, "failed", {"text": "x"}) if nm(nid) == "Book" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped()}))
PY);
        self::assertSame(['Start', 'Book', 'Plain', 'Fix'], $r['order']);
        self::assertSame(['3'], $r['skipped']);
    }

    public function testAFailedNodeStopsItsDescendantsOnlyAndBeginCountsOnlyHeads(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['agent', 'A'], 3 => ['agent', 'B'], 4 => ['agent', 'A2'],
            5 => ['agent', 'B2'], 6 => ['output', 'Output']], [[1, 2], [1, 3], [2, 4], [3, 5], [4, 6], [5, 6]]);
        $r = $this->py(self::plan($g), <<<'PY'
order = simulate(lambda nid, k: (False, None, None) if nm(nid) == "A" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "failed": FLOW.failed(), "begin": FLOW.begin("5"),
  "env": FLOW.envelope_of("5"), "none": FLOW.envelope_of("2"), "progress": FLOW.progress("5"), "loop": FLOW.loop_value("5"), "guard": FLOW.guard_limit()}))
PY);
        self::assertSame(['Start', 'A', 'B', 'B2'], $r['order'], 'the other branch runs on; Output is cut off by the failure');
        self::assertSame(['4', '6'], $r['skipped']);
        self::assertSame([['2', 'failed']], $r['failed']);
        self::assertNull($r['begin']);
        self::assertSame(['text' => 'B2'], $r['env']);
        self::assertNull($r['none']);
        self::assertNull($r['progress']);
        self::assertNull($r['loop']);
        self::assertSame(100, $r['guard']);
    }

    public function testTheFlowPlanOfWf10(): void
    {
        $p = self::plan(self::wf10(['max_loop_runs' => 7]));
        self::assertSame(['1'], $p['start']);
        self::assertSame([['head' => '3', 'from' => '4', 'members' => ['3', '4'], 'exit_out' => 'end']], $p['loops']);
        self::assertSame(['4>3'], $p['closing']);
        $n = (array) $p['nodes'];
        self::assertSame(['1', '2', '5', '6', '7', '3', '4', '8', '9'], array_map('strval', array_keys($n)));
        self::assertEquals(['kind' => 'code', 'name' => 'Enumerator', 'parents' => ['2', '5', '4'], 'children' => ['4', '8'],
            'exit_targets' => (object) ['item' => ['4'], 'end' => ['8']], 'dispatch' => null, 'max_loop_runs' => 7], $n['3']);
        self::assertSame(['kind', 'name', 'parents', 'children', 'exit_targets', 'dispatch', 'max_loop_runs'], array_keys($n['3']));
        self::assertSame(200, $n['2']['max_loop_runs']);
        self::assertSame('agent', $n['2']['kind']);
        self::assertNull($n['2']['exit_targets']);
        // JSON: nodes and exit_targets stay objects whatever the ids.
        self::assertStringStartsWith('{"start":["1"],"nodes":{"1":{', json_encode($p));
    }

    // ---- fix round 1: the editor's decisions ----

    /** A closing node that is not the head: the editor rearms whenever it passes, whatever exit it took (WE 19658). */
    public function testAClosingNodeThatIsNotTheHeadRearmsTheLoopAsTheEditorDoes(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['code', 'Head', ['exits' => ['item', 'end']]],
            3 => ['code', 'Check', ['exits' => ['retry', 'ok']]], 4 => ['output', 'Out1'], 5 => ['output', 'Out2']],
            [[1, 2], [2, 3, 1], [3, 2, 1], [3, 4, 2], [2, 5, 2]]);
        $plan = self::plan($g);
        self::assertSame([['head' => '2', 'from' => '3', 'members' => ['2', '3'], 'exit_out' => 'end']], $plan['loops']);
        $r = $this->py($plan, <<<'PY'
order = simulate(lambda nid, k: (True, "item" if k == 1 else "end", {"text": "h"}) if nm(nid) == "Head"
                 else (True, "ok", {"text": "c"}) if nm(nid) == "Check" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped(), "waiting": FLOW.waiting()}))
PY);
        self::assertSame(['Start', 'Head', 'Check', 'Head', 'Out2'], $r['order']);
        self::assertSame(['3', '4'], $r['skipped']);
        self::assertSame([], $r['waiting']);
    }

    /** A dispatcher skips every child but the chosen one (WE ~19608, GraphWorkflowRunner): its lone Output too. */
    public function testADispatcherSkipsEveryUnchosenChildEvenOffItsMenu(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['agent', 'Router', ['agent_type' => 'dispatcher']],
            3 => ['agent', 'Billing'], 4 => ['agent', 'Support'], 5 => ['output', 'Output']],
            [[1, 2], [2, 3], [2, 4], [2, 5]]);
        $r = $this->py(self::plan($g), <<<'PY'
order = simulate(lambda nid, k: (True, ["4"], {"text": "route"}) if nm(nid) == "Router" else text(nm(nid)))
print(_j.dumps({"order": order, "skipped": FLOW.skipped()}))
PY);
        self::assertSame(['Start', 'Router', 'Support'], $r['order']);
        self::assertSame(['3', '5'], $r['skipped']);
    }

    /** Each route skips from an empty set (_wfSkipSet, DispatchRouting::skipSet): parents skipped by two calls do not add up. */
    public function testSkipsFromSeparateRoutesDoNotAddUp(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['code', 'G1', ['exits' => ['a', 'b']]], 3 => ['code', 'G2', ['exits' => ['c', 'd']]],
            4 => ['agent', 'P1'], 5 => ['agent', 'X'], 6 => ['agent', 'P2'], 7 => ['agent', 'Y'], 8 => ['agent', 'J']],
            [[1, 2], [1, 3], [2, 4, 1], [2, 5, 2], [3, 6, 1], [3, 7, 2], [4, 8], [6, 8]]);
        $r = $this->py(self::plan($g), <<<'PY'
order = simulate(lambda nid, k: (True, "b", None) if nm(nid) == "G1" else (True, "d", None) if nm(nid) == "G2" else text(nm(nid)))
print(_j.dumps({"order": sorted(order), "skipped": FLOW.skipped(), "parents": FLOW.reached_parents("8")}))
PY);
        self::assertSame(['G1', 'G2', 'J', 'Start', 'X', 'Y'], $r['order'], 'the editor runs J');
        self::assertSame(['4', '6'], $r['skipped']);
        self::assertSame([], $r['parents']);
    }

    public function testFinishOfANodeNotRunningReleasesNothingAndWaitingListsWhatWasNeverReleased(): void
    {
        $g = self::graph([1 => ['start', 'Start'], 2 => ['agent', 'A'], 3 => ['agent', 'B']], [[1, 2], [2, 3]]);
        $r = $this->py(self::plan($g), <<<'PY'
early = FLOW.finish("2", ok=True, chosen=None, envelope=None)
FLOW.start()
first = FLOW.finish("1", ok=True, chosen=None, envelope=None)
twice = FLOW.finish("1", ok=True, chosen=None, envelope=None)
print(_j.dumps({"early": early, "first": first, "twice": twice, "waiting": FLOW.waiting(), "env": FLOW.envelope_of("2")}))
PY);
        self::assertSame([], $r['early']);
        self::assertSame(['2'], $r['first']);
        self::assertSame([], $r['twice']);
        self::assertSame(['3'], $r['waiting']);
        self::assertNull($r['env']);
    }

    public function testAStartWithExitsGetsExitTargets(): void
    {
        $g = self::graph([1 => ['start', 'Start', ['exits' => ['go', 'stop']]], 2 => ['agent', 'A'], 3 => ['agent', 'B'],
            4 => ['start', 'Plain'], 5 => ['agent', 'C']], [[1, 2, 1], [1, 3, 2], [4, 5]]);
        $p = self::plan($g);
        self::assertEquals((object) ['go' => ['2'], 'stop' => ['3']], $p['nodes']->{'1'}['exit_targets']);
        self::assertNull($p['nodes']->{'4'}['exit_targets']);
    }

    public function testTheFlowBlockDefinesOnlyFlowAndBothLangGraphFormsEmbedIt(): void
    {
        $snippet = 'FLOW_SRC = ' . json_encode(CompiledRuntimeEmit::flowBlock()) . "\n" . <<<'PY'
import ast
names = []
for n in ast.parse(FLOW_SRC).body:
    if isinstance(n, (ast.ClassDef, ast.FunctionDef)):
        names.append(n.name)
    elif isinstance(n, ast.Import):
        names += [a.asname or a.name for a in n.names]
    elif isinstance(n, ast.Assign):
        names += [t.id for t in n.targets if isinstance(t, ast.Name)]
print(_j.dumps({"names": names, "start": FLOW.start(), "guard": FLOW.guard_limit()}))
PY;
        $r = $this->py(['start' => [], 'nodes' => new \stdClass(), 'loops' => [], 'closing' => []], $snippet);
        self::assertSame(['threading', 'Flow'], $r['names'], 'no handoff name is redefined or shadowed');
        self::assertSame([], $r['start']);
        self::assertSame(100, $r['guard']);
        $src = file_get_contents(__DIR__ . '/../../src/AgentTeam/Services/LangGraphGenerator.php');
        // the single file, common.py and the A2A orchestrator.py (whose WorkflowGraph uses it too)
        self::assertSame(3, substr_count($src, 'CompiledRuntimeEmit::flowBlock()'));
    }
}
