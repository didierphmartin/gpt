import { Request, Response, NextFunction } from 'express';

/**
 * PHP's post_max_size in the Docker image and backend/.htaccess (60M), also multer's per-file cap here. Skill imports
 * carry whole files as base64 inside the JSON, so this stays as large as PHP accepts.
 */
export const MAX_BODY_BYTES = 60 * 1024 * 1024;

/**
 * Body parser that mirrors PHP: always attempt JSON, empty/invalid → {} (never 500). Skips multipart/form-data so
 * multer reads the raw stream on those routes.
 *
 * It runs before sign-in and every request shares this one process, so the body is capped: past maxBytes the request
 * is answered 413 and the rest is not kept. Without a cap one anonymous request could fill the memory and stop the
 * backend for everyone.
 */
export function jsonBody(maxBytes: number = MAX_BODY_BYTES) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const ct = String(req.headers['content-type'] ?? '');
    if (ct.includes('multipart/form-data')) {
      next();
      return;
    }
    const declared = Number(req.headers['content-length'] ?? 0);
    if (declared > maxBytes) {
      tooLarge(req, res);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      size += chunk.length;
      if (size > maxBytes) {
        refused = true;
        chunks.length = 0;
        tooLarge(req, res);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (refused) return;
      const data = Buffer.concat(chunks).toString('utf8');
      (req as any).raw_body = data;
      try {
        req.body = data ? JSON.parse(data) : {};
      } catch {
        req.body = {};
      }
      next();
    });
    req.on('error', () => {
      if (refused) return;
      req.body = {};
      next();
    });
  };
}

function tooLarge(req: Request, res: Response): void {
  res.status(413).set('Connection', 'close').json({ success: false, error: 'Request body too large' });
  req.resume(); // drain the rest without keeping it
}
