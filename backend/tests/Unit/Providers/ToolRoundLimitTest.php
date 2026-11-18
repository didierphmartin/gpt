<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Middleware;
use GuzzleHttp\Psr7\Response;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Config\Configuration;
use Quantis\AIPortfolioAssistant\Contracts\FunctionExecutorInterface;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;
use Quantis\AIPortfolioAssistant\Providers\Traits\ToolRoundLimitTrait;

/**
 * When the tool-round cap is hit, the reply is the text so far plus a visible
 * "Stopped after N tool rounds … continue" notice (it used to be the last
 * tool-call turn as-is: an empty reply), and the turn carries no unexecuted
 * tool call, so the next "continue" message replays cleanly.
 */
class ToolRoundLimitTest extends TestCase
{
    private const NOTICE_2 = 'Stopped after 2 tool rounds before finishing. Reply "continue" to go on.';

    private array $history = [];

    private static function toolUse(string $id, string $text = ''): Response
    {
        $content = [];
        if ($text !== '') $content[] = ['type' => 'text', 'text' => $text];
        $content[] = ['type' => 'tool_use', 'id' => $id, 'name' => 'mcp_codemap_list', 'input' => ['q' => 'x']];
        return new Response(200, [], json_encode([
            'content' => $content, 'stop_reason' => 'tool_use',
            'usage' => ['input_tokens' => 1, 'output_tokens' => 1],
        ]));
    }

    private function claude(array $answers): ClaudeProvider
    {
        $provider = new ClaudeProvider(new Configuration([
            'claude' => ['api_key' => 'k', 'model' => 'claude-test', 'streaming' => false],
            'max_recursion_depth' => 10,
        ]));
        $stack = HandlerStack::create(new MockHandler($answers));
        $stack->push(Middleware::history($this->history));
        $p = new \ReflectionProperty($provider, 'httpClient');
        $p->setAccessible(true);
        $p->setValue($provider, new Client(['handler' => $stack]));

        $exec = $this->createMock(FunctionExecutorInterface::class);
        $exec->method('execute')->willReturn(['ok' => true]);
        $exec->method('isMCPTool')->willReturn(true);
        $provider->setFunctionExecutor($exec);
        return $provider;
    }

    private const TOOLS = [[
        'name' => 'mcp_codemap_list', 'description' => 'list',
        'input_schema' => ['type' => 'object', 'properties' => ['q' => ['type' => 'string']]],
    ]];

    public function testClaudeStopsAtMaxToolRoundsWithVisibleNotice(): void
    {
        // Every answer is another tool call: initial + 2 rounds, then the cap (2) stops it.
        $provider = $this->claude([self::toolUse('t1'), self::toolUse('t2'), self::toolUse('t3', 'Mapped 3 of 7 programs.')]);
        $out = $provider->chat('map the app', [], ['tools' => self::TOOLS, 'max_tool_rounds' => 2]);

        $this->assertSame("Mapped 3 of 7 programs.\n\n" . self::NOTICE_2, $out['text']);
        $this->assertCount(3, $this->history, 'initial request + 2 continuation rounds, no third');
        $this->assertSame(2, $out['usage']['function_calls'], 'the third tool call was not executed');
    }

    public function testClaudeEmptyTextGetsTheNoticeAlone(): void
    {
        $provider = $this->claude([self::toolUse('t1'), self::toolUse('t2'), self::toolUse('t3')]);
        $out = $provider->chat('map the app', [], ['tools' => self::TOOLS, 'max_tool_rounds' => 2]);
        $this->assertSame(self::NOTICE_2, $out['text']);
    }

    public function testDefaultCapIsTheConfiguredDepthWhenNoOverride(): void
    {
        $answers = [];
        for ($i = 0; $i <= 10; $i++) $answers[] = self::toolUse("t{$i}");
        $out = $this->claude($answers)->chat('go', [], ['tools' => self::TOOLS]);
        $this->assertSame('Stopped after 10 tool rounds before finishing. Reply "continue" to go on.', $out['text']);
        $this->assertCount(11, $this->history);
    }

