import crypto from 'crypto';

/**
 * Mirrors src/Services/McpAppTicket.php: a short-lived ticket that lets an iframe load one MCP app
 * (GET /api/v1/mcp/app).
 *
 * An iframe cannot send the session header, so the page asks for a ticket with its session
 * (POST /api/v1/mcp/app-ticket) and puts it in the iframe's URL. The ticket names its user and opens
 * only the server and resource it was made for, for TTL seconds. Signed with the session secret:
 * HMAC-SHA256 over the payload, the server and the resource.
 *
 * Format: base64url(json {u: user id, e: expiry}) "." base64url(mac). Byte for byte the PHP format,
 * so a ticket minted by one backend opens the app on the other.
 */
export class McpAppTicket {
  static readonly TTL = 120;

  static mint(userId: number, server: string, resource: string, secret: string, now?: number): string {
    const expiry = (now ?? McpAppTicket.time()) + McpAppTicket.TTL;
    // PHP json_encode(['u' => 7, 'e' => 1120]) is {"u":7,"e":1120}: integers, this key order, no spaces.
    const payload = McpAppTicket.b64(Buffer.from(JSON.stringify({ u: Math.trunc(userId), e: Math.trunc(expiry) }), 'utf8'));
    return payload + '.' + McpAppTicket.b64(McpAppTicket.mac(payload, server, resource, secret));
  }

  /** The ticket's user id, or null: forged, expired, or made for another server or resource. */
  static check(ticket: string, server: string, resource: string, secret: string, now?: number): number | null {
    if (typeof ticket !== 'string' || secret === '') return null;
    const parts = ticket.split('.');
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') return null;
    const [payload, mac] = parts;
    const want = Buffer.from(McpAppTicket.b64(McpAppTicket.mac(payload, server, resource, secret)), 'utf8');
    const got = Buffer.from(mac, 'utf8');
    if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;

    // PHP base64_decode(strtr($payload, '-_', '+/'), true): strict, so only the base64url alphabet.
    if (!/^[A-Za-z0-9_-]*$/.test(payload)) return null;
    let data: any;
    try {
      data = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    } catch {
      return null;
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
    if (!Number.isInteger(data.u) || !Number.isInteger(data.e)) return null;
    return (now ?? McpAppTicket.time()) <= data.e ? data.u : null;
  }

  private static time(): number {
    return Math.floor(Date.now() / 1000);
  }

  private static mac(payload: string, server: string, resource: string, secret: string): Buffer {
    return crypto
      .createHmac('sha256', secret)
      .update(`mcp-app\n${payload}\n${server.replace(/\/+$/, '')}\n${resource}`, 'utf8')
      .digest();
  }

  private static b64(raw: Buffer): string {
    return raw.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
}
