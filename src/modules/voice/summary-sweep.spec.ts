import { Logger } from '@nestjs/common';
import { VoiceGateway, SUMMARY_MAX_ATTEMPTS } from './voice.gateway';

const noop = {} as any;
function gatewayWith(conversationService: any) {
  const deps: any[] = Array.from({ length: 18 }, () => noop);
  deps[2] = conversationService;
  return new (VoiceGateway as any)(...deps) as any;
}
function conv(rows: any[], after: Record<string, any>) {
  return {
    findOwedSummaries: jest.fn().mockResolvedValue(rows),
    takeSummaryAttempt: jest.fn().mockResolvedValue(true),
    getConversation: jest.fn(async (id: string) => after[id]),
    clearSummaryRequest: jest.fn().mockResolvedValue(undefined),
    requestSummary: jest.fn().mockResolvedValue(true),
  };
}

describe('VoiceGateway owed summary sweep', () => {
  beforeEach(() => ['log', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(Logger.prototype, m as any).mockImplementation(() => undefined)));
  afterEach(() => jest.restoreAllMocks());

  it('finishes an owed summary lost to a restart and clears the marker once ready', async () => {
    const cs = conv([{ id: 'c1', user_id: 'u1', summary_attempts: 0 }], { c1: { summary_status: 'ready' } });
    const gw = gatewayWith(cs);
    const regen = jest.spyOn(gw.summaries, 'regenerateSummaryForConversation').mockResolvedValue({});
    await expect(gw.sweepOwedSummaries()).resolves.toBe(1);
    expect(cs.takeSummaryAttempt).toHaveBeenCalledWith('c1', 'u1', 0);
    expect(regen).toHaveBeenCalledWith('c1', 'u1');
    expect(cs.clearSummaryRequest).toHaveBeenCalledWith('c1', 'u1');
  });

  it('keeps a retryable failure owed until the last attempt, then clears it', async () => {
    const early = conv([{ id: 'c1', user_id: 'u1', summary_attempts: 0 }], { c1: { summary_status: 'failed', summary_skip_reason: 'generation_timeout' } });
    const gw1 = gatewayWith(early);
    jest.spyOn(gw1, 'regenerateSummaryForConversation').mockResolvedValue({});
    await gw1.sweepOwedSummaries();
    expect(early.clearSummaryRequest).not.toHaveBeenCalled();

    const last = conv([{ id: 'c1', user_id: 'u1', summary_attempts: SUMMARY_MAX_ATTEMPTS - 1 }], { c1: { summary_status: 'failed', summary_skip_reason: 'generation_timeout' } });
    const gw2 = gatewayWith(last);
    jest.spyOn(gw2, 'regenerateSummaryForConversation').mockResolvedValue({});
    await gw2.sweepOwedSummaries();
    expect(last.clearSummaryRequest).toHaveBeenCalled();
  });

  it('clears at once when a retry cannot help', async () => {
    const cs = conv([{ id: 'c1', user_id: 'u1', summary_attempts: 0 }], { c1: { summary_status: 'failed', summary_skip_reason: 'context_too_large' } });
    const gw = gatewayWith(cs);
    jest.spyOn(gw.summaries, 'regenerateSummaryForConversation').mockResolvedValue({});
    await gw.sweepOwedSummaries();
    expect(cs.clearSummaryRequest).toHaveBeenCalled();
  });

  it('never touches a conversation that is recording, waiting out its disconnect grace, or already running', async () => {
    const cs = conv(
      [{ id: 'live', user_id: 'u', summary_attempts: 0 }, { id: 'grace', user_id: 'u', summary_attempts: 0 }, { id: 'running', user_id: 'u', summary_attempts: 0 }],
      {},
    );
    const gw = gatewayWith(cs);
    gw.sessions.set('sock', { conversationId: 'live' });
    gw.pendingDisconnectSummaries.set('grace', setTimeout(() => undefined, 0));
    gw.summariesInFlight.add('running');
    const regen = jest.spyOn(gw.summaries, 'regenerateSummaryForConversation').mockResolvedValue({});
    await expect(gw.sweepOwedSummaries()).resolves.toBe(0);
    expect(regen).not.toHaveBeenCalled();
    expect(cs.takeSummaryAttempt).not.toHaveBeenCalled();
  });

  it('skips a row another sweeper already took', async () => {
    const cs = conv([{ id: 'c1', user_id: 'u1', summary_attempts: 0 }], {});
    cs.takeSummaryAttempt.mockResolvedValue(false);
    const gw = gatewayWith(cs);
    const regen = jest.spyOn(gw.summaries, 'regenerateSummaryForConversation').mockResolvedValue({});
    await gw.sweepOwedSummaries();
    expect(regen).not.toHaveBeenCalled();
  });

  it('does not sweep once shutdown has started', async () => {
    const cs = conv([{ id: 'c1', user_id: 'u1', summary_attempts: 0 }], {});
    const gw = gatewayWith(cs);
    gw.shuttingDown = true;
    await expect(gw.sweepOwedSummaries()).resolves.toBe(0);
    expect(cs.findOwedSummaries).not.toHaveBeenCalled();
  });

  it('session:end records the summary as owed before draining, and tells the client', async () => {
    const cs = conv([], {});
    const gw = gatewayWith(cs);
    const client = { id: 'sock', emit: jest.fn() } as any;
    const session: any = { conversationId: 'c1', userId: 'u1', isGuest: false, traceId: 't', receivedAudio: true };
    gw.sessions.set('sock', session);
    const order: string[] = [];
    cs.requestSummary.mockImplementation(async () => { order.push('owed'); return true; });
    jest.spyOn(gw, 'drainSessionTurns').mockImplementation(async () => { order.push('drain'); return { complete: true }; });
    jest.spyOn(gw, 'finalizeSessionOnExit').mockResolvedValue(undefined);
    jest.spyOn(gw, 'cleanupSession').mockImplementation(() => undefined);
    jest.spyOn(gw, 'logLifecycle').mockImplementation(() => undefined);
    jest.spyOn(gw, 'correlation').mockReturnValue({});
    await gw.handleSessionEnd(client);
    expect(order).toEqual(['owed', 'drain']);
    const ended = client.emit.mock.calls.find((c: any[]) => c[0] === 'session:ended')[1];
    expect(ended.summaryRequested).toBe(true);
  });

  it('a typed-only session (no recorded audio) never owes a summary and says none is coming', async () => {
    const cs = conv([], {});
    const gw = gatewayWith(cs);
    const client = { id: 'sock', emit: jest.fn() } as any;
    const session: any = { conversationId: 'c1', userId: 'u1', isGuest: false, traceId: 't' };
    gw.sessions.set('sock', session);
    jest.spyOn(gw, 'drainSessionTurns').mockResolvedValue({ complete: true });
    jest.spyOn(gw, 'finalizeSessionOnExit').mockResolvedValue(undefined);
    jest.spyOn(gw, 'cleanupSession').mockImplementation(() => undefined);
    jest.spyOn(gw, 'logLifecycle').mockImplementation(() => undefined);
    jest.spyOn(gw, 'correlation').mockReturnValue({});
    await gw.handleSessionEnd(client);
    expect(cs.requestSummary).not.toHaveBeenCalled();
    const ended = client.emit.mock.calls.find((c: any[]) => c[0] === 'session:ended')[1];
    expect(ended.summaryRequested).toBe(false);
  });
});
