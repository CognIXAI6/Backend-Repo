/**
 * Ops monitor against real Postgres: signals are counted from the real tables,
 * one alert per cooldown while firing, a recovery note when it clears, and the
 * Slack and heartbeat URLs are called.
 */
import knexFactory, { Knex } from 'knex';
import { Logger } from '@nestjs/common';
import { OpsMonitorService } from './ops-monitor.service';
import { collectOpsSignals, isFiring, opsThresholdsFromEnv } from './ops-monitor.checks';

const enabled = !!process.env.TIMING_IT_DB_PORT;
const d = enabled ? describe : describe.skip;

d('ops monitor (real Postgres)', () => {
  let knex: Knex;
  let userId: string;
  let conversationId: string;
  const fetchMock = jest.fn();
  const realFetch = global.fetch;

  beforeAll(async () => {
    knex = knexFactory({
      client: 'pg',
      connection: { host: '127.0.0.1', port: Number(process.env.TIMING_IT_DB_PORT), user: 'postgres', password: 'x', database: process.env.TIMING_IT_DB_NAME ?? 'cognix_test' },
    });
  });
  afterAll(async () => {
    await knex.destroy();
    global.fetch = realFetch;
  });

  beforeEach(async () => {
    ['log', 'warn', 'error'].forEach((m) => jest.spyOn(Logger.prototype, m as any).mockImplementation(() => undefined));
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 });
    global.fetch = fetchMock as any;
    await knex('app_settings').where('key', 'ops_monitor_state').delete();
    await knex('error_logs').delete();
    await knex('ai_response_jobs').delete();
    [{ id: userId }] = await knex('users').insert({ email: `ops-${Date.now()}@example.com` }).returning('id');
    [{ id: conversationId }] = await knex('conversations').insert({ user_id: userId, last_activity_at: new Date() }).returning('id');
  });
  afterEach(async () => {
    await knex('users').where('id', userId).delete();
    jest.restoreAllMocks();
  });

  const failJobs = async (n: number) => {
    for (let i = 0; i < n; i++) {
      const [{ id: messageId }] = await knex('conversation_messages')
        .insert({ conversation_id: conversationId, role: 'user', content: `q${i}` })
        .returning('id');
      await knex('ai_response_jobs').insert({ conversation_id: conversationId, request_message_id: messageId, status: 'failed' });
    }
  };

  const makeService = () =>
    new OpsMonitorService(
      knex,
      { get: (k: string) => ({ ALERT_SLACK_WEBHOOK_URL: 'https://hooks.slack.test/x', OPS_HEARTBEAT_URL: 'https://beat.test/y' } as any)[k] } as any,
      { sendAdminAlert: jest.fn().mockResolvedValue(undefined) } as any,
    );

  // Other integration suites leave conversations behind in the shared test
  // database, so these tests only assert on the signals they control.
  const OWN_KEYS = ['ai_job_failures', 'ai_job_stuck', 'ai_job_backlog', 'critical_errors', 'error_spike'];

  it('counts nothing on a quiet system', async () => {
    const signals = await collectOpsSignals(knex, opsThresholdsFromEnv({}));
    expect(signals.filter(isFiring).filter((s) => OWN_KEYS.includes(s.key))).toEqual([]);
  });

  it('fires on failed AI jobs and critical errors, then respects the cooldown and reports recovery', async () => {
    await failJobs(5);
    await knex('error_logs').insert({ source: 'payment', code: 'flutterwave_amount_mismatch', message: 'x', severity: 'critical' });
    const service = makeService();

    const firing = await service.runOnce();
    expect(firing?.map((s) => s.key).filter((k) => OWN_KEYS.includes(k)).sort()).toEqual(['ai_job_failures', 'critical_errors']);
    const slackCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('slack'));
    expect(slackCalls()).toHaveLength(1);
    expect(JSON.parse(slackCalls()[0][1].body).text).toContain('AI chat replies failing');
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('beat.test'))).toBe(true);

    // Still firing ten minutes later: inside the cooldown, so no new Slack post.
    await service.runOnce(new Date(Date.now() + 1_000));
    expect(slackCalls()).toHaveLength(1);

    // Cleared: one recovery note.
    await knex('ai_response_jobs').delete();
    await knex('error_logs').delete();
    await service.runOnce();
    expect(slackCalls()).toHaveLength(2);
    expect(JSON.parse(slackCalls()[1][1].body).text).toContain('Recovered: ai job failures');
  });
});
