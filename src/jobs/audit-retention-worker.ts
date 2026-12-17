#!/usr/bin/env node
/**
 * Audit trail retention purge (PRD #40).
 *
 * Runs inside a Kubernetes CronJob (see charts/templates/audit-retention-cronjob.yaml),
 * daily by default. Deletes resolutions/dispatches rows — including the raw
 * human_expression text they carry — older than the configured retention
 * window (default 90 days). Deletion is by cutoff timestamp, not a foreign
 * key cascade: resolutions and dispatches are purged independently so an
 * old dispatch never lingers just because something unusual kept its
 * resolution row around, or vice versa.
 */

import type { Pool } from 'pg';
import { ConsoleLogger, LogLevel } from '../core/error-handling';
import { getAuditPool } from '../db/pool';
import { runMigrations } from '../db/migrate';
import * as path from 'path';

export interface RetentionResult {
  resolutionsDeleted: number;
  dispatchesDeleted: number;
}

/** Pure purge logic — cutoff computed in JS and passed as a parameter (not
 *  interpolated into SQL) so this never depends on trusting a numeric env var
 *  to be safe to concatenate into a query string. */
export async function runAuditRetention(pool: Pool, retentionDays: number): Promise<RetentionResult> {
  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

  const resolutionsResult = await pool.query('DELETE FROM resolutions WHERE created_at < $1', [cutoff]);
  const dispatchesResult = await pool.query('DELETE FROM dispatches WHERE created_at < $1', [cutoff]);

  return {
    resolutionsDeleted: resolutionsResult.rowCount ?? 0,
    dispatchesDeleted: dispatchesResult.rowCount ?? 0,
  };
}

function getRetentionDaysFromEnv(): number {
  const raw = Number(process.env.AUDIT_RETENTION_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : 90;
}

async function main(): Promise<void> {
  const logger = new ConsoleLogger('AuditRetentionWorker', LogLevel.INFO);
  const retentionDays = getRetentionDaysFromEnv();
  const pool = getAuditPool();

  // Defense-in-depth: the primary migration path is the post-install/
  // post-upgrade hook Job (charts/templates/audit-retention-cronjob.yaml),
  // but re-running an already-applied migration set here is a cheap no-op,
  // and it means this worker never depends on hook-Job execution order.
  // migrations/ is a top-level package asset (see migrate-cli.ts's comment
  // for why) — dist/jobs/ is also one level under dist/, so the same ../../ works.
  await runMigrations(pool, path.join(__dirname, '..', '..', 'migrations'));

  const result = await runAuditRetention(pool, retentionDays);
  logger.info('Audit retention purge complete', { retentionDays, ...result });

  process.stdout.write(JSON.stringify(result));
  process.stdout.write('\n');

  await pool.end();
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
}
