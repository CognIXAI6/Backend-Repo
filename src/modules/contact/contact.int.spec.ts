/**
 * Contact Us intake end to end against real Postgres, through the same HTTP
 * pipeline main.ts uses (configureHttpApp): CORS, size and content-type
 * checks, validation, idempotency under concurrency, rate limits, outbox
 * delivery with retries, and the admin readback.
 */
import { Global, INestApplication, Logger, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import knexFactory, { Knex } from 'knex';
import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { appConfig, jwtConfig } from '@/config';
import { KNEX_CONNECTION } from '@/database/database.module';
import { EmailService } from '@/modules/email/email.service';
import { ResponseInterceptor } from '@/common/interceptors/response.interceptor';
import { GlobalExceptionFilter } from '@/common/filters/global-exception.filter';
import { configureHttpApp } from '@/http-app.setup';
import { collectOpsSignals, isFiring, opsThresholdsFromEnv } from '@/modules/ops-monitor/ops-monitor.checks';
import { ContactModule } from './contact.module';
import { ContactDeliveryService, CONTACT_DELIVERY_MAX_ATTEMPTS } from './contact-delivery.service';

const enabled = !!process.env.TIMING_IT_DB_PORT;
const d = enabled ? describe : describe.skip;

const WEB = 'https://app.cognix.test';
const PATH = '/api/v1/contact/messages';

const body = (over: Record<string, unknown> = {}) => ({
  firstName: 'Test',
  lastName: 'Sender',
  email: 'synthetic.sender@example.org',
  contactingAs: 'business',
  message: 'Synthetic staging message about enterprise plans.',
  ...over,
});

d('contact messages (real Postgres)', () => {
  let knex: Knex;
  let app: INestApplication;
  let base: string;
  let delivery: ContactDeliveryService;
  const sendEmail = jest.fn();
  const envBackup = { ...process.env };

  @Global()
  @Module({
    providers: [
      { provide: KNEX_CONNECTION, useFactory: () => knex },
      { provide: EmailService, useValue: { sendEmail } },
    ],
    exports: [KNEX_CONNECTION, EmailService],
  })
  class TestInfraModule {}

  beforeAll(async () => {
    Object.assign(process.env, {
      FRONTEND_URL: WEB,
      CONTACT_SUPPORT_EMAIL: 'support@cognix.test',
      CONTACT_DELIVERY_ENABLED: 'false', // tests drive delivery by hand
      CONTACT_TRUSTED_PROXY_HOPS: '1',
      JWT_SECRET: 'contact-it-secret',
    });
    knex = knexFactory({
      client: 'pg',
      connection: {
        host: '127.0.0.1',
        port: Number(process.env.TIMING_IT_DB_PORT),
        user: 'postgres',
        password: 'x',
        database: process.env.TIMING_IT_DB_NAME ?? 'cognix_test',
      },
    });
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [appConfig, jwtConfig] }), TestInfraModule, ContactModule],
      providers: [
        { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureHttpApp(app);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    delivery = app.get(ContactDeliveryService);
  });

  afterAll(async () => {
    await app?.close();
    await knex.destroy();
    process.env = envBackup;
  });

  let ipSeq = 0;
  let ip: string;
  beforeEach(async () => {
    ['log', 'warn', 'error'].forEach((m) => jest.spyOn(Logger.prototype, m as any).mockImplementation(() => undefined));
    sendEmail.mockReset().mockResolvedValue('re_provider_id');
    await knex('contact_messages').delete();
    await knex('contact_rate_limits').delete();
    ip = `203.0.113.${++ipSeq}`;
  });
  afterEach(() => jest.restoreAllMocks());

  const post = (payload: unknown, opts: { key?: string | null; origin?: string; headers?: Record<string, string>; raw?: string } = {}) => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Forwarded-For': `198.51.100.7, ${ip}`,
      ...(opts.origin ? { Origin: opts.origin } : {}),
      ...(opts.key === null ? {} : { 'Idempotency-Key': opts.key ?? randomUUID() }),
      ...opts.headers,
    };
    return fetch(`${base}${PATH}`, { method: 'POST', headers, body: opts.raw ?? JSON.stringify(payload) });
  };

  const CONTACT_MESSAGES: Record<string, [number, string]> = {"CONTACT_ORIGIN_NOT_ALLOWED": [403, "Origin not allowed."], "CONTACT_IDEMPOTENCY_CONFLICT": [409, "This Idempotency-Key was already used for a different message."], "INVALID_CONTACT_REQUEST": [400, "Send a JSON object with a UUID v4 Idempotency-Key header."], "UNSUPPORTED_CONTENT_TYPE": [415, "Content-Type must be application/json."], "CONTACT_REQUEST_TOO_LARGE": [413, "Request body is too large."], "CONTACT_RATE_LIMITED": [429, "Too many messages. Please try again later."], "CONTACT_UNAVAILABLE": [503, "The contact form is temporarily unavailable. Please try again later."]};
  /** The app-wide error shape: { statusCode, message[], correlationId } (plus debug outside production). */
  const expectContactError = (got: unknown, code: string) => {
    const [statusCode, message] = CONTACT_MESSAGES[code];
    expect(got).toMatchObject({ statusCode, message: [message] });
  };

  it('answers an allowed preflight with 204 and refuses an origin outside the allowlist', async () => {
    const ok = await fetch(`${base}${PATH}`, {
      method: 'OPTIONS',
      headers: { Origin: WEB, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,idempotency-key' },
    });
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(ok.headers.get('access-control-allow-methods')).toContain('POST');
    expect(ok.headers.get('access-control-allow-headers')).toBe('Content-Type, Idempotency-Key');
    expect(ok.headers.get('access-control-allow-credentials')).toBeNull();
    expect(ok.headers.get('vary')).toContain('Origin');

    const bad = await fetch(`${base}${PATH}`, { method: 'OPTIONS', headers: { Origin: 'https://evil.test', 'Access-Control-Request-Method': 'POST' } });
    expect(bad.status).toBe(403);
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();

    // Every other route keeps the app-wide CORS (with credentials).
    const other = await fetch(`${base}/api/v1/admin/contact-messages`, { method: 'OPTIONS', headers: { Origin: WEB, 'Access-Control-Request-Method': 'GET' } });
    expect(other.status).toBe(204);
    expect(other.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(other.headers.get('access-control-allow-credentials')).toBe('true');

    const badPost = await post(body(), { origin: 'https://evil.test' });
    expect(badPost.status).toBe(403);
    expectContactError(await badPost.json(), 'CONTACT_ORIGIN_NOT_ALLOWED');
    expect(await knex('contact_messages').count('* as n').first()).toEqual({ n: '0' });
  });

  it('accepts a signed-out browser and a native client with a 202 receipt in the standard envelope', async () => {
    const web = await post(body(), { origin: WEB, headers: { Authorization: 'Bearer not-a-real-token', Cookie: 'session=x' } });
    expect(web.status).toBe(202);
    expect(web.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(web.headers.get('vary')).toContain('Origin');
    const webReceipt = (await web.json()).data;
    expect(webReceipt).toEqual({ id: expect.stringMatching(/^cm_[0-9A-Z]{26}$/), status: 'accepted' });

    const native = await post(body({ contactingAs: 'individual' }));
    expect(native.status).toBe(202);
    expect(native.headers.get('access-control-allow-origin')).toBeNull();
    const nativeReceipt = (await native.json()).data;

    const rows = await knex('contact_messages').orderBy('created_at').select('id', 'channel', 'delivery_status', 'email', 'ip_hash');
    expect(rows.map((r) => [r.id, r.channel, r.delivery_status])).toEqual([
      [webReceipt.id, 'web', 'pending'],
      [nativeReceipt.id, 'native', 'pending'],
    ]);
    expect(rows[0].ip_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].ip_hash).not.toContain(ip);
  });

  it('accepts every field at its limit', async () => {
    const emoji = '😀';
    const res = await post(
      body({ firstName: emoji.repeat(100), lastName: 'L'.repeat(100), email: `${'a'.repeat(64)}@${'b'.repeat(61)}.${'b'.repeat(61)}.${'b'.repeat(61)}.com`, message: emoji.repeat(5000) }),
    );
    expect(res.status).toBe(202);
  });

  it('gives identical concurrent posts and a retry after a lost response one receipt and one delivery', async () => {
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 8 }, () => post(body(), { key })));
    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(202));
    const ids = new Set(await Promise.all(responses.map(async (r) => (await r.json()).data.id)));
    expect(ids.size).toBe(1);

    // Retry after a lost response: same key, same payload modulo whitespace and email case.
    const retry = await post(body({ firstName: '  Test ', email: 'Synthetic.Sender@Example.org' }), { key });
    expect(retry.status).toBe(202);
    expect((await retry.json()).data.id).toBe([...ids][0]);

    expect(await knex('contact_messages').count('* as n').first()).toEqual({ n: '1' });
    await Promise.all([delivery.drain(), delivery.drain()]);
    await delivery.drain();
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('returns 409 when a key is reused with a different payload', async () => {
    const key = randomUUID();
    expect((await post(body(), { key })).status).toBe(202);
    const conflict = await post(body({ message: 'Something else' }), { key });
    expect(conflict.status).toBe(409);
    expectContactError(await conflict.json(), 'CONTACT_IDEMPOTENCY_CONFLICT');
  });

  it('rejects bad requests with the documented codes, keeping CORS headers on errors', async () => {
    const missingKey = await post(body(), { key: null, origin: WEB });
    expect(missingKey.status).toBe(400);
    expect(missingKey.headers.get('access-control-allow-origin')).toBe(WEB);
    expectContactError(await missingKey.json(), 'INVALID_CONTACT_REQUEST');

    expect((await post(body(), { key: 'not-a-uuid' })).status).toBe(400);

    const badJson = await post(null, { raw: '{"firstName": ', origin: WEB });
    expect(badJson.status).toBe(400);
    expect(badJson.headers.get('access-control-allow-origin')).toBe(WEB);
    expectContactError(await badJson.json(), 'INVALID_CONTACT_REQUEST');

    const wrongType = await post(null, { raw: 'firstName=a', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    expect(wrongType.status).toBe(415);
    expectContactError(await wrongType.json(), 'UNSUPPORTED_CONTENT_TYPE');

    const tooBig = await post(body({ message: 'x'.repeat(200_000) }), { origin: WEB });
    expect(tooBig.status).toBe(413);
    expect(tooBig.headers.get('access-control-allow-origin')).toBe(WEB);
    expectContactError(await tooBig.json(), 'CONTACT_REQUEST_TOO_LARGE');

    const fields = await post({ firstName: null, lastName: 'Sender', email: 'nope', contactingAs: 'robot', message: 'x'.repeat(5001) });
    expect(fields.status).toBe(400);
    const fieldBody = await fields.json();
    expect(fieldBody).toMatchObject({ statusCode: 400, correlationId: expect.any(String) });
    expect(fieldBody.message).toHaveLength(4);
    expect(fieldBody.message).toEqual(expect.arrayContaining(['Enter a valid email address.', 'Select a supported contact role.']));
    expect(JSON.stringify(fieldBody)).not.toContain('nope');

    expect(await knex('contact_messages').count('* as n').first()).toEqual({ n: '0' });
  });

  it('throttles one client with 429 and Retry-After', async () => {
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let i = 0; i < 11; i++) {
      last = await post(body({ email: `sender${i}@example.org` }));
      statuses.push(last.status);
    }
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(202));
    expect(statuses[10]).toBe(429);
    expectContactError(await last!.json(), 'CONTACT_RATE_LIMITED');
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('throttles repeat submissions from one email address', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      ip = `203.0.113.${100 + i}`;
      statuses.push((await post(body({ message: `message ${i}` }))).status);
    }
    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
  });

  it('returns 503 when intake is switched off or no support inbox is configured', async () => {
    process.env.CONTACT_SUPPORT_EMAIL = '';
    const res = await post(body());
    process.env.CONTACT_SUPPORT_EMAIL = 'support@cognix.test';
    expect(res.status).toBe(503);
    expectContactError(await res.json(), 'CONTACT_UNAVAILABLE');
  });

  it('delivers a plain-text email with Reply-To and a per-message idempotency key', async () => {
    const { id } = (await (await post(body())).json()).data;
    await delivery.drain();
    expect(sendEmail).toHaveBeenCalledWith({
      to: ['support@cognix.test'],
      subject: `Contact form: Test Sender (Business) [${id}]`,
      text: expect.stringContaining('Synthetic staging message about enterprise plans.'),
      replyTo: 'synthetic.sender@example.org',
      headers: { 'X-Entity-Ref-ID': id },
      idempotencyKey: `contact-message/${id}`,
    });
    expect(sendEmail.mock.calls[0][0].html).toBeUndefined();
    const row = await knex('contact_messages').where('id', id).first();
    expect(row).toMatchObject({ delivery_status: 'delivered', delivery_attempts: 1, provider_message_id: 're_provider_id' });
  });

  it('recovers from a transient delivery failure on the next attempt', async () => {
    const { id } = (await (await post(body())).json()).data;
    sendEmail.mockRejectedValueOnce(Object.assign(new Error('Resend failed: rate limited'), { statusCode: 429, code: 'rate_limit_exceeded' }));
    await delivery.drain();
    let row = await knex('contact_messages').where('id', id).first();
    expect(row).toMatchObject({ delivery_status: 'pending', delivery_attempts: 1, last_error_code: 'rate_limit_exceeded:429' });
    expect(new Date(row.next_attempt_at).getTime()).toBeGreaterThan(Date.now());

    await knex('contact_messages').where('id', id).update({ next_attempt_at: new Date(Date.now() - 1000) });
    await delivery.drain();
    row = await knex('contact_messages').where('id', id).first();
    expect(row).toMatchObject({ delivery_status: 'delivered', delivery_attempts: 2, last_error_code: null });
    expect(sendEmail.mock.calls[0][0].idempotencyKey).toBe(sendEmail.mock.calls[1][0].idempotencyKey);
  });

  it('marks an exhausted delivery failed, alerts ops, and lets an admin read, retry and resolve it', async () => {
    const { id } = (await (await post(body())).json()).data;
    sendEmail.mockRejectedValue(Object.assign(new Error('Resend failed'), { statusCode: 500, code: 'application_error' }));
    for (let i = 0; i < CONTACT_DELIVERY_MAX_ATTEMPTS; i++) {
      await knex('contact_messages').where('id', id).update({ next_attempt_at: new Date(Date.now() - 1000) });
      await delivery.drain();
    }
    expect(await knex('contact_messages').where('id', id).first()).toMatchObject({
      delivery_status: 'failed',
      delivery_attempts: CONTACT_DELIVERY_MAX_ATTEMPTS,
    });

    const signals = (await collectOpsSignals(knex, opsThresholdsFromEnv({}))).filter(isFiring).map((s) => s.key);
    expect(signals).toContain('contact_delivery_failed');

    const [admin] = await knex('admins')
      .insert({ email: `contact-it-${Date.now()}@example.com`, name: 'Support Op', password_hash: 'x', role: 'admin', is_active: true })
      .returning('id');
    const token = app.get(JwtService).sign({ sub: admin.id, email: 'x', role: 'admin', type: 'admin' }, { secret: 'contact-it-secret' });
    const auth = { Authorization: `Bearer ${token}` };

    expect((await fetch(`${base}/api/v1/admin/contact-messages/${id}`)).status).toBe(401);

    const list = await (await fetch(`${base}/api/v1/admin/contact-messages?deliveryStatus=failed`, { headers: auth })).json();
    expect(list.data.items.map((m: { id: string }) => m.id)).toEqual([id]);

    const one = await (await fetch(`${base}/api/v1/admin/contact-messages/${id}`, { headers: auth })).json();
    expect(one.data).toMatchObject({
      id,
      email: 'synthetic.sender@example.org',
      message: 'Synthetic staging message about enterprise plans.',
      delivery: { status: 'failed', attempts: CONTACT_DELIVERY_MAX_ATTEMPTS, lastErrorCode: 'application_error:500' },
      resolution: null,
    });

    sendEmail.mockReset().mockResolvedValue('re_after_retry');
    const retried = await fetch(`${base}/api/v1/admin/contact-messages/${id}/retry-delivery`, { method: 'POST', headers: auth });
    expect(retried.status).toBe(201);
    await delivery.drain();
    expect(await knex('contact_messages').where('id', id).first()).toMatchObject({ delivery_status: 'delivered' });

    const resolved = await fetch(`${base}/api/v1/admin/contact-messages/${id}/resolve`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Answered by phone' }),
    });
    expect((await resolved.json()).data.resolution).toMatchObject({ resolvedBy: admin.id, note: 'Answered by phone' });

    await knex('admins').where('id', admin.id).delete();
  });
});
