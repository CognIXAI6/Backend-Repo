import { Inject, Injectable, Logger } from '@nestjs/common';
import { Knex } from 'knex';
import { randomBytes } from 'crypto';
import type { Request } from 'express';
import { KNEX_CONNECTION } from '@/database/database.module';
import { describeError } from '@/common/utils/log-safe.util';
import { parseIdempotencyKey } from '@/modules/contact/contact.validation';
import { ExportHttpError, isEmptyJsonObject } from './account-export.http';

export type ExportStatus = 'queued' | 'processing' | 'ready' | 'failed' | 'expired';

export interface ExportView {
  id: string;
  status: ExportStatus;
  createdAt: string;
  expiresAt: string | null;
}

export interface DataExportRow {
  id: string;
  user_id: string;
  idempotency_key: string | null;
  status: ExportStatus;
  attempts: number;
  created_at: Date;
  expires_at: Date | null;
}

function intEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const exportSettings = () => ({
  /** New exports one account may request in a rolling 24 hours. Replays do not count. */
  perDay: intEnv('ACCOUNT_EXPORT_RATE_PER_DAY', 5),
  /** How long a ready archive can be downloaded. */
  archiveTtlHours: intEnv('ACCOUNT_EXPORT_ARCHIVE_TTL_HOURS', 168),
  /** How long expired and failed job details stay readable before they are purged. */
  retentionDays: intEnv('ACCOUNT_EXPORT_RETENTION_DAYS', 30),
  maxAttempts: intEnv('ACCOUNT_EXPORT_MAX_ATTEMPTS', 3),
  maxArchiveBytes: intEnv('ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES', 250 * 1024 * 1024),
});

const REPLAY_WINDOW_HOURS = 24;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** exp_ + a 26 character ULID-style id: time ordered, opaque, unguessable. */
export function newExportId(now = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = randomBytes(16);
  let rand = '';
  for (let i = 0; i < 16; i++) rand += CROCKFORD[bytes[i] % 32];
  return `exp_${time}${rand}`;
}

/** The public view. A ready archive past its expiry reads as expired before the sweep catches up. */
export function toView(row: Pick<DataExportRow, 'id' | 'status' | 'created_at' | 'expires_at'>, now = new Date()): ExportView {
  const expired = row.status === 'expired' || (row.status === 'ready' && !!row.expires_at && new Date(row.expires_at) <= now);
  return {
    id: row.id,
    status: expired ? 'expired' : row.status,
    createdAt: new Date(row.created_at).toISOString(),
    expiresAt: expired || row.status === 'ready' ? (row.expires_at ? new Date(row.expires_at).toISOString() : null) : null,
  };
}

@Injectable()
export class AccountExportService {
  private readonly logger = new Logger(AccountExportService.name);

  constructor(@Inject(KNEX_CONNECTION) private readonly knex: Knex) {}

  /**
   * Records and queues an export for the signed-in account, or returns the
   * existing job for a replayed key. A per-account advisory lock serialises
   * concurrent requests, so duplicates with one key create one job and the
   * daily limit cannot be raced past.
   */
  async request(userId: string, req: Request): Promise<{ view: ExportView; created: boolean }> {
    const key = parseIdempotencyKey(req.headers['idempotency-key']);
    const hasBody = Number(req.headers['content-length'] ?? 0) > 0 || !!req.headers['transfer-encoding'];
    const isJson = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
    if (!key || (hasBody && !isJson) || !isEmptyJsonObject(req.body)) {
      throw new ExportHttpError(400, 'INVALID_EXPORT_REQUEST');
    }
    const settings = exportSettings();

    const result = await this.guardDb(() =>
      this.knex.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`data-export:${userId}`]);

        const prior: DataExportRow | undefined = await trx('data_exports')
          .where({ user_id: userId, idempotency_key: key })
          .first();
        if (prior) {
          const ageMs = Date.now() - new Date(prior.created_at).getTime();
          if (ageMs < REPLAY_WINDOW_HOURS * 3600_000) return { row: prior, created: false };
          // Outside the replay window the key is free again.
          await trx('data_exports').where('id', prior.id).update({ idempotency_key: null });
        }

        const recent = await trx('data_exports')
          .where('user_id', userId)
          .andWhere('created_at', '>', trx.raw(`now() - interval '24 hours'`))
          .orderBy('created_at', 'asc')
          .select('created_at');
        if (recent.length >= settings.perDay) {
          const reopens = new Date(recent[recent.length - settings.perDay].created_at).getTime() + 24 * 3600_000;
          throw new ExportHttpError(429, 'EXPORT_RATE_LIMITED', (reopens - Date.now()) / 1000);
        }

        const [row] = await trx('data_exports')
          .insert({ id: newExportId(), user_id: userId, idempotency_key: key, status: 'queued' })
          .returning('*');
        return { row: row as DataExportRow, created: true };
      }),
    );

    if (result.created) this.logger.log(`Account export queued id=${result.row.id}`);
    else this.logger.log(`Account export request replayed id=${result.row.id}`);
    return { view: toView(result.row), created: result.created };
  }

  async get(userId: string, id: string): Promise<ExportView> {
    return toView(await this.findOwned(userId, id));
  }

  /** The archive bytes, only for the owner and only while ready and unexpired. */
  async archive(userId: string, id: string): Promise<Buffer> {
    const row = await this.findOwned(userId, id);
    const view = toView(row);
    if (view.status === 'expired') throw new ExportHttpError(410, 'EXPORT_EXPIRED');
    if (view.status !== 'ready') throw new ExportHttpError(409, 'EXPORT_NOT_READY');
    const archive = await this.guardDb(() =>
      this.knex('data_export_archives as a')
        .join('data_exports as e', 'e.id', 'a.export_id')
        .where({ 'a.export_id': row.id, 'e.user_id': userId, 'e.status': 'ready' })
        .andWhere('e.expires_at', '>', this.knex.raw('now()'))
        .first('a.content'),
    );
    // Swept between the two reads.
    if (!archive) throw new ExportHttpError(410, 'EXPORT_EXPIRED');
    this.logger.log(`Account export downloaded id=${row.id}`);
    return archive.content as Buffer;
  }

  /** Unknown ids and other accounts' ids are indistinguishable: both 404. */
  private async findOwned(userId: string, id: string): Promise<DataExportRow> {
    if (typeof id !== 'string' || id.length > 64) throw new ExportHttpError(404, 'EXPORT_NOT_FOUND');
    const row = await this.guardDb(() => this.knex('data_exports').where({ id, user_id: userId }).first());
    if (!row) throw new ExportHttpError(404, 'EXPORT_NOT_FOUND');
    return row;
  }

  private async guardDb<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ExportHttpError) throw err;
      this.logger.error(`Account export storage failed: ${describeError(err)}`);
      throw new ExportHttpError(503, 'EXPORT_UNAVAILABLE');
    }
  }
}
