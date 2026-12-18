/**
 * Uses the real resend SDK with fetch stubbed, to prove what actually goes on
 * the wire: the Idempotency-Key header next to the SDK's own auth header, and
 * reply_to / text / custom headers in the body.
 */
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmailService } from './email.service';

describe('EmailService Resend request', () => {
  const realFetch = global.fetch;
  const fetchMock = jest.fn();

  beforeEach(() => {
    ['log', 'error'].forEach((m) => jest.spyOn(Logger.prototype, m as any).mockImplementation(() => undefined));
    fetchMock.mockReset().mockResolvedValue(new Response(JSON.stringify({ id: 're_123' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    global.fetch = fetchMock as any;
  });
  afterEach(() => {
    global.fetch = realFetch;
    jest.restoreAllMocks();
  });

  const service = () =>
    new EmailService({
      get: (k: string) => ({ 'email.resendApiKey': 're_test_key', 'email.fromName': 'CognIX AI', 'email.from': 'no-reply@cognixai.ca' } as any)[k],
    } as unknown as ConfigService);

  it('sends the idempotency key as a header and returns the provider id', async () => {
    const id = await service().sendEmail({
      to: ['support@cognix.test'],
      subject: 'Contact form',
      text: 'plain body',
      replyTo: 'sender@example.org',
      headers: { 'X-Entity-Ref-ID': 'cm_1' },
      idempotencyKey: 'contact-message/cm_1',
    });
    expect(id).toBe('re_123');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/emails$/);
    const headers = new Headers(init.headers);
    expect(headers.get('idempotency-key')).toBe('contact-message/cm_1');
    expect(headers.get('authorization')).toBe('Bearer re_test_key');
    expect(JSON.parse(init.body)).toMatchObject({
      from: 'CognIX AI <no-reply@cognixai.ca>',
      to: ['support@cognix.test'],
      text: 'plain body',
      reply_to: 'sender@example.org',
      headers: { 'X-Entity-Ref-ID': 'cm_1' },
    });
    expect(JSON.parse(init.body).html).toBeUndefined();
  });

  it('sends no idempotency header when none is given', async () => {
    await service().sendEmail({ to: 'a@example.org', subject: 's', html: '<p>h</p>' });
    expect(new Headers(fetchMock.mock.calls[0][1].headers).get('idempotency-key')).toBeNull();
  });
});
