import type { Response } from 'express';

/**
 * The app-wide error body, the same one GlobalExceptionFilter writes:
 * { statusCode, message: string[], correlationId? }. For middleware that has to
 * answer before Nest's exception filters run.
 */
export function sendErrorResponse(res: Response, status: number, message: string | string[], retryAfterSeconds?: number): void {
  if (res.headersSent) return;
  const correlationId = (res.req as { correlationId?: string } | undefined)?.correlationId;
  if (retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(retryAfterSeconds))));
  res.status(status).json({
    statusCode: status,
    message: Array.isArray(message) ? message : [message],
    ...(correlationId && { correlationId }),
  });
}

/** Implemented by HttpExceptions that should carry a Retry-After header (seconds). */
export interface RetryAfterCarrier {
  retryAfterSeconds?: number;
}
