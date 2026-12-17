/**
 * Unit Tests: reconciling a knowledge-base uri that was left with two active versions
 *
 * GitHub issue #242, OpenSpec change reconcile-stuck-kb-cutover (design D1 to D7, D9; spec
 * knowledge-cutover-reconciliation). The real reconciler, the real `setChunksLifecycleState` and,
 * where a scenario needs a writer, the real `ingestKnowledgeDocument` run against one stateful
 * fake of the plugin calls (_helpers/knowledge-store-fake.ts). Nothing here waits for a race to
 * happen: an interleaving is made by a gate (`hold`) that keeps a call waiting until the test says
 * so, a failure is injected on a named call, and the clock is an argument.
 *
 * The invariants asserted wherever the reconciler writes (`expectRetireOnly`): no point is
 * deleted, no write sets a chunk active, no chunk that is already retired is written, no chunk of
 * the winner is written, and a written chunk changes nothing but its lifecycleState. The one
 * exception is two runs that planned from the same read (design D6): the second flips a chunk the
 * first already flipped, to the same value, so `{ concurrent: true }` drops only the "already
 * retired" check and the test compares the end state with a single run's instead.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { ingestKnowledgeDocument, URI_QUERY_LIMIT } from '../../../src/core/knowledge-ingestion.js';
import { reconcileKnowledgeBase, reconcileKnowledgeUri } from '../../../src/core/knowledge-cutover-reconciler.js';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge.js';
import type { Logger } from '../../../src/core/error-handling.js';
import { clearPluginStub, createEmbeddingStub } from './_helpers/vector-plugin-stub';
import {
  buildVersion,
  chunkIdOf,
  installKnowledgeStoreFake,
  pagedOk,
  type Chunk,
  type KnowledgeStoreFake,
  type Payload,
  type QueryFilter,
  type VersionSpec,
} from './_helpers/knowledge-store-fake';

const URI = 'https://example.test/docs/reconcile.md';
const OTHER_URI = 'https://example.test/docs/other.md';
const REQUEST_ID = 'req-reconcile';
const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const GRACE = 3_600_000;
const OLD = new Date(NOW - 2 * GRACE).toISOString();

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const options = (overrides: Record<string, unknown> = {}) => ({ logger, requestId: REQUEST_ID, graceMs: GRACE, now: () => NOW, ...overrides });
const version = (uri: string, n: number, spec: VersionSpec = {}) => buildVersion(uri, n, spec);

let fake: KnowledgeStoreFake;

beforeEach(() => {
  vi.clearAllMocks();
  fake = installKnowledgeStoreFake();
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return createEmbeddingStub({ dimensions: 3 }).embeddingService as never;
  });
});

afterEach(() => {
  clearPluginStub();
});

const withoutState = (payload: Payload) => Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'lifecycleState'));

/** Every write the reconciler made retired a chunk that was not retired, outside the winner, and changed nothing else. */
function expectRetireOnly(winners: number[], { concurrent = false }: { concurrent?: boolean } = {}) {
  expect(fake.deletes).toEqual([]);
  for (const write of fake.writes) {
    expect(write.overwrote, `${write.id} must already exist`).toBe(true);
    expect(write.ifAbsent).toBe(false);
    expect(write.payload.lifecycleState, `${write.id} must be set to retired`).toBe('retired');
    if (!concurrent) expect(write.previousPayload?.lifecycleState, `${write.id} was already retired`).not.toBe('retired');
    expect(winners, `${write.id} belongs to the winner`).not.toContain((write.payload.version as number | undefined) ?? 1);
    expect(withoutState(write.payload), `${write.id} must change nothing but lifecycleState`).toEqual(withoutState(write.previousPayload as Payload));
  }
}

const stateOf = (id: string) => fake.store.get(id)?.payload.lifecycleState;
const retiredWrites = () => fake.writes.filter((write) => write.payload.lifecycleState === 'retired');

