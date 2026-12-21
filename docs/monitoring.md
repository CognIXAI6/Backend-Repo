# Monitoring and alerting

Three layers, so a problem reaches a person before users report it.

| Layer | Tool | Watches | Alerts to |
| --- | --- | --- | --- |
| Errors | Sentry (`SENTRY_DSN`) | Crashes, 5xx responses, voice gateway errors, error_logs entries at `error`/`critical` | Email (free plan) or Slack (Team plan) |
| Uptime | Better Stack | `/api/v1/health/ready`, web home page, SpeechBrain `/health`, the ops heartbeat | Slack and email (free), phone and SMS (Responder licence) |
| Business signals | Ops monitor in the API (`src/modules/ops-monitor`) | AI reply failures and stuck jobs, summary failures and overdue summaries, sign-in email failures, failed payments, rejected Stripe webhooks, critical errors, Contact Us messages not delivered | Slack (`ALERT_SLACK_WEBHOOK_URL`), else the admin alert email; also a Sentry event per signal |

## Ops monitor

Runs every 10 minutes in the REST API process. A Postgres advisory lock makes sure only one PM2 worker runs each tick. Each signal is a count over the last `OPS_WINDOW_MINUTES` (default 15) compared with its `OPS_*` threshold in `.env.example`. A firing signal posts once, repeats at most every `OPS_ALERT_COOLDOWN_MINUTES` (default 60) while it keeps firing, and posts a "Recovered" line when it clears. State lives in `app_settings.ops_monitor_state`.

After every run it pings `OPS_HEARTBEAT_URL`, and it reports to the Sentry cron monitor `ops-monitor`, so a dead API process or a stuck scheduler also alerts.

## Setup checklist

1. Sentry: create a Node project, set `SENTRY_DSN` on the API server. Add an alert rule "a new issue is created" and one for "issue count > 20 in 5 minutes". Releases are tagged with the git SHA automatically (set `GIT_SHA` in the deploy if the server has no `.git`).
2. Slack: create an incoming webhook for an `#alerts` channel and set `ALERT_SLACK_WEBHOOK_URL`.
3. Better Stack (free plan, 10 monitors and heartbeats):
   - HTTP monitor: `https://<api-host>/api/v1/health/ready`, expect 200.
   - HTTP monitor: the web app home page.
   - HTTP monitor: SpeechBrain `/health`.
   - Heartbeat: every 10 minutes with 5 minutes grace; put its URL in `OPS_HEARTBEAT_URL`.
   - Alert routing: Slack and email. Add a Responder licence for phone and SMS paging.
4. Run a test: set `OPS_ERRORS=1` on a staging server, trigger any error, and confirm the Slack post arrives within 10 minutes.

## Where to look when an alert fires

| Signal | First place to look |
| --- | --- |
| AI chat replies failing or stuck | `ai_response_jobs.last_error_category`, Anthropic status page, API logs `ChatJobWorkerService` |
| Meeting summaries failing or overdue | `conversations.summary_skip_reason`, voice gateway logs, `scripts/regenerate-summary.ts` to retry |
| Sign-in code emails failing | Resend dashboard, `error_logs` where `code = 'otp_email_failed'` |
| Subscription payments failed | Stripe dashboard, failed invoices. Users keep access while Stripe retries |
| Stripe webhooks rejected | `STRIPE_WEBHOOK_SECRET` matches the endpoint secret in Stripe |
| Critical errors | `GET /api/v1/admin/logs?severity=critical` (admin token) |
