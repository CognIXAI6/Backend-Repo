import { PaymentService } from './payment.service';

/**
 * Lifecycle edges: redirect allow-list, cancel at period end, failed payments
 * keeping access, and Flutterwave amount verification.
 */

function makeConfig(values: Record<string, string | undefined>) {
  return { get: jest.fn((key: string) => values[key]) } as any;
}

function makeKnex(tables: Record<string, any>) {
  const updates: Array<{ table: string; data: any }> = [];
  const knex: any = jest.fn((table: string) => {
    const row = tables[table];
    const chain: any = {
      where: jest.fn(() => chain),
      whereIn: jest.fn(() => chain),
      orderBy: jest.fn(() => chain),
      first: jest.fn(() => Promise.resolve(typeof row === 'function' ? row() : row)),
      update: jest.fn((data: any) => {
        updates.push({ table, data });
        return Promise.resolve(1);
      }),
      insert: jest.fn(() => chain),
      onConflict: jest.fn(() => chain),
      merge: jest.fn(() => Promise.resolve(undefined)),
    };
    return chain;
  });
  return { knex, updates };
}

function makeService(opts: {
  config?: Record<string, string | undefined>;
  tables?: Record<string, any>;
  flutterwave?: any;
  fx?: any;
}) {
  const { knex, updates } = makeKnex(opts.tables ?? {});
  const entitlements = { recomputeUserTier: jest.fn().mockResolvedValue('free') };
  const errorLog = { log: jest.fn() };
  const email = { sendEmail: jest.fn().mockResolvedValue(undefined) };
  const service: any = new PaymentService(
    makeConfig({ 'stripe.secretKey': 'sk_test_x', 'app.frontendUrl': 'https://www.cognix.ai', ...(opts.config ?? {}) }),
    knex,
    {} as any,
    opts.fx ?? ({} as any),
    opts.flutterwave ?? ({} as any),
    entitlements as any,
    {} as any,
    errorLog as any,
    email as any,
  );
  return { service, knex, updates, entitlements, errorLog, email };
}

describe('PaymentService.safeRedirectUrl', () => {
  const { service } = makeService({});
  const fallback = 'https://www.cognix.ai/payment/success';

  it.each([
    ['https://www.cognix.ai/payment/success?x=1', true],
    ['https://cognix.ai/payment/success', true],
    ['cognixai://payment/success', true],
    ['otherapp://payment/success', false],
    ['https://evil.example/phish', false],
    ['https://www.cognix.ai.evil.example/x', false],
    ['javascript:alert(1)', false],
    ['not a url', false],
  ])('%s allowed=%s', (candidate, allowed) => {
    expect(service.safeRedirectUrl(candidate, fallback)).toBe(allowed ? candidate : fallback);
  });

  it('uses the fallback when nothing is passed', () => {
    expect(service.safeRedirectUrl(undefined, fallback)).toBe(fallback);
  });
});

describe('PaymentService.cancelSubscription', () => {
  it('sets cancel_at_period_end in Stripe and keeps the user on their tier', async () => {
    const { service, updates, entitlements } = makeService({
      tables: { subscriptions: { stripe_subscription_id: 'sub_1', user_id: 'u1', current_period_end: new Date() } },
    });
    const periodEnd = 1_900_000_000;
    service.stripe = { subscriptions: { update: jest.fn().mockResolvedValue({ current_period_end: periodEnd }) } };

    const result = await service.cancelSubscription('u1', 'sub_1');

    expect(service.stripe.subscriptions.update).toHaveBeenCalledWith('sub_1', { cancel_at_period_end: true });
    expect(result).toEqual({ canceled: true, cancelAtPeriodEnd: true, accessUntil: new Date(periodEnd * 1000) });
    expect(updates.some((u) => u.table === 'users')).toBe(false);
    expect(updates.find((u) => u.table === 'subscriptions')?.data.cancel_at_period_end).toBe(true);
    expect(entitlements.recomputeUserTier).not.toHaveBeenCalled();
  });

  it('ends the row immediately when Stripe has no record of the subscription', async () => {
    const { service, updates, entitlements } = makeService({
      tables: { subscriptions: { stripe_subscription_id: 'sub_gone', user_id: 'u1' } },
    });
    service.stripe = {
      subscriptions: { update: jest.fn().mockRejectedValue(Object.assign(new Error('No such subscription'), { code: 'resource_missing' })) },
    };

    const result = await service.cancelSubscription('u1', 'sub_gone');

    expect(result.cancelAtPeriodEnd).toBe(false);
    expect(updates.find((u) => u.table === 'subscriptions')?.data.status).toBe('canceled');
    expect(entitlements.recomputeUserTier).toHaveBeenCalledWith('u1');
  });
});

describe('PaymentService.handlePaymentFailed', () => {
  it('marks past_due without downgrading, alerts, and emails on the first attempt only', async () => {
    const { service, updates, entitlements, errorLog, email } = makeService({
      tables: {
        subscriptions: { stripe_subscription_id: 'sub_1', user_id: 'u1' },
        users: { id: 'u1', email: 'a@example.com', name: 'Ada' },
      },
    });

    await service.handlePaymentFailed({ id: 'in_1', subscription: 'sub_1', attempt_count: 1, hosted_invoice_url: 'https://pay' });
    await service.handlePaymentFailed({ id: 'in_1', subscription: 'sub_1', attempt_count: 2 });

    expect(updates.filter((u) => u.table === 'users')).toHaveLength(0);
    expect(updates.find((u) => u.table === 'subscriptions')?.data.status).toBe('past_due');
    expect(entitlements.recomputeUserTier).not.toHaveBeenCalled();
    expect(errorLog.log).toHaveBeenCalledWith(expect.objectContaining({ code: 'stripe_payment_failed' }));
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    expect(email.sendEmail.mock.calls[0][0].to).toBe('a@example.com');
  });
});

describe('PaymentService Flutterwave amount check', () => {
  function setup(paid: { amount: number; currency: string }) {
    const flutterwave = {
      verifyTransaction: jest.fn().mockResolvedValue({ status: 'successful', ...paid }),
      parseMeta: jest.fn().mockReturnValue({ userId: 'u1', billingCycle: 'monthly', planType: 'plus' }),
    };
    const fx = { getRate: jest.fn().mockResolvedValue(1500), convertFromUsdCents: jest.fn((cents: number, _c: string, rate: number) => cents * rate) };
    return makeService({
      flutterwave,
      fx,
      tables: {
        users: { id: 'u1' },
        subscription_plans: { id: 'plan-plus-monthly', amount_cents: 1445, plan_type: 'plus', billing_cycle: 'monthly' },
        subscription_plan_prices: undefined,
      },
    });
  }

  it('rejects a charge far below the plan price', async () => {
    const { service, entitlements, errorLog } = setup({ amount: 100, currency: 'NGN' });
    await service.handleFlutterwaveCharge({ id: 9, status: 'successful', tx_ref: 't', meta: {} });
    expect(entitlements.recomputeUserTier).not.toHaveBeenCalled();
    expect(errorLog.log).toHaveBeenCalledWith(expect.objectContaining({ code: 'flutterwave_amount_mismatch' }));
  });

  it('activates a charge that pays the plan price', async () => {
    const { service, entitlements } = setup({ amount: 21675, currency: 'NGN' });
    await service.handleFlutterwaveCharge({ id: 9, status: 'successful', tx_ref: 't', meta: {} });
    expect(entitlements.recomputeUserTier).toHaveBeenCalledWith('u1');
  });
});
