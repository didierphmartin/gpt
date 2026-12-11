<?php

declare(strict_types=1);

namespace Quantis\AIPortfolioAssistant\Services;

/**
 * A short-lived ticket that lets an iframe load one MCP app (GET /api/v1/mcp/app).
 *
 * An iframe cannot send the session header, so the page asks for a ticket with its session
 * (POST /api/v1/mcp/app-ticket) and puts it in the iframe's URL. The ticket names its user and opens
 * only the server and resource it was made for, for TTL seconds. Signed with the session secret:
 * HMAC-SHA256 over the payload, the server and the resource.
 *
 * Format: base64url(json {u: user id, e: expiry}) "." base64url(mac)
 */
final class McpAppTicket
{
    public const TTL = 120;

    public static function mint(int $userId, string $server, string $resource, string $secret, ?int $now = null): string
    {
        $payload = self::b64(json_encode(['u' => $userId, 'e' => ($now ?? time()) + self::TTL]));
        return $payload . '.' . self::b64(self::mac($payload, $server, $resource, $secret));
    }

    /** The ticket's user id, or null: forged, expired, or made for another server or resource. */
    public static function check(string $ticket, string $server, string $resource, string $secret, ?int $now = null): ?int
    {
        $parts = explode('.', $ticket);
        if (count($parts) !== 2 || $parts[0] === '' || $parts[1] === '' || $secret === '') {
            return null;
        }
        [$payload, $mac] = $parts;
        if (!hash_equals(self::b64(self::mac($payload, $server, $resource, $secret)), $mac)) {
            return null;
        }
        $data = json_decode((string) base64_decode(strtr($payload, '-_', '+/'), true), true);
        if (!is_array($data) || !is_int($data['u'] ?? null) || !is_int($data['e'] ?? null)) {
            return null;
        }
        return ($now ?? time()) <= $data['e'] ? $data['u'] : null;
    }

    private static function mac(string $payload, string $server, string $resource, string $secret): string
    {
        return hash_hmac('sha256', "mcp-app\n$payload\n" . rtrim($server, '/') . "\n$resource", $secret, true);
    }

    private static function b64(string $raw): string
    {
        return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
    }
}
