/**
 * Account data export end to end against real Postgres, through the same HTTP
 * pipeline main.ts uses (configureHttpApp) and the real JWT strategy: request,
 * status and download of a verified ZIP, idempotency under concurrency, a
 * failed generation followed by a fresh success, ownership (404 for another
 * account), expiry, rate limits, CORS and error shapes.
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
import { ResponseInterceptor } from '@/common/interceptors/response.interceptor';
import { GlobalExceptionFilter } from '@/common/filters/global-exception.filter';
import { configureHttpApp } from '@/http-app.setup';
import { JwtStrategy } from '@/modules/auth/strategies/jwt.strategy';
import { UsersService } from '@/modules/users/users.service';
import { AccountExportModule } from './account-export.module';
import { AccountExportWorker } from './account-export.worker';
import * as collector from './account-export.collector';
import { readZip } from './zip-reader.test-util';

const enabled = !!process.env.TIMING_IT_DB_PORT;
const d = enabled ? describe : describe.skip;

const WEB = 'https://app.cognix.test';
const PATH = '/api/v1/account/data-exports';
const SECRET = 'account-export-it-secret';
const MARKER = 'SYNTHETIC-PRIVATE-TRANSCRIPT-7731';

d('account data exports (real Postgres)', () => {
  let knex: Knex;
  let app: INestApplication;
  let base: string;
  let worker: AccountExportWorker;
  let jwt: JwtService;
  const envBackup = { ...process.env };
  const logged: string[] = [];

  @Global()
  @Module({
    providers: [
      { provide: KNEX_CONNECTION, useFactory: () => knex },
      {
        provide: UsersService,
        useValue: { findById: (id: string) => knex('users').where('id', id).whereNull('deleted_at').first() },
      },
      JwtStrategy,
    ],
    exports: [KNEX_CONNECTION, UsersService],
  })
  class TestInfraModule {}

  let owner: { id: string; token: string; conversationId: string };
  let other: { id: string; token: string };

  async function makeUser(email: string) {
    const [u] = await knex('users').insert({ email, name: 'Synthetic Person', password: 'not-a-real-hash' }).returning('id');
    return { id: u.id as string, token: jwt.sign({ sub: u.id, email }, { secret: SECRET, expiresIn: '1h' }) };
  }

  beforeAll(async () => {
    Object.assign(process.env, {
      FRONTEND_URL: WEB,
      JWT_SECRET: SECRET,
      ACCOUNT_EXPORT_WORKER_ENABLED: 'false', // tests drive the worker by hand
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
      imports: [ConfigModule.forRoot({ isGlobal: true, load: [appConfig, jwtConfig] }), TestInfraModule, AccountExportModule],
      providers: [
        { provide: APP_INTERCEPTOR, useClass: ResponseInterceptor },
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    configureHttpApp(app);
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    worker = app.get(AccountExportWorker);
    jwt = new JwtService({});

    await knex('users').where('email', 'like', '%@export-it.test').delete();
    const o = await makeUser('owner@export-it.test');
    const [conv] = await knex('conversations').insert({ user_id: o.id, title: 'Synthetic session', mode: 'text' }).returning('id');
    const [msg] = await knex('conversation_messages')
      .insert({ conversation_id: conv.id, role: 'user', content: `Hello ${MARKER}` })
      .returning('id');
    await knex('conversation_transcript_segments').insert({
      conversation_id: conv.id,
      message_id: msg.id,
      speaker_label: 'Speaker 1',
      transcript: `${MARKER} spoken`,
      start_ms: 0,
      end_ms: 1200,
    });
    await knex('conversation_summary_parts').insert({ conversation_id: conv.id, title: 'Part 1', sections: JSON.stringify([{ heading: 'Notes' }]), covers_from: new Date(Date.now() - 60_000), covers_to: new Date() });
    await knex('user_preferences').insert({ user_id: o.id, tone: 'friendly', language: 'en' });
    await knex('speakers').insert({ user_id: o.id, name: 'Me', is_owner: true });
    await knex('resources').insert({ user_id: o.id, type: 'link', title: 'Reading', external_url: 'https://example.org/r' });
    await knex('refresh_tokens').insert({ user_id: o.id, token: 'secret-refresh-token-value', expires_at: new Date(Date.now() + 86400_000) });
    owner = { ...o, conversationId: conv.id };
    other = await makeUser('other@export-it.test');
  });

  afterAll(async () => {
    await knex?.('users').where('email', 'like', '%@export-it.test').delete();
    await app?.close();
    await knex?.destroy();
    process.env = envBackup;
  });

  beforeEach(async () => {
    logged.length = 0;
    for (const m of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, m).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    }
    await knex('data_exports').whereIn('user_id', [owner.id, other.id]).delete();
  });
  afterEach(() => jest.restoreAllMocks());

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const create = (token: string, opts: { key?: string | null; body?: string; headers?: Record<string, string> } = {}) =>
    fetch(`${base}${PATH}`, {
      method: 'POST',
      headers: {
        ...auth(token),
        'Content-Type': 'application/json',
        ...(opts.key === null ? {} : { 'Idempotency-Key': opts.key ?? randomUUID() }),
        ...opts.headers,
      },
      body: opts.body ?? '{}',
    });
  const status = (token: string, id: string) => fetch(`${base}${PATH}/${id}`, { headers: auth(token) });
  const download = (token: string, id: string) => fetch(`${base}${PATH}/${id}/download`, { headers: auth(token) });

  const data = async (res: Response) => {
    const body = await res.json();
    expect(body).toEqual({ status: 'success', data: expect.any(Object) });
    return body.data;
  };
  const MESSAGES: Record<string, [number, string]> = {"EXPORT_NOT_READY": [409, "This data export is not ready to download."], "EXPORT_NOT_FOUND": [404, "Data export not found."], "EXPORT_EXPIRED": [410, "This data export has expired. Request a new one."], "UNAUTHENTICATED": [401, "Invalid or expired token"], "INVALID_EXPORT_REQUEST": [400, "Send an empty JSON object with a UUID v4 Idempotency-Key header."], "EXPORT_RATE_LIMITED": [429, "Too many data export requests. Please try again later."]};
  const expectError = (body: unknown, code: string) => {
    const [statusCode, message] = MESSAGES[code];
    expect(body).toMatchObject({ statusCode, message: [message], correlationId: expect.any(String) });
  };

  it('requests, reports and downloads an export whose ZIP matches the documented scope', async () => {
    const res = await create(owner.token);
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const job = await data(res);
    expect(job).toEqual({ id: expect.stringMatching(/^exp_[0-9A-Z]{26}$/), status: 'queued', createdAt: expect.any(String), expiresAt: null });
    expect(new Date(job.createdAt).toISOString()).toBe(job.createdAt);

    const early = await download(owner.token, job.id);
    expect(early.status).toBe(409);
    expectError(await early.json(), 'EXPORT_NOT_READY');

    await worker.drain();

    const ready = await status(owner.token, job.id);
    expect(ready.status).toBe(200);
    expect(ready.headers.get('cache-control')).toBe('no-store');
    const view = await data(ready);
    expect(view).toEqual({ id: job.id, status: 'ready', createdAt: job.createdAt, expiresAt: expect.any(String) });
    const ttlHours = (new Date(view.expiresAt).getTime() - Date.now()) / 3600_000;
    expect(ttlHours).toBeGreaterThan(167);
    expect(ttlHours).toBeLessThanOrEqual(168);

    const dl = await download(owner.token, job.id);
    expect(dl.status).toBe(200);
    expect(dl.headers.get('content-type')).toBe('application/zip');
    expect(dl.headers.get('content-disposition')).toBe('attachment; filename="cognix-account-data.zip"');
    expect(dl.headers.get('cache-control')).toBe('no-store');
    const files = readZip(Buffer.from(await dl.arrayBuffer()));

    const expected = [
      'README.txt',
      'manifest.json',
      'account/profile.json',
      'account/preferences.json',
      'account/fields.json',
      'account/professional-verifications.json',
      'billing/subscriptions.json',
      'billing/usage.json',
      'voice/speakers.json',
      'voice/voice-samples.json',
      'library/resources.json',
      'library/generated-documents.json',
      'conversations/index.json',
      `conversations/${owner.conversationId}.json`,
    ];
    expect([...files.keys()]).toEqual(expected);
    const read = (n: string) => JSON.parse(files.get(n)!.toString('utf8'));
    expect(read('manifest.json')).toMatchObject({ formatVersion: 1, exportId: job.id, accountId: owner.id, counts: { messages: 1 } });
    expect(read('account/profile.json')).toMatchObject({ id: owner.id, email: 'owner@export-it.test', name: 'Synthetic Person' });
    expect(read('account/preferences.json')).toMatchObject({ tone: 'friendly', language: 'en' });
    expect(read('voice/speakers.json')).toEqual([expect.objectContaining({ name: 'Me', isOwner: true })]);
    expect(read('library/resources.json')).toEqual([expect.objectContaining({ title: 'Reading', tags: [] })]);
    const conv = read(`conversations/${owner.conversationId}.json`);
    expect(conv.messages).toEqual([expect.objectContaining({ role: 'user', content: `Hello ${MARKER}` })]);
    expect(conv.transcriptSegments).toEqual([expect.objectContaining({ transcript: `${MARKER} spoken`, startMs: 0, endMs: 1200 })]);
    expect(conv.summaryParts).toEqual([expect.objectContaining({ title: 'Part 1' })]);

    // Secrets and other accounts' data never appear.
    const all = [...files.values()].map((b) => b.toString('utf8')).join('\n');
    expect(all).not.toContain('not-a-real-hash');
    expect(all).not.toContain('secret-refresh-token-value');
    expect(all).not.toContain('other@export-it.test');
    expect(read('account/profile.json')).not.toHaveProperty('password');

    // Exported content stays out of the logs.
    expect(logged.join('\n')).not.toContain(MARKER);
    expect(logged.join('\n')).not.toContain('owner@export-it.test');
  });

  it('turns duplicate concurrent requests with one key into one job and one archive', async () => {
    const key = randomUUID();
    const responses = await Promise.all(Array.from({ length: 8 }, () => create(owner.token, { key })));
    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(202));
    const ids = new Set((await Promise.all(responses.map((r) => data(r)))).map((j) => j.id));
    expect(ids.size).toBe(1);
    expect(await knex('data_exports').where('user_id', owner.id).count('* as n').first()).toEqual({ n: '1' });

    await Promise.all([worker.drain(), worker.drain()]);
    const [id] = [...ids];
    expect(await knex('data_export_archives').where('export_id', id).count('* as n').first()).toEqual({ n: '1' });

    // Replaying after generation returns the same, now ready, job and queues nothing.
    const replay = await data(await create(owner.token, { key }));
    expect(replay).toMatchObject({ id, status: 'ready' });
    expect(await knex('data_exports').where('user_id', owner.id).count('* as n').first()).toEqual({ n: '1' });

    // The same key from another account is a separate job.
    const theirs = await data(await create(other.token, { key }));
    expect(theirs.id).not.toBe(id);
  });

  it('reports a failed generation, refuses its download, and a fresh request succeeds', async () => {
    const spy = jest.spyOn(collector, 'collectAccountExport').mockRejectedValue(Object.assign(new Error(`boom ${MARKER}`), { code: 'synthetic_failure' }));
    const failed = await data(await create(owner.token));
    for (let i = 0; i < 3; i++) {
      await knex('data_exports').where('id', failed.id).update({ next_attempt_at: new Date(Date.now() - 1000) });
      await worker.drain();
    }
    expect(await data(await status(owner.token, failed.id))).toEqual({ id: failed.id, status: 'failed', createdAt: failed.createdAt, expiresAt: null });
    expect(await knex('data_exports').where('id', failed.id).first()).toMatchObject({ attempts: 3, last_error_code: 'synthetic_failure' });
    const dl = await download(owner.token, failed.id);
    expect(dl.status).toBe(409);
    expectError(await dl.json(), 'EXPORT_NOT_READY');
    expect(logged.join('\n')).not.toContain(MARKER);
    spy.mockRestore();

    const fresh = await data(await create(owner.token));
    expect(fresh.id).not.toBe(failed.id);
    await worker.drain();
    expect((await status(owner.token, fresh.id)).status).toBe(200);
    expect((await download(owner.token, fresh.id)).status).toBe(200);
  });

  it("gives another account 404 for both status and download, and 404 for unknown ids", async () => {
    const job = await data(await create(owner.token));
    await worker.drain();
    for (const res of [await status(other.token, job.id), await download(other.token, job.id), await status(owner.token, 'exp_UNKNOWN'), await download(owner.token, 'x'.repeat(200))]) {
      expect(res.status).toBe(404);
      expectError(await res.json(), 'EXPORT_NOT_FOUND');
    }
  });

  it('refuses expired archives with 410, deletes their bytes and keeps the job readable', async () => {
    const job = await data(await create(owner.token));
    await worker.drain();
    await knex('data_exports').where('id', job.id).update({ expires_at: new Date(Date.now() - 1000) });

    // Before the sweep the status already reads as expired and the download is refused.
    expect((await data(await status(owner.token, job.id))).status).toBe('expired');
    let dl = await download(owner.token, job.id);
    expect(dl.status).toBe(410);
    expectError(await dl.json(), 'EXPORT_EXPIRED');

    expect(await worker.expireArchives()).toBe(1);
    expect(await knex('data_export_archives').where('export_id', job.id).first()).toBeUndefined();
    const view = await data(await status(owner.token, job.id));
    expect(view).toEqual({ id: job.id, status: 'expired', createdAt: job.createdAt, expiresAt: expect.any(String) });
    dl = await download(owner.token, job.id);
    expect(dl.status).toBe(410);

    // Purged only after the retention period.
    expect(await worker.purgeOldJobs()).toBe(0);
    await knex('data_exports').where('id', job.id).update({ expires_at: new Date(Date.now() - 31 * 86400_000) });
    expect(await worker.purgeOldJobs()).toBe(1);
  });

  it('answers 401 UNAUTHENTICATED for missing, invalid or deleted-account tokens', async () => {
    const noAuth = await fetch(`${base}${PATH}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: '{}' });
    expect(noAuth.status).toBe(401);
    expectError(await noAuth.json(), 'UNAUTHENTICATED');
    const bad = await status('not-a-jwt', 'exp_X');
    expect(bad.status).toBe(401);
    expectError(await bad.json(), 'UNAUTHENTICATED');
    const forged = jwt.sign({ sub: owner.id, email: 'x' }, { secret: 'wrong-secret' });
    expect((await download(forged, 'exp_X')).status).toBe(401);

    const gone = await makeUser('deleted@export-it.test');
    await knex('users').where('id', gone.id).update({ deleted_at: new Date() });
    const res = await create(gone.token);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ statusCode: 401, message: ['User not found'] });
  });

  it('answers 400 INVALID_EXPORT_REQUEST for a missing or malformed key and a non-empty or broken body', async () => {
    const cases = [
      create(owner.token, { key: null }),
      create(owner.token, { key: 'not-a-uuid' }),
      create(owner.token, { key: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' }), // v1, not v4
      create(owner.token, { body: '{"accountId":"someone-else"}' }),
      create(owner.token, { body: '[]' }),
      create(owner.token, { body: '{not json' }),
      create(owner.token, { body: 'x', headers: { 'Content-Type': 'text/plain' } }),
      create(owner.token, { body: JSON.stringify({ pad: 'x'.repeat(5000) }) }),
    ];
    for (const res of await Promise.all(cases)) {
      expect(res.status).toBe(400);
      // Unreadable JSON is answered by the app-wide parser with its own message, same shape.
      expect(await res.json()).toMatchObject({ statusCode: 400, message: [expect.any(String)], correlationId: expect.any(String) });
    }
    expect(await knex('data_exports').where('user_id', owner.id).count('* as n').first()).toEqual({ n: '0' });
    expectError(await (await create(owner.token, { key: null })).json(), 'INVALID_EXPORT_REQUEST');

    // An empty body is accepted as {}.
    const empty = await fetch(`${base}${PATH}`, { method: 'POST', headers: { ...auth(owner.token), 'Idempotency-Key': randomUUID() } });
    expect(empty.status).toBe(202);
  });

  it('limits new exports per account with 429 and Retry-After, without counting replays', async () => {
    const key = randomUUID();
    for (let i = 0; i < 5; i++) expect((await create(owner.token, i === 0 ? { key } : {})).status).toBe(202);
    const limited = await create(owner.token);
    expect(limited.status).toBe(429);
    expectError(await limited.json(), 'EXPORT_RATE_LIMITED');
    const retry = Number(limited.headers.get('retry-after'));
    expect(retry).toBeGreaterThan(86_000);
    expect(retry).toBeLessThanOrEqual(86_400);
    // A replay of an accepted key still answers.
    expect((await create(owner.token, { key })).status).toBe(202);
    // Other accounts are unaffected.
    expect((await create(other.token)).status).toBe(202);
  });

  it('answers CORS for allowed origins on preflight, success and error responses', async () => {
    const pre = await fetch(`${base}${PATH}/exp_X/download`, {
      method: 'OPTIONS',
      headers: { Origin: WEB, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key' },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(pre.headers.get('access-control-allow-methods')).toEqual(expect.stringContaining('POST'));
    expect(pre.headers.get('access-control-allow-headers')).toBe('authorization,content-type,idempotency-key');

    const ok = await create(owner.token, { headers: { Origin: WEB } });
    expect(ok.status).toBe(202);
    expect(ok.headers.get('access-control-allow-origin')).toBe(WEB);
    const job = await data(ok);
    await worker.drain();
    const dl = await fetch(`${base}${PATH}/${job.id}/download`, { headers: { ...auth(owner.token), Origin: WEB } });
    expect(dl.headers.get('access-control-allow-origin')).toBe(WEB);
    expect(dl.headers.get('access-control-expose-headers')).toContain('Content-Disposition');

    for (const res of [
      await fetch(`${base}${PATH}`, { method: 'POST', headers: { Origin: WEB } }),
      await fetch(`${base}${PATH}/nope`, { headers: { ...auth(owner.token), Origin: WEB } }),
      await create(owner.token, { key: null, headers: { Origin: WEB } }),
    ]) {
      expect([401, 404, 400]).toContain(res.status);
      expect(res.headers.get('access-control-allow-origin')).toBe(WEB);
    }
    const limitedCors = await fetch(`${base}${PATH}`, { method: 'OPTIONS', headers: { Origin: 'https://evil.test', 'Access-Control-Request-Method': 'POST' } });
    expect(limitedCors.headers.get('access-control-allow-origin')).toBeNull();
  });
});
