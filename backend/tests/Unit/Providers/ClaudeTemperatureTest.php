<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Providers;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;

/**
 * Claude 4.7 and later reject sampling parameters with a 400 ("temperature is deprecated for this model"),
 * so temperature is sent only to the models known to accept it.
 */
final class ClaudeTemperatureTest extends TestCase
{
    public function testOlderModelsTakeTemperature(): void
    {
        foreach (['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929', 'claude-opus-4-6', 'claude-sonnet-4-6',
                     'claude-haiku-4-5', 'claude-opus-4-1', 'claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest',
                     'claude-3-5-haiku-20241022'] as $model) {
            $this->assertTrue(ClaudeProvider::acceptsTemperature($model), $model);
        }
    }

    public function testNewerAndUnknownModelsDoNot(): void
    {
        foreach (['claude-sonnet-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-7',
                     'claude-opus-4-8', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-mythos-5-1', 'something-else'] as $model) {
            $this->assertFalse(ClaudeProvider::acceptsTemperature($model), $model);
        }
    }
}
