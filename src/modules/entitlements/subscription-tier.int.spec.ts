/**
 * Tier resolution against real Postgres: which subscription rows still grant
 * access (Stripe rows by status, Flutterwave and admin grants by period end),
 * and recomputeUserTier picking the highest live tier.
 */
import knexFactory, { Knex } from 'knex';
import { Logger } from '@nestjs/common';
import { EntitlementsService } from './entitlements.service';

const enabled = !!process.env.TIMING_IT_DB_PORT;
const d = enabled ? describe : describe.skip;

d('subscription tier resolution (real Postgres)', () => {
  let knex: Knex;
  let service: EntitlementsService;
  let userId: string;

  const day = 24 * 60 * 60 * 1000;
  const past = () => new Date(Date.now() - day);
  const future = () => new Date(Date.now() + 30 * day);

  beforeAll(async () => {
    knex = knexFactory({
      client: 'pg',
      connection: { host: '127.0.0.1', port: Number(process.env.TIMING_IT_DB_PORT), user: 'postgres', password: 'x', database: process.env.TIMING_IT_DB_NAME ?? 'cognix_test' },
    });
    service = new EntitlementsService(knex);
  });
  afterAll(async () => {
    await knex.destroy();
  });
  beforeEach(async () => {
    ['log', 'warn', 'error'].forEach((m) => jest.spyOn(Logger.prototype, m as any).mockImplementation(() => undefined));
    [{ id: userId }] = await knex('users')
      .insert({ email: `tier-${Date.now()}-${Math.random()}@example.com`, subscription_tier: 'free' })
      .returning('id');
  });
  afterEach(async () => {
    await knex('subscriptions').where('user_id', userId).delete();
    await knex('users').where('id', userId).delete();
    jest.restoreAllMocks();
  });

  const addSub = (id: string, plan: string, status: string, periodEnd: Date) =>
    knex('subscriptions').insert({
      user_id: userId,
      stripe_subscription_id: id,
      plan_type: plan,
      status,
      current_period_start: new Date(periodEnd.getTime() - 30 * day),
      current_period_end: periodEnd,
    });

  it('an expired Flutterwave row no longer grants access', async () => {
    await addSub(`flw-${userId}`, 'plus', 'active', past());
    expect(await service.recomputeUserTier(userId)).toBe('free');
    await knex('users').where('id', userId).update({ subscription_tier: 'plus' });
    expect(await service.resolveUserTier(userId)).toBe('free');
  });

  it('an admin grant inside its period grants access', async () => {
    await addSub(`admin-grant-${userId}`, 'xpress', 'active', future());
    expect(await service.recomputeUserTier(userId)).toBe('xpress');
    expect(await service.resolveUserTier(userId)).toBe('xpress');
  });

  it('a Stripe row is trusted by status even when its period end has passed (late renewal webhook)', async () => {
    await addSub(`sub_${userId.slice(0, 8)}`, 'standard', 'active', past());
    expect(await service.recomputeUserTier(userId)).toBe('standard');
  });

  it('past_due keeps access; unpaid and canceled do not', async () => {
    await addSub(`sub_a${userId.slice(0, 8)}`, 'plus', 'past_due', future());
    expect(await service.recomputeUserTier(userId)).toBe('plus');
    await knex('subscriptions').where('user_id', userId).update({ status: 'unpaid' });
    expect(await service.recomputeUserTier(userId)).toBe('free');
  });

  it('a late event about an old canceled subscription does not mask a newer live one', async () => {
    await addSub(`sub_old${userId.slice(0, 8)}`, 'xpress', 'canceled', past());
    await addSub(`sub_new${userId.slice(0, 8)}`, 'standard', 'active', future());
    expect(await service.recomputeUserTier(userId)).toBe('standard');
  });

  it('the highest live tier wins', async () => {
    await addSub(`sub_s${userId.slice(0, 8)}`, 'standard', 'active', future());
    await addSub(`admin-grant-${userId}`, 'plus', 'active', future());
    expect(await service.recomputeUserTier(userId)).toBe('plus');
  });
});
