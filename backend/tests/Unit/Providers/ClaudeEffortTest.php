<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Providers;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Providers\ClaudeProvider;

/**
 * A node's Effort setting (how much the model thinks) is sent to Claude as output_config.effort, only when set to
 * one of the levels the API takes; anything else leaves the model's default.
 */
final class ClaudeEffortTest extends TestCase
{
    public function testTheApiLevelsAreKept(): void
    {
        foreach (['low', 'medium', 'high', 'xhigh', 'max'] as $level) {
            $this->assertSame($level, ClaudeProvider::effortLevel($level));
        }
        $this->assertSame('medium', ClaudeProvider::effortLevel(' Medium '));
    }

    public function testNoneOrAnUnknownLevelMeansTheModelDefault(): void
    {
        foreach ([null, '', 'default', 'extreme', 3] as $value) {
            $this->assertNull(ClaudeProvider::effortLevel($value));
        }
    }

    public function testThePayloadCarriesTheLevelOnlyWhenSet(): void
    {
        $this->assertSame(['model' => 'm', 'output_config' => ['effort' => 'medium']],
            ClaudeProvider::withEffort(['model' => 'm'], 'medium'));
        $this->assertSame(['model' => 'm'], ClaudeProvider::withEffort(['model' => 'm'], null));
    }
}
