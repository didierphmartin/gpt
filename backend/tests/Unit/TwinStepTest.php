<?php

declare(strict_types=1);

use AgentTeam\Services\TwinStep;
use PHPUnit\Framework\TestCase;

final class TwinStepTest extends TestCase
{
    private const TOOL_CODE = "def run(input, call_tool):\n    return call_tool(\"sql_server\", \"call_proc\", ARGS)\n";

    private function step(array $config): array
    {
        return ['id' => 1, 'node_type' => 'step', 'config' => $config];
    }

    public function testNullRunLowersToPause(): void
    {
        $n = TwinStep::lower($this->step(['name' => 'A', 'doc' => 'x', 'run' => null]));
        $this->assertSame('twin-pause', $n['node_type']);
        $this->assertSame('twin-pause', $n['config']['type']);
        $this->assertSame('x', $n['config']['doc']);
    }

    public function testNonStepUntouched(): void
    {
        $row = ['id' => 2, 'node_type' => 'agent', 'config' => ['a' => 1]];
        $this->assertSame($row, TwinStep::lower($row));
    }

    public function testUnknownKindLowersToPause(): void
    {
        $n = TwinStep::lower($this->step(['run' => ['kind' => 'zzz']]));
        $this->assertSame('twin-pause', $n['node_type']);
    }

    public function testCodeKind(): void
    {
        $n = TwinStep::lower($this->step(['name' => 'C', 'run' => ['kind' => 'code', 'code' => 'x', 'exits' => ['a', 'b']]]));
        $this->assertSame('code', $n['node_type']);
        $this->assertSame('code', $n['config']['type']);
        $this->assertSame('x', $n['config']['code']);
        // A Step has one output port: one exit, whatever run.exits says (twin-step.js lower).
        $this->assertSame(['done'], $n['config']['exits']);
        $this->assertArrayNotHasKey('kind', $n['config']);
        $d = TwinStep::lower($this->step(['run' => ['kind' => 'code', 'code' => 'x']]));
        $this->assertSame(['done'], $d['config']['exits']);
    }

    public function testComponentKind(): void
    {
        $n = TwinStep::lower($this->step(['run' => ['kind' => 'component', 'code_component_id' => 7, 'args' => ['a' => 1]]]));
        $this->assertSame('code', $n['node_type']);
        $this->assertSame(7, $n['config']['code_component_id']);
        $this->assertSame(['a' => 1], $n['config']['args']);
    }

    public function testToolKind(): void
    {
        $n = TwinStep::lower($this->step(['run' => ['kind' => 'tool', 'server' => 'SQL Server', 'tool' => 'call_proc', 'args' => ['p' => 1]]]));
        $this->assertSame('code', $n['node_type']);
        $this->assertSame(self::TOOL_CODE, $n['config']['code']);
        $this->assertSame(['SQL Server'], $n['config']['mcp_servers']);
        $this->assertSame(['p' => 1], $n['config']['args']);
        $this->assertSame(['done'], $n['config']['exits']);
    }

    public function testWorkflowAndProcess(): void
    {
        foreach (['workflow', 'process'] as $k) {
            $n = TwinStep::lower($this->step(['run' => ['kind' => $k, 'workflow_id' => 9]]));
            $this->assertSame('workflow', $n['node_type']);
            $this->assertSame(9, $n['config']['workflow_id']);
        }
    }

    public function testLowerGraph(): void
    {
        $g = TwinStep::lowerGraph(['nodes' => [$this->step(['run' => null]), ['id' => 3, 'node_type' => 'agent', 'config' => []]], 'edges' => [1]]);
        $this->assertSame('twin-pause', $g['nodes'][0]['node_type']);
        $this->assertSame('agent', $g['nodes'][1]['node_type']);
        $this->assertSame([1], $g['edges']);
    }

    public function testToolCodeParity(): void
    {
        $this->assertSame(self::TOOL_CODE, TwinStep::toolCode(['server' => 'SQL Server', 'tool' => 'call_proc']));
    }

    public function testTagEnvelope(): void
    {
        $e = ['text' => 't', 'data' => 1, 'files' => [1]];
        $this->assertSame(['text' => '', 'data' => null, 'files' => [1]], TwinStep::tagEnvelope($e, 'file'));
        $this->assertSame([], TwinStep::tagEnvelope(['text' => 't'], 'file')['files']);
        $this->assertSame(['text' => 't', 'data' => 1, 'files' => []], TwinStep::tagEnvelope($e, 'data'));
        $this->assertSame(['text' => 't', 'data' => null, 'files' => []], TwinStep::tagEnvelope(['text' => 't'], 'data'));
        $this->assertSame(['text' => '', 'data' => null, 'files' => []], TwinStep::tagEnvelope(['text' => 't'], 'trigger'));
        $this->assertSame(['text' => '', 'data' => null, 'files' => []], TwinStep::tagEnvelope(null, 'file'));
        $this->assertSame(['text' => '', 'data' => null, 'files' => []], TwinStep::tagEnvelope($e, 'bogus'));
    }
}
