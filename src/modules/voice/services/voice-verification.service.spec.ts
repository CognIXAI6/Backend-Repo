import { ConfigService } from '@nestjs/config';
import { VoiceVerificationService } from './voice-verification.service';

function make(values: Record<string, string | undefined>) {
  const config = { get: (k: string) => values[k] } as unknown as ConfigService;
  return new VoiceVerificationService(config);
}

describe('VoiceVerificationService auth header', () => {
  const realFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, verified: true, speaker_id: 's', similarity_score: 0.9, threshold: 0.25 }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => { global.fetch = realFetch; });

  it('sends X-API-Key when configured', async () => {
    const svc = make({ 'voice.voiceVerificationUrl': 'https://sb.example', 'voice.voiceVerificationApiKey': 'k1' });
    await svc.verifySpeaker('s', 'https://res.cloudinary.com/a.wav');
    const headers = fetchMock.mock.calls[0][1].headers as Headers;
    expect(headers.get('X-API-Key')).toBe('k1');
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('omits the header when no key is configured', async () => {
    const svc = make({ 'voice.voiceVerificationUrl': 'https://sb.example' });
    await svc.verifySpeaker('s', 'https://res.cloudinary.com/a.wav');
    const headers = fetchMock.mock.calls[0][1].headers as Headers;
    expect(headers.has('X-API-Key')).toBe(false);
  });
});
