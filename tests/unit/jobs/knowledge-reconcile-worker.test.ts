/**
 * Unit Tests: the cutover reconcile worker (the CronJob entry point)
 *
 * GitHub issue #242, OpenSpec change reconcile-stuck-kb-cutover (design D6, D7, D8; spec
 * knowledge-cutover-reconciliation, requirements "A dry run reports the plan and writes nothing"
 * and "The sweep runs as a CronJob"). The settings come from the environment the chart sets; the
 * run is driven against the stateful fake of the plugin boundary, and the exit status the worker
 * reports is asserted, not inferred.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import { readReconcileSettings, runKnowledgeReconcile } from '../../../src/jobs/knowledge-reconcile-worker.js';
import { URI_QUERY_LIMIT } from '../../../src/core/knowledge-ingestion.js';
import { clearPluginStub } from '../core/_helpers/vector-plugin-stub';
import { buildVersion, installKnowledgeStoreFake, type KnowledgeStoreFake } from '../core/_helpers/knowledge-store-fake';

const URI = 'https://example.test/docs/worker.md';
const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

describe('readReconcileSettings', () => {
  test('defaults: a one-hour grace and a normal run', () => {
    expect(readReconcileSettings({})).toEqual({ graceMs: 3_600_000, dryRun: false });
  });

  test('reads the grace period in seconds and the dry-run switch', () => {
    expect(readReconcileSettings({ KNOWLEDGE_RECONCILE_GRACE_SECONDS: '1800', KNOWLEDGE_RECONCILE_DRY_RUN: 'true' })).toEqual({
      graceMs: 1_800_000,
      dryRun: true,
    });
  });

  test.each(['0', '-5', 'abc', '', 'Infinity', 'NaN'])('a grace period of %j is not a finite number above zero: it falls back to 3600 seconds', (value) => {
    expect(readReconcileSettings({ KNOWLEDGE_RECONCILE_GRACE_SECONDS: value }).graceMs).toBe(3_600_000);
  });

  test.each(['false', 'TRUE', '1', 'yes', ''])('a dry-run value of %j is not the word true: a normal run', (value) => {
    expect(readReconcileSettings({ KNOWLEDGE_RECONCILE_DRY_RUN: value }).dryRun).toBe(false);
  });
});

describe('runKnowledgeReconcile', () => {
  let fake: KnowledgeStoreFake;
  const settings = { graceMs: 3_600_000, dryRun: false };
  const run = (overrides: Partial<typeof settings> = {}) => {
    const lines: string[] = [];
    const done = runKnowledgeReconcile({ logger, requestId: 'req-worker', settings: { ...settings, ...overrides }, write: (line) => lines.push(line) });
    return { lines, done };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fake = installKnowledgeStoreFake();
  });

  afterEach(() => {
    clearPluginStub();
  });

  test('prints one JSON summary line and exits 0 when every stuck uri converged', async () => {
    fake.seed([...buildVersion(URI, 1), ...buildVersion(URI, 2)]);

    const { lines, done } = run();
    const { summary, exitCode } = await done;

    expect(exitCode).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ suspects: 1, converged: 1, wouldConverge: 0, failed: 0, chunksRetired: 3, chunksWouldRetire: 0, scanPages: 1, scanTruncated: false, dryRun: false });
    expect(logger.info).toHaveBeenCalledWith(
      'Knowledge cutover reconcile complete',
      // GitHub issue #297: the closing line carries `unchanged` and the dry run's chunk total (0 in a normal run);
      // #315: and the chunks the scan read, both versions' 3 each.
      expect.objectContaining({ requestId: 'req-worker', unchanged: 0, chunksRetired: 3, chunksWouldRetire: 0, scannedChunks: 6, scanPages: 1, scanTruncated: false })
    );
    expect(summary.converged).toBe(1);
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('exits 1 when a uri failed, and still prints the summary', async () => {
    fake.seed([...buildVersion(URI, 1), ...buildVersion(URI, 2)]);
    fake.failOn('vector_query', (args) => (args.filter as { must?: unknown[] }).must !== undefined, 'qdrant unavailable');

    const { lines, done } = run();

    expect((await done).exitCode).toBe(1);
    expect(JSON.parse(lines[0])).toMatchObject({ failed: 1, converged: 0 });
  });

  test('exits 0 for a skipped uri: a rerun cannot change it', async () => {
    fake.seed([...buildVersion(URI, 1), ...buildVersion(URI, 2), ...buildVersion(URI, 3, { total: URI_QUERY_LIMIT - 6, state: 'retired' })]);

    const { lines, done } = run();

    expect((await done).exitCode).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ skipped: 1, failed: 0 });
    expect(fake.writes).toEqual([]);
  });

  test('exits 0 for a truncated scan: a rerun reads the same page', async () => {
    // A plugin built before paging (GitHub issue #266): one page, truncated when full.
    fake.paging('none');
    fake.seed(buildVersion(URI, 1, { total: 10000 }));

    const { lines, done } = run();

    expect((await done).exitCode).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ scanTruncated: true, scannedChunks: 10000 });
    // GitHub issue #315: the closing line says how many chunks the scan read, beside the flag that it stopped early.
    expect(logger.info).toHaveBeenCalledWith('Knowledge cutover reconcile complete', expect.objectContaining({ scannedChunks: 10000, scanTruncated: true }));
  });

  test('a failed scan rejects, so the entry point exits 1, and nothing is printed or written', async () => {
    fake.seed([...buildVersion(URI, 1), ...buildVersion(URI, 2)]);
    fake.failOn('vector_query', () => true, 'qdrant unavailable');

    const { lines, done } = run();

    await expect(done).rejects.toThrow(/qdrant unavailable/);
    expect(lines).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  test('a dry run reports the plan and writes nothing, and exits 0', async () => {
    fake.seed([...buildVersion(URI, 1), ...buildVersion(URI, 2)]);

    const { lines, done } = run({ dryRun: true });

    expect((await done).exitCode).toBe(0);
    // GitHub issue #279: the line says what would be retired as `wouldConverge`, and `converged` stays zero.
    const line = JSON.parse(lines[0]);
    expect(line).toMatchObject({ dryRun: true, wouldConverge: 1, converged: 0, chunksRetired: 0 });
    expect(line.results).toEqual([expect.objectContaining({ uri: URI, status: 'would-converge', chunksToRetire: 3, chunksRetired: 0 })]);
    expect(logger.info).toHaveBeenCalledWith('Knowledge cutover reconcile complete', expect.objectContaining({ dryRun: true, wouldConverge: 1, converged: 0 }));
    expect(fake.writes).toEqual([]);
    expect(fake.deletes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });

  test('a dry run still exits 1 when a uri failed, and its line says so', async () => {
    fake.seed([...buildVersion(URI, 1), ...buildVersion(URI, 2)]);
    fake.failOn('vector_query', (args) => (args.filter as { must?: unknown[] }).must !== undefined, 'qdrant unavailable');

    const { lines, done } = run({ dryRun: true });

    expect((await done).exitCode).toBe(1);
    expect(JSON.parse(lines[0])).toMatchObject({ dryRun: true, failed: 1, wouldConverge: 0, converged: 0, chunksWouldRetire: 0 });
  });

  test('a dry run closing line carries every count, unchanged, the chunks it would retire and the chunks it scanned among them (GitHub issues #297, #315)', async () => {
    const youngUri = 'https://example.test/docs/young.md';
    fake.seed([
      ...buildVersion(URI, 1),
      ...buildVersion(URI, 2),
      ...buildVersion(youngUri, 1),
      ...buildVersion(youngUri, 2, { indexes: [0], total: 3, ingestedAt: new Date(Date.now() - 60_000).toISOString() }), // may still be being written
    ]);

    const { lines, done } = run({ dryRun: true });

    expect((await done).exitCode).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ dryRun: true, suspects: 2, wouldConverge: 1, unchanged: 1, chunksWouldRetire: 3, chunksRetired: 0 });
    expect(logger.info).toHaveBeenCalledWith(
      'Knowledge cutover reconcile complete',
      expect.objectContaining({
        requestId: 'req-worker',
        uris: 2,
        suspects: 2,
        converged: 0,
        wouldConverge: 1,
        unchanged: 1,
        skipped: 0,
        failed: 0,
        chunksRetired: 0,
        chunksWouldRetire: 3,
        scannedChunks: 10, // 3 + 3 of the stuck uri, 3 + 1 of the young one
        scanPages: 1,
        scanTruncated: false,
        dryRun: true,
      })
    );
    expect(fake.writes).toEqual([]);
  });
});
