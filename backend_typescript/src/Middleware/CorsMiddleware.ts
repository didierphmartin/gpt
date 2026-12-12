import { Request, Response, NextFunction } from 'express';
import { config } from '../config/env';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** The host name of an origin or a Host header, lower-cased, without the port; '' when it cannot be read. */
function hostnameOf(value: string, isOrigin: boolean): string {
  try {
    return new URL(isOrigin ? value : `http://${value}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * Whether a page from `origin` may read this backend's answers. The PHP backend is served from the same origin as
 * the pages and needs no CORS header; this one runs on its own port (:3001), so the page on this computer reaches it
 * from another origin (http://127.0.0.1:8080 -> http://localhost:3001). Allowed: a page on this computer calling this
 * backend on this computer, and the origins listed in CORS_ALLOWED_ORIGINS ('*' only if listed). No other site.
 */
export function corsOriginAllowed(origin: string, host: string | undefined, allowed: string[]): boolean {
  if (allowed.includes('*') || allowed.includes(origin)) return true;
  return LOOPBACK.has(hostnameOf(origin, true)) && LOOPBACK.has(hostnameOf(host ?? '', false));
}

/**
 * Mirrors src/Middleware/CorsMiddleware.php. An allowed origin is echoed with Access-Control-Allow-Credentials
 * (parts of the frontend fetch with credentials: 'include', and browsers refuse '*' for those); any other origin
 * gets no CORS header, so the browser refuses that site's request.
 */
export class CorsMiddleware {
  constructor(private readonly allowed: string[] = config.corsAllowedOrigins) {}

  // Arrow property so it can be passed directly to app.use() while staying bound.
  handle = (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (origin && corsOriginAllowed(origin, req.headers.host, this.allowed)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
}
