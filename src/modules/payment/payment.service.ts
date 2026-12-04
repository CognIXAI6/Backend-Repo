import { Injectable, Inject, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { buildDocumentQuota } from '@/modules/entitlements/document-quota';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { Knex } from 'knex';
import { KNEX_CONNECTION } from '@/database/database.module';
import { GeoService, getCountryConfig, CountryConfig } from './geo.service';
import { FxService } from './fx.service';
import { FlutterwaveService, FlutterwaveWebhookPayload } from './flutterwave.service';
import { PlanType, isPaidTier } from '@/modules/entitlements/entitlements.types';
import { EntitlementsService } from '@/modules/entitlements/entitlements.service';
import { UsageService } from '@/modules/entitlements/usage.service';
import { describeError } from '@/common/utils/log-safe.util';
import { ErrorLogService } from '@/modules/error-log/error-log.service';
import { EmailService } from '@/modules/email/email.service';
import { LIVE_SUBSCRIPTION_STATUSES } from '@/modules/entitlements/entitlements.service';

/**
 * A Flutterwave charge must cover at least this share of the expected plan
 * price. The tolerance absorbs FX movement between checkout and webhook; it does
 * not let a token payment unlock a paid tier.
 */
const FLUTTERWAVE_MIN_AMOUNT_RATIO = 0.9;

export type BillingCycle = 'monthly' | 'quarterly' | 'biannual' | 'yearly';

export interface SubscriptionPlan {
  id: string;
  plan_type: PlanType;
  billing_cycle: BillingCycle;
  amount_cents: number;
  currency: string;
  label: string;
  discount_percent: number;
  is_active: boolean;
  stripe_product_id: string | null;
  stripe_price_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface LocalizedPlan {
  planType: PlanType;
  billingCycle: BillingCycle;
  label: string;
  currency: string;
  amount: number;           // major unit (e.g. 12400 NGN, not kobo)
  amountDisplay: string;    // formatted: "₦12,400" / "$8"
  discountPercent: number;
  provider: 'stripe' | 'flutterwave';
  isOverride: boolean;      // true = admin-pinned price, false = live FX rate
}

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);
  private readonly stripe: Stripe;

  constructor(
    private configService: ConfigService,
    @Inject(KNEX_CONNECTION) private knex: Knex,
    private geoService: GeoService,
    private fxService: FxService,
    private flutterwaveService: FlutterwaveService,
    private entitlementsService: EntitlementsService,
    private usageService: UsageService,
    private errorLogService?: ErrorLogService,
    private emailService?: EmailService,
  ) {
    const secretKey = this.configService.get<string>('stripe.secretKey');
    if (!secretKey) {
      this.logger.warn('Stripe secret key not configured — payment features disabled');
    }
    this.stripe = new Stripe(secretKey ?? '', {
      apiVersion: '2023-10-16',
    });
  }

  // ── Plans (from DB) ──────────────────────────────────────────────────────────

  async getSubscriptionPlans(planType?: PlanType): Promise<SubscriptionPlan[]> {
    return this.knex('subscription_plans')
      .where('is_active', true)
      .modify((q) => { if (planType) q.where('plan_type', planType); })
      .orderByRaw(
        `ARRAY_POSITION(ARRAY['free','standard','plus','xpress']::text[], plan_type::text),
         ARRAY_POSITION(ARRAY['monthly','quarterly','biannual','yearly']::text[], billing_cycle::text)`,
      )
      .select('*');
  }

  // Admin kill switch for Flutterwave (app_settings key 'flutterwave_enabled',
  // seeded false — no active Flutterwave account as of this writing). When
  // off, every country that would otherwise route to Flutterwave falls back
  // to Stripe/USD instead. Flip it back via PATCH /admin/settings/flutterwave_enabled
  // once the account is restored — no deploy needed.
  private async resolveProviderConfig(country: string): Promise<CountryConfig> {
    const config = getCountryConfig(country);
    if (config.provider !== 'flutterwave') return config;

    const setting = await this.knex('app_settings').where('key', 'flutterwave_enabled').first();
    const flutterwaveEnabled = setting?.value === true;

    return flutterwaveEnabled ? config : { countryCode: country, currency: 'USD', provider: 'stripe' };
  }

  // Geo-aware plans: returns prices in the user's local currency using live FX
  // rates, or an admin-pinned override stored in subscription_plan_prices.
  async getLocalizedPlans(clientIp: string, countryOverride?: string, planType?: PlanType): Promise<LocalizedPlan[]> {
    const country = countryOverride ?? (await this.geoService.detectCountry(clientIp)) ?? 'US';
    const { currency, provider } = await this.resolveProviderConfig(country);

    this.logger.log(`getLocalizedPlans: ip=${clientIp} → country=${country} → currency=${currency} provider=${provider}`);

    const plans = await this.getSubscriptionPlans(planType);

    // Load any admin overrides for this currency in one query
    const overrides = await this.knex('subscription_plan_prices')
      .whereIn('plan_id', plans.map((p) => p.id))
      .where({ currency, is_active: true })
      .select('plan_id', 'amount_override_cents');

    const overrideMap = new Map(overrides.map((o: any) => [o.plan_id, o.amount_override_cents as number]));

    const rate = currency !== 'USD' ? await this.fxService.getRate('USD', currency) : 1;

    return plans.map((plan) => {
      const overrideCents = overrideMap.get(plan.id) ?? null;

      const amountCents =
        overrideCents !== null
          ? overrideCents
          : this.fxService.convertFromUsdCents(plan.amount_cents, currency, rate);

      const amount = amountCents / 100;
      const amountDisplay = this.fxService.formatAmount(amountCents, currency);

      return {
        planType: plan.plan_type,
        billingCycle: plan.billing_cycle,
        label: plan.label,
        currency,
        amount,
        amountDisplay,
        discountPercent: plan.discount_percent,
        provider,
        isOverride: overrideCents !== null,
      };
    });
  }

  // Backwards-compatible shape for the existing frontend contract — predates
  // the plan_type dimension, so it stays scoped to 'standard' (the one plan
  // that existed when this shape was designed) rather than returning a
  // billing_cycle-keyed map that would now collide across tiers.
  async getSubscriptionPrices(): Promise<Record<string, { label: string; amount: number; discount: number }>> {
    const plans = await this.getSubscriptionPlans('standard');
    return Object.fromEntries(
      plans.map((p) => [
        p.billing_cycle,
        { label: p.label, amount: p.amount_cents / 100, discount: p.discount_percent },
      ]),
    );
  }

  // ── Admin: FX rates + price overrides ────────────────────────────────────────

  async getFxRatesPreview() {
    return this.fxService.getAllRates();
  }

  async setPriceOverride(
    billingCycle: BillingCycle,
    currency: string,
    amountMajorUnits: number,
    planType: PlanType = 'standard',
  ): Promise<{ updated: boolean }> {
    const plan = await this.getPlanByBillingCycle(billingCycle, planType);
    const amountCents = Math.round(amountMajorUnits * 100);

    await this.knex('subscription_plan_prices')
      .insert({
        plan_id: plan.id,
        currency: currency.toUpperCase(),
        amount_override_cents: amountCents,
        is_active: true,
      })
      .onConflict(['plan_id', 'currency'])
      .merge({ amount_override_cents: amountCents, updated_at: new Date() });

    this.logger.log(`Price override set: ${planType} / ${billingCycle} / ${currency} = ${amountMajorUnits}`);
    return { updated: true };
  }

  async clearPriceOverride(
    billingCycle: BillingCycle,
    currency: string,
    planType: PlanType = 'standard',
  ): Promise<{ cleared: boolean }> {
    const plan = await this.getPlanByBillingCycle(billingCycle, planType);
    await this.knex('subscription_plan_prices')
      .where({ plan_id: plan.id, currency: currency.toUpperCase() })
      .delete();
    return { cleared: true };
  }

  private async getPlanByBillingCycle(billingCycle: BillingCycle, planType: PlanType = 'standard'): Promise<SubscriptionPlan> {
    const plan = await this.knex('subscription_plans')
      .where({ billing_cycle: billingCycle, plan_type: planType, is_active: true })
      .first();

    if (!plan) {
      throw new BadRequestException(`No active plan found for "${planType}" / billing cycle "${billingCycle}"`);
    }

    return plan;
  }

  // ── Stripe price IDs: DB-sourced, written by StripeSyncService's "publish"
  // action (AdminPlansController). Previously read from STRIPE_PRICE_* env
  // vars exclusively, to avoid drift between ad-hoc manual DB/env edits —
  // that risk doesn't apply now that a single controlled publish flow owns
  // this column. ──────────────────────────────────────────────────────────

  private async getStripePriceId(billingCycle: BillingCycle, planType: PlanType): Promise<string> {
    const plan = await this.getPlanByBillingCycle(billingCycle, planType);

    if (!plan.stripe_price_id) {
      throw new BadRequestException(
        `No Stripe price has been published for "${planType}" / "${billingCycle}" yet. ` +
          `Publish it from the admin pricing page first.`,
      );
    }

    return plan.stripe_price_id;
  }

  // Reverse lookup: given a Stripe price ID, return the plan it belongs to.
  // Used in syncSubscription so webhook events don't need to carry metadata.
  private async getPlanForPriceId(priceId: string): Promise<SubscriptionPlan | null> {
    return (await this.knex('subscription_plans').where('stripe_price_id', priceId).first()) ?? null;
  }

  // ── Fix 2: customer creation serialised with SELECT FOR UPDATE ───────────────

  private async getOrCreateStripeCustomer(
    userId: string,
    email: string,
    name?: string | null,
  ): Promise<string> {
    // No DB transaction/lock held across the Stripe calls below — holding a
    // pooled connection (and previously a `FOR UPDATE` row lock) open for
    // the duration of a network round-trip to Stripe starves the connection
    // pool for every other query in the app. Safe without the lock because
    // the idempotency keys below are deterministic per userId, not random —
    // Stripe itself already deduplicates a concurrent duplicate call and
    // returns the same customer for both, so two racing requests still
    // converge on the same stripe_customer_id.
    const user = await this.knex('users').where('id', userId).first();
    const existingId = user?.stripe_customer_id as string | null;

    if (existingId) {
      // Verify the stored ID still exists in the current Stripe mode.
      // Fails when IDs were created in test mode but live key is now active (or vice versa),
      // or when a customer was manually deleted in the Stripe dashboard.
      let valid = false;
      try {
        const existing = await this.stripe.customers.retrieve(existingId);
        valid = !(existing as Stripe.DeletedCustomer).deleted;
      } catch (err) {
        if ((err as any).code !== 'resource_missing') throw err;
        // resource_missing = stale ID (test/live mismatch or deleted) — fall through
      }

      if (valid) return existingId;

      this.logger.warn(
        `Stale Stripe customer ${existingId} for user ${userId} (test/live mismatch or deleted) — creating a new one`,
      );
    }

    // Use a different idempotency key for recreation vs first creation so Stripe
    // doesn't return the cached (now-invalid) customer from the original key.
    const idempotencyKey = existingId
      ? `customer-recreate-${userId}`
      : `customer-create-${userId}`;

    const customer = await this.stripe.customers.create(
      { email, name: name ?? undefined },
      { idempotencyKey },
    );

    await this.knex('users')
      .where('id', userId)
      .update({ stripe_customer_id: customer.id, updated_at: new Date() });

    return customer.id;
  }

  // ── Checkout session (geo-routed) ────────────────────────────────────────────

  async createCheckoutSession(
    userId: string,
    email: string,
    name: string | null | undefined,
    billingCycle: BillingCycle,
    clientIp: string,
    successUrl?: string | null,
    cancelUrl?: string | null,
    countryOverride?: string | null,
    // Defaults to 'standard' — the only paid plan that existed before the
    // plan_type dimension — so any caller that doesn't pass one yet (older
    // frontend builds mid-rollout) keeps today's behavior.
    planType: PlanType = 'standard',
  ): Promise<{ checkoutUrl: string; provider: 'stripe' | 'flutterwave'; currency: string }> {
    // Sync existing Stripe subscription first so missed-webhook users are healed
    // before the duplicate check runs (no-op when user has no stripe_customer_id).
    await this.syncSubscriptionFromStripe(userId).catch((err) =>
      this.logger.warn(`Pre-subscribe sync failed (non-fatal): ${(err as Error).message}`),
    );

    const existing = await this.getUserSubscription(userId);

    if (existing?.status === 'past_due') {
      throw new BadRequestException(
        'Your last subscription payment failed. Please update your card from the payment email or your billing settings instead of starting a new subscription.',
      );
    }

    if (existing?.cancel_at_period_end && existing.current_period_end) {
      const endsOn = new Date(existing.current_period_end).toISOString().slice(0, 10);
      throw new BadRequestException(
        `Your current plan stays active until ${endsOn}. You can start a new subscription after it ends.`,
      );
    }

    if (existing) {
      throw new BadRequestException(
        'You already have an active subscription. Your account should now reflect the correct plan — please refresh the app. If the issue persists, contact support.',
      );
    }

    const country = countryOverride ?? (await this.geoService.detectCountry(clientIp)) ?? 'US';
    const { provider, currency } = await this.resolveProviderConfig(country);

    this.logger.log(`createCheckoutSession: user=${userId} country=${country} provider=${provider} currency=${currency}`);

    const frontendUrl = this.configService.get<string>('app.frontendUrl') ?? '';
    const resolvedSuccessUrl = this.safeRedirectUrl(successUrl, `${frontendUrl}/payment/success`);
    const resolvedCancelUrl = this.safeRedirectUrl(cancelUrl, `${frontendUrl}/payment/cancel`);

    if (provider === 'flutterwave') {
      const checkoutUrl = await this.createFlutterwaveCheckout({
        userId, email, name, billingCycle, planType, currency,
        successUrl: resolvedSuccessUrl,
        cancelUrl: resolvedCancelUrl,
      });
      return { checkoutUrl, provider, currency };
    }

    // ── Stripe path ───────────────────────────────────────────────────────────
    const stripePriceId = await this.getStripePriceId(billingCycle, planType);
    const customerId = await this.getOrCreateStripeCustomer(userId, email, name);

    const baseSuccessUrl = resolvedSuccessUrl;
    const separator = baseSuccessUrl.includes('?') ? '&' : '?';
    const stripeSuccessUrl = `${baseSuccessUrl}${separator}session_id={CHECKOUT_SESSION_ID}`;

    const session = await this.stripe.checkout.sessions.create({
      customer: customerId,
      mode: 'subscription',
      payment_method_types: ['card'],
      line_items: [{ price: stripePriceId, quantity: 1 }],
      success_url: stripeSuccessUrl,
      cancel_url: resolvedCancelUrl,
      metadata: { userId, billingCycle, planType },
      // Copied onto the created Subscription object itself (session metadata
      // isn't) — syncSubscription's renewal path reads it straight from
      // subscription.metadata without needing the stripe_price_id→plan_type
      // DB fallback.
      subscription_data: { metadata: { userId, billingCycle, planType } },
    });

    if (!session.url) throw new Error('Stripe did not return a checkout URL');

    return { checkoutUrl: session.url, provider, currency };
  }

  /**
   * Checkout redirect targets come from the client, so only our own web
   * origins (FRONTEND_URL with and without www, localhost in development) and
   * the app's own URL schemes (PAYMENT_REDIRECT_SCHEMES, default "cognixai") are
   * honoured. Anything else falls back to the default page, so a crafted link
   * cannot send a paying user to a lookalike site after Stripe.
   */
  private safeRedirectUrl(candidate: string | null | undefined, fallback: string): string {
    if (!candidate) return fallback;
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      return fallback;
    }

    const schemes = (this.configService.get<string>('PAYMENT_REDIRECT_SCHEMES') ?? 'cognixai')
      .split(',')
      .map((v) => v.trim().toLowerCase().replace(/:$/, ''))
      .filter(Boolean);
    const protocol = url.protocol.replace(/:$/, '').toLowerCase();
    if (schemes.includes(protocol) || protocol === 'exp') {
      // exp:// is Expo Go during development only.
      if (protocol !== 'exp' || process.env.NODE_ENV !== 'production') return candidate;
      return fallback;
    }

    if (protocol !== 'https' && protocol !== 'http') return fallback;

    const allowedOrigins = new Set<string>();
    const frontendUrl = this.configService.get<string>('app.frontendUrl') ?? '';
    try {
      const front = new URL(frontendUrl);
      allowedOrigins.add(front.origin);
      const host = front.hostname.startsWith('www.') ? front.hostname.slice(4) : `www.${front.hostname}`;
      allowedOrigins.add(`${front.protocol}//${host}${front.port ? `:${front.port}` : ''}`);
    } catch {
      // No FRONTEND_URL configured: only the fallback is safe.
    }
    if (process.env.NODE_ENV !== 'production') {
      allowedOrigins.add('http://localhost:3000');
      allowedOrigins.add('http://localhost:3001');
    }

    if (allowedOrigins.has(url.origin)) return candidate;
    this.logger.warn("Rejected a checkout redirect outside the allowed origins; using the default page");
    return fallback;
  }

  /** What a plan costs in `currency` right now: admin override first, then live FX. */
  private async expectedPlanAmountMajor(plan: SubscriptionPlan, currency: string): Promise<number> {
    const override = await this.knex('subscription_plan_prices')
      .where({ plan_id: plan.id, currency, is_active: true })
      .first();
    if (override?.amount_override_cents != null) {
      return override.amount_override_cents / 100;
    }
    const rate = currency === 'USD' ? 1 : await this.fxService.getRate('USD', currency);
    return this.fxService.convertFromUsdCents(plan.amount_cents, currency, rate) / 100;
  }

  private async createFlutterwaveCheckout(params: {
    userId: string;
    email: string;
    name: string | null | undefined;
    billingCycle: BillingCycle;
    planType: PlanType;
    currency: string;
    successUrl: string;
    cancelUrl: string;
  }): Promise<string> {
    const { userId, email, name, billingCycle, planType, currency, successUrl } = params;

    const plan = await this.getPlanByBillingCycle(billingCycle, planType);

    // Admin override first, then live FX rate
    const amountMajorUnits = await this.expectedPlanAmountMajor(plan, currency);

    const txRef = `cognix-${userId}-${billingCycle}-${Date.now()}`;

    const link = await this.flutterwaveService.createPaymentLink({
      txRef,
      amount: amountMajorUnits,
      currency,
      email,
      name: name ?? email,
      redirectUrl: successUrl,
      description: `CognIX ${plan.label} subscription`,
      meta: { userId, billingCycle, planType, provider: 'flutterwave' },
    });

    this.logger.log(`Flutterwave checkout created: txRef=${txRef} amount=${amountMajorUnits} ${currency}`);
    return link;
  }

  // ── Flutterwave webhook ────────────────────────────────────────────────────

  async handleFlutterwaveWebhook(
    payload: FlutterwaveWebhookPayload,
    secretHashHeader: string,
  ): Promise<{ received: boolean }> {
    if (!this.flutterwaveService.verifyWebhookSignature(secretHashHeader)) {
      throw new BadRequestException('Invalid Flutterwave webhook signature');
    }

    this.logger.log(`Flutterwave event: ${payload.event}`);

    if (payload.event === 'charge.completed') {
      await this.handleFlutterwaveCharge(payload.data);
    } else {
      this.logger.log(`Unhandled Flutterwave event: ${payload.event}`);
    }

    return { received: true };
  }

  private async handleFlutterwaveCharge(data: FlutterwaveWebhookPayload['data']): Promise<void> {
    if (data.status !== 'successful') {
      this.logger.warn(`Flutterwave charge not successful: ${data.status} — txRef=${data.tx_ref}`);
      return;
    }

    // Always verify server-side — never trust the webhook payload alone
    const verified = await this.flutterwaveService.verifyTransaction(data.id);
    if (verified.status !== 'successful') {
      this.logger.warn(`Flutterwave transaction ${data.id} verification failed: ${verified.status}`);
      return;
    }

    const meta = this.flutterwaveService.parseMeta(data.meta);
    const { userId, billingCycle } = meta;
    // Older links minted before the plan_type dimension existed carry no
    // planType in meta — default to 'standard', the only paid plan back then.
    const planType = (meta.planType as PlanType | undefined) ?? 'standard';

    if (!userId || !billingCycle) {
      this.logger.warn(`Flutterwave charge missing meta: txRef=${data.tx_ref}`);
      return;
    }

    // The verified transaction must actually pay for the plan it claims. Meta is
    // set by whoever created the charge, so without this a token payment carrying
    // crafted meta would unlock a paid tier.
    let plan: SubscriptionPlan;
    try {
      plan = await this.getPlanByBillingCycle(billingCycle as BillingCycle, planType);
    } catch {
      this.logger.warn(`Flutterwave charge for unknown plan ${planType}/${billingCycle}: txRef=${data.tx_ref}`);
      return;
    }
    const paidCurrency = String(verified.currency ?? '').toUpperCase();
    const expectedAmount = await this.expectedPlanAmountMajor(plan, paidCurrency);
    if (!paidCurrency || !(Number(verified.amount) >= expectedAmount * FLUTTERWAVE_MIN_AMOUNT_RATIO)) {
      this.errorLogService?.log({
        source: 'payment',
        code: 'flutterwave_amount_mismatch',
        message: `Flutterwave charge ${data.id} paid ${verified.amount} ${paidCurrency}, expected ${expectedAmount} for ${planType}/${billingCycle}`,
        severity: 'critical',
        context: { userId, txRef: data.tx_ref },
      });
      return;
    }

    const user = await this.knex('users').where('id', userId).first();
    if (!user) {
      this.logger.warn(`Flutterwave charge: no user found for userId=${userId}`);
      return;
    }

    // Calculate subscription period based on billing cycle
    const periodDays: Record<string, number> = {
      monthly: 30, quarterly: 90, biannual: 180, yearly: 365,
    };
    const days = periodDays[billingCycle] ?? 30;
    const now = new Date();
    const periodEnd = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

    await this.knex('subscriptions')
      .insert({
        user_id: userId,
        stripe_subscription_id: `flw-${data.tx_ref}`, // unique reference in our DB
        stripe_price_id: null,
        billing_cycle: billingCycle,
        plan_type: planType,
        status: 'active',
        current_period_start: now,
        current_period_end: periodEnd,
      })
      .onConflict('stripe_subscription_id')
      .merge({
        status: 'active',
        plan_type: planType,
        current_period_start: now,
        current_period_end: periodEnd,
        updated_at: new Date(),
      });

    await this.entitlementsService.recomputeUserTier(userId);

    this.logger.log(
      `Flutterwave subscription activated: user=${userId} plan=${planType} billingCycle=${billingCycle} periodEnd=${periodEnd.toISOString()}`,
    );
  }

  // ── Subscriptions ─────────────────────────────────────────────────────────────

  async syncSubscriptionFromStripe(userId: string): Promise<{ synced: boolean; status: string | null }> {
    const user = await this.knex('users').where('id', userId).first();

    if (!user?.stripe_customer_id) {
      return { synced: false, status: null };
    }

    let stripeSubscriptions: Stripe.ApiList<Stripe.Subscription>;
    try {
      stripeSubscriptions = await this.stripe.subscriptions.list({
        customer: user.stripe_customer_id,
        status: 'all',
        limit: 10,
      });
    } catch (err) {
      if ((err as any).code === 'resource_missing') {
        this.logger.warn(
          `syncSubscriptionFromStripe: customer ${user.stripe_customer_id} not found in Stripe (test/live mismatch?) — user ${userId}`,
        );
        return { synced: false, status: null };
      }
      throw err;
    }

    const active = stripeSubscriptions.data.find(
      (s) => s.status === 'active' || s.status === 'trialing',
    );

    const latest = active ?? stripeSubscriptions.data[0] ?? null;

    if (!latest) {
      return { synced: false, status: null };
    }

    await this.syncSubscription(latest);

    return { synced: true, status: latest.status };
  }

  async bulkSyncAffectedUsers(): Promise<{
    total: number;
    synced: number;
    alreadyCorrect: number;
    failed: number;
    details: Array<{ userId: string; email: string; result: string }>;
  }> {
    // Target: users who gave Stripe their payment details (have a stripe_customer_id)
    // but whose account is still showing as free — i.e. the webhook never activated them.
    const candidates = await this.knex('users')
      .whereNotNull('stripe_customer_id')
      .where('subscription_tier', 'free')
      .select('id', 'email', 'stripe_customer_id');

    this.logger.log(`bulkSync: found ${candidates.length} candidate users to check`);

    let synced = 0;
    let alreadyCorrect = 0;
    let failed = 0;
    const details: Array<{ userId: string; email: string; result: string }> = [];

    for (const user of candidates) {
      try {
        const result = await this.syncSubscriptionFromStripe(user.id);
        if (result.synced && (result.status === 'active' || result.status === 'trialing')) {
          synced++;
          details.push({ userId: user.id, email: user.email, result: `activated (${result.status})` });
          this.logger.log(`bulkSync: activated user ${user.id} — sub status: ${result.status}`);
        } else {
          alreadyCorrect++;
          details.push({ userId: user.id, email: user.email, result: `no active Stripe sub (${result.status ?? 'none'})` });
        }
      } catch (err) {
        failed++;
        const msg = (err as Error).message;
        details.push({ userId: user.id, email: user.email, result: `error: ${msg}` });
        this.logger.error(`bulkSync: failed for user ${user.id} — ${describeError(err)}`);
      }
    }

    this.logger.log(`bulkSync complete — synced=${synced}, no_sub=${alreadyCorrect}, failed=${failed}`);
    return { total: candidates.length, synced, alreadyCorrect, failed, details };
  }

  async getUserSubscription(userId: string) {
    return this.knex('subscriptions')
      .where({ user_id: userId })
      .whereIn('status', [...LIVE_SUBSCRIPTION_STATUSES])
      // Same rule as EntitlementsService: rows no provider renews end at their period end.
      .where((q: Knex.QueryBuilder) =>
        q.where('stripe_subscription_id', 'like', 'sub\\_%').orWhere('current_period_end', '>', new Date()),
      )
      .orderBy('created_at', 'desc')
      .first();
  }

  // What the client calls to render a "plan & usage" screen and to decide
  // locally whether to show an upgrade prompt before even trying an action —
  // the server-side gates in voice.gateway.ts etc. are the real enforcement;
  // this is purely informational. tier/entitlements come from
  // EntitlementsService.resolveUserTier, the same resolution every gate uses,
  // so this never drifts from what's actually being enforced.
  async getMyPlan(userId: string) {
    const [{ tier, entitlements }, subscription] = await Promise.all([
      this.entitlementsService.getUserEntitlements(userId),
      this.getUserSubscription(userId),
    ]);

    const usage = await this.usageService.getAllStatuses(userId, {
      messages: entitlements.maxMessagesPerMonth,
      voice_seconds: entitlements.maxVoiceMinutesPerMonth !== null ? entitlements.maxVoiceMinutesPerMonth * 60 : null,
      documents: entitlements.maxDocumentsPerMonth,
      video_analyses: entitlements.maxVideoAnalysesPerMonth,
      web_searches: entitlements.maxWebSearchesPerMonth,
    });

    const minutes = (status: { used: number; limit: number | null; remaining: number | null; canUse: boolean }) => ({
      used: Number((status.used / 60).toFixed(1)),
      limit: status.limit !== null ? status.limit / 60 : null,
      remaining: status.remaining !== null ? Number((status.remaining / 60).toFixed(1)) : null,
      canUse: status.canUse,
    });

    return {
      tier,
      isPaid: isPaidTier(tier),
      entitlements,
      usage: {
        messages: usage.messages,
        voiceMinutes: minutes(usage.voice_seconds),
        documents: usage.documents,
        videoAnalyses: usage.video_analyses,
        webSearches: usage.web_searches,
      },
      documentQuota: buildDocumentQuota(entitlements, usage.documents),
      subscription: subscription ?? null,
    };
  }

  // Fix 1: ownership check — user can only cancel their own subscription
  // Fix 3: immediately downgrade user tier; webhook acts as self-healing fallback
  async getPaymentHistory(userId: string): Promise<{
    invoices: Array<{
      id: string;
      amount: number;
      currency: string;
      status: string;
      billingCycle: string | null;
      planType: string | null;
      periodStart: Date;
      periodEnd: Date;
      invoiceUrl: string | null;
      pdfUrl: string | null;
      paidAt: Date | null;
      createdAt: Date;
    }>;
    subscription: unknown;
  }> {
    const user = await this.knex('users').where('id', userId).first();

    if (!user?.stripe_customer_id) {
      return { invoices: [], subscription: null };
    }

    const [stripeInvoices, subscription] = await Promise.all([
      this.stripe.invoices.list({
        customer: user.stripe_customer_id,
        limit: 24,
        expand: ['data.subscription'],
      }),
      this.getUserSubscription(userId),
    ]);

    const priceIds = [...new Set(stripeInvoices.data.map((inv) => inv.lines.data[0]?.price?.id).filter(Boolean))] as string[];
    const plansByPriceId = priceIds.length
      ? new Map(
          (await this.knex('subscription_plans').whereIn('stripe_price_id', priceIds).select('stripe_price_id', 'plan_type', 'billing_cycle'))
            .map((p: any) => [p.stripe_price_id, p]),
        )
      : new Map();

    const invoices = stripeInvoices.data.map((inv) => {
      const priceId = inv.lines.data[0]?.price?.id ?? null;
      const plan = priceId ? plansByPriceId.get(priceId) : null;

      return {
        id: inv.id,
        amount: inv.amount_paid / 100,
        currency: inv.currency.toUpperCase(),
        status: inv.status ?? 'unknown',
        billingCycle: plan?.billing_cycle ?? null,
        planType: plan?.plan_type ?? null,
        periodStart: new Date((inv.period_start) * 1000),
        periodEnd: new Date((inv.period_end) * 1000),
        invoiceUrl: inv.hosted_invoice_url ?? null,
        pdfUrl: inv.invoice_pdf ?? null,
        paidAt: inv.status_transitions.paid_at ? new Date(inv.status_transitions.paid_at * 1000) : null,
        createdAt: new Date(inv.created * 1000),
      };
    });

    return { invoices, subscription };
  }

  /**
   * Cancels at the end of the paid period: the user keeps access until
   * current_period_end and Stripe sends customer.subscription.deleted then,
   * which is what downgrades them. Rows no provider renews (Flutterwave,
   * admin grants) simply stop at their period end already.
   */
  async cancelSubscription(
    userId: string,
    subscriptionId: string,
  ): Promise<{ canceled: boolean; cancelAtPeriodEnd: boolean; accessUntil: Date | null }> {
    const sub = await this.knex('subscriptions')
      .where({ stripe_subscription_id: subscriptionId, user_id: userId })
      .first();

    if (!sub) {
      throw new NotFoundException('Subscription not found');
    }

    const isStripe = typeof subscriptionId === 'string' && subscriptionId.startsWith('sub_');
    let accessUntil: Date | null = sub.current_period_end ? new Date(sub.current_period_end) : null;

    if (isStripe) {
      try {
        const updated = await this.stripe.subscriptions.update(subscriptionId, { cancel_at_period_end: true });
        accessUntil = new Date(updated.current_period_end * 1000);
      } catch (err) {
        // "No such subscription": Stripe has no record of it (deleted in the
        // dashboard, or a test/live key mismatch). Nothing is left to bill, so
        // end it here instead of failing every retry of Cancel.
        if ((err as any).code !== 'resource_missing') throw err;
        this.logger.warn(
          `cancelSubscription: Stripe has no record of ${subscriptionId} (user ${userId}) — treating as already canceled`,
        );
        await this.knex('subscriptions')
          .where('stripe_subscription_id', subscriptionId)
          .update({ status: 'canceled', canceled_at: new Date(), updated_at: new Date() });
        await this.entitlementsService.recomputeUserTier(userId);
        return { canceled: true, cancelAtPeriodEnd: false, accessUntil: null };
      }
    }

    await this.knex('subscriptions')
      .where('stripe_subscription_id', subscriptionId)
      .update({ cancel_at_period_end: true, canceled_at: new Date(), updated_at: new Date() });

    return { canceled: true, cancelAtPeriodEnd: true, accessUntil };
  }

  // ── Webhook ───────────────────────────────────────────────────────────────────

  async handleWebhook(
    payload: Buffer,
    signature: string,
  ): Promise<{ received: boolean }> {
    const webhookSecret = this.configService.get<string>('stripe.webhookSecret');

    let event: Stripe.Event;
    try {
      this.logger.log(
        `Webhook received — size=${payload.length}b, signature=${signature ? 'present' : 'MISSING'}, secret_configured=${!!webhookSecret}`,
      );
      event = this.stripe.webhooks.constructEvent(payload, signature, webhookSecret ?? '');
    } catch (err) {
      this.logger.error(`Webhook signature verification failed: ${(err as Error).message}`);
      // Usually a rotated or wrong STRIPE_WEBHOOK_SECRET, which silently stops
      // every activation, so it alerts rather than just logging.
      this.errorLogService?.log({
        source: 'payment',
        code: 'stripe_webhook_signature_failed',
        message: (err as Error).message,
        severity: 'error',
      });
      throw new BadRequestException('Webhook signature verification failed');
    }

    this.logger.log(`Stripe event received: ${event.type}`);

    switch (event.type) {
      case 'checkout.session.completed':
        await this.handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session);
        break;
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
        await this.syncSubscription(event.data.object as Stripe.Subscription);
        break;
      case 'customer.subscription.deleted':
        await this.handleSubscriptionDeleted(event.data.object as Stripe.Subscription);
        break;
      case 'invoice.paid':
      case 'invoice.payment_succeeded':
        await this.handlePaymentSucceeded(event.data.object as Stripe.Invoice);
        break;
      case 'invoice.payment_failed':
        await this.handlePaymentFailed(event.data.object as Stripe.Invoice);
        break;
      // payment_intent.succeeded fires reliably even when checkout.session.completed
      // or invoice.paid are not subscribed in the Stripe dashboard. We use it as an
      // additional activation path via its linked invoice → subscription.
      case 'payment_intent.succeeded': {
        const pi = event.data.object as Stripe.PaymentIntent;
        if (pi.invoice) {
          const invoiceId = typeof pi.invoice === 'string' ? pi.invoice : (pi.invoice as Stripe.Invoice).id;
          this.logger.log(`payment_intent.succeeded — retrieving invoice ${invoiceId}`);
          const inv = await this.stripe.invoices.retrieve(invoiceId);
          await this.handlePaymentSucceeded(inv);
        }
        break;
      }
      default:
        this.logger.log(`Unhandled Stripe event: ${event.type}`);
    }

    return { received: true };
  }

  // Primary activation path — fires once after the user completes payment on
  // Stripe's hosted page.
  private async handleCheckoutCompleted(session: Stripe.Checkout.Session): Promise<void> {
    const { userId, billingCycle, planType } = (session.metadata ?? {}) as Record<string, string | undefined>;

    if (!userId || !session.subscription) {
      this.logger.warn(
        `checkout.session.completed missing metadata or subscription — session ${session.id}`,
      );
      return;
    }

    const subscriptionId =
      typeof session.subscription === 'string'
        ? session.subscription
        : session.subscription.id;

    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
    const resolvedPlanType = (planType as PlanType | undefined) ?? 'standard';

    await this.knex('subscriptions')
      .insert({
        user_id: userId,
        stripe_subscription_id: subscription.id,
        stripe_price_id: subscription.items.data[0]?.price.id ?? null,
        billing_cycle: billingCycle ?? null,
        plan_type: resolvedPlanType,
        status: subscription.status,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
        current_period_start: new Date(subscription.current_period_start * 1000),
        current_period_end: new Date(subscription.current_period_end * 1000),
      })
      .onConflict('stripe_subscription_id')
      .merge({
        status: subscription.status,
        plan_type: resolvedPlanType,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
        current_period_start: new Date(subscription.current_period_start * 1000),
        current_period_end: new Date(subscription.current_period_end * 1000),
        updated_at: new Date(),
      });

    await this.entitlementsService.recomputeUserTier(userId);

    this.logger.log(`Subscription activated for user ${userId} (plan=${resolvedPlanType}) via checkout session ${session.id}`);
  }

  // Self-healing fallback — keeps the row in sync for renewals, plan changes,
  // and any lifecycle event from the Stripe dashboard.
  private async syncSubscription(subscription: Stripe.Subscription): Promise<void> {
    const customerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer.id;

    this.logger.log(
      `syncSubscription: sub=${subscription.id}, customer=${customerId}, status=${subscription.status}`,
    );

    let user = await this.knex('users').where('stripe_customer_id', customerId).first();

    // Self-heal: stripe_customer_id lookup can miss — e.g. a subscription
    // created outside our own createCheckoutSession flow (Payment Link,
    // Dashboard, or any path that never called getOrCreateStripeCustomer)
    // never got the ID written to the user's row at all. The subscription's
    // own metadata carries userId regardless (copied there at checkout
    // creation, see subscription_data.metadata above) — fall back to it
    // rather than silently dropping a real, successful payment. Previously
    // this returned here with just a warning: a webhook that delivered 200
    // OK could still leave subscriptions/users completely unwritten.
    if (!user) {
      const metadataUserId = subscription.metadata?.userId;
      if (metadataUserId) {
        user = await this.knex('users').where('id', metadataUserId).first();
        if (user) {
          this.logger.warn(
            `syncSubscription: no user for Stripe customer ${customerId}, recovered via subscription.metadata.userId=${metadataUserId} — backfilling stripe_customer_id`,
          );
          await this.knex('users').where('id', user.id).update({ stripe_customer_id: customerId, updated_at: new Date() });
        }
      }
    }

    if (!user) {
      this.logger.warn(`syncSubscription: no user found for Stripe customer ${customerId} (and no usable metadata.userId) — cannot activate`);
      return;
    }

    this.logger.log(`syncSubscription: matched user ${user.id}`);

    const priceId = subscription.items.data[0]?.price.id ?? null;
    const plan = priceId ? await this.getPlanForPriceId(priceId) : null;
    const billingCycle = plan?.billing_cycle ?? null;
    // Metadata carries plan_type from checkout creation for new subscriptions;
    // falls back to the plan the Stripe price itself resolves to (set by
    // StripeSyncService's publish flow), then 'standard' for anything older
    // than both mechanisms.
    const planType = (subscription.metadata?.planType as PlanType | undefined) ?? plan?.plan_type ?? 'standard';

    if (priceId && !plan) {
      this.logger.warn(
        `syncSubscription: price ${priceId} not found in subscription_plans — billing_cycle will be null`,
      );
    }

    await this.knex('subscriptions')
      .insert({
        user_id: user.id,
        stripe_subscription_id: subscription.id,
        stripe_price_id: priceId,
        billing_cycle: billingCycle,
        plan_type: planType,
        status: subscription.status,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
        current_period_start: new Date(subscription.current_period_start * 1000),
        current_period_end: new Date(subscription.current_period_end * 1000),
      })
      .onConflict('stripe_subscription_id')
      .merge({
        status: subscription.status,
        plan_type: planType,
        cancel_at_period_end: Boolean(subscription.cancel_at_period_end),
        current_period_start: new Date(subscription.current_period_start * 1000),
        current_period_end: new Date(subscription.current_period_end * 1000),
        updated_at: new Date(),
      });

    // Tier comes from all of the user's live subscriptions, not just this one,
    // so a late event about an old subscription cannot downgrade a newer one.
    const tier = await this.entitlementsService.recomputeUserTier(user.id);

    this.logger.log(`syncSubscription: user ${user.id} → tier=${tier}, sub=${subscription.id} (${subscription.status}) upserted`);
  }

  private async handleSubscriptionDeleted(subscription: Stripe.Subscription): Promise<void> {
    await this.knex('subscriptions')
      .where('stripe_subscription_id', subscription.id)
      .update({ status: 'canceled', canceled_at: new Date(), updated_at: new Date() });

    const sub = await this.knex('subscriptions')
      .where('stripe_subscription_id', subscription.id)
      .first();

    if (sub) {
      await this.entitlementsService.recomputeUserTier(sub.user_id);
    }
  }

  private async handlePaymentSucceeded(invoice: Stripe.Invoice): Promise<void> {
    this.logger.log(`Payment succeeded for invoice ${invoice.id}`);
    if (!invoice.subscription) return;

    const subscriptionId =
      typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription.id;

    const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
    await this.syncSubscription(subscription);
  }

  /**
   * The user keeps access while Stripe retries the card (status past_due counts
   * as live). Stripe ends the subscription, or marks it unpaid, once its retry
   * schedule runs out, and that event is what downgrades them. Here we record
   * the failure, alert, and tell the user to update their card.
   */
  private async handlePaymentFailed(invoice: Stripe.Invoice): Promise<void> {
    this.logger.warn(`Payment failed for invoice ${invoice.id}`);
    if (!invoice.subscription) return;

    const subscriptionId =
      typeof invoice.subscription === 'string' ? invoice.subscription : invoice.subscription.id;

    await this.knex('subscriptions')
      .where('stripe_subscription_id', subscriptionId)
      .update({ status: 'past_due', updated_at: new Date() });

    const sub = await this.knex('subscriptions')
      .where('stripe_subscription_id', subscriptionId)
      .first();

    this.errorLogService?.log({
      source: 'payment',
      code: 'stripe_payment_failed',
      message: `Invoice ${invoice.id} payment failed (attempt ${invoice.attempt_count ?? '?'})`,
      severity: 'warn',
      context: { userId: sub?.user_id ?? null, subscriptionId, attemptCount: invoice.attempt_count ?? null },
    });

    if (!sub) return;

    // First failure only: Stripe retries several times and each retry fires this event again.
    if ((invoice.attempt_count ?? 1) > 1 || !this.emailService) return;
    const user = await this.knex('users').where('id', sub.user_id).first();
    if (!user?.email) return;
    const frontendUrl = this.configService.get<string>('app.frontendUrl') ?? '';
    const updateUrl = invoice.hosted_invoice_url ?? `${frontendUrl}/settings`;
    this.emailService
      .sendEmail({
        to: user.email,
        subject: 'Your CognIX payment did not go through',
        html: `
          <div style="font-family: Arial, sans-serif; padding: 20px; color: #333; max-width: 560px;">
            <h2 style="margin-top:0;">We could not take your subscription payment</h2>
            <p>Hi ${user.name ? String(user.name).replace(/[<>&"]/g, '') : 'there'},</p>
            <p>Your card was declined for your CognIX subscription. Your plan stays active while we retry the payment over the next few days.</p>
            <p>To avoid losing access, please update your payment method or pay the invoice now.</p>
            <p><a href="${updateUrl}" style="display:inline-block;background:#4f46e5;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;">Pay invoice</a></p>
            <p style="color:#666;font-size:12px;">If you have already updated your card, you can ignore this email.</p>
          </div>
        `,
      })
      .catch((err) => this.logger.error(`Payment failed email not sent for user ${sub.user_id}: ${describeError(err)}`));
  }
}
