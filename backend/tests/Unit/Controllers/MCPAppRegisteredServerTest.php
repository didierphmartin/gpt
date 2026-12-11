<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Tests\Unit\Controllers;

use PDO;
use PHPUnit\Framework\TestCase;
use Quantis\AIPortfolioAssistant\Controllers\MCPAppController;
use Quantis\AIPortfolioAssistant\Services\McpAppTicket;

/**
 * /mcp/app (an iframe: no session header) needs a ticket for its server and resource, and only reaches MCP
 * servers someone registered (refusals only: no request is sent).
 */
class MCPAppRegisteredServerTest extends TestCase
{
    public function test_unregistered_or_disabled_server_is_refused(): void
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, url TEXT, enabled INTEGER)");
        $db->exec("INSERT INTO mcp_servers (url, enabled) VALUES ('http://127.0.0.1:1/off', 0)");
        $c = new MCPAppController($db, ['auth' => ['jwt_secret' => 's']]);

        foreach (['http://169.254.169.254/latest', 'http://127.0.0.1:1/off'] as $server) {
            $ticket = McpAppTicket::mint(1, $server, 'ui://x', 's');
            $r = $c->getResource(['query' => ['server' => $server, 'resource' => 'ui://x', 'ticket' => $ticket]]);
            $this->assertSame(404, $r['status_code'], $server);
            $this->assertSame('Unknown MCP server', $r['error']);
        }

        $r = $c->getResource(['query' => ['server' => ['http://x'], 'resource' => 'ui://x']]);
        $this->assertSame(400, $r['status_code']);
    }

    public function test_no_ticket_or_a_ticket_for_another_app_is_refused(): void
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, url TEXT, enabled INTEGER)");
        $db->exec("INSERT INTO mcp_servers (url, enabled) VALUES ('http://127.0.0.1:1/on', 1)");
        $c = new MCPAppController($db, ['auth' => ['jwt_secret' => 's']]);
        $server = 'http://127.0.0.1:1/on';
        foreach ([null, 'garbage', McpAppTicket::mint(1, $server, 'ui://other', 's'), McpAppTicket::mint(1, $server, 'ui://x', 'not-s')] as $t) {
            $q = ['server' => $server, 'resource' => 'ui://x'] + ($t === null ? [] : ['ticket' => $t]);
            $this->assertSame(401, $c->getResource(['query' => $q])['status_code']);
        }
    }

    public function test_a_ticket_needs_a_session_and_a_registered_server(): void
    {
        $db = new PDO('sqlite::memory:');
        $db->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $db->exec("CREATE TABLE mcp_servers (id INTEGER PRIMARY KEY, url TEXT, enabled INTEGER)");
        $db->exec("INSERT INTO mcp_servers (url, enabled) VALUES ('http://127.0.0.1:1/on', 1)");
        $c = new MCPAppController($db, ['auth' => ['jwt_secret' => 's']]);
        $body = ['server' => 'http://127.0.0.1:1/on', 'resource' => 'ui://x'];

        $this->assertSame(401, $c->appTicket(['body' => $body])['status_code']);
        $this->assertSame(404, $c->appTicket(['user_id' => 3, 'body' => ['server' => 'http://evil/'] + $body])['status_code']);
        $r = $c->appTicket(['user_id' => 3, 'body' => $body]);
        $this->assertSame(3, McpAppTicket::check($r['data']['ticket'], $body['server'], 'ui://x', 's'));
    }
}
