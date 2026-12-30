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

    private function providerAnswering(array $replies, array &$calls): object
    {
        $p = $this->createMock(\Quantis\AIPortfolioAssistant\Contracts\AIProviderInterface::class);
        $p->method('chat')->willReturnCallback(function ($m, $h, $o) use (&$replies, &$calls) {
            $calls[] = [$m, $o];
            return array_shift($replies);
        });
        return $p;
    }

    public function testAProseAnswerGetsOneFinishingTurnWithoutTools(): void
    {
        $calls = [];
        $schema = OutputSchema::normalize(self::SCHEMA);
        $p = $this->providerAnswering([['text' => '{"title":"Lunch"}', 'usage' => ['input_tokens' => 5, 'output_tokens' => 3]]], $calls);
        $out = OutputSchema::finish($p, ['text' => 'The memo is titled Lunch.', 'usage' => ['input_tokens' => 10, 'output_tokens' => 4]],
            $schema, ['provider' => 'gemini', 'tools' => [['name' => 'x']], 'client_tools' => [['name' => 'pass_on']], 'max_tokens' => 99]);
        $this->assertSame('{"title":"Lunch"}', $out['text']);
        $this->assertSame(['input_tokens' => 15, 'output_tokens' => 7], $out['usage']);
        [$msg, $opts] = $calls[0];
        $this->assertSame('The memo is titled Lunch.', $msg);
        $this->assertSame([], $opts['tools']);
        $this->assertArrayNotHasKey('client_tools', $opts);
        $this->assertSame($schema, $opts['output_schema']);
        $this->assertSame(99, $opts['max_tokens']);
    }

    public function testAJsonAnswerOrAPendingClientToolNeedsNoFinishingTurn(): void
    {
        $calls = [];
        $p = $this->providerAnswering([], $calls);
        $schema = OutputSchema::normalize(self::SCHEMA);
        $this->assertSame('{"title":"x"}', OutputSchema::finish($p, ['text' => ' {"title":"x"}'], $schema)['text'] === ' {"title":"x"}' ? '{"title":"x"}' : 'changed');
        OutputSchema::finish($p, ['text' => '', 'pending_client_tool_call' => true], $schema);
        $this->assertSame([], $calls);
    }

    public function testNoJsonAfterTheFinishingTurnFailsTheNode(): void
    {
        $calls = [];
        $p = $this->providerAnswering([['text' => 'Sorry, here it is: Lunch']], $calls);
        $this->expectException(\RuntimeException::class);
        $this->expectExceptionMessage("The model did not give its answer in the node's output schema \"output\".");
        OutputSchema::finish($p, ['text' => 'prose'], OutputSchema::normalize(self::SCHEMA));
    }

    public function testEmptySubSchemasStayObjectsWhereverASchemaGoes(): void
    {
        $json = '{"type":"object","properties":{"any":{},"list":{"type":"array","items":{}},"map":{"type":"object","additionalProperties":{}},'
            . '"either":{"anyOf":[{},{"type":"string"}]}},"required":[],"additionalProperties":false}';
        $out = OutputSchema::normalize(['name' => 'x', 'schema' => json_decode($json, true)]);
        $this->assertSame($json, json_encode($out['schema']));
    }

    public function testADispatcherHasNoSchemaForACompiler(): void
    {
        $this->assertNull(OutputSchema::ofNode(['agent_type' => 'dispatcher', 'output_schema' => self::SCHEMA]));
        $this->assertNotNull(OutputSchema::ofNode(['agent_type' => 'worker', 'output_schema' => self::SCHEMA]));
    }

    private function schemaDb(): \PDO
    {
        $db = new \PDO('sqlite::memory:');
        $db->exec('CREATE TABLE workflow_schemas (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, description TEXT,
            schema_json TEXT, strict INTEGER, created_at TEXT, updated_at TEXT)');
        $db->prepare('INSERT INTO workflow_schemas (id, user_id, name, description, schema_json, strict) VALUES (?, ?, ?, ?, ?, ?)')
            ->execute([9, 7, 'memo', 'A memo', json_encode(self::SCHEMA['schema'] ?? self::SCHEMA), 1]);
        return $db;
    }

    public function testACompilerReadsTheUsersSavedSchema(): void
    {
        $this->assertNotNull(OutputSchema::ofNode(['output_schema_id' => 9], $this->schemaDb(), 7, 'Writer'));
    }

    public function testASavedSchemaThatIsNotFoundRefusesTheCompile(): void
    {
        $msg = 'Node "Writer": saved output schema #42 was not found among your schemas. '
            . "Pick another one in the node's form, or remove it.";
        foreach ([[42, 7], [9, 8]] as [$id, $user]) {   // missing, and another user's
            try {
                OutputSchema::ofNode(['output_schema_id' => $id], $this->schemaDb(), $user, 'Writer');
                $this->fail("schema #{$id} for user {$user} was accepted");
            } catch (\RuntimeException $e) {
                $this->assertSame(str_replace('#42', "#{$id}", $msg), $e->getMessage());
            }
        }
    }

    public function testADispatcherNamingAMissingSavedSchemaIsNotRefused(): void
    {
        $this->assertNull(OutputSchema::ofNode(['agent_type' => 'dispatcher', 'output_schema_id' => 42], $this->schemaDb(), 7, 'Router'));
    }
}
