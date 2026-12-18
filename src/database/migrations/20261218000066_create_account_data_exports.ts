import { Knex } from 'knex';

/**
 * Account data exports (POST/GET /api/v1/account/data-exports).
 *
 * data_exports is both the job a client polls and the queue entry the export
 * worker claims, so one INSERT records the request and reserves its place in
 * the queue atomically. idempotency_key is unique per account; the service
 * clears it once it is older than the 24 hour replay window.
 *
 * data_export_archives holds the finished ZIP. It is kept apart so status reads
 * never touch the archive bytes, and it is deleted when the archive expires
 * (or with the job, or with the account) while the job row stays behind for a
 * while so clients can still show "expired".
 *
 * Additive: apply BEFORE deploying code that reads it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.createTable('data_exports', (table) => {
    table.text('id').primary();
    table.uuid('user_id').notNullable().references('id').inTable('users').onDelete('CASCADE');
    table.uuid('idempotency_key').nullable();
    table.text('status').notNullable().defaultTo('queued');
    table.integer('attempts').notNullable().defaultTo(0);
    table.timestamp('next_attempt_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('lease_expires_at', { useTz: true }).nullable();
    table.timestamp('started_at', { useTz: true }).nullable();
    table.timestamp('completed_at', { useTz: true }).nullable();
    table.timestamp('expires_at', { useTz: true }).nullable();
    table.text('last_error_code').nullable();
    table.integer('archive_bytes').nullable();
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
    table.timestamp('updated_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });

  await knex.raw(`
    ALTER TABLE data_exports
      ADD CONSTRAINT data_exports_status_check
        CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'expired')),
      ADD CONSTRAINT data_exports_ready_expiry_check
        CHECK (status <> 'ready' OR expires_at IS NOT NULL)
  `);
  await knex.raw(
    'CREATE UNIQUE INDEX data_exports_user_key_uniq ON data_exports (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL',
  );
  await knex.raw('CREATE INDEX data_exports_user_created_idx ON data_exports (user_id, created_at DESC)');
  await knex.raw('CREATE INDEX data_exports_due_idx ON data_exports (status, next_attempt_at)');
  await knex.raw('CREATE INDEX data_exports_expiry_idx ON data_exports (status, expires_at)');

  await knex.schema.createTable('data_export_archives', (table) => {
    table.text('export_id').primary().references('id').inTable('data_exports').onDelete('CASCADE');
    table.binary('content').notNullable();
    table.integer('byte_size').notNullable();
    table.string('sha256', 64).notNullable();
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.dropTableIfExists('data_export_archives');
  await knex.schema.dropTableIfExists('data_exports');
}
