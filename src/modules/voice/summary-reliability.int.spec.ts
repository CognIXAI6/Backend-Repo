/**
 * End to end, against a REAL Postgres with all migrations applied: a recording that ends
 * must end with a summary, whatever happens to the gateway process in between.
 * Skipped unless TIMING_IT_DB_PORT is set (see recording-timing.service.int.spec.ts).
 *
 *  1. Stop, then the process dies before the summary runs -> the next boot's sweep produces it.
 *  2. The socket drops and the process restarts inside the 90s grace -> the sweep produces it.
 *  3. A retryable failure is retried automatically and then succeeds.
 *  4. A summary that keeps failing stops being retried and is left failed for the user.
 *  5. The user's Retry request is picked up by the very next sweep.
 *  6. Two sweepers can never both take the same attempt.
 */
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import knexFactory, { Knex } from 'knex';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { VoiceGateway, SUMMARY_MAX_ATTEMPTS, SUMMARY_SWEEP_MIN_AGE_MS } from './voice.gateway';
import { ConversationService } from './services/conversation.service';
import { ConversationsController } from '@/modules/conversations/conversations.controller';

const enabled = !!process.env.TIMING_IT_DB_PORT;
const d = enabled ? describe : describe.skip;

d('summary reliability across restarts and failures (real Postgres)', () => {
  let knex: Knex;
  let conversations: ConversationService;
  let userId: string;

  beforeAll(async () => {
    knex = knexFactory({
      client: 'pg',
      connection: { host: '127.0.0.1', port: Number(process.env.TIMING_IT_DB_PORT), user: 'postgres', password: 'x', database: process.env.TIMING_IT_DB_NAME ?? 'cognix_test' },
    });
    conversations = new ConversationService(knex, { get: jest.fn() } as unknown as ConfigService);
    [{ id: userId }] = await knex('users').insert({ email: `sr-${Date.now()}@example.com` }).returning('id');
  });
  afterAll(async () => {
    await knex('users').where('id', userId).delete();
    await knex.destroy();
  });
  beforeEach(() => ['log', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(Logger.prototype, m as any).mockImplementation(() => undefined)));
  afterEach(() => jest.restoreAllMocks());

  const newRecordedConversation = async () => {
    const cid = (await knex('conversations').insert({ user_id: userId, total_messages: 2, last_activity_at: new Date() }).returning('id'))[0].id as string;
    await knex('conversation_messages').insert([
      { conversation_id: cid, role: 'user', content: 'we agreed to ship the beta on friday', created_at: new Date(Date.UTC(2026, 11, 1, 9, 0)) },
      { conversation_id: cid, role: 'assistant', content: 'noted, friday beta', created_at: new Date(Date.UTC(2026, 11, 1, 9, 1)) },
    ]);
    return cid;
  };
  const row = (cid: string) => knex('conversations').where('id', cid).first();
  // Leftover owed rows from earlier runs or other suites would compete for the sweep's
  // per-pass limit; clear them so each sweep here sees this suite's conversations.
  beforeEach(() => knex('conversations').whereNot('user_id', userId).whereNotNull('summary_requested_at').update({ summary_requested_at: null }));
  /** Pretend the request was made long enough ago for the sweep to own it. */
  const age = (cid: string) => knex('conversations').where('id', cid).update({ summary_requested_at: new Date(Date.now() - SUMMARY_SWEEP_MIN_AGE_MS - 5_000) });

  /** A fresh gateway process: real ConversationService and summary path; model and storage mocked. */
  const boot = (summarise: () => Promise<unknown> = async () => ({ title: 'Beta plan', topic: 't', sections: [{ heading: 'Summary', content: 'Ship beta Friday.' }] })) => {
    const noop = {} as any;
    const deps: any[] = Array.from({ length: 18 }, () => noop);
    deps[1] = { generateConversationSummaryDocument: jest.fn(summarise) };
    deps[2] = conversations;
    deps[6] = { findById: jest.fn().mockResolvedValue({ id: userId, name: 'Tolu', email: null }) };
    deps[8] = { sendConversationSummaryEmail: jest.fn().mockResolvedValue(undefined) };
    deps[9] = { log: jest.fn() };
    deps[13] = {
      generateSummaryReport: jest.fn(async () => ({ docId: (await knex('generated_documents').insert({ user_id: userId, title: 'doc', download_url: 'https://example.com/d' }).returning('id'))[0].id, downloadUrl: 'https://example.com/d' })),
      buildSummaryReportPdfBuffer: jest.fn().mockResolvedValue(Buffer.from('pdf')),
    };
    deps[14] = { sendToUser: jest.fn().mockResolvedValue(undefined) };
    deps[15] = { getUserEntitlements: jest.fn().mockResolvedValue({ tier: 'plus', entitlements: { maxDocumentsPerMonth: 50, allowedDocumentDepths: ['brief', 'standard'], maxVoiceMinutesPerMonth: null, maxMessagesPerMonth: null } }) };
    deps[16] = { getStatus: jest.fn().mockResolvedValue({ canUse: true, used: 0, limit: 50, remaining: 50 }), tryConsume: jest.fn().mockResolvedValue({ canUse: true }), recordUsage: jest.fn().mockResolvedValue(undefined) };
    return new (VoiceGateway as any)(...deps) as any;
  };
  const liveSession = (cid: string): any => ({
    userId, conversationId: cid, isGuest: false, traceId: `t-${randomUUID()}`, cachedOwnerName: 'Tolu', otherSpeakerName: null,
    entitlements: { maxDocumentsPerMonth: 50, allowedDocumentDepths: ['brief'] }, recordingSessionId: randomUUID(), providerEpoch: 0,
    inFlightTurns: new Map(), deepgramEmitter: new EventEmitter(), closeDeepgram: jest.fn(), speakerAudioBuffers: new Map(),
    speakerAudioBytes: new Map(), resolvedSpeakers: new Map(), anonymousSpeakerLabels: new Map(), audioBuffer: [], recoveryAudioBuffer: [],
    startedAt: Date.now(),
  });

  it('1. Stop, then the process dies before the summary runs: the next boot produces it', async () => {
    const cid = await newRecordedConversation();
    const first = boot();
    first.sessions.set('sock', liveSession(cid));
    jest.spyOn(first, 'drainSessionTurns').mockResolvedValue({ complete: true });
    jest.spyOn(first, 'finalizeSessionOnExit').mockImplementation(() => new Promise(() => {})); // dies mid-way
    await first.handleSessionEnd({ id: 'sock', emit: jest.fn() });
    expect((await row(cid)).summary_requested_at).not.toBeNull();

    await age(cid);
    const second = boot();
    // Other suites sharing this database may leave owed rows too, so assert on this conversation.
    expect(await second.sweepOwedSummaries()).toBeGreaterThanOrEqual(1);
    const after = await row(cid);
    expect(after.summary_status).toBe('ready');
    expect(after.summary_document_id).toBeTruthy();
    expect(after.summary_requested_at).toBeNull();
    expect(after.summary_attempts).toBe(1);
  });

  it('2. The socket drops and the process restarts inside the disconnect grace: the sweep produces it', async () => {
    const cid = await newRecordedConversation();
    const first = boot();
    first.sessions.set('sock', liveSession(cid));
    jest.spyOn(first, 'drainSessionTurns').mockResolvedValue({ complete: true });
    await first.handleDisconnect({ id: 'sock', emit: jest.fn() });
    expect(first.pendingDisconnectSummaries.has(cid)).toBe(true);
    for (const t of first.pendingDisconnectSummaries.values()) clearTimeout(t); // the restart
    expect((await row(cid)).summary_requested_at).not.toBeNull();

    await age(cid);
    expect(await boot().sweepOwedSummaries()).toBeGreaterThanOrEqual(1);
    expect((await row(cid)).summary_status).toBe('ready');
  });

  it('3. A retryable failure is retried automatically and then succeeds', async () => {
    const cid = await newRecordedConversation();
    await conversations.requestSummary(cid, userId);
    await age(cid);
    await boot(async () => { throw new Error('model overloaded'); }).sweepOwedSummaries();
    let r = await row(cid);
    expect(r.summary_status).toBe('failed');
    expect(r.summary_requested_at).not.toBeNull(); // still owed

    await boot().sweepOwedSummaries();
    r = await row(cid);
    expect(r.summary_status).toBe('ready');
    expect(r.summary_requested_at).toBeNull();
    expect(r.summary_attempts).toBe(2);
  });

  it('4. A summary that keeps failing is retried a bounded number of times, then left failed for the user', async () => {
    const cid = await newRecordedConversation();
    await conversations.requestSummary(cid, userId);
    await age(cid);
    const failing = async () => { throw new Error('still down'); };
    for (let i = 0; i < SUMMARY_MAX_ATTEMPTS + 2; i++) await boot(failing).sweepOwedSummaries();
    const r = await row(cid);
    expect(r.summary_status).toBe('failed');
    expect(r.summary_requested_at).toBeNull();
    expect(r.summary_attempts).toBe(SUMMARY_MAX_ATTEMPTS);
    const owed = await conversations.findOwedSummaries(new Date(), SUMMARY_MAX_ATTEMPTS, 100);
    expect(owed.some((x) => x.id === cid)).toBe(false);
  });

  it('5. The user taps Retry: the very next sweep picks it up', async () => {
    const cid = await newRecordedConversation();
    await conversations.setSummaryStatus(cid, userId, 'failed', { skipReason: 'generation_error' });
    const ctrl = new ConversationsController(
      conversations, {} as any, {} as any, {} as any, {} as any,
      { getUserEntitlements: jest.fn().mockResolvedValue({ entitlements: { maxDocumentsPerMonth: 50, allowedDocumentDepths: ['brief'] } }) } as any,
      { getStatus: jest.fn().mockResolvedValue({ used: 0, limit: 50, remaining: 50, canUse: true }) } as any,
    );
    await expect(ctrl.retrySummary(userId, cid)).resolves.toEqual({ status: 'requested' });
    expect(await boot().sweepOwedSummaries()).toBeGreaterThanOrEqual(1);
    expect((await row(cid)).summary_status).toBe('ready');
  });

  it('6. Two sweepers can never both take the same attempt', async () => {
    const cid = await newRecordedConversation();
    await conversations.requestSummary(cid, userId);
    const results = await Promise.all([
      conversations.takeSummaryAttempt(cid, userId, 0),
      conversations.takeSummaryAttempt(cid, userId, 0),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});
