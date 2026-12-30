<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Controllers\WorkflowController;
use AgentTeam\Services\CodeNodeExecutor;
use AgentTeam\Services\TwinStep;
use AgentTeam\Services\WorkflowNodeError;
use AgentTeam\Services\WorkflowNodeGraph;
use PHPUnit\Framework\TestCase;

/** Digital Twin guards: server file refs, the sub-process cycle guard, undocumented steps. */
final class DigitalTwinGuardsTest extends TestCase
{
    public function testResolveFileRefUnderTheRunFolder(): void
    {
        $this->assertSame('/tmp/x/r1/a.csv', CodeNodeExecutor::resolveFileRef('node-output:/r1/a.csv', '/tmp/x'));
    }

    public function testOtherRefsPassThrough(): void
    {
        $this->assertNull(CodeNodeExecutor::resolveFileRef('mcp-resource://s/u', '/tmp/x'));
    }

    public function testPathEscapesAreRefused(): void
    {
        $this->assertNull(CodeNodeExecutor::resolveFileRef('node-output:/../etc/passwd', '/tmp/x'));
        $this->assertNull(CodeNodeExecutor::resolveFileRef('node-output:/r1/../../etc/passwd', '/tmp/x'));
        $this->assertNull(CodeNodeExecutor::resolveFileRef('node-output://etc/passwd', '/tmp/x'));
    }

    public function testBackslashesAndNulBytesAreRefused(): void
    {
        $this->assertNull(CodeNodeExecutor::resolveFileRef('node-output:/r1\\..\\..\\etc\\passwd', '/tmp/x'));
        $this->assertNull(CodeNodeExecutor::resolveFileRef('node-output:/r1\\a.csv', '/tmp/x'));
        $this->assertNull(CodeNodeExecutor::resolveFileRef("node-output:/r1/a.csv\0.png", '/tmp/x'));
    }

    public function testRunStreamIsUnattendedUnlessTheBodyOptsIn(): void
    {
        $this->assertFalse(WorkflowController::runIsAttended([]));
        $this->assertFalse(WorkflowController::runIsAttended(['attended' => 'true']));
        $this->assertFalse(WorkflowController::runIsAttended(['attended' => 1]));
        $this->assertTrue(WorkflowController::runIsAttended(['attended' => true]));
    }

    public function testParentFilesGetAnAbsolutePath(): void
    {
        $parents = [['name' => 'p', 'text' => '', 'files' => [
            ['name' => 'a.csv', 'ref' => 'node-output:/r1/a.csv', 'type' => 'text/csv'],
            ['name' => 'b', 'ref' => 'mcp-resource://s/u', 'type' => 'x']]]];
        $dir = sys_get_temp_dir() . '/twin_wfp_' . bin2hex(random_bytes(4));
        mkdir($dir . '/r1', 0777, true);
        file_put_contents($dir . '/r1/a.csv', 'x');
        try {
            $out = CodeNodeExecutor::withFilePaths($parents, $dir);
            $this->assertSame(realpath($dir . '/r1/a.csv'), $out[0]['files'][0]['path']);
            $this->assertArrayNotHasKey('path', $out[0]['files'][1]);
            $this->assertSame('node-output:/r1/a.csv', $out[0]['files'][0]['ref']);
            // A ref to a file that is not there gives no path.
            $this->assertArrayNotHasKey('path', CodeNodeExecutor::withFilePaths($parents, $dir . '/r1')[0]['files'][0]);
        } finally {
            @unlink($dir . '/r1/a.csv');
            @rmdir($dir . '/r1');
            @rmdir($dir);
        }
    }

    /** The run folder is the backend's own, per run: the workflow's output_folder (the user's text) is not used. */
    public function testRunFolderIsTheRunsOwnTempFolder(): void
    {
        $this->assertSame(sys_get_temp_dir() . '/synergyai-runs/abc', CodeNodeExecutor::runFolder('abc'));
    }

    public function testUndocumentedSteps(): void
    {
        $graph = ['nodes' => [
            ['id' => 1, 'node_type' => 'step', 'config' => ['name' => 'Fetch', 'run' => ['kind' => 'code', 'code' => 'x']]],
            ['id' => 2, 'node_type' => 'step', 'config' => ['name' => 'Review', 'run' => null]],
            ['id' => 3, 'node_type' => 'agent', 'config' => ['name' => 'Ag']],
        ], 'edges' => []];
        $this->assertSame(['Review'], TwinStep::undocumentedSteps($graph));
    }

    private static function twin(int $id, string $name, int $attaches): array
    {
        $g = WorkflowNodeGraphTest::g([[1, 'start', 'Start'],
            [2, 'step', "Attach {$attaches}", ['run' => ['kind' => 'process', 'workflow_id' => $attaches]]],
            [3, 'output', 'Out']], [[1, 2], [2, 3]], $id);
        return WorkflowNodeGraphTest::wf($id, $name, TwinStep::lowerGraph($g));
    }

    public function testProcessCycleNamesBothTwins(): void
    {
        $p = self::twin(1, 'Twin P', 2);
        $q = self::twin(2, 'Twin Q', 1);
        try {
            WorkflowNodeGraph::expand($p['graph'], ['id' => 1, 'name' => 'Twin P', 'user_id' => 7], WorkflowNodeGraphTest::loader([$p, $q]));
            $this->fail('a cycle through process steps must be refused');
        } catch (WorkflowNodeError $e) {
            $this->assertStringContainsString('Twin P', $e->getMessage());
            $this->assertStringContainsString('Twin Q', $e->getMessage());
        }
    }
}
