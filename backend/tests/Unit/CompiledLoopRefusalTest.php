<?php
declare(strict_types=1);

use AgentTeam\Models\Workflow;
use AgentTeam\Services\ADKGenerator;
use AgentTeam\Services\AgentRepository;
use AgentTeam\Services\CompiledA2AEmit;
use AgentTeam\Services\LangGraphGenerator;
use AgentTeam\Services\MAFGenerator;
use AgentTeam\Services\NOOAGenerator;
use AgentTeam\Services\WorkflowGraphRepository;
use AgentTeam\Services\WorkflowRepository;
use AgentTeam\Services\WorkflowGraphAnalyzer as A;
use PHPUnit\Framework\TestCase;

/** Targets that cannot run loops yet name the loop and say what to do. */
final class CompiledLoopRefusalTest extends TestCase
{
    private function analyzed(): array
    {
        $types = [1 => 'start', 2 => 'agent', 3 => 'code', 4 => 'agent', 5 => 'agent', 6 => 'output'];
        $names = [3 => 'Gate', 4 => 'Worker'];
        $nodes = [];
        foreach ($types as $id => $t) {
            $n = ['id' => (string) $id, 'node_type' => $t];
            if (isset($names[$id])) $n['config'] = ['name' => $names[$id]];
            $nodes[] = $n;
        }
        $edges = [];
        foreach ([[1, 2], [2, 3], [2, 4], [3, 4, 1], [4, 3], [3, 5, 2], [5, 6]] as $e) {
            $edges[] = ['from' => (string) $e[0], 'to' => (string) $e[1], 'from_port' => 'output_' . ($e[2] ?? 1)];
        }
        return A::analyzeGraph(['nodes' => $nodes, 'edges' => $edges]);
    }

    /** @return array<string,array{string}> */
    public static function targets(): array
    {
        return [['Google ADK'], ['Microsoft Agent Framework'], ['NVIDIA OO Agents'], ['A2A'], ['LangGraph swarm']];
    }

