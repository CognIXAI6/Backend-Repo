import { Knex } from 'knex';

/**
 * Counts wrong guesses against a sign-in code so a code locks after a few tries
 * (AuthService.verifyOtp). Without it a 6 digit code could be brute forced inside
 * its 10 minute window.
 *
 * Additive with a default: apply BEFORE deploying code that reads it; older code ignores it.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.schema.alterTable('registration_otps', (table) => {
    table.integer('failed_attempts').notNullable().defaultTo(0);
  });
  await knex.raw(
    'CREATE INDEX IF NOT EXISTS registration_otps_email_created_idx ON registration_otps (email, created_at DESC)',
  );
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw('DROP INDEX IF EXISTS registration_otps_email_created_idx');
  await knex.schema.alterTable('registration_otps', (table) => {
    table.dropColumn('failed_attempts');
  });
}
