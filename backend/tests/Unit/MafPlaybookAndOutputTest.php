<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Models\Workflow;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\MAFGenerator;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;
use PHPUnit\Framework\TestCase;

/** MAF: a workflow without an Output node is refused, and a playbook's done / failed outcome routes as in the editor. */
final class MafPlaybookAndOutputTest extends TestCase
{
    private const RUNNER_PY = '/Users/didierphmartin/Documents/synergyAI/python/.venv/bin/python';

    /** Start -> Playbook -> Output; with exits, the edge leaves output_1 ("done"). */
    private function graph(bool $exits, ?array $output = ['id' => '3', 'node_type' => 'output', 'config' => ['type' => 'output']]): array
    {
        $pb = ['type' => 'playbook', 'name' => 'Leave', 'playbook' => "Title: Leave\nInstructions:\n1. Resolve the request.", 'provider' => 'claude', 'model' => 'm'];
        if ($exits) {
            $pb['exits'] = ['done', 'failed'];
        }
        $nodes = [['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']],
            ['id' => '2', 'node_type' => 'playbook', 'config' => $pb]];
        $edges = [['from' => '1', 'to' => '2', 'from_port' => 'output_1']];
        if ($output !== null) {
            $nodes[] = $output;
            $edges[] = ['from' => '2', 'to' => '3', 'from_port' => 'output_1'];
        }
        return ['nodes' => $nodes, 'edges' => $edges];
    }

    private function generator(array $graph): MAFGenerator
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $wf = $this->createMock(WorkflowRepository::class);
        $wf->method('findById')->willReturn(new Workflow(['id' => 9, 'name' => 'Leave flow', 'user_id' => '3', 'orchestration' => 'workflow']));
        $gr = $this->createMock(WorkflowGraphRepository::class);
        $gr->method('getGraph')->willReturn($graph);
        return new MAFGenerator($pdo, $wf, $gr, $this->createMock(AgentRepository::class));
    }

    public static function layouts(): array
    {
        return [['generate'], ['generatePackage'], ['generateA2A']];
    }

    /** @dataProvider layouts */
    public function testAWorkflowWithoutAnOutputNodeIsRefused(string $method): void
    {
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage('Workflow must have an Output node: add one, connect the last step to it and compile again.');
        $this->generator($this->graph(false, null))->$method(9, '3');
    }

    public function testAnOutputNodeTypedByItsColumnOnlyIsTheOutput(): void
    {
        $code = $this->generator($this->graph(false, ['id' => '3', 'node_type' => 'output', 'config' => []]))->generate(9, '3')['code'];
        $this->assertStringContainsString("output_node = OutputNodeExecutor(parents=[\"2\"], node_id=\"3\")", $code);
    }

    /** The compiled program on the real MAF engine, its playbook interpreter replaced: [exit code, stdout+stderr]. */
    private function run_(bool $exits, string $fake): array
    {
        if (!is_file(self::RUNNER_PY)) {
            $this->markTestSkipped('runner venv missing');
        }
        $dir = sys_get_temp_dir() . '/mafpb_' . bin2hex(random_bytes(4));
        mkdir($dir);
        file_put_contents("$dir/wf.py", $this->generator($this->graph($exits))->generate(9, '3')['code']);
        file_put_contents("$dir/t.py", "import asyncio, wf\n\nasync def fake(pb, request_text):\n    {$fake}\n\n"
            . "wf.run_playbook_node = fake\nprint('ANSWER=' + repr(asyncio.run(wf.run_workflow('go'))))\n");
        exec('cd ' . escapeshellarg($dir) . ' && ANTHROPIC_API_KEY=x ' . escapeshellarg(self::RUNNER_PY) . ' t.py 2>&1', $out, $rc);
        return [$rc, implode("\n", $out)];
    }

    public function testAResolvedPlaybookRunsItsDoneChild(): void
    {
        [$rc, $out] = $this->run_(true, 'return "T\n\n[playbook run: resolved]"');
        $this->assertSame(0, $rc, $out);
        $this->assertStringContainsString("ANSWER='T\\n\\n[playbook run: resolved]'", $out);
    }

    public function testAFailedPlaybookDoesNotRunItsDoneChild(): void
    {
        foreach (['return "T\n\n[playbook run: handed_off]"', 'raise ValueError("boom")'] as $fake) {
            [$rc, $out] = $this->run_(true, $fake);
            $this->assertSame(0, $rc, $out);
            $this->assertStringContainsString("ANSWER=''", $out);
        }
    }

    public function testAFailedPlaybookWithoutExitsFailsTheRun(): void
    {
        [$rc, $out] = $this->run_(false, 'return "T\n\n[playbook run: failed]"');
        $this->assertNotSame(0, $rc, $out);
        $this->assertStringContainsString('RuntimeError: playbook node failed: status:failed', $out);
        $this->assertStringNotContainsString("ANSWER='T", $out);
    }

    /** A2A: the server answers with the exit taken, and the orchestrator runs only what is on it. */
    public function testA2ARoutesAPlaybooksExit(): void
    {
        if (!is_file(self::RUNNER_PY)) {
            $this->markTestSkipped('runner venv missing');
        }
        $dir = sys_get_temp_dir() . '/mafpb_' . bin2hex(random_bytes(4));
        foreach ($this->generator($this->graph(true))->generateA2A(9, '3')['files'] as $f) {
            @mkdir(dirname("$dir/{$f['path']}"), 0777, true);
            file_put_contents("$dir/{$f['path']}", $f['code']);
        }
        $this->assertStringContainsString('text, taken = await playbook_outcome(PLAYBOOKS[nid], request_text)',
            (string) file_get_contents("$dir/servers/2_leave.py"));
        file_put_contents("$dir/t.py", "import asyncio, orchestrator as o\n\nfor route in ('done', 'failed'):\n"
            . "    async def fake(nid, request, route=route):\n        return {'text': 'T', 'route': route, 'notes': '', 'status': 'ok'}\n"
            . "    o._run_remote_node = fake\n    print(route + '=' + repr(asyncio.run(o.run('go'))))\n");
        exec('cd ' . escapeshellarg($dir) . ' && ' . escapeshellarg(self::RUNNER_PY) . ' t.py 2>&1', $out, $rc);
        $out = implode("\n", $out);
        $this->assertSame(0, $rc, $out);
        $this->assertStringContainsString("done='T'", $out);
        $this->assertStringContainsString("failed=''", $out);
    }

    // ---- several Output nodes: the first by id that ran and answered ----

    /** Start -> A -> Output 9 and Start -> B -> Output 10; with a dispatcher D, only the one it names runs. */
    private function twoOutputs(bool $dispatched): array
    {
        $agent = fn(string $id, string $name, array $extra = []) => ['id' => $id, 'node_type' => 'agent', 'config' => ['type' => 'agent',
            'agent_name' => $name, 'name' => $name, 'systemPrompt' => "PROMPT-{$name}", 'provider' => 'claude', 'model' => 'm',
            'selectedTools' => []] + $extra];
        $edge = fn(string $f, string $t) => ['from' => $f, 'to' => $t, 'from_port' => 'output_1'];
        $out = fn(string $id) => ['id' => $id, 'node_type' => 'output', 'config' => ['type' => 'output']];
        $nodes = [['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']],
            $out('10'), $agent('3', 'A'), $agent('4', 'B'), $out('9')];
        $edges = [$edge('3', '9'), $edge('4', '10')];
        if ($dispatched) {
            $nodes[] = $agent('2', 'D', ['agent_type' => 'dispatcher']);
            array_push($edges, $edge('1', '2'), $edge('2', '3'), $edge('2', '4'));
        } else {
            array_push($edges, $edge('1', '3'), $edge('1', '4'));
        }
        return ['nodes' => $nodes, 'edges' => $edges];
    }

    /** The answer of the compiled program (single file or separate files), its models replaced by $replies. */
    private function answer(string $method, bool $dispatched, array $replies): string
    {
        if (!is_file(self::RUNNER_PY)) {
            $this->markTestSkipped('runner venv missing');
        }
        $result = $this->generator($this->twoOutputs($dispatched))->$method(9, '3');
        $dir = sys_get_temp_dir() . '/mafout_' . bin2hex(random_bytes(4));
        foreach ($method === 'generate' ? [['path' => 'workflow.py', 'code' => $result['code']]] : $result['files'] as $f) {
            @mkdir(dirname("$dir/{$f['path']}"), 0777, true);
            file_put_contents("$dir/{$f['path']}", $f['code']);
        }
        $json = var_export(json_encode($replies), true);
        if ($method === 'generateA2A') {
            $probe = "import asyncio, json, orchestrator as o\nR = json.loads({$json})\n\nasync def fake(nid, request):\n"
                . "    name = {'2': 'D', '3': 'A', '4': 'B'}[nid]\n"
                . "    route = {'A': '3', 'B': '4'}.get(R[name], '') if name == 'D' else ''\n"
                . "    return {'text': 'Error: dispatcher \"D\" did not route the request. Expected a route_to call with target in [A, B].' if name == 'D' and not route else R[name], 'route': route, 'notes': '',\n"
                . "            'status': 'error' if name == 'D' and not route else 'ok'}\n\n"
                . "o._run_remote_node = fake\ntry:\n    print('ANSWER=' + json.dumps(asyncio.run(o.run('go'))))\n"
                . "except o.DispatcherFailed as e:\n    print('ANSWER=' + json.dumps(str(e)))\n";
        } else {
            $patched = $method === 'generate' ? 'workflow' : 'common';
            $probe = "import asyncio, json, types, workflow, {$patched} as M\nfrom agent_framework import Content, Message\nR = json.loads({$json})\n\nclass Fake:\n"
                . "    def __init__(self, client, instructions='', **kw):\n        self.i = instructions\n\n"
                . "    async def run(self, text, **kw):\n"
                . "        name, reply = next((k, v) for k, v in R.items() if 'PROMPT-' + k in self.i)\n"
                . "        calls = [Content.from_function_call(call_id='c', name='route_to', arguments={'target': reply})] if name == 'D' else []\n"
                . "        return types.SimpleNamespace(text=reply, messages=[Message(role='assistant', contents=calls)])\n\n"
                . "M.Agent = Fake\ntry:\n    print('ANSWER=' + json.dumps(asyncio.run(workflow.run_workflow('go'))))\n"
                . "except M.DispatcherFailed as e:\n    print('ANSWER=' + json.dumps(str(e)))\n";
        }
        file_put_contents("$dir/t.py", $probe);
        exec('cd ' . escapeshellarg($dir) . ' && ANTHROPIC_API_KEY=x ' . escapeshellarg(self::RUNNER_PY) . ' t.py 2>&1', $out, $rc);
        $this->assertSame(0, $rc, implode("\n", $out));
        $line = array_values(array_filter($out, fn($l) => str_starts_with($l, 'ANSWER=')))[0];
        return json_decode(substr($line, 7));
    }

    /** @dataProvider layouts */
    public function testOfTwoOutputsReachedTheLowestIdThatAnsweredWins(string $method): void
    {
        $this->assertSame('a', $this->answer($method, false, ['A' => 'a', 'B' => 'b']), '9 is before 10');
        $this->assertSame('b', $this->answer($method, false, ['A' => '', 'B' => 'b']));
        $this->assertSame('', $this->answer($method, false, ['A' => '', 'B' => '']));
    }

    /** @dataProvider layouts */
    public function testAnOutputOnABranchNotTakenDoesNotCount(string $method): void
    {
        $this->assertSame('b', $this->answer($method, true, ['D' => 'B', 'A' => 'a', 'B' => 'b']));
        $this->assertSame('a', $this->answer($method, true, ['D' => 'A', 'A' => 'a', 'B' => 'b']));
        $this->assertSame('', $this->answer($method, true, ['D' => 'B', 'A' => 'a', 'B' => '']));
        $this->assertSame('Error: dispatcher "D" did not route the request. Expected a route_to call with target in [A, B].',
            $this->answer($method, true, ['D' => '???', 'A' => 'a', 'B' => 'b']), 'the run fails');
    }
}
