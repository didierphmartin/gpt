<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Contracts\OutputSchemaCapable;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;
use Quantis\AIPortfolioAssistant\Providers\CustomProvider;
use Quantis\AIPortfolioAssistant\Providers\DeepSeekProvider;
use Quantis\AIPortfolioAssistant\Providers\GeminiProvider;
use Quantis\AIPortfolioAssistant\Providers\GrokProvider;
use Quantis\AIPortfolioAssistant\Providers\KimiProvider;
use Quantis\AIPortfolioAssistant\Providers\OpenAIProvider;
use Quantis\AIPortfolioAssistant\Services\OutputSchema;

/** A node's output schema: one reading for every run, and only providers that can force it run it. */
final class OutputSchemaTest extends TestCase
{
    private const SCHEMA = ['type' => 'object', 'properties' => ['title' => ['type' => 'string']], 'required' => ['title']];

    public function testTheBuilderFormKeepsItsNameAndStrictness(): void
    {
        $this->assertSame(
            ['name' => 'article', 'description' => 'An article', 'strict' => false, 'schema' => self::SCHEMA],
            OutputSchema::normalize(['name' => 'article', 'description' => 'An article', 'strict' => false, 'schema' => self::SCHEMA])
        );
    }

    public function testABareJsonSchemaIsNamedOutputAndStrict(): void
    {
        $this->assertSame(['name' => 'output', 'description' => '', 'strict' => true, 'schema' => self::SCHEMA],
            OutputSchema::normalize(self::SCHEMA));
    }

    public function testNothingUsableIsNoSchema(): void
    {
        foreach ([null, [], 'x', ['name' => 'only a name']] as $v) {
            $this->assertNull(OutputSchema::normalize($v));
        }
    }

    public function testOnlyClaudeOpenAIAndGeminiCanForceASchema(): void
    {
        foreach ([ClaudeProvider::class, OpenAIProvider::class, GeminiProvider::class] as $c) {
            $this->assertTrue((new \ReflectionClass($c))->implementsInterface(OutputSchemaCapable::class), $c);
        }
        foreach ([KimiProvider::class, GrokProvider::class, DeepSeekProvider::class, CustomProvider::class] as $c) {
            $this->assertFalse((new \ReflectionClass($c))->implementsInterface(OutputSchemaCapable::class), $c);
        }
    }

    public function testTheRefusalNamesTheProviderAndWhatToDo(): void
    {
        $this->assertSame("Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.",
            OutputSchema::unsupportedMessage('Kimi'));
    }

    public function testCompilersKnowSupportByProviderKey(): void
    {
        foreach (['claude', 'anthropic', 'openai', 'gemini', 'google', 'Claude'] as $k) {
            $this->assertTrue(OutputSchema::supportedByKey($k), $k);
        }
        foreach (['kimi', 'grok', 'deepseek', 'glm', 'nope', ''] as $k) {
            $this->assertFalse(OutputSchema::supportedByKey($k), $k);
        }
    }

    public function testACompileRefusesASchemaNodeOnAProviderThatCannotForceIt(): void
    {
        OutputSchema::refuseUnsupported(null, 'kimi', 'Writer');            // no schema: nothing to refuse
        OutputSchema::refuseUnsupported(OutputSchema::normalize(self::SCHEMA), 'openai', 'Writer');
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage("Node \"Writer\": Kimi can't apply an output schema. Pick Claude, OpenAI or Gemini for this node, or remove its output schema.");
        OutputSchema::refuseUnsupported(OutputSchema::normalize(self::SCHEMA), 'kimi', 'Writer');
    }

    public function testACompilerReadsTheInlineSchemaFirst(): void
    {
        $this->assertSame(OutputSchema::normalize(self::SCHEMA), OutputSchema::ofNode(['output_schema' => self::SCHEMA, 'output_schema_id' => 9]));
        $this->assertNull(OutputSchema::ofNode(['output_schema_id' => 9]));   // no db: nothing to look up
    }

    public function testWithCopilotChosenTheRefusalNamesCopilot(): void
    {
        $copilot = $this->createMock(\Quantis\AIPortfolioAssistant\Contracts\AIProviderInterface::class);
        $copilot->method('getName')->willReturn('copilot');
        $this->assertSame("Claude runs through GitHub Copilot here, which can't apply an output schema. "
            . "Remove the node's output schema, or use your own Claude, OpenAI or Gemini key instead of Copilot.",
            OutputSchema::refusal('claude', $copilot));
        $kimi = $this->createMock(\Quantis\AIPortfolioAssistant\Contracts\AIProviderInterface::class);
        $kimi->method('getName')->willReturn('kimi');
        $this->assertSame(OutputSchema::unsupportedMessage('kimi'), OutputSchema::refusal('kimi', $kimi));
        $this->assertStringStartsWith('OpenAI can', OutputSchema::unsupportedMessage('openai'));
        $this->assertStringStartsWith('DeepSeek can', OutputSchema::unsupportedMessage('deepseek'));
    }

    public function testACopilotCompileRefusesASchemaNodeForEveryCompiler(): void
    {
        $schema = OutputSchema::normalize(self::SCHEMA);
        foreach ([['agents' => [5 => ['name' => 'Writer', 'provider' => 'claude', 'output_schema' => $schema]]],
                  ['agentData' => [5 => ['display' => 'Writer', 'provider' => 'claude', 'output_schema' => $schema]]]] as $analyzed) {
            try {
                \AgentTeam\Services\CopilotCompile::apply($analyzed);
                $this->fail('a schema node compiled in Copilot mode');
            } catch (\Quantis\AIPortfolioAssistant\Exceptions\CopilotRefusedException $e) {
                $this->assertSame('Node "Writer" has an output schema, but this program would run through GitHub Copilot, which can\'t apply one. '
                    . "Remove the node's output schema, or compile with your own Claude, OpenAI or Gemini key instead of Copilot.", $e->getMessage());
            }
        }
        $plain = \AgentTeam\Services\CopilotCompile::apply(['agents' => [5 => ['name' => 'Writer', 'provider' => 'claude', 'output_schema' => null]]]);
        $this->assertSame('copilot', $plain['agents'][5]['provider']);
    }

    public function testEmptyObjectsInASchemaStayObjects(): void
    {
        $decoded = json_decode('{"type":"object","properties":{"meta":{"type":"object","properties":{}}},"required":[]}', true);
        $out = OutputSchema::normalize(['name' => 'x', 'schema' => $decoded]);
        $this->assertSame('{"type":"object","properties":{"meta":{"type":"object","properties":{}}},"required":[]}',
            json_encode($out['schema']));
        $this->assertSame('{"type":"object","properties":{}}', json_encode(OutputSchema::normalize(['type' => 'object', 'properties' => []])['schema']));
    }
}
