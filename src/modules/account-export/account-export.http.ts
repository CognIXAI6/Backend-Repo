import type { Request, Response, NextFunction, RequestHandler } from 'express';

export type ExportErrorCode =
  | 'INVALID_EXPORT_REQUEST'
  | 'UNAUTHENTICATED'
  | 'EXPORT_NOT_FOUND'
  | 'EXPORT_NOT_READY'
  | 'EXPORT_EXPIRED'
  | 'EXPORT_RATE_LIMITED'
  | 'EXPORT_UNAVAILABLE';

/** An error the account export endpoints return in their documented { code } shape. */
export class ExportHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: ExportErrorCode,
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
    this.name = 'ExportHttpError';
  }
}

export function sendExportError(res: Response, err: ExportHttpError): void {
  if (res.headersSent) return;
  res.removeHeader('Content-Disposition');
  res.setHeader('Cache-Control', 'no-store');
  if (err.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retryAfterSeconds))));
  res.status(err.status).json({ code: err.code });
}

/** Set on requests to the export routes, for the app-wide CORS delegate and the service. */
export const EXPORT_HTTP_FLAG = '__accountExport';
/** Set when a POST body could not be read as JSON; reported as 400 after authentication. */
export const EXPORT_BODY_INVALID = '__accountExportBodyInvalid';

export const EXPORT_BODY_LIMIT_BYTES = 1024;

export interface ExportHttpOptions {
  /** Collection path, e.g. /api/v1/account/data-exports. */
  basePath: string;
  allowedOrigins: string[];
}

export function matchExportPath(req: Request, basePath: string): boolean {
  const p = (req.path || req.url.split('?')[0]).replace(/\/+$/, '');
  if (p === basePath) return true;
  if (!p.startsWith(basePath + '/')) return false;
  const rest = p.slice(basePath.length + 1).split('/');
  return (rest.length === 1 && rest[0] !== '') || (rest.length === 2 && rest[0] !== '' && rest[1] === 'download');
}

/**
 * Runs ahead of the app-wide CORS and JSON parser for the export routes only:
 * answers preflight with exactly the methods and headers the contract allows,
 * puts matching CORS headers on every response (success and error), marks every
 * response no-store, and reads the small POST body itself so unreadable JSON
 * becomes INVALID_EXPORT_REQUEST instead of the generic parser error.
 */
export function createExportHttpMiddleware(opts: ExportHttpOptions): RequestHandler {
  const basePath = opts.basePath.replace(/\/+$/, '');
  const allowed = new Set(opts.allowedOrigins.map((o) => o.replace(/\/+$/, '')));

  return (req: Request, res: Response, next: NextFunction) => {
    if (!matchExportPath(req, basePath)) return next();
    (req as any)[EXPORT_HTTP_FLAG] = true;

    res.setHeader('Vary', 'Origin');
    res.setHeader('Cache-Control', 'no-store');
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin !== undefined && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Expose-Headers', 'Retry-After, Content-Disposition');
    }

    if (req.method === 'OPTIONS') {
      if (origin !== undefined && allowed.has(origin)) {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
        res.setHeader('Access-Control-Max-Age', '600');
      }
      res.status(204).end();
      return;
    }

    if (req.method !== 'POST') return next();

    const length = Number(req.headers['content-length'] ?? 0);
    const chunked = !!req.headers['transfer-encoding'];
    if (!chunked && (!Number.isFinite(length) || length === 0)) {
      (req as any).body = {};
      (req as any)._body = true;
      return next();
    }
    const mediaType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json' || length > EXPORT_BODY_LIMIT_BYTES) {
      (req as any)[EXPORT_BODY_INVALID] = true;
      (req as any).body = {};
      (req as any)._body = true;
      req.resume();
      return next();
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (invalid: boolean, body: unknown) => {
      if (done) return;
      done = true;
      if (invalid) (req as any)[EXPORT_BODY_INVALID] = true;
      (req as any).body = body;
      (req as any)._body = true;
      next();
    };
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > EXPORT_BODY_LIMIT_BYTES) {
        req.resume();
        finish(true, {});
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => finish(true, {}));
    req.on('end', () => {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)).replace(/^\uFEFF/, '');
        finish(false, JSON.parse(text));
      } catch {
        finish(true, {});
      }
    });
  };
}

/** The contract accepts exactly an empty JSON object. */
export function isEmptyJsonObject(body: unknown): boolean {
  return !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body as object).length === 0;
}
