<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Controllers;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\ChatController;

/**
 * pass_on is the workflow node's typed handoff (NodeEnvelope.passOnTool, answered in the browser like route_to).
 * The client-tool allowlist dropped it ("invalid name 'pass_on'"), so no node could ever pass data or files on.
 */
final class ClientToolsPassOnTest extends TestCase
{
    private static function sanitize(array $tools): array
    {
        $m = new \ReflectionMethod(ChatController::class, 'sanitizeClientTools');
        $m->setAccessible(true);
        return $m->invoke(null, $tools);
    }

    public function testPassOnReachesTheProvider(): void
    {
        $schema = ['type' => 'object', 'properties' => ['text' => ['type' => 'string']]];
        $out = self::sanitize([['name' => 'pass_on', 'description' => 'Pass to the next node', 'input_schema' => $schema]]);
        $this->assertSame(['pass_on'], array_column($out, 'name'));
    }

    public function testOtherUnknownNamesAreStillDropped(): void
    {
        $out = self::sanitize([['name' => 'pass_on_x', 'input_schema' => ['type' => 'object']],
                               ['name' => 'evil', 'input_schema' => ['type' => 'object']]]);
        $this->assertSame([], $out);
    }
}
