<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Providers;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;

/**
 * Every Claude request asks for automatic prompt caching (top-level cache_control), so a conversation re-sent each
 * round (a workflow node's tool loop) is read from the cache instead of billed again in full. The prompt size
 * recorded is the whole prompt: the part read from or written to the cache counts too.
 */
final class ClaudeCacheTest extends TestCase
{
    public function testTheRequestAsksForAutomaticCaching(): void
    {
        $this->assertSame(['model' => 'm', 'cache_control' => ['type' => 'ephemeral']],
            ClaudeProvider::withAutoCache(['model' => 'm']));
    }

    public function testThePromptSizeCountsTheCachedParts(): void
    {
        $this->assertSame(1000 + 200 + 50000, ClaudeProvider::promptTokens(
            ['input_tokens' => 1000, 'cache_creation_input_tokens' => 200, 'cache_read_input_tokens' => 50000]));
        $this->assertSame(7, ClaudeProvider::promptTokens(['input_tokens' => 7]));
        $this->assertSame(0, ClaudeProvider::promptTokens([]));
    }
}
