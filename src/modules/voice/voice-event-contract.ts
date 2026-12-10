/**
 * The /voice socket contract. Mirror of CognixAI packages/api/src/voiceEventContract.ts:
 * change both together. voice-event-contract.spec.ts fails when the gateway drifts from it.
 */

/** Events the gateway emits that both apps handle. */
export const SERVER_EVENTS = [
  'session:ready', 'session:ended', 'session:recovering', 'session:recovered', 'session:degraded',
  'session:timing:ack', 'server:restarting', 'stream:ready', 'audio:ack', 'audio:loss',
  'audio:continuity_warning', 'turns:settled', 'transcript:update', 'transcript:confirmed',
  'transcript:speaker_corrected', 'speaker:identified', 'speaker:named', 'speakers:corrected',
  'calibration:complete', 'ai:start', 'ai:token', 'ai:done', 'ai:skipped', 'ai:latency',
  'conversation:titled', 'document:generating', 'document:ready', 'document:failed',
  'entitlement:blocked', 'entitlement:warning', 'feature:unavailable', 'guest:status',
  'guest:limit_reached', 'error',
] as const;

/** Events the gateway handles from clients. */
export const CLIENT_EVENTS = [
  'session:start', 'session:end', 'session:timing:start', 'session:timing:report', 'stream:start',
  'audio:chunk', 'audio:stop', 'text:send', 'session:name_speaker', 'session:swap_speakers',
  'transcript:rename_guest',
] as const;

/** Emitted but not handled by any app (diagnostics / legacy). */
export const SERVER_ONLY_EVENTS = ['audio:finalized', 'voice_id:result'] as const;

/** Handlers no app sends to. Phase 3.2 removes them; listed so the set cannot grow silently. */
export const UNUSED_CLIENT_EVENTS = ['session:verify_owner', 'transcript:correct_speaker'] as const;

export type ServerEventName = (typeof SERVER_EVENTS)[number] | (typeof SERVER_ONLY_EVENTS)[number];
export type ClientEventName = (typeof CLIENT_EVENTS)[number] | (typeof UNUSED_CLIENT_EVENTS)[number];

/**
 * Socket.IO event maps for the /voice namespace. Event NAMES are checked at compile time:
 * emitting an event that is not in the contract fails the build. Payloads stay loosely typed.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type VoiceServerToClientEvents = { [K in ServerEventName]: (payload?: any) => void };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type VoiceClientToServerEvents = { [K in ClientEventName]: (payload?: any) => void };
