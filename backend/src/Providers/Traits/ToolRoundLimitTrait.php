<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Providers\Traits;

/**
 * Tool-round limit shared by every provider's tool recursion.
 *
 * The cap is the provider's configured max_recursion_depth unless the
 * caller sets options['max_tool_rounds'] for the request (ChatController
 * raises it for a skill that drives MCP tools). When the cap is hit the
 * provider must not hand back the last response as-is: a tool-call turn
 * with no text renders as an empty reply. The stop* helpers turn that
 * response into a text-only one (the unexecuted tool calls are dropped,
 * so the saved assistant turn never ends with a tool call lacking its
 * result) and append a visible notice, so the user can reply "continue".
 */
trait ToolRoundLimitTrait
{
    private ?int $toolRoundLimitOverride = null;

    /** Read the per-request cap (options['max_tool_rounds']); call at the start of chat()/streamChat(). */
    private function beginToolRounds(array $options): void
    {
        $n = $options['max_tool_rounds'] ?? null;
        $this->toolRoundLimitOverride = (is_int($n) && $n > 0) ? $n : null;
    }

    private function toolRoundLimit(): int
    {
        return $this->toolRoundLimitOverride ?? $this->maxRecursionDepth;
    }

    public static function toolRoundLimitNotice(int $rounds): string
    {
        return "Stopped after {$rounds} tool rounds before finishing. Reply \"continue\" to go on.";
    }

    public static function appendToolRoundLimitNotice(string $text, int $rounds): string
    {
        $notice = self::toolRoundLimitNotice($rounds);
        return trim($text) === '' ? $notice : rtrim($text) . "\n\n" . $notice;
    }

    private function logToolRoundLimit(int $rounds): void
    {
        $this->logger?->warning("Max tool rounds reached", ['rounds' => $rounds]);
        error_log("⚠️ [" . static::class . "] Stopped after {$rounds} tool rounds (limit reached) — unexecuted tool calls dropped, notice appended.");
    }

    /** Anthropic shape: content blocks → text blocks only, plus the notice. */
    private function stopAtToolRoundLimitAnthropic(array $response, int $rounds): array
    {
        $this->logToolRoundLimit($rounds);
        $text = '';
        foreach ($response['content'] ?? [] as $block) {
            if (($block['type'] ?? '') === 'text') {
                $text .= ($text === '' ? '' : "\n") . ($block['text'] ?? '');
            }
        }
        $response['content'] = [['type' => 'text', 'text' => self::appendToolRoundLimitNotice($text, $rounds)]];
        $response['stop_reason'] = 'tool_round_limit';
        return $response;
    }

    /** Gemini shape: candidates[0].content.parts → text parts only, plus the notice. */
    private function stopAtToolRoundLimitGemini(array $response, int $rounds): array
    {
        $this->logToolRoundLimit($rounds);
        $response = json_decode(json_encode($response), true) ?: [];
        $text = '';
        foreach ($response['candidates'][0]['content']['parts'] ?? [] as $part) {
            if (isset($part['text'])) {
                $text .= ($text === '' ? '' : "\n") . $part['text'];
            }
        }
        $response['candidates'][0]['content'] = [
            'role' => 'model',
            'parts' => [['text' => self::appendToolRoundLimitNotice($text, $rounds)]],
        ];
        return $response;
    }

    /** OpenAI-compatible shape: choices[0].message loses tool_calls, content gets the notice. */
    private function stopAtToolRoundLimitOpenAI(array $response, int $rounds): array
    {
        $this->logToolRoundLimit($rounds);
        $message = $response['choices'][0]['message'] ?? ['role' => 'assistant'];
        unset($message['tool_calls']);
        $message['content'] = self::appendToolRoundLimitNotice((string) ($message['content'] ?? ''), $rounds);
        $response['choices'][0]['message'] = $message;
        $response['choices'][0]['finish_reason'] = 'stop';
        return $response;
    }
}
