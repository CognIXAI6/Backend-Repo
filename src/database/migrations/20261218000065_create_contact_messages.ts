import { Knex } from 'knex';

/**
 * Contact Us submissions from the web and mobile forms (POST /api/v1/contact/messages).
 *
 * One row holds the submission, its public receipt id, its idempotency key and
 * its pending support-inbox delivery, so a single INSERT records all of them
 * atomically. idempotency_key is unique and kept for the life of the row, which
 * covers the 24 hour replay window the clients rely on.
 *
 * contact_rate_limits is a fixed-window counter shared by every API worker
 * (PM2 runs the API in cluster mode, so in-process counters would not hold).
 *
 * Additive: apply BEFORE deploying code that reads it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('contact_messages', (table) => {
    table.text('id').primary();
    table.uuid('idempotency_key').notNullable().unique();
    table.string('payload_hash', 64).notNullable();
    table.text('first_name').notNullable();
    table.text('last_name').notNullable();
    table.text('email').notNullable();
    table.text('contacting_as').notNullable();
    table.text('message').notNullable();
    table.text('channel').notNullable().defaultTo('native');
    table.string('ip_hash', 64).nullable();
    table.text('delivery_status').notNullable().defaultTo('pending');
    table.integer('delivery_attempts').notNullable().defaultTo(0);
    table.timestamp('next_attempt_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('lease_expires_at', { useTz: true }).nullable();
    table.text('last_error_code').nullable();
    table.text('provider_message_id').nullable();
    table.timestamp('delivered_at', { useTz: true }).nullable();
    table.timestamp('resolved_at', { useTz: true }).nullable();
    table.uuid('resolved_by').nullable().references('id').inTable('admins').onDelete('SET NULL');
    table.text('resolution_note').nullable();
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.raw(`
    ALTER TABLE contact_messages
      ADD CONSTRAINT contact_messages_contacting_as_check
        CHECK (contacting_as IN ('individual', 'business', 'partner', 'other')),
      ADD CONSTRAINT contact_messages_delivery_status_check
        CHECK (delivery_status IN ('pending', 'sending', 'delivered', 'failed')),
      ADD CONSTRAINT contact_messages_channel_check
        CHECK (channel IN ('web', 'native'))
  `);
  await knex.raw(
    'CREATE INDEX contact_messages_delivery_due_idx ON contact_messages (delivery_status, next_attempt_at)',
  );
  await knex.raw('CREATE INDEX contact_messages_created_idx ON contact_messages (created_at DESC)');

  await knex.schema.createTable('contact_rate_limits', (table) => {
    table.text('key').primary();
    table.timestamp('window_start', { useTz: true }).notNullable();
    table.integer('count').notNullable();
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('contact_rate_limits');
  await knex.schema.dropTableIfExists('contact_messages');
}
