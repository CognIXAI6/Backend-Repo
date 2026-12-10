import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { Knex } from 'knex';
import * as Sentry from '@sentry/nestjs';
import { KNEX_CONNECTION } from '@/database/database.module';
import { EmailService } from '@/modules/email/email.service';
import { describeError } from '@/common/utils/log-safe.util';
import { GIT_SHA } from '@/common';
import { OpsSignal, collectOpsSignals, isFiring, opsThresholdsFromEnv } from './ops-monitor.checks';

/** Arbitrary constant so only one PM2 worker runs a given tick. */
const OPS_MONITOR_LOCK_KEY = 726_154_001;
const STATE_KEY = 'ops_monitor_state';
const CRON_EXPRESSION = '*/10 * * * *';

type AlertState = Record<string, { firingSince: string; lastAlertAt: string }>;

/**
 * Watches business signals that plain error tracking misses (AI replies failing
 * or stuck, summaries owed, sign-in emails failing, payments and webhooks
 * failing) and tells a person: Slack when ALERT_SLACK_WEBHOOK_URL is set, the
 * admin alert email otherwise, plus a Sentry event either way. Repeats at most
 * once per OPS_ALERT_COOLDOWN_MINUTES while a signal keeps firing, and posts a
 * "recovered" note when it clears.
 *
 * Every successful run pings OPS_HEARTBEAT_URL (a Better Stack heartbeat), so
 * the monitor itself going quiet (process down, cron stuck) also alerts.
 */
@Injectable()
export class OpsMonitorService {
  private readonly logger = new Logger(OpsMonitorService.name);

  constructor(
    @Inject(KNEX_CONNECTION) private readonly knex: Knex,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
  ) {}

  @Cron(CRON_EXPRESSION, { name: 'ops-monitor' })
  async tick(): Promise<void> {
    if (process.env.OPS_MONITOR_ENABLED === 'false') return;
    try {
      await Sentry.withMonitor('ops-monitor', () => this.runOnce(), {
        schedule: { type: 'crontab', value: CRON_EXPRESSION },
        checkinMargin: 5,
        maxRuntime: 5,
      });
    } catch (err) {
      this.logger.error(`Ops monitor run failed: ${describeError(err)}`);
    }
  }

  /** One pass. Returns the firing signals (also used by tests). */
  async runOnce(now = new Date()): Promise<OpsSignal[] | null> {
    const result = await this.knex.transaction(async (trx) => {
      // Transaction-scoped lock: works through PgBouncer transaction pooling and
      // releases itself on commit, so two API workers never alert twice.
      const lock = await trx.raw('SELECT pg_try_advisory_xact_lock(?) AS ok', [OPS_MONITOR_LOCK_KEY]);
      if (!lock.rows?.[0]?.ok) return null;

      const signals = await collectOpsSignals(trx, opsThresholdsFromEnv(), now);
      const firing = signals.filter(isFiring);

      const stateRow = await trx('app_settings').where('key', STATE_KEY).first();
      const previous: AlertState = (stateRow?.value as AlertState) ?? {};
      const { next, toAlert, recovered } = this.diff(previous, firing, now);

      await trx('app_settings')
        .insert({ key: STATE_KEY, value: JSON.stringify(next), description: 'Ops monitor alert state (managed by the API)', updated_at: now })
        .onConflict('key')
        .merge({ value: JSON.stringify(next), updated_at: now });

      return { firing, toAlert, recovered };
    });

    if (!result) return null;

    if (result.toAlert.length || result.recovered.length) {
      await this.notify(result.toAlert, result.recovered);
    }
    await this.heartbeat();
    return result.firing;
  }

  diff(previous: AlertState, firing: OpsSignal[], now: Date) {
    const cooldownMs = Number.parseInt(process.env.OPS_ALERT_COOLDOWN_MINUTES ?? '60', 10) * 60_000;
    const next: AlertState = {};
    const toAlert: OpsSignal[] = [];

    for (const signal of firing) {
      const prior = previous[signal.key];
      const due = !prior || now.getTime() - new Date(prior.lastAlertAt).getTime() >= cooldownMs;
      next[signal.key] = {
        firingSince: prior?.firingSince ?? now.toISOString(),
        lastAlertAt: due ? now.toISOString() : prior!.lastAlertAt,
      };
      if (due) toAlert.push(signal);
    }

    const recovered = Object.keys(previous).filter((key) => !next[key]);
    return { next, toAlert, recovered };
  }

  private async notify(toAlert: OpsSignal[], recovered: string[]): Promise<void> {
    const env = process.env.NODE_ENV ?? 'development';
    const lines = [
      ...toAlert.map((s) => `${s.severity === 'critical' ? ':red_circle:' : ':large_yellow_circle:'} *${s.title}*: ${s.detail}`),
      ...recovered.map((key) => `:white_check_mark: Recovered: ${key.replace(/_/g, ' ')}`),
    ];
    const text = `*CognIX ops (${env}, build ${GIT_SHA.slice(0, 7)})*\n${lines.join('\n')}`;

    for (const s of toAlert) {
      Sentry.withScope((scope) => {
        scope.setTag('source', 'ops_monitor');
        scope.setTag('signal', s.key);
        scope.setLevel(s.severity === 'critical' ? 'error' : 'warning');
        scope.setFingerprint(['ops-monitor', s.key]);
        scope.setContext('signal', { value: s.value, threshold: s.threshold });
        Sentry.captureMessage(`[ops] ${s.title}`);
      });
    }

    const slackUrl = this.configService.get<string>('ALERT_SLACK_WEBHOOK_URL');
    if (slackUrl) {
      try {
        const res = await fetch(slackUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) throw new Error(`Slack responded ${res.status}`);
        return;
      } catch (err) {
        this.logger.error(`Slack alert failed, falling back to email: ${describeError(err)}`);
      }
    }

    if (toAlert.length) {
      await this.emailService
        .sendAdminAlert(toAlert.map((s) => s.title).join(', '), lines.join('\n').replace(/[*]|:[a-z_]+:/g, '').trim())
        .catch((err) => this.logger.error(`Admin alert email failed: ${describeError(err)}`));
    }
  }

  private async heartbeat(): Promise<void> {
    const url = this.configService.get<string>('OPS_HEARTBEAT_URL');
    if (!url) return;
    try {
      await fetch(url, { method: 'GET', signal: AbortSignal.timeout(5_000) });
    } catch (err) {
      this.logger.warn(`Ops heartbeat ping failed: ${describeError(err)}`);
    }
  }
}
