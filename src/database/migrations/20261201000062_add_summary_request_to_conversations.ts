import { Knex } from 'knex';

/**
 * Durable "a summary is owed for this conversation" marker.
 *
 * Summaries used to be owed only in gateway memory (a 90s disconnect timer, an in-flight run),
 * so a deploy, crash or memory restart lost them, and a failed run stayed failed forever.
 * summary_requested_at is set when a recording ends (or the user taps Retry) and cleared once
 * the summary reaches a final state; the gateway sweeps rows still owed and finishes them.
 * summary_attempts bounds automatic retries.
 *
 * Additive and nullable: apply BEFORE deploying code that writes it; older code ignores it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('conversations', (table) => {
    table.timestamp('summary_requested_at', { useTz: true }).nullable();
    table.integer('summary_attempts').notNullable().defaultTo(0);
  });
  await knex.raw(
    `CREATE INDEX IF NOT EXISTS conversations_summary_requested_idx
       ON conversations (summary_requested_at)
      WHERE summary_requested_at IS NOT NULL AND deleted_at IS NULL`,
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP INDEX IF EXISTS conversations_summary_requested_idx');
  await knex.schema.alterTable('conversations', (table) => {
    table.dropColumn('summary_attempts');
    table.dropColumn('summary_requested_at');
  });
}
