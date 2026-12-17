#!/usr/bin/env node
/**
 * Knowledge ingestion job worker
 *
 * Runs inside a Kubernetes Job and performs a single knowledge ingest.
 */

import { ConsoleLogger, LogLevel } from '../core/error-handling';
import { PluginManager } from '../core/plugin-manager';
import { initializePluginRegistry } from '../core/plugin-registry';
import { ingestKnowledgeDocument } from '../core/knowledge-ingestion';
import { isIngestConflictCode } from '../core/knowledge-ingest-conflict';
import { resultForJobLog } from '../core/knowledge-ingestion-limits';

/**
 * Exit code for a process ended by SIGTERM: 128 plus the signal number (15).
 */
const SIGTERM_EXIT_CODE = 143;

async function main(): Promise<void> {
  // This worker is the container's PID 1. The kernel does not apply SIGTERM's
  // default action to PID 1, so without a handler a deleted Job's pod would
  // keep running (and writing) until SIGKILL at the end of the 30 s grace
  // period. Registered before plugin discovery so a signal during start-up
  // also exits.
  process.on('SIGTERM', () => {
    process.stderr.write('knowledge-ingest-worker: received SIGTERM, exiting\n');
    process.exit(SIGTERM_EXIT_CODE);
  });

  const content = process.env.KNOWLEDGE_INGESTION_CONTENT;
  const uri = process.env.KNOWLEDGE_INGESTION_URI;
  const metadataRaw = process.env.KNOWLEDGE_INGESTION_METADATA;
  const requestId = process.env.KNOWLEDGE_INGESTION_REQUEST_ID || `job_${Date.now()}`;

  // INFO, the server's own level: the ingest's cutover decisions (a refused write, standing down, giving up) are
  // info and warn lines, and the Job's pod log is where they can be read (GitHub issue #283). The runner takes the
  // pod log's last line as the result (knowledge-ingestion-job.ts), and the container runtime reads stdout and
  // stderr apart, so a line on stderr could land after the result: every line goes to stdout, the result's
  // stream, in the order written, and none once the result is out.
  let resultWritten = false;
  const logger = new ConsoleLogger('KnowledgeIngestWorker', LogLevel.INFO, (line) => {
    if (!resultWritten) process.stdout.write(`${line}\n`);
  });

  if (!content || !uri) {
    throw new Error('KNOWLEDGE_INGESTION_CONTENT and KNOWLEDGE_INGESTION_URI are required');
  }

  const pluginManager = new PluginManager(logger);
  const pluginConfigs = PluginManager.parsePluginConfig();
  if (pluginConfigs.length === 0) {
    throw new Error('No plugins configured for ingestion worker');
  }
  await pluginManager.discoverPlugins(pluginConfigs);
  initializePluginRegistry(pluginManager);

  const metadata = metadataRaw ? JSON.parse(metadataRaw) as Record<string, unknown> : undefined;
  const result = await ingestKnowledgeDocument({ content, uri, metadata }, logger, requestId);

  resultWritten = true;
  process.stdout.write(JSON.stringify(resultForJobLog(result)));
  process.stdout.write('\n');

  if (!result.success) {
    // A controlled conflict of two concurrent ingests of one uri (INGEST_SUPERSEDED,
    // INGEST_VERSION_CONFLICT; GitHub issue #246) is a final outcome, not a crash: the worker
    // ends normally so the Job completes, the Job controller does not run the same ingest a
    // second time (backoffLimit: 1), and the runner reads the result line above and hands the
    // caller the code. Every other failure still exits 1.
    const code = (result as { error?: { code?: unknown } }).error?.code;
    if (!isIngestConflictCode(code)) {
      process.exit(1);
    }
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  process.exit(1);
});
