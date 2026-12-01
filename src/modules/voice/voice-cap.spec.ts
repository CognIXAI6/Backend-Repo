import { Logger } from '@nestjs/common';
import { VoiceGateway, VOICE_CAP_WARNING_SECONDS, GUEST_MAX_SESSION_SECONDS, planModeFor } from './voice.gateway';

const noop = {} as any;
function gatewayWith(overrides: Record<number, any> = {}) {
  const deps: any[] = Array.from({ length: 18 }, (_, i) => overrides[i] ?? noop);
  return new (VoiceGateway as any)(...deps) as any;
}
const client = (id = 'sock-cap') => ({ id, emit: jest.fn() }) as any;
const emitted = (c: any, event: string) => c.emit.mock.calls.filter((x: any[]) => x[0] === event).map((x: any[]) => x[1]);

describe('VoiceGateway voice allowance cap', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    ['log', 'warn', 'error', 'debug'].forEach((m) => jest.spyOn(Logger.prototype, m as any).mockImplementation(() => undefined));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('warns before the allowance runs out, then blocks and ends the session through session:end', async () => {
    const gw = gatewayWith();
    const c = client();
    const session: any = { isGuest: false, traceId: 't', entitlements: { maxVoiceMinutesPerMonth: 30 } };
    gw.sessions.set(c.id, session);
    const end = jest.spyOn(gw, 'handleSessionEnd').mockResolvedValue(undefined);

    gw.scheduleVoiceCap(c, session, 300);

    jest.advanceTimersByTime((300 - VOICE_CAP_WARNING_SECONDS) * 1000);
    expect(emitted(c, 'entitlement:warning')).toEqual([expect.objectContaining({ reason: 'voice_minutes_low', remainingSeconds: VOICE_CAP_WARNING_SECONDS })]);
    expect(end).not.toHaveBeenCalled();

    jest.advanceTimersByTime(VOICE_CAP_WARNING_SECONDS * 1000);
    await Promise.resolve();
    expect(emitted(c, 'entitlement:blocked')).toEqual([expect.objectContaining({ reason: 'voice_minutes_exhausted', midSession: true })]);
    expect(end).toHaveBeenCalledWith(c);
  });

  it('skips the warning when less than the warning window is left', () => {
    const gw = gatewayWith();
    const c = client();
    const session: any = { isGuest: false, traceId: 't', entitlements: { maxVoiceMinutesPerMonth: 30 } };
    gw.sessions.set(c.id, session);
    jest.spyOn(gw, 'handleSessionEnd').mockResolvedValue(undefined);
    gw.scheduleVoiceCap(c, session, 30);
    jest.advanceTimersByTime(30_000);
    expect(emitted(c, 'entitlement:warning')).toEqual([]);
    expect(emitted(c, 'entitlement:blocked')).toHaveLength(1);
  });

  it('does nothing with no cap, and clearVoiceCap cancels pending timers', () => {
    const gw = gatewayWith();
    const c = client();
    const session: any = { isGuest: false, traceId: 't' };
    gw.sessions.set(c.id, session);
    const end = jest.spyOn(gw, 'handleSessionEnd').mockResolvedValue(undefined);
    gw.scheduleVoiceCap(c, session, null);
    expect(session.voiceCapTimers ?? []).toHaveLength(0);
    gw.scheduleVoiceCap(c, session, 200);
    gw.clearVoiceCap(session);
    jest.advanceTimersByTime(1_000_000);
    expect(c.emit).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it('a timer for a session that already ended is a no-op', () => {
    const gw = gatewayWith();
    const c = client();
    const session: any = { isGuest: false, traceId: 't' };
    gw.sessions.set(c.id, session);
    const end = jest.spyOn(gw, 'handleSessionEnd').mockResolvedValue(undefined);
    gw.scheduleVoiceCap(c, session, 10);
    gw.sessions.delete(c.id);
    jest.advanceTimersByTime(10_000);
    expect(end).not.toHaveBeenCalled();
  });

  it('guests are refused dual and multi speaker modes before any provider connection', async () => {
    const deepgram = { createLiveSession: jest.fn() };
    const guestSessions = { getStatus: jest.fn().mockResolvedValue({ id: 'g1', used: 0, limit: 5, remaining: 5, canSend: true }) };
    const gw = gatewayWith({ 0: deepgram, 3: guestSessions, 9: { log: jest.fn() } });
    for (const mode of ['dual_speaker', 'multiple_speaker']) {
      const c = client(`sock-${mode}`);
      await gw.handleSessionStart(c, { guestSessionId: 'g1', mode });
      expect(emitted(c, 'entitlement:blocked')).toEqual([expect.objectContaining({ reason: 'mode_not_permitted', guest: true })]);
      expect(emitted(c, 'session:ready')).toEqual([]);
    }
    expect(deepgram.createLiveSession).not.toHaveBeenCalled();
  });

  it('guest sessions are capped at the guest maximum', () => {
    expect(GUEST_MAX_SESSION_SECONDS).toBe(600);
  });

  it('listener mode is gated and billed as single mode', () => {
    expect(planModeFor('listener')).toBe('single');
    expect(planModeFor(undefined)).toBe('single');
    expect(planModeFor('dual_speaker')).toBe('dual_speaker');
    expect(planModeFor('multiple_speaker')).toBe('multiple_speaker');
  });
});
