import { Knex } from 'knex';

/**
 * The business signals the ops monitor watches. Each check is one cheap,
 * indexed query over the last few minutes and returns a count; the thresholds
 * come from env vars (see opsThresholdsFromEnv) so they can be tuned without
 * a deploy of new code.
 */
export type OpsSeverity = 'warning' | 'critical';

export interface OpsSignal {
  key: string;
  title: string;
  severity: OpsSeverity;
  value: number;
  threshold: number;
  /** One line a person can act on. */
  detail: string;
}

export interface OpsThresholds {
  windowMinutes: number;
  aiJobFailures: number;
  aiJobStuckMinutes: number;
  aiJobBacklogMinutes: number;
  summaryFailures: number;
  summaryOverdueMinutes: number;
  criticalErrors: number;
  errors: number;
  otpEmailFailures: number;
  paymentFailures: number;
  webhookSignatureFailures: number;
  contactDeliveryFailed: number;
  contactDeliveryOverdueMinutes: number;
}

function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const parsed = Number.parseInt(env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function opsThresholdsFromEnv(env: NodeJS.ProcessEnv = process.env): OpsThresholds {
  return {
    windowMinutes: intEnv(env, 'OPS_WINDOW_MINUTES', 15),
    aiJobFailures: intEnv(env, 'OPS_AI_JOB_FAILURES', 5),
    aiJobStuckMinutes: intEnv(env, 'OPS_AI_JOB_STUCK_MINUTES', 10),
    aiJobBacklogMinutes: intEnv(env, 'OPS_AI_JOB_BACKLOG_MINUTES', 5),
    summaryFailures: intEnv(env, 'OPS_SUMMARY_FAILURES', 3),
    summaryOverdueMinutes: intEnv(env, 'OPS_SUMMARY_OVERDUE_MINUTES', 30),
    criticalErrors: intEnv(env, 'OPS_CRITICAL_ERRORS', 1),
    errors: intEnv(env, 'OPS_ERRORS', 20),
    otpEmailFailures: intEnv(env, 'OPS_OTP_EMAIL_FAILURES', 3),
    paymentFailures: intEnv(env, 'OPS_PAYMENT_FAILURES', 1),
    webhookSignatureFailures: intEnv(env, 'OPS_WEBHOOK_SIGNATURE_FAILURES', 1),
    contactDeliveryFailed: intEnv(env, 'OPS_CONTACT_DELIVERY_FAILED', 1),
    contactDeliveryOverdueMinutes: intEnv(env, 'OPS_CONTACT_DELIVERY_OVERDUE_MINUTES', 30),
  };
}

async function count(query: Knex.QueryBuilder): Promise<number> {
  const row = (await query.count<{ count: string | number }[]>({ count: '*' }).first()) as
    | { count: string | number }
    | undefined;
  return Number(row?.count ?? 0);
}

/**
 * Runs every check and returns ALL signals with their current value; the caller
 * decides which are firing (value >= threshold, threshold > 0).
 */
export async function collectOpsSignals(db: Knex | Knex.Transaction, t: OpsThresholds, now = new Date()): Promise<OpsSignal[]> {
  const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000);
  const since = minutesAgo(t.windowMinutes);
  const w = `${t.windowMinutes} min`;

  const errorLogCount = (where: (q: Knex.QueryBuilder) => void) =>
    count(db('error_logs').where('created_at', '>=', since).modify(where));

  const [
    aiFailed,
    aiStuck,
    aiBacklog,
    summaryFailed,
    summaryOverdue,
    critical,
    errors,
    otpEmail,
    paymentFailed,
    webhookSig,
    contactFailed,
    contactOverdue,
  ] = await Promise.all([
    count(db('ai_response_jobs').where('status', 'failed').andWhere('updated_at', '>=', since)),
    count(db('ai_response_jobs').where('status', 'processing').andWhere('started_at', '<', minutesAgo(t.aiJobStuckMinutes))),
    count(db('ai_response_jobs').where('status', 'accepted').andWhere('available_at', '<', minutesAgo(t.aiJobBacklogMinutes))),
    count(db('conversations').where('summary_status', 'failed').andWhere('updated_at', '>=', since)),
    count(
      db('conversations')
        .whereNotNull('summary_requested_at')
        .whereNull('deleted_at')
        .andWhere('summary_requested_at', '<', minutesAgo(t.summaryOverdueMinutes)),
    ),
    errorLogCount((q) => q.where('severity', 'critical')),
    errorLogCount((q) => q.where('severity', 'error')),
    errorLogCount((q) => q.where('code', 'otp_email_failed')),
    errorLogCount((q) => q.where('code', 'stripe_payment_failed')),
    errorLogCount((q) => q.where('code', 'stripe_webhook_signature_failed')),
    count(db('contact_messages').where('delivery_status', 'failed').whereNull('resolved_at')),
    count(
      db('contact_messages')
        .whereIn('delivery_status', ['pending', 'sending'])
        .andWhere('created_at', '<', minutesAgo(t.contactDeliveryOverdueMinutes)),
    ),
  ]);

  return [
    {
      key: 'ai_job_failures',
      title: 'AI chat replies failing',
      severity: 'critical',
      value: aiFailed,
      threshold: t.aiJobFailures,
      detail: `${aiFailed} chat reply jobs failed in the last ${w}. Check Anthropic status and ai_response_jobs.last_error_category.`,
    },
    {
      key: 'ai_job_stuck',
      title: 'AI chat replies stuck',
      severity: 'critical',
      value: aiStuck,
      threshold: 1,
      detail: `${aiStuck} chat reply jobs have been processing for over ${t.aiJobStuckMinutes} min. The chat worker may be hung.`,
    },
    {
      key: 'ai_job_backlog',
      title: 'AI chat reply queue backing up',
      severity: 'warning',
      value: aiBacklog,
      threshold: 1,
      detail: `${aiBacklog} chat messages have waited over ${t.aiJobBacklogMinutes} min for a worker. Is the API process running?`,
    },
    {
      key: 'summary_failures',
      title: 'Meeting summaries failing',
      severity: 'warning',
      value: summaryFailed,
      threshold: t.summaryFailures,
      detail: `${summaryFailed} conversation summaries failed in the last ${w}.`,
    },
    {
      key: 'summary_overdue',
      title: 'Meeting summaries overdue',
      severity: 'warning',
      value: summaryOverdue,
      threshold: 1,
      detail: `${summaryOverdue} summaries were requested over ${t.summaryOverdueMinutes} min ago and are still owed. Check the voice gateway process.`,
    },
    {
      key: 'critical_errors',
      title: 'Critical errors logged',
      severity: 'critical',
      value: critical,
      threshold: t.criticalErrors,
      detail: `${critical} critical entries in error_logs in the last ${w}.`,
    },
    {
      key: 'error_spike',
      title: 'Error spike (voice, AI, payments)',
      severity: 'warning',
      value: errors,
      threshold: t.errors,
      detail: `${errors} error entries in error_logs in the last ${w}.`,
    },
    {
      key: 'otp_email_failures',
      title: 'Sign-in code emails failing',
      severity: 'critical',
      value: otpEmail,
      threshold: t.otpEmailFailures,
      detail: `${otpEmail} sign-in code emails failed to send in the last ${w}. Users cannot log in. Check Resend.`,
    },
    {
      key: 'payment_failures',
      title: 'Subscription payments failed',
      severity: 'warning',
      value: paymentFailed,
      threshold: t.paymentFailures,
      detail: `${paymentFailed} Stripe invoice payments failed in the last ${w}. Users keep access while Stripe retries.`,
    },
    {
      key: 'webhook_signature_failures',
      title: 'Stripe webhooks rejected',
      severity: 'critical',
      value: webhookSig,
      threshold: t.webhookSignatureFailures,
      detail: `${webhookSig} Stripe webhooks failed signature checks in the last ${w}. New payments will not activate. Check STRIPE_WEBHOOK_SECRET.`,
    },
    {
      key: 'contact_delivery_failed',
      title: 'Contact Us messages not delivered',
      severity: 'critical',
      value: contactFailed,
      threshold: t.contactDeliveryFailed,
      detail: `${contactFailed} Contact Us messages failed every delivery attempt to the support inbox and are unresolved. Read them in the admin API (GET /admin/contact-messages?deliveryStatus=failed), then retry or resolve.`,
    },
    {
      key: 'contact_delivery_overdue',
      title: 'Contact Us deliveries overdue',
      severity: 'warning',
      value: contactOverdue,
      threshold: 1,
      detail: `${contactOverdue} Contact Us messages are still waiting for delivery after ${t.contactDeliveryOverdueMinutes} min. Check Resend and CONTACT_SUPPORT_EMAIL.`,
    },
  ];
}

export function isFiring(signal: OpsSignal): boolean {
  return signal.threshold > 0 && signal.value >= signal.threshold;
}