describe('reconcileKnowledgeUri: a stuck cutover', () => {
  beforeEach(() => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);
  });

  test('converges to exactly one active version, the highest complete one, by retiring only', async () => {
    const result = await reconcileKnowledgeUri(URI, options());

    expect(result).toMatchObject({ uri: URI, status: 'converged', winner: 2, retiredVersions: [1], chunksRetired: 3, chunksNotRetired: 0, dryRun: false });
    expect(fake.activeVersions(URI)).toEqual([2]);
    expect(fake.writes).toHaveLength(3);
    expectRetireOnly([2]);
  });

  test('a second run writes nothing and reports the uri unchanged (idempotent)', async () => {
    await reconcileKnowledgeUri(URI, options());
    const writesAfterFirst = fake.writes.length;

    const second = await reconcileKnowledgeUri(URI, options());

    expect(second).toMatchObject({ status: 'unchanged', chunksToRetire: 0, chunksRetired: 0 });
    expect(fake.writes).toHaveLength(writesAfterFirst);
  });

  test('two reconciliations that have both read before either writes end in the same state as one', async () => {
    const gate = fake.hold('vector_update_payload', { releaseAfter: 2 });

    const both = Promise.all([reconcileKnowledgeUri(URI, options()), reconcileKnowledgeUri(URI, options())]);
    void both.finally(gate.release); // a reconciliation that never reaches the gate fails the test, it does not hang it
    const results = await both;

    // The barrier really was open: both reads came before the first write.
    const calls = fake.spy.mock.calls.map(([, tool]) => tool as string);
    expect(calls.slice(0, calls.indexOf('vector_update_payload')).filter((tool) => tool === 'vector_query').length).toBeGreaterThanOrEqual(2);
    // GitHub issue #263: both re-checked with the same guard token, so the second write of the same
    // chunk is refused and that run stops as changed concurrently; neither fails.
    expect(results.map((result) => result.status).sort()).toEqual(['converged', 'skipped']);
    expect(results.find((result) => result.status === 'skipped')).toMatchObject({ reason: 'changed-concurrently' });
    expect(fake.activeVersions(URI)).toEqual([2]);
    expect(new Set(fake.writes.map((write) => write.id)).size).toBe(3);
    expectRetireOnly([2], { concurrent: true });

    // The end state is the one a single reconciliation leaves, chunk for chunk.
    const single = installKnowledgeStoreFake();
    single.seed([...version(URI, 1), ...version(URI, 2)]);
    await reconcileKnowledgeUri(URI, options());
    const stored = (store: KnowledgeStoreFake['store']) => [...store.values()].map(({ id, payload }) => [id, payload]).sort();
    expect(stored(fake.store)).toEqual(stored(single.store));
  });

  test('dry run plans and logs but writes nothing', async () => {
    const result = await reconcileKnowledgeUri(URI, options({ dryRun: true }));

    // GitHub issue #279: nothing was written, so the uri is not `converged`.
    expect(result).toMatchObject({ status: 'would-converge', winner: 2, retiredVersions: [1], chunksToRetire: 3, chunksRetired: 0, dryRun: true });
    expect(fake.writes).toEqual([]);
    expect(fake.deletes).toEqual([]);
    expect(fake.spy.mock.calls.map(([, tool]) => tool)).not.toContain('vector_get');
    expect(fake.spy.mock.calls.map(([, tool]) => tool)).not.toContain('vector_update_payload');
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });
});

describe('reconcileKnowledgeUri: a writer that died, and one that has not', () => {
  test('a dead writer\'s partial version is retired and the complete version stays active', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2, { indexes: [0, 1], total: 3, ingestedAt: OLD })]);

    const result = await reconcileKnowledgeUri(URI, options());

    expect(result).toMatchObject({ status: 'converged', winner: 1, retiredVersions: [2], chunksRetired: 2 });
    expect(fake.activeVersions(URI)).toEqual([1]);
    expectRetireOnly([1]);
  });

  test('with no complete version nothing is retired', async () => {
    fake.seed(version(URI, 1, { indexes: [0], total: 3, ingestedAt: OLD }));

    const result = await reconcileKnowledgeUri(URI, options());

    expect(result).toMatchObject({ status: 'unchanged', reason: 'no-complete-version' });
    expect(fake.writes).toEqual([]);
  });

  test('a uri with one version is not written to', async () => {
    fake.seed(version(URI, 1));

    expect(await reconcileKnowledgeUri(URI, options())).toMatchObject({ status: 'unchanged' });
    expect(fake.writes).toEqual([]);
  });

  test('a concurrent claimer of #255 is not disturbed, and its ingest then finishes with one active version', async () => {
    fake.seed(version(URI, 1, { total: 2 }));
    // Hold the claimer after its claim: its first chunk is stored, the second is not.
    const held = fake.hold('vector_store', { when: (args) => args.ifAbsent !== true && (args.payload as Payload).lifecycleState === 'active' });
    const ingest = ingestKnowledgeDocument({ content: 'AAAAAABBBBBBCCCCCC', uri: URI }, logger, 'req-claimer');
    await held.reached;
    expect(fake.activeVersions(URI)).toEqual([1, 2]);

    const result = await reconcileKnowledgeUri(URI, options({ now: Date.now }));

    expect(result).toMatchObject({ status: 'unchanged', winner: 1, inFlightVersions: [2], chunksToRetire: 0 });
    expect(retiredWrites()).toEqual([]);
    held.release();
    expect(await ingest).toMatchObject({ success: true, chunksCreated: 3 });
    expect(fake.activeVersions(URI)).toEqual([2]);
    expect(stateOf(chunkIdOf(URI, 1, 0))).toBe('retired');
  });

  test('a reconciliation beside the ingest cutover that retires the same chunks: both finish, one active version', async () => {
    fake.seed(version(URI, 1, { total: 2 }));
    const gate = fake.hold('vector_update_payload', { releaseAfter: 2 });
    const ingest = ingestKnowledgeDocument({ content: 'AAAAAABBBBBB', uri: URI }, logger, 'req-cutover');
    await gate.reached; // the ingest has stored every chunk and is at the first retire of its cutover

    const reconcile = reconcileKnowledgeUri(URI, options({ now: Date.now }));
    void reconcile.finally(gate.release); // a reconciliation that never reaches the gate fails the test, it does not hang it
    const [ingestResult, reconcileResult] = await Promise.all([ingest, reconcile]);

    expect(ingestResult).toMatchObject({ success: true });
    // GitHub issue #263: the cutover wrote the uri after the reconciler's re-check, so the
    // reconciler's write is refused and it stops; the cutover retires every lower chunk itself.
    expect(reconcileResult).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', winner: 2, chunksNotRetired: 0 });
    expect(fake.activeVersions(URI)).toEqual([2]);
    expect(fake.writes.filter((write) => write.overwrote).every((write) => write.payload.lifecycleState === 'retired')).toBe(true);
    expect(fake.deletes).toEqual([]);
  });
});

