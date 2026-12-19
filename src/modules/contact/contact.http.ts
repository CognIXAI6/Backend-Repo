import { HttpException } from '@nestjs/common';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { sendErrorResponse } from '@/common/utils/error-response.util';
import { CONTACT_BODY_LIMIT_BYTES, ContactFieldErrors } from './contact.validation';

export type ContactErrorCode =
  | 'INVALID_CONTACT_REQUEST'
  | 'CONTACT_REQUEST_TOO_LARGE'
  | 'UNSUPPORTED_CONTENT_TYPE'
  | 'INVALID_CONTACT_FIELDS'
  | 'CONTACT_IDEMPOTENCY_CONFLICT'
  | 'CONTACT_RATE_LIMITED'
  | 'CONTACT_UNAVAILABLE'
  | 'CONTACT_ORIGIN_NOT_ALLOWED';

const CONTACT_ERROR_MESSAGES: Record<ContactErrorCode, string> = {
  INVALID_CONTACT_REQUEST: 'Send a JSON object with a UUID v4 Idempotency-Key header.',
  CONTACT_REQUEST_TOO_LARGE: 'Request body is too large.',
  UNSUPPORTED_CONTENT_TYPE: 'Content-Type must be application/json.',
  INVALID_CONTACT_FIELDS: 'Check the highlighted fields.',
  CONTACT_IDEMPOTENCY_CONFLICT: 'This Idempotency-Key was already used for a different message.',
  CONTACT_RATE_LIMITED: 'Too many messages. Please try again later.',
  CONTACT_UNAVAILABLE: 'The contact form is temporarily unavailable. Please try again later.',
  CONTACT_ORIGIN_NOT_ALLOWED: 'Origin not allowed.',
};

/**
 * A contact endpoint failure. A standard HttpException, so the app-wide filter
 * answers it in the usual { statusCode, message[], correlationId } shape; field
 * problems become the message list, like ValidationPipe errors. `code` is kept
 * for logs and tests only.
 */
export class ContactHttpError extends HttpException {
  constructor(
    status: number,
    readonly code: ContactErrorCode,
    readonly fieldErrors?: ContactFieldErrors,
    readonly retryAfterSeconds?: number,
  ) {
    const fields = fieldErrors ? Object.values(fieldErrors) : [];
    super({ statusCode: status, message: fields.length ? fields : [CONTACT_ERROR_MESSAGES[code]] }, status);
    this.name = 'ContactHttpError';
  }
}

/** Answers from the intake middleware, before Nest's filters run, in the same shape. */
export function sendContactError(res: Response, err: ContactHttpError): void {
  if (res.headersSent) return;
  res.setHeader('Cache-Control', 'no-store');
  sendErrorResponse(res, err.getStatus(), (err.getResponse() as { message: string[] }).message, err.retryAfterSeconds);
}

export interface ContactIntakeOptions {
  /** Full request path, e.g. /api/v1/contact/messages. */
  path: string;
  /** Browser origins allowed to call the endpoint. */
  allowedOrigins: string[];
  bodyLimitBytes?: number;
}

/** Marks a request this middleware already parsed, for the CORS delegate and the controller. */
export const CONTACT_INTAKE_FLAG = '__contactIntake';

export function isContactIntakePath(req: Request, path: string): boolean {
  const p = (req.path || req.url.split('?')[0]).replace(/\/+$/, '');
  return p === path;
}

/**
 * Runs ahead of the app-wide CORS and JSON body parser for the contact
 * endpoint only, so it can answer with the contract's status codes and error
 * bodies: its own CORS (no credentials), 415 for non-JSON, 413 past the size
 * limit, 400 for unreadable JSON. It reads the body itself and marks it parsed
 * so the global parsers (15 MB limit, generic error shape) skip it.
 */
export function createContactIntakeMiddleware(opts: ContactIntakeOptions): RequestHandler {
  const path = opts.path.replace(/\/+$/, '');
  const allowed = new Set(opts.allowedOrigins.map((o) => o.replace(/\/+$/, '')));
  const limit = opts.bodyLimitBytes ?? CONTACT_BODY_LIMIT_BYTES;

  return (req: Request, res: Response, next: NextFunction) => {
    if (!isContactIntakePath(req, path)) return next();
    if (req.method !== 'POST' && req.method !== 'OPTIONS') return next();

    (req as any)[CONTACT_INTAKE_FLAG] = true;
    res.setHeader('Vary', 'Origin');

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const originAllowed = origin !== undefined && allowed.has(origin);
    if (originAllowed) res.setHeader('Access-Control-Allow-Origin', origin!);

    if (req.method === 'OPTIONS') {
      if (!originAllowed) {
        sendContactError(res, new ContactHttpError(403, 'CONTACT_ORIGIN_NOT_ALLOWED'));
        return;
      }
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return;
    }

    // Native apps send no Origin. A browser origin outside the allowlist is refused outright.
    if (origin !== undefined && !originAllowed) {
      sendContactError(res, new ContactHttpError(403, 'CONTACT_ORIGIN_NOT_ALLOWED'));
      return;
    }

    const [mediaType, ...params] = String(req.headers['content-type'] ?? '').split(';');
    const charset = params
      .map((p) => p.trim().toLowerCase())
      .find((p) => p.startsWith('charset='))
      ?.slice('charset='.length)
      .replace(/"/g, '');
    if (mediaType.trim().toLowerCase() !== 'application/json' || (charset && charset !== 'utf-8' && charset !== 'utf8')) {
      sendContactError(res, new ContactHttpError(415, 'UNSUPPORTED_CONTENT_TYPE'));
      req.resume();
      return;
    }

    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) {
      res.setHeader('Connection', 'close');
      sendContactError(res, new ContactHttpError(413, 'CONTACT_REQUEST_TOO_LARGE'));
      req.resume();
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      fn();
    };

    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        finish(() => {
          res.setHeader('Connection', 'close');
          sendContactError(res, new ContactHttpError(413, 'CONTACT_REQUEST_TOO_LARGE'));
        });
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => finish(() => sendContactError(res, new ContactHttpError(400, 'INVALID_CONTACT_REQUEST'))));
    req.on('end', () =>
      finish(() => {
        const buf = Buffer.concat(chunks);
        let parsed: unknown;
        try {
          const text = decodeUtf8Strict(buf).replace(/^\uFEFF/, '');
          parsed = JSON.parse(text);
        } catch {
          sendContactError(res, new ContactHttpError(400, 'INVALID_CONTACT_REQUEST'));
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendContactError(res, new ContactHttpError(400, 'INVALID_CONTACT_REQUEST'));
          return;
        }
        (req as any).body = parsed;
        // body-parser skips requests that already carry a parsed body.
        (req as any)._body = true;
        next();
      }),
    );
  };
}

/** Throws on malformed UTF-8 instead of silently substituting U+FFFD. */
function decodeUtf8Strict(buf: Buffer): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(buf);
}
