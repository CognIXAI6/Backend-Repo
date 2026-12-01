import { readFileSync } from 'fs';
import { join } from 'path';
import { CLIENT_EVENTS, SERVER_EVENTS, SERVER_ONLY_EVENTS, UNUSED_CLIENT_EVENTS } from './voice-event-contract';

const source = readFileSync(join(__dirname, 'voice.gateway.ts'), 'utf8');

describe('voice socket contract', () => {
  it('every event the gateway emits to clients is in the contract', () => {
    const emitted = new Set(
      [...source.matchAll(/(?:client|this\.server|socket)\.emit\(\s*['"`]([a-z_:]+)['"`]/g)].map((m) => m[1]),
    );
    const known = new Set<string>([...SERVER_EVENTS, ...SERVER_ONLY_EVENTS]);
    expect([...emitted].filter((e) => !known.has(e))).toEqual([]);
  });

  it('every handler is either used by the apps or tracked as unused', () => {
    const handled = [...source.matchAll(/@SubscribeMessage\(\s*['"]([a-z_:]+)['"]/g)].map((m) => m[1]).sort();
    expect(handled).toEqual([...CLIENT_EVENTS, ...UNUSED_CLIENT_EVENTS].sort());
  });
});
