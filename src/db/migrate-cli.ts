#!/usr/bin/env node
/**
 * Standalone migration-runner entry point (PRD #40).
 *
 * Run as a Helm post-install/post-upgrade hook Job (see
 * charts/templates/audit-retention-cronjob.yaml) so the resolutions/
 * dispatches schema exists immediately after deploy — not only after the
 * retention CronJob's first daily run (which also re-runs migrations as a
 * defense-in-depth no-op, but that's a 24h gap this hook closes).
 *
 * It also creates spent_nonces (migration 004, GitHub issue #350, OpenSpec change
 * share-dispatch-spent-nonce-store), where the server records spent dispatch tokens
 * and verdicts. The server refuses every real write while that table is missing, so
 * the hook Job renders whenever Postgres is configured, even with audit retention
 * disabled. On the upgrade that introduces 004, new pods start before the hook runs
 * and refuse real writes until it finishes; running this CLI against the database
 * before the upgrade (004 uses IF NOT EXISTS) avoids that window. A release that sets
 * POSTGRES_* only through extraEnv gets no hook Job and must run this itself.
 */

import * as path from 'path';
import { ConsoleLogger, LogLevel } from '../core/error-handling';
import { getAuditPool } from './pool';
import { runMigrations } from './migrate';

async function main(): Promise<void> {
  const logger = new ConsoleLogger('MigrateCLI', LogLevel.INFO);
  const pool = getAuditPool();
  // migrations/ is a top-level package asset, sibling to dist/ — not copied
  // into dist/ by tsc, same pattern as catalogue/intent-operations.openapi.yaml
  // (operation-catalogue.ts's catalogueFilePath()).
  const result = await runMigrations(pool, path.join(__dirname, '..', '..', 'migrations'));
  logger.info('Migrations applied', { applied: result.applied });
  await pool.end();
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
}