    public function testContinueAfterStopReplaysTextOnlyHistory(): void
    {
        $provider = $this->claude([
            self::toolUse('t1'), self::toolUse('t2'), self::toolUse('t3', 'Partial map.'),
            new Response(200, [], json_encode(['content' => [['type' => 'text', 'text' => 'Done.']],
                'stop_reason' => 'end_turn', 'usage' => ['input_tokens' => 1, 'output_tokens' => 1]])),
        ]);
        $first = $provider->chat('map the app', [], ['tools' => self::TOOLS, 'max_tool_rounds' => 2]);

        // What the frontend stores for the turn: the user message + the reply text.
        $history = [['role' => 'user', 'content' => 'map the app'], ['role' => 'assistant', 'content' => $first['text']]];
        $second = $provider->chat('continue', $history, ['tools' => self::TOOLS]);
        $this->assertSame('Done.', $second['text']);

        $sent = json_decode((string) end($this->history)['request']->getBody(), true)['messages'];
        $this->assertSame(['user', 'assistant', 'user'], array_column($sent, 'role'));
        $this->assertStringContainsString('tool rounds before finishing', json_encode($sent[1]['content']));
        foreach ($sent as $m) {
            foreach ((array) $m['content'] as $block) {
                $this->assertNotSame('tool_use', is_array($block) ? ($block['type'] ?? null) : null,
                    'no dangling tool_use in the replayed history');
            }
        }
    }

    public function testShapeHelpersDropToolCalls(): void
    {
        $h = new class {
            use ToolRoundLimitTrait;
            private int $maxRecursionDepth = 10;
            private $logger = null;
            public function __call($m, $a) { return $this->$m(...$a); }
        };

        $claude = $h->stopAtToolRoundLimitAnthropic(['content' => [
            ['type' => 'text', 'text' => 'So far.'], ['type' => 'tool_use', 'id' => 'x', 'name' => 'n', 'input' => []],
        ]], 2);
        $this->assertSame([['type' => 'text', 'text' => "So far.\n\n" . self::NOTICE_2]], $claude['content']);

        $gemini = $h->stopAtToolRoundLimitGemini(['candidates' => [['content' => ['role' => 'model', 'parts' => [
            ['text' => 'So far.'], ['functionCall' => ['name' => 'n', 'args' => []]],
        ]]]]], 2);
        $this->assertSame([['text' => "So far.\n\n" . self::NOTICE_2]], $gemini['candidates'][0]['content']['parts']);

        $openai = $h->stopAtToolRoundLimitOpenAI(['choices' => [['message' => [
            'role' => 'assistant', 'content' => null,
            'tool_calls' => [['id' => 'x', 'type' => 'function', 'function' => ['name' => 'n', 'arguments' => '{}']]],
        ], 'finish_reason' => 'tool_calls']]], 2);
        $this->assertSame(['role' => 'assistant', 'content' => self::NOTICE_2], $openai['choices'][0]['message']);
        $this->assertSame('stop', $openai['choices'][0]['finish_reason']);
    }

    public function testPerRequestOverrideFallsBackToConfiguredDepth(): void
    {
        $h = new class {
            use ToolRoundLimitTrait;
            private int $maxRecursionDepth = 10;
            private $logger = null;
            public function __call($m, $a) { return $this->$m(...$a); }
        };
        $h->beginToolRounds(['max_tool_rounds' => 40]);
        $this->assertSame(40, $h->toolRoundLimit());
        $h->beginToolRounds([]);
        $this->assertSame(10, $h->toolRoundLimit());
        $h->beginToolRounds(['max_tool_rounds' => 'lots']);
        $this->assertSame(10, $h->toolRoundLimit());
    }
}
