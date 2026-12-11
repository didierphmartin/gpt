<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit;

use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Services\McpAppTicket;

class McpAppTicketTest extends TestCase
{
    private const S = 'jwt-secret';

    public function test_a_ticket_opens_its_own_app_for_its_user(): void
    {
        $t = McpAppTicket::mint(7, 'http://mcps:8790/m/', 'ui://map', self::S, 1000);
        $this->assertSame(7, McpAppTicket::check($t, 'http://mcps:8790/m/', 'ui://map', self::S, 1000 + 60));
    }

    public function test_it_expires(): void
    {
        $t = McpAppTicket::mint(7, 'http://s', 'ui://r', self::S, 1000);
        $this->assertNull(McpAppTicket::check($t, 'http://s', 'ui://r', self::S, 1000 + McpAppTicket::TTL + 1));
    }

    public function test_it_opens_no_other_server_or_resource(): void
    {
        $t = McpAppTicket::mint(7, 'http://s', 'ui://r', self::S, 1000);
        $this->assertNull(McpAppTicket::check($t, 'http://other', 'ui://r', self::S, 1000));
        $this->assertNull(McpAppTicket::check($t, 'http://s', 'ui://other', self::S, 1000));
    }

    public function test_a_forged_or_foreign_ticket_is_refused(): void
    {
        $t = McpAppTicket::mint(7, 'http://s', 'ui://r', self::S, 1000);
        $this->assertNull(McpAppTicket::check($t, 'http://s', 'ui://r', 'another-secret', 1000));
        [$payload, $mac] = explode('.', $t);
        $other = rtrim(strtr(base64_encode(json_encode(['u' => 1, 'e' => 999999])), '+/', '-_'), '=');
        $this->assertNull(McpAppTicket::check("$other.$mac", 'http://s', 'ui://r', self::S, 1000));
        foreach (['', 'x', 'a.b.c', '.', "$payload."] as $bad) {
            $this->assertNull(McpAppTicket::check($bad, 'http://s', 'ui://r', self::S, 1000));
        }
    }
}
