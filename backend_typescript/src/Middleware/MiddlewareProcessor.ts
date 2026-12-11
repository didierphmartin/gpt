import { Request, Response, NextFunction } from 'express';
import { CorsMiddleware } from './CorsMiddleware';
import { AuthMiddleware, PublicRoute } from './AuthMiddleware';
import { config } from '../config/env';
import { Edition, EditionConfig } from '../Services/Edition';

/** The part of the config the routes depend on (PHP $config['edition'], $config['auto_signin']). */
export type RoutesConfig = EditionConfig & { autoSignin?: boolean | null };

/** A request as isClosedFor reads it (PHP $request: method, uri, body). */
export type RouteRequest = { method?: string; uri?: string; body?: unknown };

/** Mirrors src/Middleware/MiddlewareProcessor.php: owns PUBLIC_ROUTES and wires the middleware. */
export class MiddlewareProcessor {
  static readonly PUBLIC_ROUTES: PublicRoute[] = [
    { method: 'POST', pattern: /^\/api\/v1\/auth$/ },
    { method: 'POST', pattern: /^\/api\/v1\/auth\/login$/ },
    { method: 'POST', pattern: /^\/api\/v1\/auth\/local-session$/ }, // checks its caller itself
    { method: 'POST', pattern: /^\/api\/v1\/auth\/register$/ },
    { method: 'POST', pattern: /^\/api\/v1\/auth\/firebase$/ },
    { method: 'POST', pattern: /^\/api\/v1\/auth\/verify$/ },
    { method: 'POST', pattern: /^\/api\/v1\/auth\/logout$/ },
    { method: 'GET', pattern: /^\/api\/v1\/models\/catalog$/ },
    // MCP App (serves HTML in an iframe, cannot send auth headers): the controller requires a
    // short-lived ticket instead, minted by the authenticated /mcp/app-ticket. Mirrors PHP.
    { method: 'GET', pattern: /^\/api\/v1\/mcp\/app$/ },
    { method: 'GET', pattern: /^\/api\/mcp-app\.php$/ }, // Legacy path
    // WebAuthn biometric login — challenge + authenticate must be public (no token yet).
    { method: 'POST', pattern: /^\/api\/v1\/webauthn\/challenge$/ },
    { method: 'POST', pattern: /^\/api\/v1\/webauthn\/authenticate$/ },
    // Scheduler cron trigger — public because it validates its own scheduler token for cron access.
    { method: 'POST', pattern: /^\/api\/v1\/scheduler\/run$/ },
    // EVI webhook — external callback from Hume; cannot carry our auth. Mirrors PHP.
    { method: 'POST', pattern: /^\/api\/v1\/evi\/webhook$/ },
    // Corporate first-run setup; createAdmin refuses once any person exists.
    { method: 'GET', pattern: /^\/api\/v1\/setup\/status$/ },
    { method: 'POST', pattern: /^\/api\/v1\/setup\/admin$/ },
    { method: 'GET', pattern: /^\/$/ },
  ];

  /**
   * The individual edition has no sign-in: the browser takes its session from /auth/local-session
   * (local only). Every route that signs in with credentials is closed there (404). Only while that
   * automatic sign-in is on (autoSignin); published on the network it is off, and the password is the
   * only way in.
   */
  static readonly INDIVIDUAL_CLOSED: { pattern: string; methods: string[] }[] = [
    { pattern: '/api/v1/auth/login', methods: ['POST'] },
    { pattern: '/api/v1/auth/register', methods: ['POST'] },
    { pattern: '/api/v1/auth/firebase', methods: ['POST'] },
    { pattern: '/api/v1/webauthn/challenge', methods: ['POST'] },
    { pattern: '/api/v1/webauthn/authenticate', methods: ['POST'] },
    { pattern: '/api/v1/setup/status', methods: ['GET'] },
    { pattern: '/api/v1/setup/admin', methods: ['POST'] },
  ];

  /** The sign-in actions of the legacy action route (POST /api/v1/auth), closed in the individual edition. */
  static readonly INDIVIDUAL_CLOSED_ACTIONS = ['login', 'register', 'firebase', 'sso_exchange'];

  /**
   * In the individual edition only these stay open without a session: the browser's own way in, the
   * callers that bring their own token (scheduler, EVI webhook, the MCP app ticket) and the health check.
   */
  static readonly INDIVIDUAL_PUBLIC = [
    '/api/v1/auth/local-session', '/api/v1/evi/webhook', '/api/v1/mcp/app', '/api/mcp-app.php',
    '/api/v1/scheduler/run', '/',
  ];

  /** The individual edition with its automatic sign-in on: no credentials anywhere. */
  static withoutSignIn(cfg: RoutesConfig = config): boolean {
    return Edition.isIndividual(cfg) && !!cfg.autoSignin;
  }

  /** The routes open without a session. */
  static publicRoutesFor(cfg: RoutesConfig = config): PublicRoute[] {
    if (!MiddlewareProcessor.withoutSignIn(cfg)) return MiddlewareProcessor.PUBLIC_ROUTES;
    // Each pattern is an anchored literal path, so it matches exactly its own path.
    return MiddlewareProcessor.PUBLIC_ROUTES.filter((r) => MiddlewareProcessor.INDIVIDUAL_PUBLIC.some((p) => r.pattern.test(p)));
  }

  /** True when this request signs in with credentials on an edition that has none. */
  static isClosedFor(cfg: RoutesConfig, request: RouteRequest): boolean {
    if (!MiddlewareProcessor.withoutSignIn(cfg)) return false;
    const uri = String(request.uri ?? '').replace(/\/+$/, '');
    const method = String(request.method ?? 'GET').toUpperCase();
    if (MiddlewareProcessor.INDIVIDUAL_CLOSED.some((r) => r.pattern === uri && r.methods.includes(method))) return true;
    const body = request.body;
    const action = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).action : undefined;
    return uri === '/api/v1/auth' && method === 'POST'
      && typeof action === 'string' && MiddlewareProcessor.INDIVIDUAL_CLOSED_ACTIONS.includes(action);
  }

  readonly cors = new CorsMiddleware();
  readonly auth: AuthMiddleware;

  constructor(private readonly cfg: RoutesConfig = config) {
    this.auth = new AuthMiddleware(MiddlewareProcessor.publicRoutesFor(cfg));
  }

  /**
   * Step 2 of PHP process(), after CORS and the body parser (the legacy action route is closed by its
   * body's action) and before auth: the sign-in routes of an edition without sign-in do not exist.
   */
  closed = (req: Request, res: Response, next: NextFunction): void => {
    if (MiddlewareProcessor.isClosedFor(this.cfg, { method: req.method, uri: req.path, body: req.body })) {
      res.status(404).json({ success: false, message: 'Not found' });
      return;
    }
    next();
  };
}