/** The rollback operation of the real `manageKnowledge` tool: activates the target version, then retires what was active. */
const rollbackTo = (target: number) =>
  handleManageKnowledgeTool({ operation: 'rollback', uri: URI, version: target } as never, null, logger, 'req-rollback');

describe('reconcileKnowledgeUri: a rollback beside the reconciliation (CR-001)', () => {
  test('a rollback that completes after the read and before the first write is not undone: the run stops before writing', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);
    let reads = 0;
    const gate = fake.hold('vector_query', { when: () => ++reads === 2 }); // the read that re-checks the uri before the first retire

    const reconcile = reconcileKnowledgeUri(URI, options());
    void reconcile.finally(gate.release); // a reconciliation that never reaches the gate fails the test, it does not hang it
    await Promise.race([gate.reached, reconcile]); // a run that never reaches the gate ends and fails the assertions below, it does not hang
    await rollbackTo(1);
    const writesOfRollback = fake.writes.length;
    expect(fake.activeVersions(URI)).toEqual([1]);
    gate.release();
    const result = await reconcile;

    expect(result).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 0, chunksNotRetired: 0 });
    expect(fake.writes).toHaveLength(writesOfRollback);
    expect(fake.activeVersions(URI)).toEqual([1]);
    expect(fake.deletes).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: REQUEST_ID, uri: URI }));
  });

  test('a rollback that stopped half way (the winner is partly retired) is left alone and reported, not finished', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2, { stateOf: (index) => (index === 0 ? 'retired' : 'active') })]);

    const result = await reconcileKnowledgeUri(URI, options());

    expect(result).toMatchObject({ status: 'skipped', reason: 'winner-partly-retired', winner: 2, chunksRetired: 0 });
    expect(fake.writes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: REQUEST_ID, uri: URI, winner: 2 }));
  });

  test('a rollback that lands between the re-check and the first write is not undone: that write is refused and the run stops (GitHub issue #263)', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);
    const first = chunkIdOf(URI, 1, 0);
    let held = 0;
    const gate = fake.hold('vector_update_payload', { when: (args) => args.id === first && ++held === 1 }); // after the re-check, before the first write

    const reconcile = reconcileKnowledgeUri(URI, options());
    void reconcile.finally(gate.release);
    await Promise.race([gate.reached, reconcile]); // a run that never reaches the gate ends and fails the assertions below, it does not hang
    await rollbackTo(1);
    gate.release();
    const result = await reconcile;

    // Before the guard this write was already on its way and retired one chunk of the restored version.
    expect(result).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 0 });
    expect(fake.refusedWrites.map((write) => write.id)).toEqual([first]);
    expect(fake.activeVersions(URI)).toEqual([1]);
    expect([0, 1, 2].map((index) => stateOf(chunkIdOf(URI, 1, index)))).toEqual(['active', 'active', 'active']);
    expect(fake.deletes).toEqual([]);
    expect(fake.writes.filter((write) => write.id === first && write.payload.lifecycleState === 'retired')).toEqual([]);
  });

  test('when a write the plugin made without the guard leaves no active chunk at all, the run fails loudly with the requestId and uri, and nothing is deleted', async () => {
    fake.seed([...version(URI, 1, { total: 1 }), ...version(URI, 2, { total: 1 })]);
    let held = 0;
    const gate = fake.hold('vector_update_payload', { when: () => ++held === 1 }); // the reconciler's own write, held before it is made

    const reconcile = reconcileKnowledgeUri(URI, options());
    void reconcile.finally(gate.release);
    await Promise.race([gate.reached, reconcile]); // a run that never reaches the gate ends and fails the assertions below, it does not hang
    await rollbackTo(1);
    // The plugin makes the write without the guard and does not say whether the guard let it through
    // (GitHub issue #263). Since #278 no released plugin does this (an older one answers the payload-only
    // update with UNKNOWN_TOOL and writes nothing); the server's handling of it is kept as a defence.
    fake.payloadUpdates('ignores-guard');
    gate.release();
    const result = await reconcile;

    expect(result).toMatchObject({ status: 'failed', reason: 'no-active-version', chunksRetired: 1 });
    expect(fake.activeVersions(URI)).toEqual([]);
    expect(fake.store.size).toBe(2);
    expect(fake.deletes).toEqual([]);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.anything(), expect.objectContaining({ requestId: REQUEST_ID, uri: URI }));
    expect(fake.writes.filter((write) => write.payload.lifecycleState === 'active').every((write) => write.previousPayload?.lifecycleState !== 'retired')).toBe(true);
  });

  test('a chunk that someone else has already retired is skipped, not written again', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);
    const other = chunkIdOf(URI, 1, 1);
    let reads = 0;
    const gate = fake.hold('vector_query', { when: () => ++reads === 3 }); // the re-check before the second chunk

    const reconcile = reconcileKnowledgeUri(URI, options());
    void reconcile.finally(gate.release);
    await Promise.race([gate.reached, reconcile]); // a run that never reaches the gate ends and fails the assertions below, it does not hang
    const stored = fake.store.get(other);
    if (stored) stored.payload = { ...stored.payload, lifecycleState: 'retired' }; // another reconciler or the ingest cutover got there first
    gate.release();
    const result = await reconcile;

    expect(result).toMatchObject({ status: 'converged', chunksRetired: 2, chunksNotRetired: 0 });
    expect(fake.writes.filter((write) => write.id === other)).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([2]);
  });
});