    /** @dataProvider targets */
    public function testRefusesWithTheLoopNamed(string $target): void
    {
        $this->expectException(RuntimeException::class);
        $this->expectExceptionMessage('This workflow has a loop ("Gate" → "Worker" → back to "Gate"). ' . $target
            . ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.');
        A::refuseLoops($this->analyzed(), $target);
    }

    public function testA2AEmitRefuses(): void
    {
        $this->expectExceptionMessage('A2A programs cannot run loops yet');
        CompiledA2AEmit::refuse($this->analyzed());
    }

    public function testNoLoopNoRefusal(): void
    {
        A::refuseLoops(['loops' => [], 'byId' => []], 'Google ADK');
        $this->assertTrue(true);
    }

    // ---- through the real generator entry points (mocked repositories, in-memory sqlite) ----

    private function loopGraph(): array
    {
        $agent = fn(string $id, string $name) => ['id' => $id, 'node_type' => 'agent', 'config' => ['type' => 'agent',
            'agent_name' => $name, 'name' => $name, 'systemPrompt' => 'x', 'provider' => 'claude', 'model' => 'm', 'selectedTools' => []]];
        $edge = fn($f, $t, $p = 1) => ['from' => (string) $f, 'to' => (string) $t, 'from_port' => 'output_' . $p];
        return [
            'nodes' => [
                ['id' => '1', 'node_type' => 'start', 'config' => ['type' => 'start', 'prompt' => 'go']],
                $agent('2', 'First'),
                ['id' => '3', 'node_type' => 'code', 'config' => ['type' => 'code', 'name' => 'Gate', 'exits' => ['again', 'done'],
                    'code' => "def run(input, call_tool):\n    return {'route': 'done', 'output': input}\n"]],
                $agent('4', 'Worker'),
                $agent('5', 'After'),
                ['id' => '6', 'node_type' => 'output', 'config' => ['type' => 'output']],
            ],
            'edges' => [$edge(1, 2), $edge(2, 3), $edge(2, 4), $edge(3, 4, 1), $edge(4, 3), $edge(3, 5, 2), $edge(5, 6)],
        ];
    }

    /** @return array{\PDO, WorkflowRepository, WorkflowGraphRepository, AgentRepository} */
    private function repos(string $orchestration = 'workflow'): array
    {
        $pdo = new \PDO('sqlite::memory:');
        $pdo->setAttribute(\PDO::ATTR_ERRMODE, \PDO::ERRMODE_EXCEPTION);
        $pdo->exec('CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, user_id TEXT, name TEXT, url TEXT, enabled INTEGER)');
        $pdo->exec('CREATE TABLE mcp_server_tools (id INTEGER PRIMARY KEY, server_id INTEGER, tool_name TEXT, description TEXT, input_schema TEXT)');
        $pdo->exec('CREATE TABLE system_llm_settings (provider_key TEXT, model TEXT, enabled INTEGER)');
        $wf = $this->createMock(WorkflowRepository::class);
        $wf->method('findById')->willReturn(new Workflow(['id' => 44, 'name' => 'Loopy', 'user_id' => '3', 'orchestration' => $orchestration]));
        $gr = $this->createMock(WorkflowGraphRepository::class);
        $gr->method('getGraph')->willReturn($this->loopGraph());
        $ar = $this->createMock(AgentRepository::class);
        $ar->method('findById')->willReturn(null);
        return [$pdo, $wf, $gr, $ar];
    }

    private function loopMessage(string $target): string
    {
        return 'This workflow has a loop ("Gate" → "Worker" → back to "Gate"). ' . $target
            . ' programs cannot run loops yet: compile it for LangGraph, or run it in the editor.';
    }

    /** @dataProvider entryPoints */
    public function testGeneratorEntryPointsRefuse(string $class, string $method, array $args, string $target, string $orchestration): void
    {
        $gen = new $class(...$this->repos($orchestration));
        try {
            $gen->$method(44, '3', ...$args);
            $this->fail('expected the loop refusal');
        } catch (RuntimeException $e) {
            $this->assertSame($this->loopMessage($target), $e->getMessage());
        }
    }

    /** @return array<string,array> */
    public static function entryPoints(): array
    {
        return [
            'ADK' => [ADKGenerator::class, 'generate', [], 'Google ADK', 'workflow'],
            'MAF' => [MAFGenerator::class, 'generate', [], 'Microsoft Agent Framework', 'workflow'],
            'NOOA' => [NOOAGenerator::class, 'generate', [], 'NVIDIA OO Agents', 'workflow'],
            'ADK A2A' => [ADKGenerator::class, 'generateA2A', [], 'A2A', 'workflow'],
            'MAF A2A' => [MAFGenerator::class, 'generateA2A', [], 'A2A', 'workflow'],
            'NOOA A2A' => [NOOAGenerator::class, 'generateA2A', [], 'A2A', 'workflow'],
            'LangGraph A2A' => [LangGraphGenerator::class, 'generate', [['a2a' => true]], 'A2A', 'workflow'],
            'LangGraph swarm' => [LangGraphGenerator::class, 'generate', [['modular' => true]], 'LangGraph swarm', 'swarm'],
        ];
    }

    /**
     * The single file and the modular package compile the loop: workflow.py carries the plan Flow runs it on, with
     * Worker's link back to Gate as the loop's closing link.
     * @dataProvider langGraphForms
     */
    public function testLangGraphSingleFileAndModularCompileTheLoop(array $options): void
    {
        $gen = (new LangGraphGenerator(...$this->repos()))->generate(44, '3', $options);
        $files = isset($gen['files']) ? array_column($gen['files'], 'code', 'path') : ['workflow.py' => $gen['code']];
        $this->assertArrayHasKey('workflow.py', $files);
        $this->assertMatchesRegularExpression('~^FLOW_PLAN = \{~m', $files['workflow.py']);
        $this->assertMatchesRegularExpression('~"closing": \[\s*"4>3"\s*\]~', $files['workflow.py']);
        // the README names the loop after the execution order, with its pass limit
        $this->assertStringContainsString("\n  LOOP: Gate → Worker → back (max 200 passes)\n\nDATA FLOW", $files['workflow.py']);
    }

    /** @return array<string,array> */
    public static function langGraphForms(): array
    {
        return ['single file' => [[]], 'modular' => [['modular' => true]]];
    }
}
