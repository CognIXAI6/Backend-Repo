import { Knex } from 'knex';

/**
 * 1. Widen subscriptions.status to every status Stripe can send.
 *    The original column only allowed active/canceled/past_due/trialing, so a
 *    subscription that arrived as `incomplete` (3-D Secure pending, first charge
 *    failed), `unpaid` (card retries exhausted), `incomplete_expired` or `paused`
 *    failed the CHECK constraint: the webhook 500'd, Stripe retried until it
 *    gave up, and the row never reflected reality.
 * 2. cancel_at_period_end: a cancelled subscription now keeps access until its
 *    paid period ends (Stripe cancel_at_period_end), and the apps show the end date.
 *
 * Additive: apply BEFORE deploying code that writes these values.
 */
const ALL_STATUSES = [
  'active',
  'trialing',
  'past_due',
  'canceled',
  'incomplete',
  'incomplete_expired',
  'unpaid',
  'paused',
];
const ORIGINAL_STATUSES = ['active', 'canceled', 'past_due', 'trialing'];

function statusList(values: string[]): string {
  return values.map((v) => `'${v}'`).join(', ');
}

export async function up(knex: Knex): Promise<void> {
  await knex.raw('ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_status_check');
  await knex.raw(
    `ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_status_check CHECK (status IN (${statusList(ALL_STATUSES)}))`,
  );
  await knex.schema.alterTable('subscriptions', (table) => {
    table.boolean('cancel_at_period_end').notNullable().defaultTo(false);
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.alterTable('subscriptions', (table) => {
    table.dropColumn('cancel_at_period_end');
  });
  // Rows in a status the old constraint rejects are mapped to the nearest old value first.
  await knex('subscriptions').whereIn('status', ['incomplete', 'unpaid', 'paused']).update({ status: 'past_due' });
  await knex('subscriptions').where('status', 'incomplete_expired').update({ status: 'canceled' });
  await knex.raw('ALTER TABLE subscriptions DROP CONSTRAINT IF EXISTS subscriptions_status_check');
  await knex.raw(
    `ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_status_check CHECK (status IN (${statusList(ORIGINAL_STATUSES)}))`,
  );
}
