<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Providers;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;

/** A streamed thinking block is replayed in tool loops, so it must keep the text and signature its deltas carry. */
final class ClaudeThinkingDeltaTest extends TestCase
{
    public function testSignatureAndTextAreKept(): void
    {
        $block = ['type' => 'thinking', 'thinking' => '', 'signature' => ''];
        ClaudeProvider::applyThinkingDelta($block, ['type' => 'thinking_delta', 'thinking' => 'Let me ']);
        ClaudeProvider::applyThinkingDelta($block, ['type' => 'thinking_delta', 'thinking' => 'index.']);
        ClaudeProvider::applyThinkingDelta($block, ['type' => 'signature_delta', 'signature' => 'EqQBCkgIA']);
        $this->assertSame(['type' => 'thinking', 'thinking' => 'Let me index.', 'signature' => 'EqQBCkgIA'], $block);
    }

    public function testOmittedDisplayKeepsEmptyTextWithSignature(): void
    {
        $block = ['type' => 'thinking', 'thinking' => '', 'signature' => ''];
        ClaudeProvider::applyThinkingDelta($block, ['type' => 'signature_delta', 'signature' => 'sig']);
        $this->assertSame('', $block['thinking']);
        $this->assertSame('sig', $block['signature']);
    }

    public function testOtherBlocksAreUntouched(): void
    {
        $block = ['type' => 'tool_use', 'id' => 't1', 'name' => 'index', 'input' => []];
        ClaudeProvider::applyThinkingDelta($block, ['type' => 'signature_delta', 'signature' => 'sig']);
        $this->assertSame(['type' => 'tool_use', 'id' => 't1', 'name' => 'index', 'input' => []], $block);
    }
}
