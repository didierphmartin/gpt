<?php
declare(strict_types=1);
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\MCPProxyController;
use Quantis\AIPortfolioAssistant\Services\MCPToolsLoader;

/**
 * An MCP tool with no required argument has "required": []. Caching it must keep that a list:
 * as {} Claude refuses the whole request ("tools.N.custom.input_schema.required: Input should be
 * a valid array"). Rows cached before the fix carry {} and are repaired when loaded.
 */
final class McpSchemaEmptyListTest extends TestCase
{
    private function sanitize(array $schema): mixed
    {
        $proxy = (new ReflectionClass(MCPProxyController::class))->newInstanceWithoutConstructor();
        return (new ReflectionMethod(MCPProxyController::class, 'sanitizeSchema'))->invoke($proxy, $schema);
    }

    public function testEmptyRequiredStaysAListWhileEmptyPropertiesBecomesAnObject(): void
    {
        $schema = json_decode('{"type":"object","properties":{},"required":[]}', true);
        $this->assertSame('{"type":"object","properties":{},"required":[]}', json_encode($this->sanitize($schema)));
    }

    public function testNestedListKeysStayLists(): void
    {
        $schema = json_decode('{"type":"object","properties":{"o":{"type":"object","properties":{},"required":[]},'
            . '"e":{"type":"string","enum":[]}},"required":["o"]}', true);
        $this->assertSame('{"type":"object","properties":{"o":{"type":"object","properties":{},"required":[]},'
            . '"e":{"type":"string","enum":[]}},"required":["o"]}', json_encode($this->sanitize($schema)));
    }

    public function testArgumentNamedLikeAListKeywordKeepsItsObjectSchema(): void
    {
        // "required" / "examples" here are argument NAMES under properties: {} ("any") must stay {}.
        $json = '{"type":"object","properties":{"required":{},"examples":{}},"required":[]}';
        $this->assertSame($json, json_encode($this->sanitize(json_decode($json, true))));
        $this->assertSame($json, json_encode(MCPToolsLoader::restoreSchemaLists(json_decode($json))));
    }

    public function testSchemaCachedAsObjectIsRepairedOnLoad(): void
    {
        $schema = MCPToolsLoader::restoreSchemaLists(json_decode(
            '{"type":"object","properties":{"o":{"type":"object","properties":{},"required":{}}},"required":{}}'));
        $this->assertSame('{"type":"object","properties":{"o":{"type":"object","properties":{},"required":[]}},"required":[]}',
            json_encode($schema));
    }
}
