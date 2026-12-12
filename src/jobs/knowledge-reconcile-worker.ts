#!/usr/bin/env node
/**
 * Knowledge cutover reconcile worker
 *
 * GitHub issue #242, OpenSpec change reconcile-stuck-kb-cutover (design D6 to D8). Runs inside a
 * Kubernetes CronJob (charts/templates/kb-reconcile-cronjob.yaml), every 15 minutes by default: one
 * sweep that converges every uri left with two active versions to its highest complete one, by
 * retiring only (src/core/knowledge-cutover-reconciler.ts). It prints one JSON summary line, like the
 * other workers, and exits 1 when the scan failed or any uri failed, so a Job that did not fully
 * converge shows as Failed and Kubernetes' one retry tries again.
 */

import { ConsoleLogger, LogLevel, type Logger } from '../core/error-handling';
import { PluginManager } from '../core/plugin-manager';
import { initializePluginRegistry } from '../core/plugin-registry';
import {
  reconcileKnowledgeBase,
  type ReconcileSummary,
  type UriReconcileResult,
} from '../core/knowledge-cutover-reconciler';

/** An incomplete version is presumed dead after this long without a newer chunk (design D4). */
const DEFAULT_GRACE_SECONDS = 3600;

/**
 * Exit code for a process ended by SIGTERM: 128 plus the signal number (15).
 */
const SIGTERM_EXIT_CODE = 143;

export interface ReconcileSettings {
  graceMs: number;
  dryRun: boolean;
}

/**
 * The settings the chart passes as environment variables. A grace period that is not a finite number
 * above zero falls back to the default (zero would make every partial version look dead at once), and
 * only the word `true` switches the dry run on, so a typo never turns it on or off by accident.
 */
export function readReconcileSettings(env: NodeJS.ProcessEnv): ReconcileSettings {
  const seconds = Number(env.KNOWLEDGE_RECONCILE_GRACE_SECONDS);
  const graceSeconds = env.KNOWLEDGE_RECONCILE_GRACE_SECONDS?.trim() && Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_GRACE_SECONDS;
  return { graceMs: graceSeconds * 1000, dryRun: env.KNOWLEDGE_RECONCILE_DRY_RUN === 'true' };
}

/** A uri that was acted on, left on purpose or failed; a plain unchanged uri is not worth a line. */
const isNonTrivial = (result: UriReconcileResult): boolean =>
  result.status !== 'unchanged' || result.reason !== undefined || result.inFlightVersions.length > 0;

/**
 * One sweep, its summary line written through `write`, and the exit status. Rejects when the scan
 * itself failed (nothing is written then); the entry point turns that into exit 1.
 */
export async function runKnowledgeReconcile(options: {
  logger: Logger;
  requestId: string;
  settings: ReconcileSettings;
  write: (line: string) => void;
}): Promise<{ summary: ReconcileSummary; exitCode: 0 | 1 }> {
  const { logger, requestId, settings, write } = options;
  const summary = await reconcileKnowledgeBase({ logger, requestId, graceMs: settings.graceMs, dryRun: settings.dryRun });

  write(JSON.stringify({ ...summary, results: summary.results.filter(isNonTrivial) }));
  logger.info('Knowledge cutover reconcile complete', {
    requestId,
    uris: summary.uris,
    suspects: summary.suspects,
    converged: summary.converged,
    wouldConverge: summary.wouldConverge,
    unchanged: summary.unchanged,
    skipped: summary.skipped,
    failed: summary.failed,
    chunksRetired: summary.chunksRetired,
    chunksWouldRetire: summary.chunksWouldRetire,
    scannedChunks: summary.scannedChunks,
    scanPages: summary.scanPages,
    scanTruncated: summary.scanTruncated,
    dryRun: summary.dryRun,
  });
  return { summary, exitCode: summary.failed > 0 ? 1 : 0 };
}

async function main(): Promise<void> {
  // This worker is the container's PID 1, which the kernel gives no default SIGTERM action. A deleted
  // Job's pod would keep going until SIGKILL otherwise. Stopping half way is safe: every retire is
  // one idempotent flip and the next run finishes the rest.
  process.on('SIGTERM', () => {
    process.stderr.write('knowledge-reconcile-worker: received SIGTERM, exiting\n');
    process.exit(SIGTERM_EXIT_CODE);
  });

  const logger = new ConsoleLogger('KnowledgeReconcileWorker', LogLevel.INFO);

  const pluginManager = new PluginManager(logger);
  const pluginConfigs = PluginManager.parsePluginConfig();
  if (pluginConfigs.length === 0) {
    throw new Error('No plugins configured for the knowledge reconcile worker');
  }
  await pluginManager.discoverPlugins(pluginConfigs);
  initializePluginRegistry(pluginManager);

  const { exitCode } = await runKnowledgeReconcile({
    logger,
    requestId: `kb-reconcile_${Date.now()}`,
    settings: readReconcileSettings(process.env),
    write: (line) => process.stdout.write(`${line}\n`),
  });
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exit(1);
  });
}
