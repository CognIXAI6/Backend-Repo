import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression, Interval } from '@nestjs/schedule';
import { Knex } from 'knex';
import { createHash } from 'crypto';
import * as Sentry from '@sentry/nestjs';
import { KNEX_CONNECTION } from '@/database/database.module';
import { describeError } from '@/common/utils/log-safe.util';
import { collectAccountExport } from './account-export.collector';
import { buildZip } from './zip-writer';
import { exportSettings } from './account-export.service';

const LEASE_MS = Number.parseInt(process.env.ACCOUNT_EXPORT_LEASE_MS || '', 10) || 10 * 60_000;

/** Wait before retry n+1 after n failed attempts: 1m, 2m, 4m ... capped at 30m. */
export function exportBackoffMs(failedAttempts: number): number {
  return Math.min(30 * 60_000, 60_000 * 2 ** Math.max(0, failedAttempts - 1));
}

interface ClaimedExport {
  id: string;
  user_id: string;
  attempts: number;
}

/** Errors that will not go away on retry. */
const PERMANENT = new Set(['account_unavailable', 'archive_too_large']);

/**
 * Generates queued account exports. Every API worker polls; a job is claimed
 * with SKIP LOCKED and a lease, so one worker builds a given archive at a time,
 * and a worker that dies mid-build loses its lease and the job is retried. The
 * archive and the ready status are written in one transaction, only while the
 * claim is still this worker's, so a job never has two archives.
 */
@Injectable()
export class AccountExportWorker {
  private readonly logger = new Logger(AccountExportWorker.name);
  private running = false;
  private rerun = false;

  constructor(@Inject(KNEX_CONNECTION) private readonly knex: Knex) {}

  private enabled(): boolean {
    return process.env.ACCOUNT_EXPORT_WORKER_ENABLED !== 'false';
  }

  kick(): void {
    if (!this.enabled()) return;
    setImmediate(() => void this.drain());
  }

