import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression, Interval } from '@nestjs/schedule';
import { Knex } from 'knex';
import * as Sentry from '@sentry/nestjs';
import { KNEX_CONNECTION } from '@/database/database.module';
import { EmailService } from '@/modules/email/email.service';
import { describeError } from '@/common/utils/log-safe.util';
import { supportInboxes } from './contact.service';
import { ContactRateLimiter } from './contact-rate-limiter.service';

export const CONTACT_DELIVERY_MAX_ATTEMPTS = Math.max(
  1,
  Number.parseInt(process.env.CONTACT_DELIVERY_MAX_ATTEMPTS ?? '8', 10) || 8,
);
const LEASE_MS = 2 * 60_000;
const BATCH_SIZE = 10;

/** Wait before attempt n+1 after n failed attempts: 30s, 1m, 2m ... capped at 30m. */
export function deliveryBackoffMs(failedAttempts: number): number {
  return Math.min(30 * 60_000, 30_000 * 2 ** Math.max(0, failedAttempts - 1));
}

const ROLE_LABEL: Record<string, string> = {
  individual: 'Individual',
  business: 'Business',
  partner: 'Partner',
  other: 'Other',
};

export interface ContactMessageRow {
  id: string;
  first_name: string;
  last_name: string;
  email: string;
  contacting_as: string;
  message: string;
  channel: string;
  created_at: Date;
  delivery_attempts: number;
}

/** The plain-text email support receives. The sender's text is never rendered as HTML. */
export function buildSupportEmail(row: ContactMessageRow) {
  const role = ROLE_LABEL[row.contacting_as] ?? row.contacting_as;
  const name = `${row.first_name} ${row.last_name}`;
  return {
    subject: `Contact form: ${name} (${role}) [${row.id}]`,
    text: [
      `New Contact Us message (${row.id})`,
      '',
      `Name: ${name}`,
      `Email: ${row.email}`,
      `Contacting as: ${role}`,
      `Sent from: ${row.channel === 'web' ? 'Web' : 'Mobile app'}`,
      `Received: ${new Date(row.created_at).toISOString()}`,
      '',
      'Message:',
      row.message,
      '',
      '---',
      'Reply to this email to answer the sender directly.',
    ].join('\n'),
  };
}

/**
 * Delivers accepted contact messages to the support inbox: an outbox drained by
 * every API worker. Rows are claimed with SKIP LOCKED and a lease, so only one
 * worker sends a given message at a time, and the Resend idempotency key
 * (derived from the message id) stops a duplicate email even if a worker dies
 * after sending but before recording it. Transient failures retry with
 * backoff; after CONTACT_DELIVERY_MAX_ATTEMPTS the row is marked failed, which
 * the ops monitor reports and admins can retry or resolve.
 */
@Injectable()
export class ContactDeliveryService {
  private readonly logger = new Logger(ContactDeliveryService.name);
  private running = false;
  private rerun = false;

  constructor(
    @Inject(KNEX_CONNECTION) private readonly knex: Knex,
    private readonly emailService: EmailService,
    private readonly rateLimiter: ContactRateLimiter,
  ) {}

  private enabled(): boolean {
    return process.env.CONTACT_DELIVERY_ENABLED !== 'false';
  }

  /** Starts a delivery pass soon, without holding up the request that called it. */
  kick(): void {
    if (!this.enabled()) return;
    setImmediate(() => void this.drain());
  }

