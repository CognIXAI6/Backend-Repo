import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Knex } from 'knex';
import { createHmac } from 'crypto';
import type { Request } from 'express';
import { KNEX_CONNECTION } from '@/database/database.module';

export interface RateRule {
  /** Bucket family, part of the stored key. */
  name: string;
  limit: number;
  windowSeconds: number;
}

function intEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** Every POST from one client IP, valid or not. */
export const ipRules = (): RateRule[] => [
  { name: 'ip10m', limit: intEnv('CONTACT_RATE_IP_10M', 10), windowSeconds: 600 },
  { name: 'ipday', limit: intEnv('CONTACT_RATE_IP_DAY', 50), windowSeconds: 86_400 },
];
/** New submissions from one email address. */
export const emailRules = (): RateRule[] => [
  { name: 'email1h', limit: intEnv('CONTACT_RATE_EMAIL_HOUR', 5), windowSeconds: 3600 },
];
/** New submissions overall, so a flood cannot bury the support inbox. */
export const globalRules = (): RateRule[] => [
  { name: 'global1h', limit: intEnv('CONTACT_RATE_GLOBAL_HOUR', 300), windowSeconds: 3600 },
];

/**
 * Fixed-window counters in Postgres, shared by every API worker. Identifiers
 * are HMAC'd so the table holds no IP or email address.
 */
@Injectable()
export class ContactRateLimiter {
  constructor(
    @Inject(KNEX_CONNECTION) private readonly knex: Knex,
    private readonly configService: ConfigService,
  ) {}

  hash(value: string): string {
    const secret =
      process.env.CONTACT_HASH_SECRET || this.configService.get<string>('jwt.secret') || 'contact-rate-limit';
    return createHmac('sha256', secret).update(value).digest('hex');
  }

  /**
   * The client IP. Behind nginx the right-most X-Forwarded-For entry is the one
   * nginx itself appended; CONTACT_TRUSTED_PROXY_HOPS says how many proxies sit
   * in front (each appends one entry), so client-supplied entries are ignored.
   */
  clientIp(req: Request): string {
    const hops = Math.max(0, Number.parseInt(process.env.CONTACT_TRUSTED_PROXY_HOPS ?? '1', 10) || 0);
    const header = req.headers['x-forwarded-for'];
    const raw = Array.isArray(header) ? header.join(',') : header;
    if (hops > 0 && raw) {
      const parts = raw.split(',').map((p) => p.trim()).filter(Boolean);
      const picked = parts[Math.max(0, parts.length - hops)];
      if (picked) return picked;
    }
    return req.socket?.remoteAddress ?? 'unknown';
  }

  /**
   * Counts one hit against each rule for this identifier. Returns the seconds
   * until the tightest exhausted window reopens, or null when under every limit.
   */
  async hit(identifier: string, rules: RateRule[], db: Knex | Knex.Transaction = this.knex, now = new Date()): Promise<number | null> {
    const id = this.hash(identifier);
    let retryAfter: number | null = null;
    for (const rule of rules) {
      const result = await db.raw(
        `INSERT INTO contact_rate_limits (key, window_start, count)
         VALUES (?, ?, 1)
         ON CONFLICT (key) DO UPDATE SET
           count = CASE WHEN contact_rate_limits.window_start <= ?::timestamptz - (? * interval '1 second')
                        THEN 1 ELSE contact_rate_limits.count + 1 END,
           window_start = CASE WHEN contact_rate_limits.window_start <= ?::timestamptz - (? * interval '1 second')
                        THEN EXCLUDED.window_start ELSE contact_rate_limits.window_start END
         RETURNING count, window_start`,
        [`${rule.name}:${id}`, now, now, rule.windowSeconds, now, rule.windowSeconds],
      );
      const row = result.rows[0] as { count: number; window_start: Date };
      if (row.count > rule.limit) {
        const reopens = (new Date(row.window_start).getTime() + rule.windowSeconds * 1000 - now.getTime()) / 1000;
        retryAfter = Math.max(retryAfter ?? 0, Math.max(1, Math.ceil(reopens)));
      }
    }
    return retryAfter;
  }

  async purgeExpired(olderThanSeconds = 2 * 86_400): Promise<number> {
    return this.knex('contact_rate_limits')
      .where('window_start', '<', new Date(Date.now() - olderThanSeconds * 1000))
      .delete();
  }
}
