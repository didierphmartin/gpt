<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Providers;

use GuzzleHttp\Client;
use GuzzleHttp\Handler\MockHandler;
use GuzzleHttp\HandlerStack;
use GuzzleHttp\Psr7\NoSeekStream;
use GuzzleHttp\Psr7\Response;
use GuzzleHttp\Psr7\Utils;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Config\Configuration;
use Quantis\AIPortfolioAssistant\Contracts\StreamingClientInterface;
use Quantis\AIPortfolioAssistant\Controllers\ChatController;
use Quantis\AIPortfolioAssistant\Exceptions\ProviderException;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;

/**
 * A failed Claude call reaches the chat user as a message saying what happened and what to do (it used to read
 * "Unknown error from Claude API": the code read `message` at the top level of a body that nests it in `error`).
 */
class ClaudeApiErrorTest extends TestCase
{
    private const CREDIT = "Claude can't answer: the Anthropic account SynergyAI uses has run out of credit. An administrator needs to add credit in the Anthropic Console (Plans & Billing). Meanwhile, pick another provider for this chat.";
    private const KEY = "Claude rejected SynergyAI's API key. An administrator needs to check the Claude key in Settings.";
    private const MODEL = "SynergyAI's Claude key isn't allowed to use this model. Pick another Claude model or another provider.";
    private const RATE = 'Claude is receiving too many requests right now. Wait a minute and try again, or pick another provider.';
    private const OVERLOAD = 'Claude is temporarily overloaded. Try again in a moment, or pick another provider.';
    private const TOO_LONG = 'This conversation is too long for Claude. Start a new chat, or attach fewer or smaller files.';

    /** The body Anthropic sent in the failure the user saw (2026-11-24). */
    private const LIVE = '{"type":"error","error":{"details":null,"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011ChNPNzpuRsNRF4Lj6EEFe"}';

    private static function body(string $type, string $message = '', ?string $requestId = null): array
    {
        $b = ['type' => 'error', 'error' => ['type' => $type, 'message' => $message]];
        if ($requestId !== null) {
            $b['request_id'] = $requestId;
        }
        return $b;
    }

    public function testTheLiveCreditFailureSaysWhatToDoWithItsReference(): void
    {
        $this->assertSame(self::CREDIT . ' Reference: req_011ChNPNzpuRsNRF4Lj6EEFe',
            ClaudeProvider::explainApiError(json_decode(self::LIVE, true), 400));
    }

    /** @dataProvider rows */
    public function testEachKindOfErrorHasItsMessage(array $body, ?int $status, string $expected): void
    {
        $this->assertSame($expected, ClaudeProvider::explainApiError($body, $status));
    }

    public static function rows(): array
    {
        return [
            'authentication' => [self::body('authentication_error', 'invalid x-api-key'), 401, self::KEY],
            'permission' => [self::body('permission_error', 'not allowed'), 403, self::MODEL],
            'rate limit' => [self::body('rate_limit_error', 'slow down'), 429, self::RATE],
            'overloaded' => [self::body('overloaded_error', 'Overloaded'), 529, self::OVERLOAD],
            'server error' => [self::body('api_error', 'Internal server error'), 500, self::OVERLOAD],
            'too large' => [self::body('request_too_large', 'Request exceeds the maximum size'), 413, self::TOO_LONG],
            'prompt too long' => [self::body('invalid_request_error', 'prompt is too long: 210000 tokens > 200000 maximum'), 400, self::TOO_LONG],
            'other refusal' => [self::body('invalid_request_error', 'messages: roles must alternate'), 400, 'Claude refused the request: messages: roles must alternate'],
            'no message' => [self::body('overloaded_error'), null, self::OVERLOAD],
            'unknown type, no message' => [self::body('weird_error'), null, 'Claude API error (weird_error).'],
            'not JSON at all' => [[], 502, 'Claude API error (HTTP 502).'],
            'bare inner shape' => [['type' => 'overloaded_error', 'message' => 'Overloaded'], null, self::OVERLOAD],
        ];
    }

    /** A Claude provider whose HTTP client answers from $answers. */
    private function claude(array $answers, bool $streaming): ClaudeProvider
    {
        $provider = new ClaudeProvider(new Configuration([
            'claude' => ['api_key' => 'k', 'model' => 'claude-test', 'streaming' => $streaming],
        ]));
        $p = new \ReflectionProperty($provider, 'httpClient');
        $p->setAccessible(true);
        $p->setValue($provider, new Client(['handler' => HandlerStack::create(new MockHandler($answers))]));
        if ($streaming) {
            // Streaming only happens with an SSE client attached; this one discards everything.
            $provider->setSSEClient(new class implements StreamingClientInterface {
                public function sendProgress(string $message): void {}
                public function sendResponse(array $data): void {}
                public function sendError(string $message, int $code = 500): void {}
                public function sendChunk(string $text): void {}
                public function complete(): void {}
                public function sendCustomEvent(string $eventName, array $data): void {}
                public function getSessionId(): string { return 't'; }
                public function isConnected(): bool { return true; }
            });
        }
        return $provider;
    }

    /** The message of the exception a chat turn ends with; a streamed turn goes through streamChat(), as the chat does. */
    private function failureMessageOf(ClaudeProvider $provider, bool $streamed): string
    {
        try {
            if ($streamed) {
                $provider->streamChat('map the app', static function (): void {}, []);
            } else {
                $provider->chat('map the app', []);
            }
        } catch (\Throwable $e) {
            return $e->getMessage();
        }
        $this->fail('the call did not fail');
    }

    public function testAStreamedErrorEventReachesTheUserExplained(): void
    {
        $sse = "event: error\ndata: " . self::LIVE . "\n\n";
        $msg = $this->failureMessageOf($this->claude([new Response(200, ['Content-Type' => 'text/event-stream'], $sse)], true), true);
        $this->assertStringContainsString(self::CREDIT, $msg);
    }

    public function testAStreamedHttpErrorReachesTheUserExplained(): void
    {
        $msg = $this->failureMessageOf($this->claude([new Response(400, ['Content-Type' => 'application/json'], self::LIVE)], true), true);
        $this->assertStringContainsString(self::CREDIT, $msg);
    }

    public function testANonStreamedHttpErrorReachesTheUserExplained(): void
    {
        $msg = $this->failureMessageOf($this->claude([new Response(400, ['Content-Type' => 'application/json'], self::LIVE)], false), false);
        $this->assertStringContainsString(self::CREDIT, $msg);
    }

    public function testAStreamedHttpErrorWhoseBodyCanBeReadOnlyOnceIsStillExplained(): void
    {
        // A real streamed response body is not seekable: it can be read once (MockHandler bodies can be re-read).
        $body = new NoSeekStream(Utils::streamFor(self::LIVE));
        $msg = $this->failureMessageOf($this->claude([new Response(400, ['Content-Type' => 'application/json'], $body)], true), true);
        $this->assertStringContainsString(self::CREDIT, $msg);
    }

    /** The chat shows an explained message as is; its own wording rules only apply to other provider errors. */
    public function testTheChatShowsAnExplainedMessageAsIs(): void
    {
        $show = new \ReflectionMethod(ChatController::class, 'userErrorMessage');
        $show->setAccessible(true);
        $explained = ProviderException::explained('claude', self::CREDIT . ' Reference: req_1', 400);
        $this->assertSame(self::CREDIT . ' Reference: req_1', $show->invoke(null, $explained));
        $this->assertStringContainsString('billing reasons', $show->invoke(null, new \Exception('quota exceeded')),
            'other errors are still reworded');
    }
}
