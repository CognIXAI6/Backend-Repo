import { HttpException } from '@nestjs/common';

export type ExportErrorCode =
  | 'INVALID_EXPORT_REQUEST'
  | 'EXPORT_NOT_FOUND'
  | 'EXPORT_NOT_READY'
  | 'EXPORT_EXPIRED'
  | 'EXPORT_RATE_LIMITED'
  | 'EXPORT_UNAVAILABLE';

const EXPORT_ERROR_MESSAGES: Record<ExportErrorCode, string> = {
  INVALID_EXPORT_REQUEST: 'Send an empty JSON object with a UUID v4 Idempotency-Key header.',
  EXPORT_NOT_FOUND: 'Data export not found.',
  EXPORT_NOT_READY: 'This data export is not ready to download.',
  EXPORT_EXPIRED: 'This data export has expired. Request a new one.',
  EXPORT_RATE_LIMITED: 'Too many data export requests. Please try again later.',
  EXPORT_UNAVAILABLE: 'Data export is temporarily unavailable. Please try again later.',
};

/**
 * An account export failure. A standard HttpException, so the app-wide filter
 * answers it in the usual { statusCode, message[], correlationId } shape (and
 * sets Retry-After from retryAfterSeconds). `code` is for logs and tests only.
 */
export class ExportHttpError extends HttpException {
  constructor(
    status: number,
    readonly code: ExportErrorCode,
    readonly retryAfterSeconds?: number,
  ) {
    super({ statusCode: status, message: [EXPORT_ERROR_MESSAGES[code]] }, status);
    this.name = 'ExportHttpError';
  }
}

/** The contract accepts exactly an empty JSON object (an empty body parses to one). */
export function isEmptyJsonObject(body: unknown): boolean {
  if (body === undefined) return true;
  return !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body as object).length === 0;
}
