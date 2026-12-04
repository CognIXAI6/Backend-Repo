/**
 * Sentry instrumentation — MUST be the first import in main.ts.
 * Initializing here (before any other modules load) ensures Sentry's
 * OpenTelemetry patches are applied before Express/NestJS are required.
 */
import * as Sentry from '@sentry/nestjs';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { GIT_SHA } from './common/utils/deployment-metadata.util';

Sentry.init({
  dsn: process.env.SENTRY_DSN,

  // Capture 20% of traces in production; 100% in development/staging.
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.2 : 1.0,

  // Profile 10% of sampled transactions (CPU flamecharts in Sentry).
  profilesSampleRate: 0.1,

  integrations: [nodeProfilingIntegration()],

  environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'development',

  // Ties every error to the deployed commit, so Sentry can show which release
  // introduced it and flag regressions.
  release: GIT_SHA !== 'unknown' ? GIT_SHA : undefined,

  // Tells the API and the voice gateway apart in Sentry (both share one DSN).
  serverName: process.env.name ?? process.env.SENTRY_SERVER_NAME,

  // Belt and braces with the exception filter: never ship auth headers or
  // cookies to Sentry, even from automatic request instrumentation.
  sendDefaultPii: false,
  beforeSend(event) {
    if (event.request) {
      delete event.request.cookies;
      delete event.request.data;
      if (event.request.headers) {
        for (const h of Object.keys(event.request.headers)) {
          if (/authorization|cookie|stripe-signature|verif-hash|x-admin-secret/i.test(h)) {
            delete event.request.headers[h];
          }
        }
      }
    }
    return event;
  },

  // Only enable when DSN is present — keeps local dev clean.
  enabled: Boolean(process.env.SENTRY_DSN),
});
