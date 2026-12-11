<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use AgentTeam\Services\CodeNodeEmit;
use PHPUnit\Framework\TestCase;

final class CodeNodeEmitTest extends TestCase
{
    private function node(array $cfg): array
    {
        return ['id' => '5', 'node_type' => 'code', 'config' => $cfg + ['type' => 'code', 'name' => 'Poll',
            'code' => "def run(i, c):\n    return {'route': 'job', 'output': 1}", 'exits' => ['job', 'no_job', 'error'],
            'mcp_servers' => ['ServiceNow'], 'timeout_s' => 20]];
    }

    private const EDGES = [
        ['from' => '5', 'to' => '6', 'from_port' => 'output_1'],
        ['from' => '5', 'to' => '7', 'from_port' => 'output_2'],
        ['from' => '5', 'to' => '8', 'from_port' => 'output_1'],
        ['from' => '1', 'to' => '5', 'from_port' => 'output_1'],
    ];

    public function testNodeDataMapsPortsToExits(): void
    {
        $d = CodeNodeEmit::nodeData($this->node([]), self::EDGES, ['servicenow' => 'http://localhost/servicenow/']);
        self::assertSame('code', $d['kind']);
        self::assertSame(['job' => ['6', '8'], 'no_job' => ['7'], 'error' => []], $d['exit_targets']);
        self::assertSame(['http://localhost/servicenow/'], $d['servers']);
        self::assertSame(['servicenow'], $d['mcp_servers']);
        self::assertSame(20, $d['timeout_s']);
        self::assertSame('Poll', $d['display']);
    }

    public function testNodeDataCarriesArgDecls(): void
    {
        $decls = [['name' => 'folder', 'required' => true]];
        $d = CodeNodeEmit::nodeData($this->node(['arg_decls' => $decls]), [], ['servicenow' => 'u']);
        self::assertSame($decls, $d['arg_decls']);
        self::assertSame([], CodeNodeEmit::nodeData($this->node([]), [], ['servicenow' => 'u'])['arg_decls']);
        foreach (['x', ['a' => ['name' => 'folder']], null] as $bad) {
            self::assertSame([], CodeNodeEmit::nodeData($this->node(['arg_decls' => $bad]), [], ['servicenow' => 'u'])['arg_decls']);
        }
    }

    public function testDefaultsAndValidation(): void
    {
        $d = CodeNodeEmit::nodeData(['id' => '5', 'node_type' => 'code', 'config' => ['type' => 'code', 'code' => "def run(i, c):\n    return i"]], [], []);
        self::assertSame(['next'], $d['exits']);
        self::assertSame(30, $d['timeout_s']);
        foreach ([['exits' => ['Bad']], ['exits' => ['a', 'a']], ['exits' => []], ['mcp_servers' => ['Okta']],
                  ['mcp_servers' => [5]], ['mcp_servers' => 'ServiceNow'], ['timeout_s' => 0]] as $bad) {
            try {
                CodeNodeEmit::nodeData($this->node($bad), [], ['servicenow' => 'u']);
                self::fail('accepted ' . json_encode($bad));
            } catch (\RuntimeException $e) {
                self::assertStringContainsString("'Poll'", $e->getMessage());
            }
        }
    }

    public function testPassingOnToolFilesIsRefused(): void
    {
        $this->expectExceptionMessageMatches("/'Poll'.*TOOL_FILES.*compiled programs.*Run the workflow in the editor/");
        CodeNodeEmit::nodeData($this->node(['code' => "def run(i, c):\n    return {'route': 'next', 'files': TOOL_FILES}"]), [], ['servicenow' => 'u']);
    }

    /** A server run (robot, trigger) refuses TOOL_FILES too, and says so in its own words, not "compiled programs". */
    public function testToolFilesOnAServerRunNamesTheServerRun(): void
    {
        try {
            CodeNodeEmit::nodeData($this->node(['code' => "def run(i, c):\n    return {'route': 'next', 'files': TOOL_FILES}"]),
                [], ['servicenow' => 'u'], null, CodeNodeEmit::RUN_SERVER);
            self::fail('accepted TOOL_FILES on a server run');
        } catch (\RuntimeException $e) {
            self::assertMatchesRegularExpression("/'Poll'.*TOOL_FILES.*runs on the server.*Run the workflow in the editor/", $e->getMessage());
            self::assertStringNotContainsString('compiled', $e->getMessage());
        }
    }

    public function testSlugAndRefusal(): void
    {
        self::assertSame('service_now_prod_', CodeNodeEmit::slug('Service Now (prod)'));
        $graph = ['nodes' => [$this->node([])], 'edges' => []];
        self::assertTrue(CodeNodeEmit::hasCodeNodes($graph));
        $this->expectExceptionMessage('Code nodes are not supported by the ADK target yet');
        CodeNodeEmit::refuseUnsupported($graph, 'ADK');
    }

    public function testEmptyNodeTypeFallsThroughToConfigType(): void
    {
        $graph = ['nodes' => [['id' => '5', 'node_type' => '', 'config' => ['type' => 'code']]], 'edges' => []];
        self::assertTrue(CodeNodeEmit::hasCodeNodes($graph));
        $this->expectExceptionMessage('Code nodes are not supported by the MAF target yet');
        CodeNodeEmit::refuseUnsupported($graph, 'MAF');
    }

    public function testDanglingEdgesAreIgnored(): void
    {
        // An edge to a node that is not in the graph must not put a missing id in exit_targets.
        $edges = array_merge(self::EDGES, [['from' => '5', 'to' => '99', 'from_port' => 'output_3']]);
        $d = CodeNodeEmit::nodeData($this->node([]), $edges, ['servicenow' => 'u'], ['1', '5', '6', '7', '8']);
        self::assertSame(['job' => ['6', '8'], 'no_job' => ['7'], 'error' => []], $d['exit_targets']);
    }
}
