import * as bcrypt from 'bcryptjs';
import { HttpException } from '@nestjs/common';
import { AuthService, OTP_MAX_FAILED_ATTEMPTS } from './auth.service';

/** Brute-force and email-bombing limits on the email sign-in code flow. */

function makeKnex(state: { otp?: any; recent?: Array<{ created_at: Date }> }) {
  const calls: Array<{ op: string; args: any[] }> = [];
  const knex: any = jest.fn(() => {
    const chain: any = {};
    for (const m of ['where', 'andWhere', 'orderBy']) chain[m] = jest.fn(() => chain);
    chain.first = jest.fn(() => Promise.resolve(state.otp));
    chain.select = jest.fn(() => Promise.resolve(state.recent ?? []));
    chain.increment = jest.fn(() => {
      state.otp.failed_attempts = (state.otp.failed_attempts ?? 0) + 1;
      calls.push({ op: 'increment', args: [] });
      return chain;
    });
    chain.returning = jest.fn(() => Promise.resolve([{ failed_attempts: state.otp.failed_attempts }]));
    chain.update = jest.fn((data: any) => {
      calls.push({ op: 'update', args: [data] });
      if (data.used && state.otp) state.otp.used = true;
      return Promise.resolve(1);
    });
    chain.insert = jest.fn(() => Promise.resolve());
    return chain;
  });
  return { knex, calls };
}

function makeService(knex: any) {
  const config = { get: jest.fn().mockReturnValue(undefined) } as any;
  const users = { findByEmail: jest.fn().mockResolvedValue(null) } as any;
  const email = {
    sendRegistrationOtpEmail: jest.fn().mockResolvedValue(undefined),
    sendLoginOtpEmail: jest.fn().mockResolvedValue(undefined),
  } as any;
  const errorLog = { log: jest.fn() } as any;
  return { service: new AuthService(knex, users, {} as any, config, email, errorLog), email };
}

describe('AuthService OTP limits', () => {
  it('burns a code after the maximum number of wrong guesses', async () => {
    const otp = {
      id: 'o1',
      token: await bcrypt.hash('123456', 4),
      expires_at: new Date(Date.now() + 600_000),
      failed_attempts: 0,
      used: false,
    };
    const { knex, calls } = makeKnex({ otp });
    const { service } = makeService(knex);

    for (let i = 0; i < OTP_MAX_FAILED_ATTEMPTS - 1; i++) {
      await expect(service.verifyOtp({ email: 'a@b.co', otp: '000000' })).rejects.toThrow('Invalid verification code');
    }
    await expect(service.verifyOtp({ email: 'a@b.co', otp: '000000' })).rejects.toThrow('Too many incorrect attempts');
    expect(calls.some((c) => c.op === 'update' && c.args[0].used === true)).toBe(true);

    // Even the right code is refused once the limit is reached.
    await expect(service.verifyOtp({ email: 'a@b.co', otp: '123456' })).rejects.toThrow('Too many incorrect attempts');
  });

  it('refuses a second code inside the resend cooldown with 429', async () => {
    const { knex } = makeKnex({ recent: [{ created_at: new Date(Date.now() - 10_000) }] });
    const { service, email } = makeService(knex);

    const err = await service.sendOtp({ email: 'a@b.co' }).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(JSON.stringify((err as HttpException).getResponse())).toMatch(/wait \d+ seconds/);
    expect(email.sendRegistrationOtpEmail).not.toHaveBeenCalled();
  });

  it('refuses once the per-window send cap is reached', async () => {
    const recent = Array.from({ length: 5 }, (_, i) => ({ created_at: new Date(Date.now() - (120_000 + i * 60_000)) }));
    const { knex } = makeKnex({ recent });
    const { service } = makeService(knex);

    const err = await service.sendOtp({ email: 'a@b.co' }).catch((e) => e);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(JSON.stringify((err as HttpException).getResponse())).toMatch(/Too many codes requested/);
  });

  it('sends a 6 digit code when under the limits', async () => {
    const { knex } = makeKnex({ recent: [] });
    const { service, email } = makeService(knex);

    await service.sendOtp({ email: 'A@B.co' });
    expect(email.sendRegistrationOtpEmail).toHaveBeenCalledWith('a@b.co', expect.stringMatching(/^\d{6}$/));
  });
});