describe('reconcileKnowledgeUri: failures are contained and logged', () => {
  beforeEach(() => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);
  });

  test('a chunk that cannot be retired is counted and logged with requestId and uri, the rest are retired, and the next run finishes', async () => {
    const stuck = chunkIdOf(URI, 1, 1);
    fake.failOn('vector_update_payload', (args) => args.id === stuck, 'qdrant write failed', { kind: 'tool', once: true });

    const first = await reconcileKnowledgeUri(URI, options());

    expect(first).toMatchObject({ status: 'failed', winner: 2, chunksRetired: 2, chunksNotRetired: 1 });
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: REQUEST_ID, uri: URI, winner: 2, chunksNotRetired: 1 }));
    expect(stateOf(stuck)).toBe('active');

    const second = await reconcileKnowledgeUri(URI, options());

    expect(second).toMatchObject({ status: 'converged', chunksRetired: 1 });
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('a failed read does not throw: it is logged with requestId and uri and returned as failed, with no write', async () => {
    fake.failOn('vector_query', () => true, 'qdrant unavailable');

    const result = await reconcileKnowledgeUri(URI, options());

    expect(result).toMatchObject({ uri: URI, status: 'failed' });
    expect(result.reason).toContain('qdrant unavailable');
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.any(Error), expect.objectContaining({ requestId: REQUEST_ID, uri: URI }));
    expect(fake.writes).toEqual([]);
  });

  test('a read that returns as many points as the read limit is skipped with a warning and nothing is retired', async () => {
    fake.store.clear();
    fake.seed([...version(URI, 1), ...version(URI, 2), ...version(URI, 3, { total: URI_QUERY_LIMIT - 6, state: 'retired' })]);

    const result = await reconcileKnowledgeUri(URI, options());

    expect(result).toMatchObject({ status: 'skipped', reason: 'read-capped', chunksRetired: 0 });
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: REQUEST_ID, uri: URI }));
    expect(fake.writes).toEqual([]);
  });

  test('one point fewer than the read limit is not capped and is reconciled', async () => {
    fake.store.clear();
    fake.seed([...version(URI, 1), ...version(URI, 2), ...version(URI, 3, { total: URI_QUERY_LIMIT - 7, state: 'retired' })]);

    expect(await reconcileKnowledgeUri(URI, options())).toMatchObject({ status: 'converged', winner: 2 });
  });
});

