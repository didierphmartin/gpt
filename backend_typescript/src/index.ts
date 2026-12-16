import express, { Request, Response, NextFunction } from 'express';
import { initFileLogging } from './Services/Logger';
import { config } from './config/env';
import { MiddlewareProcessor } from './Middleware/MiddlewareProcessor';
import { router } from './routes';
import { routeMiss } from './Support/RouteMiss';
import { jsonBody } from './Support/JsonBody';

// Mirror all console output into a log file (the Node equivalent of PHP's error_log).
// File: backend_typescript/logs/backend.log. All request handling happens after this,
// so every request, provider call, and error is captured.
initFileLogging();

// PHP runs each request in its own process, so one request's fatal error never takes down the
// server. Node is a single shared process: an unhandled promise rejection or uncaught exception
// (e.g. a workflow branch that rejects before it's awaited) would otherwise kill the whole server
// and make every in-flight + subsequent request fail with "Failed to fetch". Log and keep serving.
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
});

const app = express();
app.disable('x-powered-by');

const middleware = new MiddlewareProcessor();

// CORS first (also short-circuits OPTIONS with 204).
app.use(middleware.cors.handle);

// Body parser that mirrors PHP (JSON, empty/invalid → {}), capped at PHP's post_max_size: see Support/JsonBody.
app.use(jsonBody());

// Sign-in routes of an edition without sign-in do not exist (404, before auth).
app.use(middleware.closed);

// Global auth (JWT + uak_ app keys) with the edition's public-routes allowlist.
app.use(middleware.auth.handle);

// Routes.
app.use(router);

// 405 / 404 — matches index.php's route-miss envelopes.
app.use(routeMiss(router));

// Fallback error handler.
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[app error]', err);
  res.status(500).json({ success: false, error: err?.message ?? 'Internal error' });
});

// This machine only unless BACKEND_HOST says otherwise (see config.host). Docker sets BACKEND_HOST=0.0.0.0: inside a
// container the published port (127.0.0.1:3001 by default) is what decides who can reach it.
app.listen(config.port, config.host, () => {
  console.log(`[gpt-backend-ts] listening on http://${config.host}:${config.port}`);
});
