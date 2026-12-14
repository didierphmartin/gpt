import { Request, Response } from 'express';
import { CopilotChoiceUnknownError } from '../Services/CopilotChoiceUnknownError';

/** Request context handed to controllers — mirrors the PHP `$request` array. */
export interface Ctx {
  method: string;
  uri: string;
  headers: Record<string, string | string[] | undefined>;
  query: Record<string, unknown>;
  body: Record<string, any>;
  user_id: number | null;
  auth_type: 'jwt' | 'user_app_key' | 'app_key' | null;
  params: Record<string, string>;
  /** Remote peer address from the TCP socket — mirrors PHP $_SERVER['REMOTE_ADDR']. */
  remote_addr: string;
  /** Set by the auth middleware (PHP $request['authenticated']): an identity was established. */
  authenticated?: boolean;
}

/** A controller returns a plain object that IS the JSON body, optionally carrying status_code. */
export type ControllerResult = { status_code?: number } & Record<string, any>;

export function buildCtx(req: Request): Ctx {
  return {
    method: req.method,
    uri: req.path,
    headers: req.headers,
    query: req.query as Record<string, unknown>,
    body: req.body && typeof req.body === 'object' ? req.body : {},
    user_id: (req as any).user_id ?? null,
    auth_type: (req as any).auth_type ?? null,
    params: req.params as Record<string, string>,
    remote_addr: req.socket?.remoteAddress ?? '',
    authenticated: (req as any).authenticated ?? false,
  };
}

/** Wraps a controller method into an Express handler, applying the PHP response convention. */
export function handle(fn: (ctx: Ctx) => Promise<ControllerResult> | ControllerResult) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      const result = await fn(buildCtx(req));
      // http_headers: extra HTTP headers a controller asks for (e.g. Cache-Control: no-store on a secret);
      // `http_headers`, not `headers`: some JSON bodies carry a `headers` field of their own (PHP index.php).
      const { status_code = 200, http_headers, ...body } = result;
      res.status(status_code);
      for (const [name, value] of Object.entries((http_headers ?? {}) as Record<string, string>)) res.setHeader(name, value);
      res.json(body);
    } catch (e: any) {
      if (e instanceof CopilotChoiceUnknownError) {
        // The user's GitHub Copilot choice could not be read: refused (503), never sent with provider keys.
        console.error('[controller error] Copilot choice unknown: ' + ((e.cause as any)?.message ?? ''));
        const { status_code, ...body } = e.response();
        res.status(status_code).json(body);
        return;
      }
      console.error('[controller error]', e);
      res.status(500).json({ success: false, error: e?.message ?? 'Internal error' });
    }
  };
}