  @Interval(Number.parseInt(process.env.ACCOUNT_EXPORT_POLL_MS || '15000', 10))
  async poll(): Promise<void> {
    if (!this.enabled()) return;
    await this.drain();
  }

  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'account-export-expiry' })
  async sweep(): Promise<void> {
    if (!this.enabled()) return;
    try {
      await this.expireArchives();
      await this.purgeOldJobs();
    } catch (err) {
      this.logger.warn(`Account export sweep failed: ${describeError(err)}`);
    }
  }

  async drain(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.rerun = false;
        const job = await this.claim();
        if (job) {
          await this.generate(job);
          this.rerun = true;
        }
      } while (this.rerun);
    } catch (err) {
      this.logger.error(`Account export pass failed: ${describeError(err)}`);
    } finally {
      this.running = false;
    }
  }

  /** Claims one due job (archives are built one at a time per worker to bound memory). */
  async claim(): Promise<ClaimedExport | null> {
    return this.knex.transaction(async (trx) => {
      const now = trx.raw('now()');
      const row = await trx('data_exports')
        .where((q) => q.where('status', 'queued').andWhere('next_attempt_at', '<=', now))
        .orWhere((q) => q.where('status', 'processing').andWhere('lease_expires_at', '<', now))
        .orderBy('next_attempt_at', 'asc')
        .limit(1)
        .forUpdate()
        .skipLocked()
        .first('id');
      if (!row) return null;
      const [claimed] = await trx('data_exports')
        .where('id', row.id)
        .update({
          status: 'processing',
          attempts: trx.raw('attempts + 1'),
          lease_expires_at: trx.raw(`now() + interval '${Math.ceil(LEASE_MS / 1000)} seconds'`),
          started_at: trx.raw('coalesce(started_at, now())'),
          updated_at: trx.raw('now()'),
        })
        .returning(['id', 'user_id', 'attempts']);
      return claimed as ClaimedExport;
    });
  }

  async generate(job: ClaimedExport): Promise<void> {
    const settings = exportSettings();
    const mine = (db: Knex | Knex.Transaction) =>
      db('data_exports').where({ id: job.id, status: 'processing', attempts: job.attempts });

    try {
      const generatedAt = new Date();
      const entries = await collectAccountExport(this.knex, job.user_id, job.id, generatedAt);
      const zip = buildZip(entries, generatedAt);
      if (zip.length > settings.maxArchiveBytes) {
        throw Object.assign(new Error('Archive too large'), { code: 'archive_too_large' });
      }
      const sha256 = createHash('sha256').update(zip).digest('hex');

      const stored = await this.knex.transaction(async (trx) => {
        const updated = await mine(trx).update({
          status: 'ready',
          completed_at: trx.raw('now()'),
          expires_at: trx.raw(`now() + interval '${settings.archiveTtlHours} hours'`),
          lease_expires_at: null,
          last_error_code: null,
          archive_bytes: zip.length,
          updated_at: trx.raw('now()'),
        });
        if (updated !== 1) return false;
        await trx('data_export_archives')
          .insert({ export_id: job.id, content: zip, byte_size: zip.length, sha256 })
          .onConflict('export_id')
          .merge();
        return true;
      });
      if (stored) {
        this.logger.log(`Account export ready id=${job.id} bytes=${zip.length} files=${entries.length}`);
      } else {
        this.logger.warn(`Account export id=${job.id} lost its claim before saving; discarded`);
      }
    } catch (err) {
      const code = errorCode(err);
      const exhausted = PERMANENT.has(code) || job.attempts >= settings.maxAttempts;
      await mine(this.knex)
        .update({
          status: exhausted ? 'failed' : 'queued',
          completed_at: exhausted ? this.knex.raw('now()') : null,
          next_attempt_at: new Date(Date.now() + exportBackoffMs(job.attempts)),
          lease_expires_at: null,
          last_error_code: code,
          updated_at: this.knex.raw('now()'),
        })
        .catch((e) => this.logger.error(`Could not record account export failure id=${job.id}: ${describeError(e)}`));

      if (exhausted) {
        this.logger.error(`Account export failed id=${job.id} attempts=${job.attempts} reason=${code}`);
        Sentry.withScope((scope) => {
          scope.setTag('source', 'account_export');
          scope.setTag('export_id', job.id);
          scope.setContext('export', { attempts: job.attempts, reason: code });
          Sentry.captureMessage('[account-export] Account data export failed', 'error');
        });
      } else {
        this.logger.warn(`Account export attempt failed id=${job.id} attempt=${job.attempts} reason=${code}; will retry`);
      }
    }
  }

  /** Marks ready archives past expiry as expired and deletes their bytes. Returns how many expired. */
  async expireArchives(): Promise<number> {
    return this.knex.transaction(async (trx) => {
      const rows = await trx('data_exports')
        .where('status', 'ready')
        .andWhere('expires_at', '<=', trx.raw('now()'))
        .limit(200)
        .forUpdate()
        .skipLocked()
        .select('id');
      const ids = rows.map((r: { id: string }) => r.id);
      if (!ids.length) return 0;
      await trx('data_export_archives').whereIn('export_id', ids).delete();
      await trx('data_exports').whereIn('id', ids).update({ status: 'expired', updated_at: trx.raw('now()') });
      this.logger.log(`Account export archives expired count=${ids.length}`);
      return ids.length;
    });
  }

  /** Drops expired and failed job details once clients no longer need to show them. */
  async purgeOldJobs(): Promise<number> {
    const days = exportSettings().retentionDays;
    return this.knex('data_exports')
      .whereIn('status', ['expired', 'failed'])
      .andWhere(this.knex.raw('coalesce(expires_at, completed_at, updated_at)'), '<', this.knex.raw(`now() - interval '${days} days'`))
      .delete();
  }
}

/** A short, log-safe reason: an error code or name, never message text (which could quote exported data). */
function errorCode(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown };
  const raw = typeof e.code === 'string' || typeof e.code === 'number' ? e.code : typeof e.name === 'string' ? e.name : 'error';
  return String(raw).replace(/[^A-Za-z0-9_:.-]/g, '').slice(0, 64) || 'error';
}