  @Interval(Number.parseInt(process.env.CONTACT_DELIVERY_POLL_MS || '15000', 10))
  async poll(): Promise<void> {
    if (!this.enabled()) return;
    await this.drain();
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'contact-rate-limit-cleanup' })
  async purgeRateLimits(): Promise<void> {
    try {
      await this.rateLimiter.purgeExpired();
    } catch (err) {
      this.logger.warn(`Contact rate limit cleanup failed: ${describeError(err)}`);
    }
  }

  /** Claims and sends due messages until none are left. Safe to call concurrently. */
  async drain(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.rerun = false;
        const claimed = await this.claim();
        for (const row of claimed) await this.deliver(row);
        if (claimed.length === BATCH_SIZE) this.rerun = true;
      } while (this.rerun);
    } catch (err) {
      this.logger.error(`Contact delivery pass failed: ${describeError(err)}`);
    } finally {
      this.running = false;
    }
  }

  async claim(): Promise<ContactMessageRow[]> {
    // Compare against the database clock: next_attempt_at defaults to now() on
    // insert, and a JS Date (millisecond precision) can sort just before it.
    return this.knex.transaction(async (trx): Promise<ContactMessageRow[]> => {
      const now = trx.raw('now()');
      const rows = await trx('contact_messages')
        .where((q) => q.where('delivery_status', 'pending').andWhere('next_attempt_at', '<=', now))
        .orWhere((q) => q.where('delivery_status', 'sending').andWhere('lease_expires_at', '<', now))
        .orderBy('next_attempt_at', 'asc')
        .limit(BATCH_SIZE)
        .forUpdate()
        .skipLocked()
        .select('id');
      const ids = rows.map((r: { id: string }) => r.id);
      if (!ids.length) return [];
      return trx('contact_messages')
        .whereIn('id', ids)
        .update({
          delivery_status: 'sending',
          lease_expires_at: trx.raw(`now() + interval '${LEASE_MS / 1000} seconds'`),
          delivery_attempts: trx.raw('delivery_attempts + 1'),
          updated_at: trx.raw('now()'),
        })
        .returning([
          'id',
          'first_name',
          'last_name',
          'email',
          'contacting_as',
          'message',
          'channel',
          'created_at',
          'delivery_attempts',
        ]);
    });
  }

  async deliver(row: ContactMessageRow): Promise<void> {
    const inboxes = supportInboxes();
    // Only update the row while this worker still holds the claim it made.
    const mine = () =>
      this.knex('contact_messages')
        .where({ id: row.id, delivery_status: 'sending', delivery_attempts: row.delivery_attempts });

    try {
      if (!inboxes.length) throw Object.assign(new Error('No support inbox configured'), { code: 'no_support_inbox' });
      const email = buildSupportEmail(row);
      const providerId = await this.emailService.sendEmail({
        to: inboxes,
        subject: email.subject,
        text: email.text,
        replyTo: row.email,
        headers: { 'X-Entity-Ref-ID': row.id },
        idempotencyKey: `contact-message/${row.id}`,
      });
      await mine().update({
        delivery_status: 'delivered',
        delivered_at: new Date(),
        provider_message_id: providerId ?? null,
        lease_expires_at: null,
        last_error_code: null,
        updated_at: new Date(),
      });
      this.logger.log(`Contact message delivered id=${row.id} attempt=${row.delivery_attempts}`);
    } catch (err) {
      const code = errorCode(err);
      const exhausted = row.delivery_attempts >= CONTACT_DELIVERY_MAX_ATTEMPTS;
      await mine()
        .update({
          delivery_status: exhausted ? 'failed' : 'pending',
          next_attempt_at: new Date(Date.now() + deliveryBackoffMs(row.delivery_attempts)),
          lease_expires_at: null,
          last_error_code: code,
          updated_at: new Date(),
        })
        .catch((e) => this.logger.error(`Could not record contact delivery failure id=${row.id}: ${describeError(e)}`));

      if (exhausted) {
        this.logger.error(`Contact message delivery exhausted id=${row.id} attempts=${row.delivery_attempts} reason=${code}`);
        Sentry.withScope((scope) => {
          scope.setTag('source', 'contact_delivery');
          scope.setTag('contact_message_id', row.id);
          scope.setContext('delivery', { attempts: row.delivery_attempts, reason: code });
          Sentry.captureMessage('[contact] Contact message delivery failed after all retries', 'error');
        });
      } else {
        this.logger.warn(
          `Contact message delivery failed id=${row.id} attempt=${row.delivery_attempts} reason=${code}; will retry`,
        );
      }
    }
  }
}

/** A short, log-safe reason: the provider's code/status, never its message text. */
function errorCode(err: unknown): string {
  const e = err as { code?: unknown; statusCode?: unknown; status?: unknown; name?: unknown };
  const parts = [e.code, e.statusCode ?? e.status].filter((v) => typeof v === 'string' || typeof v === 'number');
  const raw = parts.length ? parts.join(':') : typeof e.name === 'string' ? e.name : 'error';
  return String(raw).replace(/[^A-Za-z0-9_:.-]/g, '').slice(0, 64) || 'error';
}