describe('reconcileKnowledgeBase: the sweep', () => {
  test('reads the non-retired chunks once, and re-reads and writes only the uris that span two versions', async () => {
    fake.seed([
      ...version('https://example.test/healthy.md', 1),
      ...version(URI, 1),
      ...version(URI, 2),
      ...version('https://example.test/rolled-back.md', 1),
      ...version('https://example.test/rolled-back.md', 2, { state: 'retired' }),
    ]);

    const summary = await reconcileKnowledgeBase(options());

    expect(summary).toMatchObject({ scannedChunks: 12, scanPages: 1, scanTruncated: false, uris: 3, suspects: 1, converged: 1, wouldConverge: 0, unchanged: 0, skipped: 0, failed: 0, chunksRetired: 3, dryRun: false });
    // GitHub issue #297: a normal run counts what it wrote in `chunksRetired`; its plan (`chunksToRetire`) is not a dry run's total.
    expect(summary.chunksWouldRetire).toBe(0);
    expect(summary.results).toEqual([expect.objectContaining({ uri: URI, status: 'converged', chunksToRetire: 3 })]);
    // The scan asks for a paged read (GitHub issue #266): `offset: null` is the first page.
    expect(fake.queries[0]).toEqual({ filter: { must_not: [{ key: 'lifecycleState', match: { value: 'retired' } }] }, limit: 10000, offset: null });
    const perUri = fake.queries.slice(1).map((query) => query.filter.must?.[0].match.value);
    expect([...new Set(perUri)]).toEqual([URI]);
    expect(fake.activeVersions(URI)).toEqual([2]);
    expectRetireOnly([2]);
  });

  test('a chunk with no lifecycleState is active for the scan, so a legacy version is found and retired', async () => {
    fake.seed([...version(URI, 1, { legacy: true, state: 'none' }), ...version(URI, 2)]);

    const summary = await reconcileKnowledgeBase(options());

    expect(summary).toMatchObject({ suspects: 1, converged: 1, chunksRetired: 3 });
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('a failure for one uri is logged and the sweep goes on with the next', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2), ...version(OTHER_URI, 1), ...version(OTHER_URI, 2)]);
    fake.failOn('vector_query', (args) => (args.filter as { must?: Array<{ match: { value: string } }> }).must?.[0]?.match.value === URI, 'qdrant unavailable');

    const summary = await reconcileKnowledgeBase(options());

    expect(summary).toMatchObject({ suspects: 2, converged: 1, failed: 1 });
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), expect.any(Error), expect.objectContaining({ requestId: REQUEST_ID, uri: URI }));
    expect(fake.activeVersions(OTHER_URI)).toEqual([2]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });

  test('a missing collection is an empty knowledge base: success, no write', async () => {
    fake.missingCollection();

    expect(await reconcileKnowledgeBase(options())).toMatchObject({ scannedChunks: 0, uris: 0, suspects: 0, failed: 0 });
    expect(fake.writes).toEqual([]);
  });

  test('a failed scan fails the sweep and writes nothing', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);
    fake.failOn('vector_query', () => true, 'qdrant unavailable');

    await expect(reconcileKnowledgeBase(options())).rejects.toThrow(/qdrant unavailable/);
    expect(fake.writes).toEqual([]);
  });

  test('a plugin that cannot page: a full scan page is reported as truncated with a warning, and the uris it did show are still reconciled', async () => {
    // A plugin built before GitHub issue #266 ignores `offset` and returns no `nextOffset`: the scan is today's single page.
    fake.paging('none');
    const v1 = version(URI, 1);
    const v2 = version(URI, 2);
    // The first four chunks the scan returns hold both versions; the last two are beyond the page.
    fake.seed([...v1.slice(0, 2), ...v2.slice(0, 2), v1[2], v2[2]]);

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 4 }));

    expect(summary).toMatchObject({ scannedChunks: 4, scanTruncated: true, suspects: 1, converged: 1 });
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: REQUEST_ID }));
    expect(fake.activeVersions(URI)).toEqual([2]);
    expect(fake.queries.filter((query) => query.filter.must_not !== undefined)).toHaveLength(1);
  });

  test('a dry run sweep lists what it would retire and writes nothing', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);

    const summary = await reconcileKnowledgeBase(options({ dryRun: true }));

    // GitHub issue #279: a dry run counts what it would retire as `wouldConverge`, never as `converged`.
    expect(summary).toMatchObject({ dryRun: true, suspects: 1, wouldConverge: 1, converged: 0, chunksRetired: 0, chunksWouldRetire: 3 });
    expect(summary.results).toEqual([expect.objectContaining({ uri: URI, status: 'would-converge', winner: 2, retiredVersions: [1], chunksToRetire: 3, chunksRetired: 0 })]);
    expect(fake.writes).toEqual([]);
    expect(fake.deletes).toEqual([]);
  });

  test('a dry run reports a uri with nothing to retire as unchanged and one it would not touch as skipped, as a real run does', async () => {
    const youngUri = 'https://example.test/docs/young.md';
    fake.seed([
      ...version(URI, 1),
      ...version(URI, 2),
      ...version(OTHER_URI, 1),
      ...version(OTHER_URI, 2, { stateOf: (index) => (index === 0 ? 'retired' : 'active') }), // a rollback that stopped half way
      ...version(youngUri, 1),
      ...version(youngUri, 2, { indexes: [0], total: 3, ingestedAt: new Date(NOW - 60_000).toISOString() }), // a writer that may still be writing
    ]);

    const summary = await reconcileKnowledgeBase(options({ dryRun: true }));

    const statusOf = Object.fromEntries(summary.results.map((result) => [result.uri, result.status]));
    expect(statusOf).toEqual({ [URI]: 'would-converge', [OTHER_URI]: 'skipped', [youngUri]: 'unchanged' });
    expect(summary.results.find((result) => result.uri === OTHER_URI)).toMatchObject({ reason: 'winner-partly-retired' });
    expect(summary).toMatchObject({ suspects: 3, wouldConverge: 1, skipped: 1, unchanged: 1, converged: 0, failed: 0, chunksRetired: 0 });
    // GitHub issue #297: only the uri it would retire adds to the total.
    expect(summary.chunksWouldRetire).toBe(3);
    expect(fake.writes).toEqual([]);
  });

  test('a dry run totals the chunks it would retire across uris (GitHub issue #297)', async () => {
    fake.seed([...version(URI, 1, { total: 2 }), ...version(URI, 2, { total: 2 }), ...version(OTHER_URI, 1, { total: 1 }), ...version(OTHER_URI, 2, { total: 1 })]);

    const summary = await reconcileKnowledgeBase(options({ dryRun: true }));

    const toRetire = Object.fromEntries(summary.results.map((result) => [result.uri, [result.status, result.chunksToRetire]]));
    expect(toRetire).toEqual({ [URI]: ['would-converge', 2], [OTHER_URI]: ['would-converge', 1] });
    expect(summary).toMatchObject({ wouldConverge: 2, chunksWouldRetire: 3, converged: 0, chunksRetired: 0 });
    expect(fake.writes).toEqual([]);
  });

  test('every suspect has a result, so a skipped uri is reported and not retired', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2), ...version(URI, 3, { total: URI_QUERY_LIMIT - 6, state: 'retired' })]);

    const summary = await reconcileKnowledgeBase(options());

    expect(summary).toMatchObject({ suspects: 1, skipped: 1, converged: 0, failed: 0, chunksRetired: 0 });
    expect(fake.writes).toEqual([]);
  });
});

