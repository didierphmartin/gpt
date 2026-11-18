<?php
declare(strict_types=1);
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Middleware\MiddlewareProcessor;

/** The backend strips the folder it is served from, so a worktree checkout routes too. */
final class MiddlewareBasePathTest extends TestCase
{
    public function testBasePathIsTheFolderIndexPhpIsServedFrom(): void
    {
        $this->assertSame('/gpt/backend', MiddlewareProcessor::basePath('/gpt/backend/index.php'));
        $this->assertSame('/gpt-skill-mcp/backend', MiddlewareProcessor::basePath('/gpt-skill-mcp/backend/index.php'));
    }

    public function testUnknownScriptFallsBackToGptBackend(): void
    {
        $this->assertSame('/gpt/backend', MiddlewareProcessor::basePath(''));
        $this->assertSame('/gpt/backend', MiddlewareProcessor::basePath('/index.php'));
    }
}
