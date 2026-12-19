#!/usr/bin/env node
/**
 * Standalone migration-runner entry point (PRD #40).
 *
 * Run as a Helm post-install/post-upgrade hook Job (see
 * charts/templates/audit-retention-cronjob.yaml) so the resolutions/
 * dispatches schema exists immediately after deploy. It is the only thing that
 * applies migrations in a cluster: the retention CronJob does not (GitHub #423,
 * its database role cannot create anything).
 *
 * It also creates spent_nonces (migration 004, GitHub issue #350, OpenSpec change
 * share-dispatch-spent-nonce-store), where the server records spent dispatch tokens
 * and verdicts. The server refuses every real write while that table is missing, so
 * the hook Job renders whenever Postgres is configured, even with audit retention
 * disabled. On the upgrade that introduces 004, new pods start before the hook runs
 * and refuse real writes until it finishes; running this CLI against the database
 * before the upgrade (004 uses IF NOT EXISTS) avoids that window. A release that sets
 * POSTGRES_* only through extraEnv gets no hook Job and must run this itself.
 *
 * With AUDIT_DB_SERVER_ROLE (and AUDIT_DB_RETENTION_ROLE when the retention CronJob renders) it then gives the two restricted
 * database roles their privileges and checks them (GitHub #423, audit-roles.ts): it waits for the roles, which CloudNativePG
 * creates after the chart is applied, within the same budget as the database wait, and exits 1 when a check fails. With neither
 * variable set, one credential is assumed to serve every workload, and it says that this one can delete spent nonces.
 *
 * Before it applies a migration the CLI waits for the database (GitHub issue #662, OpenSpec change migrate-cli-wait-for-database).
 * Helm starts the hook as soon as the chart's resources exist and does not wait for the CNPG Cluster, so on a cold node the Job
 * starts while Postgres is still being pulled and refuses connections. The wait (wait-for-database.ts) runs SELECT 1, retries only
 * the errors that mean "not accepting connections yet", and gives up after MIGRATE_DATABASE_WAIT_SECONDS (default 240, 0 turns it
 * off). The budget is read before anything else, so a bad value fails at once.
 */

import * as path from 'path';
import { ConsoleLogger, LogLevel } from '../core/error-handling';
import { getAuditPool } from './pool';
import { runMigrations } from './migrate';
import { PROVISION_ONLY_ENV, assertNotConnectedRole, parseAuditRoles, reconcileAuditRoles, waitForAuditRoles } from './audit-roles';
import { DATABASE_WAIT_ENV, parseDatabaseWaitSeconds, waitForDatabase } from './wait-for-database';

async function main(): Promise<void> {
  const logger = new ConsoleLogger('MigrateCLI', LogLevel.INFO);
  // Read first, before the pool reads POSTGRES_*: a budget that is not a whole number of seconds fails here, whatever else is wrong.
  const waitSeconds = parseDatabaseWaitSeconds(process.env[DATABASE_WAIT_ENV]);
  // Read before the pool too: a role name that cannot work fails before anything is connected to or changed.
  const roles = parseAuditRoles(process.env);
  const roleLogger = new ConsoleLogger('AuditRoles', LogLevel.INFO);
  const pool = getAuditPool();
  // 0 skips the wait: no check of its own, and the first error of runMigrations is the one the Job reports, as before the wait existed.
  if (waitSeconds > 0) {
    await waitForDatabase(pool, { budgetSeconds: waitSeconds, logger });
  }
  if (roles) await assertNotConnectedRole(pool, roles);
  // migrations/ is a top-level package asset, sibling to dist/ — not copied
  // into dist/ by tsc, same pattern as catalogue/intent-operations.openapi.yaml
  // (operation-catalogue.ts's catalogueFilePath()).
  const result = await runMigrations(pool, path.join(__dirname, '..', '..', 'migrations'));
  logger.info('Migrations applied', { applied: result.applied });
  if (roles) {
    await waitForAuditRoles(pool, roles, { budgetSeconds: waitSeconds, logger: roleLogger });
    await reconcileAuditRoles(pool, { roles, logger: roleLogger });
    if (process.env[PROVISION_ONLY_ENV] === 'true') {
      roleLogger.warn(
        'The audit database roles are granted and checked, but nothing is enforced yet: every workload still uses the owner ' +
          'credential, which can delete spent nonces (postgres.credentials.mode=provision)'
      );
    }
  } else {
    roleLogger.warn(
      'No audit database roles are configured (AUDIT_DB_SERVER_ROLE is not set): the server, the retention job and the migrate job ' +
        'share one database credential that can delete spent nonces (GitHub #423)'
    );
  }
  await pool.end();
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
}
