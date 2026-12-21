import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Knex } from 'knex';
import type { Request } from 'express';
import { KNEX_CONNECTION } from '@/database/database.module';
import { describeError } from '@/common/utils/log-safe.util';
import { ContactHttpError } from './contact.http';
import { ContactRateLimiter, emailRules, globalRules, ipRules } from './contact-rate-limiter.service';
import { newContactMessageId, parseIdempotencyKey, payloadHash, validateContactBody } from './contact.validation';

export interface ContactReceipt {
  id: string;
  status: 'accepted';
}

/** The configured support inbox(es), comma separated. Empty means intake is off. */
export function supportInboxes(): string[] {
  return (process.env.CONTACT_SUPPORT_EMAIL ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

@Injectable()
export class ContactService {
  private readonly logger = new Logger(ContactService.name);

  constructor(
    @Inject(KNEX_CONNECTION) private readonly knex: Knex,
    private readonly configService: ConfigService,
    private readonly rateLimiter: ContactRateLimiter,
  ) {}

  intakeEnabled(): boolean {
    return process.env.CONTACT_INTAKE_ENABLED !== 'false' && supportInboxes().length > 0;
  }

  /**
   * Validates and durably records one submission, or returns the original
   * receipt for an identical retry. Throws ContactHttpError for every
   * documented failure.
   */
  async submit(req: Request): Promise<{ receipt: ContactReceipt; created: boolean }> {
    if (!this.intakeEnabled()) throw new ContactHttpError(503, 'CONTACT_UNAVAILABLE');

    const ip = this.rateLimiter.clientIp(req);
    const ipRetry = await this.guardDb(() => this.rateLimiter.hit(`ip:${ip}`, ipRules()));
    if (ipRetry !== null) {
      this.logger.warn('Contact intake throttled: per-client limit');
      throw new ContactHttpError(429, 'CONTACT_RATE_LIMITED', undefined, ipRetry);
    }

    const key = parseIdempotencyKey(req.headers['idempotency-key']);
    if (!key) throw new ContactHttpError(400, 'INVALID_CONTACT_REQUEST');

    const validated = validateContactBody(req.body);
    if (!validated.ok) throw new ContactHttpError(400, 'INVALID_CONTACT_FIELDS', validated.fieldErrors);
    const submission = validated.value;
    const hash = payloadHash(submission);

    const existing = await this.guardDb(() => this.findByKey(key));
    if (existing) return { receipt: this.replay(existing, hash), created: false };

    // Insert and count against the sender and global limits in one
    // transaction. A concurrent request with the same key blocks on the unique
    // index until this commits (then replays the receipt) or rolls back on a
    // 429 (then tries for itself), so duplicates never consume the limits.
    const id = newContactMessageId();
    const outcome = await this.guardDb(() =>
      this.knex.transaction(async (trx) => {
        const inserted = await trx('contact_messages')
          .insert({
            id,
            idempotency_key: key,
            payload_hash: hash,
            first_name: submission.firstName,
            last_name: submission.lastName,
            email: submission.email,
            contacting_as: submission.contactingAs,
            message: submission.message,
            channel: typeof req.headers.origin === 'string' ? 'web' : 'native',
            ip_hash: this.rateLimiter.hash(`ip:${ip}`),
            delivery_status: 'pending',
          })
          .onConflict('idempotency_key')
          .ignore()
          .returning('id');
        if (inserted.length === 0) return { duplicate: true as const };

        const emailRetry = await this.rateLimiter.hit(`email:${submission.email.toLowerCase()}`, emailRules(), trx);
        const retry = emailRetry ?? (await this.rateLimiter.hit('global', globalRules(), trx));
        if (retry !== null) {
          this.logger.warn(`Contact intake throttled: ${emailRetry !== null ? 'per-sender' : 'global'} limit`);
          throw new ContactHttpError(429, 'CONTACT_RATE_LIMITED', undefined, retry);
        }
        return { duplicate: false as const };
      }),
    );

    if (outcome.duplicate) {
      const winner = await this.guardDb(() => this.findByKey(key));
      if (!winner) throw new ContactHttpError(503, 'CONTACT_UNAVAILABLE');
      return { receipt: this.replay(winner, hash), created: false };
    }

    this.logger.log(`Contact message accepted id=${id} role=${submission.contactingAs}`);
    return { receipt: { id, status: 'accepted' }, created: true };
  }

  private findByKey(key: string): Promise<{ id: string; payload_hash: string } | undefined> {
    return this.knex('contact_messages').where('idempotency_key', key).first('id', 'payload_hash');
  }

  private replay(row: { id: string; payload_hash: string }, hash: string): ContactReceipt {
    if (row.payload_hash !== hash) throw new ContactHttpError(409, 'CONTACT_IDEMPOTENCY_CONFLICT');
    return { id: row.id, status: 'accepted' };
  }

  /** Any database failure on the public path becomes a documented 503. */
  private async guardDb<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ContactHttpError) throw err;
      this.logger.error(`Contact intake storage failed: ${describeError(err)}`);
      throw new ContactHttpError(503, 'CONTACT_UNAVAILABLE');
    }
  }
}