/**
 * GitHub issue #266, OpenSpec change page-the-cutover-reconciler-scan (design D3 to D5; spec
 * knowledge-cutover-reconciliation, requirement "The sweep finds the uris that need reconciling and
 * reports what it did"). The fake pages a request that carries `offset` as Qdrant v1.15.5 does (id
 * order, so chunk ids `<uri>#v<version>#<index>` sort by uri, then version, then index), and can
 * answer as a plugin built before paging (`paging('none')`), as one that ignores the continuation
 * (`paging('ignores-offset')`), or with any scripted answer (`rewriteQuery`).
 */
describe('reconcileKnowledgeBase: the paged scan (GitHub issue #266)', () => {
  const SCAN_FILTER = { must_not: [{ key: 'lifecycleState', match: { value: 'retired' } }] };
  const isScan = (args: Record<string, unknown>) => (args.filter as QueryFilter).must_not !== undefined;
  const isContinuation = (args: Record<string, unknown>) => isScan(args) && 'offset' in args && args.offset !== null;
  const scanQueries = () => fake.queries.filter((query) => query.filter.must_not !== undefined);
  const uriReads = () => fake.queries.filter((query) => query.filter.must !== undefined);
  /** The chunks of a successful `vector_query` answer of the fake. */
  const dataOf = (answer: unknown) => (answer as { result: { data: Chunk[] } }).result.data;
  const expectTruncationWarning = (reason: string) =>
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ requestId: REQUEST_ID, reason }));
  /** other.md sorts before reconcile.md: four pages of three, other.md v1, other.md v2, URI v1, URI v2. */
  const seedTwoStuckUris = () => fake.seed([...version(OTHER_URI, 1), ...version(OTHER_URI, 2), ...version(URI, 1), ...version(URI, 2)]);

  test('a uri whose version 1 and version 2 are on different pages is found and converged', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 3 }));

    // Page 1 holds version 1 only and page 2 version 2 only: no single page shows two versions.
    expect(scanQueries()).toEqual([
      { filter: SCAN_FILTER, limit: 3, offset: null },
      { filter: SCAN_FILTER, limit: 3, offset: chunkIdOf(URI, 2, 0) },
    ]);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 2, scanTruncated: false, uris: 1, suspects: 1, converged: 1, chunksRetired: 3 });
    expect(fake.activeVersions(URI)).toEqual([2]);
    expectRetireOnly([2]);
    // The per-uri read is unchanged: one page with its cap, no offset.
    expect(uriReads().length).toBeGreaterThan(0);
    expect(uriReads().every((query) => !('offset' in query) && query.limit === URI_QUERY_LIMIT)).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('every page is read: a uri seen only on the last pages is reconciled, and healthy uris on any page are not read again', async () => {
    const [A, B, C, Z] = ['a', 'b', 'c', 'z'].map((name) => `https://example.test/${name}.md`);
    fake.seed([...version(A, 1), ...version(B, 1), ...version(B, 2), ...version(C, 1), ...version(Z, 1), ...version(Z, 2)]);

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 4 }));

    expect(scanQueries()).toHaveLength(5);
    expect(summary).toMatchObject({ scannedChunks: 18, scanPages: 5, scanTruncated: false, uris: 4, suspects: 2, converged: 2, chunksRetired: 6 });
    expect([B, Z].map((uri) => fake.activeVersions(uri))).toEqual([[2], [2]]);
    expect([A, C].map((uri) => fake.activeVersions(uri))).toEqual([[1], [1]]);
    expect([...new Set(uriReads().map((query) => query.filter.must?.[0].match.value))].sort()).toEqual([B, Z]);
    expectRetireOnly([2]);
  });

  test('a full page is not the end: with a plugin that pages, it is not truncated when the plugin says there is no next page', async () => {
    fake.seed([...version(URI, 1), ...version(URI, 2)]);

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 6 }));

    expect(scanQueries()).toHaveLength(1);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 1, scanTruncated: false, converged: 1 });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('a plugin that cannot page and a short page: one request, today\'s answer, not truncated, no warning', async () => {
    fake.paging('none');
    fake.seed([...version(URI, 1), ...version(URI, 2)]);

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 10 }));

    expect(scanQueries()).toEqual([{ filter: SCAN_FILTER, limit: 10, offset: null }]);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 1, scanTruncated: false, converged: 1 });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('a plugin that cannot page and a full page: no second request, the page is used, truncated with a warning that names the cause', async () => {
    fake.paging('none');
    seedTwoStuckUris();

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 6 }));

    expect(scanQueries()).toEqual([{ filter: SCAN_FILTER, limit: 6, offset: null }]);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 1, scanTruncated: true, suspects: 1, converged: 1 });
    expectTruncationWarning('paging-unsupported');
    expect(fake.activeVersions(OTHER_URI)).toEqual([2]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });

  test('a continuation the plugin answers like a plugin without paging (replaced mid-sweep) is not used', async () => {
    // Inserted URI first: a plugin without paging answers in insertion order, so its page would show URI's two versions.
    fake.seed([...version(URI, 1), ...version(URI, 2), ...version(OTHER_URI, 1), ...version(OTHER_URI, 2)]);
    const continuation = fake.hold('vector_query', { when: isContinuation });

    const sweep = reconcileKnowledgeBase(options({ scanLimit: 6 }));
    // A sweep that never asks for a second page ends the race too, and then fails the assertions below.
    await Promise.race([continuation.reached, sweep]);
    fake.paging('none');
    continuation.release();
    const summary = await sweep;

    expect(scanQueries()).toHaveLength(2);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 1, scanTruncated: true, uris: 1, suspects: 1, converged: 1 });
    expectTruncationWarning('paging-unsupported');
    expect(fake.activeVersions(OTHER_URI)).toEqual([2]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });

  test('a plugin that ignores the continuation: the repeated page is not used and the scan stops after two requests', async () => {
    fake.paging('ignores-offset');
    seedTwoStuckUris();

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 6 }));

    expect(scanQueries().map((query) => query.offset)).toEqual([null, chunkIdOf(URI, 1, 0)]);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 1, scanTruncated: true, uris: 1, suspects: 1, converged: 1 });
    expectTruncationWarning('page-repeated');
    expect(fake.activeVersions(OTHER_URI)).toEqual([2]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });

  test('a cursor the scan already followed is not followed again', async () => {
    seedTwoStuckUris();
    // The second page is right, but its cursor is the one the scan just asked for.
    fake.rewriteQuery(isScan, (answer, args, call) => (call === 2 ? pagedOk(dataOf(answer), args.offset) : answer));

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 3 }));

    expect(scanQueries().map((query) => query.offset)).toEqual([null, chunkIdOf(OTHER_URI, 2, 0)]);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 2, scanTruncated: true, suspects: 1, converged: 1 });
    expectTruncationWarning('cursor-repeated');
    expect(fake.activeVersions(OTHER_URI)).toEqual([2]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });

  test('an empty page that names a next page is not a page: its cursor is not followed (CR-002)', async () => {
    // Qdrant fetches limit + 1 points, so a non-null next_page_offset always comes with a full page.
    const ELSEWHERE = 'https://example.test/elsewhere.md';
    seedTwoStuckUris();
    fake.rewriteQuery(isScan, (answer, _args, call) => {
      if (call === 2) return pagedOk([], 'a-fresh-cursor');
      // Were the empty page's cursor followed, this page would be read and its uri reconciled.
      if (call > 2) return pagedOk([...version(ELSEWHERE, 1), ...version(ELSEWHERE, 2)], null);
      return answer;
    });

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 3 }));

    expect(scanQueries().map((query) => query.offset)).toEqual([null, chunkIdOf(OTHER_URI, 2, 0)]);
    expect(summary).toMatchObject({ scannedChunks: 3, scanPages: 1, scanTruncated: true, uris: 1, suspects: 0, converged: 0 });
    expectTruncationWarning('page-empty');
    expect(uriReads()).toEqual([]);
    expect(fake.writes).toEqual([]);
  });

  test('an empty first page that names a next page: nothing read, nothing followed, truncated', async () => {
    seedTwoStuckUris();
    fake.rewriteQuery(isScan, (answer, _args, call) => (call === 1 ? pagedOk([], 'a-fresh-cursor') : answer));

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 3 }));

    expect(scanQueries()).toHaveLength(1);
    expect(summary).toMatchObject({ scannedChunks: 0, scanPages: 0, scanTruncated: true, uris: 0, suspects: 0 });
    expectTruncationWarning('page-empty');
    expect(fake.writes).toEqual([]);
  });

  test('an empty last page is the end, not a stop', async () => {
    fake.rewriteQuery(isScan, () => pagedOk([], null));

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 3 }));

    expect(summary).toMatchObject({ scannedChunks: 0, scanPages: 1, scanTruncated: false, uris: 0 });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  // CR-001 of the #268 review: the server already reads these as no continuation; pinned here.
  test.each([
    ['an object', { id: 'not-a-point-id' }],
    ['an empty string', ''],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['an integer past 2^53', Number.MAX_SAFE_INTEGER + 1],
  ])('a continuation that is %s is no continuation: the page is used as a single page', async (_label, nextOffset) => {
    seedTwoStuckUris();
    fake.rewriteQuery(isScan, (answer) => pagedOk(dataOf(answer), nextOffset));

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 6 }));

    expect(scanQueries()).toHaveLength(1);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 1, scanTruncated: true, suspects: 1, converged: 1 });
    expectTruncationWarning('paging-unsupported');
  });

  test('a plugin that pages forever is stopped at 100 pages by default, and what it showed is still used', async () => {
    fake.rewriteQuery(isScan, (_answer, _args, call) => pagedOk(version(`https://example.test/endless-${call}.md`, 1, { total: 1 }), `cursor-${call}`));

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 1 }));

    expect(scanQueries()).toHaveLength(100);
    expect(summary).toMatchObject({ scannedChunks: 100, scanPages: 100, scanTruncated: true, uris: 100, suspects: 0 });
    expectTruncationWarning('page-limit');
  });

  test('a smaller page limit stops the scan there, and the uris it saw are still reconciled', async () => {
    seedTwoStuckUris();

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 3, maxScanPages: 2 }));

    expect(scanQueries()).toHaveLength(2);
    expect(summary).toMatchObject({ scannedChunks: 6, scanPages: 2, scanTruncated: true, suspects: 1, converged: 1 });
    expectTruncationWarning('page-limit');
    expect(fake.activeVersions(OTHER_URI)).toEqual([2]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
  });

  test('a scan whose last page is its last allowed page is complete', async () => {
    seedTwoStuckUris();

    const summary = await reconcileKnowledgeBase(options({ scanLimit: 3, maxScanPages: 4 }));

    expect(scanQueries()).toHaveLength(4);
    expect(summary).toMatchObject({ scannedChunks: 12, scanPages: 4, scanTruncated: false, suspects: 2, converged: 2 });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  test('the chunk a cursor points at is retired between two pages: the scan goes on from the next chunk', async () => {
    const A = 'https://example.test/a.md';
    fake.seed([...version(A, 1), ...version(URI, 1), ...version(URI, 2)]);
    const continuation = fake.hold('vector_query', { when: isContinuation });

    const sweep = reconcileKnowledgeBase(options({ scanLimit: 3 }));
    await Promise.race([continuation.reached, sweep]);
    (fake.store.get(chunkIdOf(URI, 1, 0)) as { payload: Payload }).payload.lifecycleState = 'retired';
    continuation.release();
    const summary = await sweep;

    expect(scanQueries().map((query) => query.offset)).toEqual([null, chunkIdOf(URI, 1, 0), chunkIdOf(URI, 2, 1)]);
    expect(summary).toMatchObject({ scannedChunks: 8, scanPages: 3, scanTruncated: false, suspects: 1, converged: 1, chunksRetired: 2 });
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('a later page that fails fails the sweep, and nothing is written', async () => {
    seedTwoStuckUris();
    fake.failOn('vector_query', isContinuation, 'qdrant unavailable');

    await expect(reconcileKnowledgeBase(options({ scanLimit: 6 }))).rejects.toThrow(/qdrant unavailable/);
    expect(fake.writes).toEqual([]);
  });
});

describe('the ingest cannot reach the reconciler', () => {
  test('knowledge-ingestion.ts does not import the reconciler, so its failure cannot turn a successful ingest into an error', () => {
    expect(readFileSync('src/core/knowledge-ingestion.ts', 'utf8')).not.toMatch(/knowledge-cutover-reconciler/);
  });
});
