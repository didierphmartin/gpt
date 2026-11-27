<?php
declare(strict_types=1);
namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Services\MCPToolsLoader;

/**
 * A tool that declares `_meta["synergyai/node_output"]`: the backend reads the declared resources and hands them
 * back as the node output; the LLM only ever sees the tool's text.
 */
final class McpDeclaredOutputTest extends TestCase
{
    /** @param array<string, array> $resources uri => resources/read result or ['error' => message] */
    private function loader(array $toolResult, array $resources): MCPToolsLoader
    {
        $loader = $this->getMockBuilder(MCPToolsLoader::class)->disableOriginalConstructor()
            ->onlyMethods(['postJsonRpc'])->getMock();
        $loader->method('postJsonRpc')->willReturnCallback(function (string $url, string $payload) use ($toolResult, $resources) {
            $req = json_decode($payload, true);
            if ($req['method'] === 'tools/call') {
                return [json_encode(['jsonrpc' => '2.0', 'id' => $req['id'], 'result' => $toolResult]), 200, ''];
            }
            $r = $resources[$req['params']['uri']] ?? ['error' => 'unknown resource'];
            $body = isset($r['error'])
                ? ['jsonrpc' => '2.0', 'id' => $req['id'], 'error' => ['code' => -32602, 'message' => $r['error']]]
                : ['jsonrpc' => '2.0', 'id' => $req['id'], 'result' => $r];
            return [json_encode($body), 200, ''];
        });
        $loader->setCollectDeclaredOutput(true);
        $tools = new \ReflectionProperty(MCPToolsLoader::class, 'tools');
        $tools->setValue($loader, ['mcp_export_model' => [
            'original_name' => 'export_model', 'server_id' => 1, 'server_url' => 'http://127.0.0.1:1/mcp',
            'server_name' => 'codemap', 'server_headers' => [], 'server_transport' => 'http',
            'description' => '', 'input_schema_json' => '{}', 'has_ui' => false, 'ui_resource_uri' => null,
        ]]);
        return $loader;
    }

    private function declaring(): array
    {
        return ['content' => [['type' => 'text', 'text' => '{"out": "/x"}']], '_meta' => ['synergyai/node_output' => [
            'summary' => 'Model exported: 1 units, 1 work items, 1 blockers',
            'view' => ['path' => 'model.html', 'uri' => 'codemap://export/t/model.html', 'mimeType' => 'text/html'],
            'files' => [
                ['path' => 'model.json', 'uri' => 'codemap://export/t/model.json', 'mimeType' => 'application/json'],
                ['path' => 'logo.png', 'uri' => 'codemap://export/t/logo.png', 'mimeType' => 'image/png'],
            ]]]];
    }

    public function testDeclaredFilesComeBackAndTheLlmSeesOnlyTheText(): void
    {
        $loader = $this->loader($this->declaring(), [
            'codemap://export/t/model.json' => ['contents' => [['uri' => 'codemap://export/t/model.json',
                'mimeType' => 'application/json', 'text' => '{"schema_version": "0.2"}']]],
            'codemap://export/t/logo.png' => ['contents' => [['uri' => 'codemap://export/t/logo.png',
                'mimeType' => 'image/png', 'blob' => base64_encode("\x89PNG")]]],
            'codemap://export/t/model.html' => ['contents' => [['uri' => 'codemap://export/t/model.html',
                'mimeType' => 'text/html', 'text' => '<p>view</p>']]],
        ]);
        $result = $loader->executeTool('mcp_export_model', ['index_id' => 'i', 'out' => '/x']);
        $this->assertArrayNotHasKey('synergyai/node_output', $result['_meta'] ?? []);
        $this->assertStringNotContainsString('schema_version', json_encode($result));

        $no = $loader->takeDeclaredOutput();
        $this->assertSame(['path' => 'model.html', 'mimeType' => 'text/html', 'text' => '<p>view</p>'], $no['view']);
        $this->assertCount(2, $no['files']);                       // the view is shown, not passed on
        $this->assertSame('Model exported: 1 units, 1 work items, 1 blockers', $no['summary']);
        $this->assertSame(['path' => 'model.json', 'mimeType' => 'application/json', 'uri' => 'codemap://export/t/model.json',
            'text' => '{"schema_version": "0.2"}'], $no['files'][0]);
        $this->assertSame(base64_encode("\x89PNG"), $no['files'][1]['bytes_base64']);
        $this->assertArrayNotHasKey('text', $no['files'][1]);
        $this->assertNull($loader->takeDeclaredOutput());
    }

    public function testDeclaredFilesKeepTheirUriAndTheServerName(): void
    {
        $loader = $this->loader($this->declaring(), [
            'codemap://export/t/model.json' => ['contents' => [['uri' => 'x', 'mimeType' => 'application/json', 'text' => '{}']]],
            'codemap://export/t/logo.png' => ['contents' => [['uri' => 'x', 'mimeType' => 'image/png', 'blob' => 'AA==']]],
        ]);
        $loader->executeTool('mcp_export_model', []);
        $no = $loader->takeDeclaredOutput();
        $this->assertSame('codemap', $no['server']);               // the next node reads them as mcp-resource://codemap/<uri>
        $this->assertSame(['codemap://export/t/model.json', 'codemap://export/t/logo.png'], array_column($no['files'], 'uri'));
    }

    public function testAnUnreadableDeclaredFileIsAnError(): void
    {
        $loader = $this->loader($this->declaring(), [
            'codemap://export/t/logo.png' => ['contents' => [['uri' => 'x', 'mimeType' => 'image/png', 'blob' => 'AA==']]],
        ]);
        $loader->executeTool('mcp_export_model', []);
        $this->assertSame(['error' => 'declared output model.json could not be read: unknown resource'], $loader->takeDeclaredOutput());
    }

    public function testAToolThatDeclaresNothingLeavesNoOutput(): void
    {
        $loader = $this->loader(['content' => [['type' => 'text', 'text' => 'ok']]], []);
        $loader->executeTool('mcp_export_model', []);
        $this->assertNull($loader->takeDeclaredOutput());
    }

    public function testOutsideAWorkflowNodeNothingIsReadAndTheMarkerIsStripped(): void
    {
        $loader = $this->loader($this->declaring(), []);
        $loader->setCollectDeclaredOutput(false);
        $result = $loader->executeTool('mcp_export_model', []);
        $this->assertArrayNotHasKey('synergyai/node_output', $result['_meta'] ?? []);
        $this->assertNull($loader->takeDeclaredOutput());        // no resources/read: the mock would have answered "unknown resource"
    }

    public function testAToolThatFailedDeclaresNothing(): void
    {
        $failed = $this->declaring() + ['isError' => true];
        $loader = $this->loader($failed, []);
        $result = $loader->executeTool('mcp_export_model', []);
        $this->assertArrayNotHasKey('synergyai/node_output', $result['_meta'] ?? []);
        $this->assertNull($loader->takeDeclaredOutput());
    }

    public function testADeclaredPathOutsideTheOutputIsAnError(): void
    {
        $bad = $this->declaring();
        $bad['_meta']['synergyai/node_output']['files'][0]['path'] = '../../etc/passwd';
        $loader = $this->loader($bad, []);
        $loader->executeTool('mcp_export_model', []);
        $this->assertSame(['error' => 'declared output ../../etc/passwd has an invalid path'], $loader->takeDeclaredOutput());
    }
}
