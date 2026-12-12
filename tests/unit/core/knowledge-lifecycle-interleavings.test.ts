/**
 * Unit Tests: knowledge-base lifecycle operations that overlap
 *
 * GitHub issue #263, OpenSpec change make-kb-lifecycle-flips-conditional. Three operations flip a
 * chunk between `active` and `retired`: the ingest cutover, `rollback` and the cutover reconciler.
 * Each plans from a read of the uri and then writes one chunk at a time, so another operation can
 * land between the read and a write. These tests make each such interleaving happen, on purpose and
 * the same way on every run, and assert the end state a serial order of the two operations would
 * give: exactly one active version, whole (never part of a document), and never none.
 *
 * Everything real runs: `ingestKnowledgeDocument`, the `rollback` operation of the `manageKnowledge`
 * tool, `reconcileKnowledgeUri` and `setChunksLifecycleState`, against the stateful fake of the
 * plugin calls (_helpers/knowledge-store-fake.ts). An interleaving is made with `hold`, a gate that
 * keeps one matching plugin call waiting until the test releases it; nothing sleeps.
 *
 * The first describe also checks the claim the #262 unit made and did not test (issue #263, "Not
 * determined"): when a rollback is undone by a stale retire, the chunk that is wrongly retired is
 * itself still active and has not been written since the writer read it; what changed is the OTHER
 * version. A precondition on the written chunk alone (its lifecycleState, its whole payload, or "not
 * written since my read") lets that write through, so the guard has to cover the uri, not the point.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { ingestKnowledgeDocument } from '../../../src/core/knowledge-ingestion.js';
import { reconcileKnowledgeUri } from '../../../src/core/knowledge-cutover-reconciler.js';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge.js';
import type { Logger } from '../../../src/core/error-handling.js';
import { clearPluginStub, createEmbeddingStub } from './_helpers/vector-plugin-stub';
import { buildVersion, chunkIdOf, installKnowledgeStoreFake, type KnowledgeStoreFake, type VersionSpec } from './_helpers/knowledge-store-fake';

const URI = 'https://example.test/docs/lifecycle.md';
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const GRACE = 3_600_000;

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const reconcileOptions = (overrides: Record<string, unknown> = {}) => ({ logger, requestId: 'req-reconcile', graceMs: GRACE, now: () => NOW, ...overrides });
const version = (n: number, spec: VersionSpec = {}) => buildVersion(URI, n, spec);
const id = (v: number, index: number) => chunkIdOf(URI, v, index);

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

/** The real `rollback` operation of the `manageKnowledge` tool, and its result. */
async function rollbackTo(target: number, requestId = 'req-rollback'): Promise<Record<string, unknown>> {
  const response = await handleManageKnowledgeTool({ operation: 'rollback', uri: URI, version: target } as never, null, logger, requestId);
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

const ingest = (content: string, requestId = 'req-ingest') => ingestKnowledgeDocument({ content, uri: URI }, logger, requestId);

const stateOf = (chunkId: string) => fake.store.get(chunkId)?.payload.lifecycleState;
const stateOfVersion = (v: number) =>
  [...fake.store.values()].filter((point) => point.payload.version === v).map((point) => point.payload.lifecycleState as string);

/** Count matching calls of one tool: the n-th one is `nth`. */
function nthCall(n: number, match: (args: Record<string, unknown>) => boolean = () => true) {
  let seen = 0;
  return (args: Record<string, unknown>) => match(args) && ++seen === n;
}

/** Await a gate, or the operation it waits for if that ends first (an operation that never reaches its gate fails the test, it does not hang it). */
async function reach(gate: { reached: Promise<void>; release: () => void }, ...running: Array<Promise<unknown>>) {
  for (const operation of running) void operation.finally(gate.release);
  await Promise.race([gate.reached, ...running]);
}

/** Every version of the uri has either all of its chunks active or none: no document is partly visible. */
function expectNoVersionPartlyActive() {
  const states = new Map<number, Set<string>>();
  for (const point of fake.store.values()) {
    const v = point.payload.version as number;
    states.set(v, (states.get(v) ?? new Set()).add(point.payload.lifecycleState === 'retired' ? 'retired' : 'active'));
  }
  for (const [v, set] of states) expect(set.size, `version ${v} is partly active: ${[...set].join(', ')}`).toBe(1);
}

describe('rollback beside the cutover reconciler (#262 review CR-001)', () => {
  test("the rollback's retire lands between the reconciler's last re-check and its write: the rollback's target stays active, and a precondition on the written chunk alone could not have refused that write", async () => {
    fake.seed([...version(1, { total: 1 }), ...version(2, { total: 1 })]); // a stuck cutover: both active, 2 is the winner
    const recheck = fake.hold('vector_query', { when: nthCall(2) }); // the reconciler's re-check before its only write
    const rollbackRetire = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(2, 0)) }); // the rollback, after activating 1
    const reconcilerWrite = fake.hold('vector_update_payload', { when: nthCall(2, (args) => args.id === id(1, 0)) }); // the reconciler, after its re-check

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(recheck, reconcile);
    const rollback = rollbackTo(1);
    await reach(rollbackRetire, rollback, reconcile); // the rollback has activated version 1 (it was already active) and waits to retire 2
    recheck.release();
    await reach(reconcilerWrite, reconcile, rollback); // the reconciler re-checked (2 still the winner) and is about to retire 1

    const readByReconciler = structuredClone(fake.store.get(id(1, 0))?.payload);
    const writesBefore = fake.writes.length;
    rollbackRetire.release();
    expect(await rollback).toMatchObject({ success: true, activeVersion: 1 });

    // #262's analysis, checked: the chunk the reconciler is about to retire was not written after its
    // re-check and is still active. What changed is version 2, another point.
    expect(fake.writes.slice(writesBefore).map((write) => write.id)).not.toContain(id(1, 0));
    expect(fake.store.get(id(1, 0))?.payload).toEqual(readByReconciler);
    expect(readByReconciler?.lifecycleState).toBe('active');
    expect(stateOf(id(2, 0))).toBe('retired');

    reconcilerWrite.release();
    const result = await reconcile;

    expect(fake.activeVersions(URI)).toEqual([1]);
    expect(result).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 0 });
    expect(fake.deletes).toEqual([]);
  });

  test('a rollback that completes while the reconciler is between its re-check and its first write: the target is not left partly retired', async () => {
    fake.seed([...version(1), ...version(2)]);
    const reconcilerWrite = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(reconcilerWrite, reconcile);
    expect(await rollbackTo(1)).toMatchObject({ success: true, activeVersion: 1 });
    reconcilerWrite.release();
    const result = await reconcile;

    expect(fake.activeVersions(URI)).toEqual([1]);
    expect(stateOfVersion(1)).toEqual(['active', 'active', 'active']);
    expectNoVersionPartlyActive();
    expect(result).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 0 });
  });

  test('the reconciler that writes first wins that chunk, and the rollback that lost the race repeats itself from a fresh read and still restores its target whole', async () => {
    fake.seed([...version(1, { total: 2 }), ...version(2, { total: 2 })]);
    const rollbackRetire = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(2, 0)) });

    const rollback = rollbackTo(1);
    await reach(rollbackRetire, rollback); // version 1 activated, version 2 not retired yet: it looks exactly like a stuck cutover
    const result = await reconcileKnowledgeUri(URI, reconcileOptions()); // so the reconciler retires version 1
    rollbackRetire.release();

    expect(await rollback).toMatchObject({ success: true, activeVersion: 1 });
    expect(fake.activeVersions(URI)).toEqual([1]);
    expectNoVersionPartlyActive();
    expect(result).toMatchObject({ winner: 2 });
  });
});

describe('rollback beside the ingest cutover', () => {
  test('a rollback while the ingest is still storing its chunks: the ingest neither retires the rollback target nor leaves part of its own document visible, and is told it is not current', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    const lastChunk = fake.hold('vector_store', { when: (args) => args.id === id(3, 2) });

    const ingesting = ingest('AAAAAABBBBBBCCCCCC'); // version 3, three chunks
    await reach(lastChunk, ingesting); // chunks 0 and 1 of version 3 are stored, active
    expect(await rollbackTo(1)).toMatchObject({ success: true, activeVersion: 1 }); // retires 2 and the two chunks of 3 it saw
    lastChunk.release();
    const result = await ingesting;

    expect(fake.activeVersions(URI)).toEqual([1]);
    expectNoVersionPartlyActive();
    expect(stateOfVersion(1)).toEqual(['active', 'active']);
    expect(result).toMatchObject({ success: false, error: { code: 'INGEST_SUPERSEDED', version: 3, currentVersion: 1 } });
  });

  test('a rollback after the ingest stored every chunk and before its cutover: the cutover does not retire the rollback target', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) }); // the ingest's fresh read before its cutover

    const ingesting = ingest('AAAAAA'); // version 3, one chunk
    await reach(cutoverRead, ingesting);
    expect(await rollbackTo(1)).toMatchObject({ success: true, activeVersion: 1 }); // retires 2 and 3
    cutoverRead.release();
    const result = await ingesting;

    expect(fake.activeVersions(URI)).toEqual([1]);
    expect(result).toMatchObject({ success: false, error: { code: 'INGEST_SUPERSEDED', version: 3, currentVersion: 1 } });
  });

  test("the cutover's read lands between the rollback's activation and its retire, and the rollback's retire lands before the cutover's write: the rollback target stays active", async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) });
    const rollbackRetire = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(2, 0)) });
    const cutoverWrite = fake.hold('vector_update_payload', { when: nthCall(2, (args) => args.id === id(1, 0)) });

    const ingesting = ingest('AAAAAA');
    await reach(cutoverRead, ingesting); // version 3 stored, active
    const rollback = rollbackTo(1);
    await reach(rollbackRetire, rollback, ingesting); // version 1 activated; 2 and 3 not retired yet
    cutoverRead.release();
    await reach(cutoverWrite, ingesting, rollback); // the cutover read 1, 2 and 3 active and is about to retire 1 and 2
    const readByCutover = structuredClone(fake.store.get(id(1, 0))?.payload);
    rollbackRetire.release();
    expect(await rollback).toMatchObject({ success: true, activeVersion: 1 });
    // The same shape as above: the chunk the cutover is about to retire is unchanged and active; version 3 was retired.
    expect(fake.store.get(id(1, 0))?.payload).toEqual(readByCutover);
    cutoverWrite.release();
    const result = await ingesting;

    expect(fake.activeVersions(URI)).toEqual([1]);
    expect(result).toMatchObject({ success: false, error: { code: 'INGEST_SUPERSEDED', version: 3, currentVersion: 1 } });
  });

  test("the cutover's read lands between the rollback's activation and its retire, and the cutover finishes first: the rollback repeats itself and its target ends active", async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) });
    const rollbackRetire = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(2, 0)) });

    const ingesting = ingest('AAAAAA');
    await reach(cutoverRead, ingesting);
    const rollback = rollbackTo(1);
    await reach(rollbackRetire, rollback, ingesting);
    cutoverRead.release();
    expect(await ingesting).toMatchObject({ success: true }); // its cutover ran whole, before the rollback's retire step
    rollbackRetire.release();

    expect(await rollback).toMatchObject({ success: true, activeVersion: 1 });
    expect(fake.activeVersions(URI)).toEqual([1]);
    expectNoVersionPartlyActive();
  });
});

describe('the ingest cutover beside the cutover reconciler (both only retire)', () => {
  test('the reconciler runs whole while an ingest waits before its cutover: one active version, the new one', async () => {
    fake.seed([...version(1, { total: 1 }), ...version(2, { total: 1 })]); // stuck
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) });

    const ingesting = ingest('AAAAAA'); // version 3
    await reach(cutoverRead, ingesting);
    const result = await reconcileKnowledgeUri(URI, reconcileOptions());
    cutoverRead.release();

    expect(await ingesting).toMatchObject({ success: true });
    expect(result).toMatchObject({ winner: 3 });
    expect(fake.activeVersions(URI)).toEqual([3]);
  });

  test('the cutover runs whole while the reconciler is between its re-check and its write: one active version, the new one', async () => {
    fake.seed([...version(1, { total: 1 }), ...version(2, { total: 1 })]);
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) });
    const ingesting = ingest('AAAAAA');
    await reach(cutoverRead, ingesting);
    const reconcilerWrite = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(reconcilerWrite, reconcile);
    cutoverRead.release();
    expect(await ingesting).toMatchObject({ success: true });
    reconcilerWrite.release();
    await reconcile;

    expect(fake.activeVersions(URI)).toEqual([3]);
    expect(fake.writes.every((write) => write.payload.version === 3 || write.payload.lifecycleState === 'retired')).toBe(true);
  });
});

describe('two rollbacks of one uri', () => {
  test('two rollbacks to different versions that both read before either writes end with exactly one active version, the one that finished last', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1, state: 'retired' }), ...version(3, { total: 1 })]);
    const firstActivates = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });
    const secondActivates = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(2, 0)) });

    const toOne = rollbackTo(1, 'req-rollback-1');
    await reach(firstActivates, toOne);
    const toTwo = rollbackTo(2, 'req-rollback-2');
    await reach(secondActivates, toTwo, toOne); // both have read: only 3 is active
    firstActivates.release();
    expect(await toOne).toMatchObject({ success: true, activeVersion: 1 });
    secondActivates.release();
    expect(await toTwo).toMatchObject({ success: true, activeVersion: 2 });

    expect(fake.activeVersions(URI)).toEqual([2]);
    expectNoVersionPartlyActive();
  });
});


/** Set one stored chunk's lifecycleState directly: a write by something the test does not run (an older server, an operator). */
function setState(chunkId: string, lifecycleState: 'active' | 'retired') {
  const point = fake.store.get(chunkId);
  if (!point) throw new Error(`no point ${chunkId}`);
  point.payload = { ...point.payload, lifecycleState };
}

const guardedReads = () => fake.queries.filter((query) => query.guard === URI);
const warnedWith = (text: string) => vi.mocked(logger.warn).mock.calls.filter(([message]) => String(message).includes(text));

describe('every lifecycle operation reads and writes with the guard of its uri', () => {
  test('a reconciliation, a rollback and an ingest that do not overlap write every flip with the guard and lose no write', async () => {
    fake.seed([...version(1, { total: 1 }), ...version(2, { total: 1 })]); // stuck

    expect(await reconcileKnowledgeUri(URI, reconcileOptions())).toMatchObject({ status: 'converged', winner: 2 });
    expect(await rollbackTo(1)).toMatchObject({ success: true, activeVersion: 1 });
    expect(await ingest('AAAAAA')).toMatchObject({ success: true });

    const flips = fake.writes.filter((write) => write.overwrote);
    expect(flips.length).toBeGreaterThanOrEqual(4);
    expect(flips.every((write) => write.guarded)).toBe(true);
    expect(fake.refusedWrites).toEqual([]);
    expect(guardedReads().length).toBeGreaterThanOrEqual(3);
    expect(fake.queries.filter((query) => 'guard' in query).every((query) => query.guard === URI)).toBe(true);
    expect(fake.activeVersions(URI)).toEqual([3]);
  });
});

describe('a plugin older than the server (deploy skew)', () => {
  test('a rollback writes nothing and says the plugin is older than the server', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    fake.guards('none');

    const result = await rollbackTo(1);

    expect(result).toMatchObject({ success: false, error: { message: 'Rollback operation failed', error: expect.stringContaining('older than the server') } });
    expect(fake.writes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('a rollback to a version that does not exist is still the validation error', async () => {
    fake.seed(version(1, { total: 1 }));
    fake.guards('none');

    expect(await rollbackTo(5)).toMatchObject({ success: false, error: { message: 'Version 5 does not exist for this URI' } });
    expect(fake.writes).toEqual([]);
  });

  test('the reconciler skips the uri as unguarded-plugin, writes nothing and warns with the requestId and uri', async () => {
    fake.seed([...version(1), ...version(2)]);
    fake.guards('none');

    const result = await reconcileKnowledgeUri(URI, reconcileOptions());

    expect(result).toMatchObject({ status: 'skipped', reason: 'unguarded-plugin', chunksRetired: 0 });
    expect(fake.writes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('older than the server'), expect.objectContaining({ requestId: 'req-reconcile', uri: URI }));
  });

  // GitHub issue #278 (design D4): such a plugin's only flip is an upsert, which can recreate a chunk deleted
  // after the read, so the cutover makes no flip: both versions stay active until the plugin is updated and
  // the reconciler, or the next ingest, retires the lower one.
  test('the ingest cutover stores its version, retires nothing, and warns once', async () => {
    fake.seed(version(1, { total: 2 }));
    fake.guards('none');

    expect(await ingest('AAAAAABBBBBB')).toMatchObject({ success: true });

    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(fake.writes.filter((write) => write.overwrote)).toEqual([]);
    expect(warnedWith('older than the server')).toHaveLength(1);
  });

  test('the ingest cutover still stands down when a rollback made by an older server retired its version while it was being stored', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    fake.guards('none');
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) });

    const ingesting = ingest('AAAAAA'); // version 3
    await reach(cutoverRead, ingesting);
    setState(id(1, 0), 'active');
    setState(id(2, 0), 'retired');
    setState(id(3, 0), 'retired');
    cutoverRead.release();

    expect(await ingesting).toMatchObject({ success: false, error: { code: 'INGEST_SUPERSEDED', version: 3, currentVersion: 1 } });
    expect(fake.activeVersions(URI)).toEqual([1]);
  });
});

describe('a plugin restart between a read and a write (every token lost)', () => {
  test('a rollback reads again and restores its target whole', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    const activate = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const rollback = rollbackTo(1);
    await reach(activate, rollback);
    fake.rotateGuards();
    activate.release();

    expect(await rollback).toMatchObject({ success: true, activeVersion: 1, previousActiveVersion: 2 });
    expect(fake.activeVersions(URI)).toEqual([1]);
    expectNoVersionPartlyActive();
    expect(fake.refusedWrites.map((write) => write.id)).toEqual([id(1, 0)]);
    expect(guardedReads()).toHaveLength(2);
  });

  test('the reconciler stops, writing nothing', async () => {
    fake.seed([...version(1), ...version(2)]);
    const write = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(write, reconcile);
    fake.rotateGuards();
    write.release();

    expect(await reconcile).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 0 });
    expect(fake.writes).toEqual([]);
  });

  test('the ingest cutover reads again and finishes', async () => {
    fake.seed(version(1, { total: 2 }));
    const write = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const ingesting = ingest('AAAAAABBBBBB');
    await reach(write, ingesting);
    fake.rotateGuards();
    write.release();

    expect(await ingesting).toMatchObject({ success: true });
    expect(fake.activeVersions(URI)).toEqual([2]);
    expectNoVersionPartlyActive();
  });
});

describe('a plugin replaced by an older one between a read and a write', () => {
  // GitHub issue #278 (design D4): an older plugin does not have the payload-only update, so it answers
  // the flip with UNKNOWN_TOOL and writes nothing (it used to make the flip as an unguarded upsert).
  test('a rollback stops at its first write, which the older plugin does not make, and says nothing was written', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    const activate = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const rollback = rollbackTo(1);
    await reach(activate, rollback);
    fake.guards('none');
    activate.release();

    expect(await rollback).toMatchObject({
      success: false,
      error: { message: 'Rollback operation failed', error: expect.stringMatching(/older than the server[\s\S]*Nothing was written/) },
    });
    expect(fake.writes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('the reconciler stops at its first write, which the older plugin does not make', async () => {
    fake.seed([...version(1, { total: 2 }), ...version(2, { total: 2 })]);
    const write = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(write, reconcile);
    fake.guards('none');
    write.release();

    expect(await reconcile).toMatchObject({ status: 'skipped', reason: 'unguarded-plugin', chunksRetired: 0 });
    expect(fake.writes).toEqual([]);
  });

  test('a rolling update whose reads reach the newer plugin and whose writes reach the older one: the reconciler stops at the first write, writing nothing', async () => {
    fake.seed([...version(1, { total: 3 }), ...version(2, { total: 3 })]);
    fake.guards('reads-only');

    const result = await reconcileKnowledgeUri(URI, reconcileOptions());

    expect(result).toMatchObject({ status: 'skipped', reason: 'unguarded-plugin', chunksRetired: 0 });
    expect(fake.writes).toEqual([]);
  });

  test('the ingest cutover stops flipping, succeeds, and warns once', async () => {
    fake.seed(version(1, { total: 2 }));
    const write = fake.hold('vector_update_payload', { when: nthCall(1, (args) => args.id === id(1, 0)) });

    const ingesting = ingest('AAAAAABBBBBB');
    await reach(write, ingesting);
    fake.guards('none');
    write.release();

    expect(await ingesting).toMatchObject({ success: true });
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(fake.writes.filter((written) => written.overwrote)).toEqual([]);
    expect(warnedWith('older than the server')).toHaveLength(1);
  });
});

describe('losing every attempt is bounded', () => {
  test('a rollback whose writes are refused on all 5 attempts gives up with a controlled error and writes nothing', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    fake.staleGuardsOn(() => true);

    const result = await rollbackTo(1);

    expect(result).toMatchObject({ success: false, error: { message: 'Rollback operation failed', error: expect.stringMatching(/kept changing[\s\S]*partly applied/) } });
    expect(guardedReads()).toHaveLength(5);
    expect(fake.refusedWrites).toHaveLength(5);
    expect(fake.writes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('an ingest whose cutover writes are refused on all 5 attempts still succeeds, and says the lower version is still active', async () => {
    fake.seed(version(1, { total: 1 }));
    fake.staleGuardsOn((args) => (args.payload as Record<string, unknown>).lifecycleState === 'retired');

    expect(await ingest('AAAAAA')).toMatchObject({ success: true });

    expect(guardedReads()).toHaveLength(5);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(logger.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ uri: URI, attempts: 5 }));
  });

  test('a guarded write that fails in the plugin fails the rollback, without another attempt', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    fake.failOn('vector_update_payload', (args) => 'guard' in args, 'write timed out', { kind: 'tool', once: true });

    const result = await rollbackTo(1);

    // GitHub issue #375: the plugin's own text ('write timed out') is not a controlled refusal, so it is logged, not returned.
    expect(result).toEqual({
      success: false,
      error: { message: 'Rollback operation failed', operation: 'rollback', error: 'An unexpected error occurred while rolling back the document (requestId req-rollback)' },
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Rollback operation failed',
      undefined,
      expect.objectContaining({ requestId: 'req-rollback', errorText: expect.stringContaining('write timed out') })
    );
    expect(guardedReads()).toHaveLength(1);
  });
});

describe('what the stand-down rule leaves alone', () => {
  const PRE_RETIRED = ['---', 'type: kb-index', 'title: Archive', 'description: An archived page.', 'tags: [archive]', 'timestamp: 2026-01-01', 'scope: public', 'lifecycle-state: retired', '---', 'Body content.'].join('\n');

  test('a pre-retired first ingest neither stands down nor retires the version a rollback activated while it was being stored', async () => {
    fake.seed(version(1, { total: 1, state: 'retired' }));
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) });

    const ingesting = ingest(PRE_RETIRED);
    await reach(cutoverRead, ingesting);
    expect(stateOfVersion(2).length).toBeGreaterThan(0);
    expect(stateOfVersion(2).every((state) => state === 'retired')).toBe(true);
    expect(await rollbackTo(1)).toMatchObject({ success: true, activeVersion: 1 });
    cutoverRead.release();

    expect(await ingesting).toMatchObject({ success: true });
    expect(fake.activeVersions(URI)).toEqual([1]);
  });

  test('an ingest whose chunk was retired while no other version is active does not stand down: that would leave nothing active', async () => {
    fake.seed(version(1, { total: 1 }));
    const cutoverRead = fake.hold('vector_query', { when: nthCall(2) });

    const ingesting = ingest('AAAAAABBBBBB'); // version 2
    await reach(cutoverRead, ingesting);
    setState(id(1, 0), 'retired');
    setState(id(2, 0), 'retired');
    cutoverRead.release();

    expect(await ingesting).toMatchObject({ success: true });
    expect(stateOf(id(2, 1))).toBe('active');
  });
});

/**
 * GitHub issue #283, OpenSpec change close-concurrent-cutover-two-active. Two overlapping ingests of one uri:
 * both claim a version (A claims 2, B claims 3), store their chunks, read the uri with the guard and retire.
 * B's version is the higher, so B retires every lower active chunk it read and A, once it reads B's version
 * complete, retires its own (INGEST_SUPERSEDED). Both only retire, and each guarded flip of one replaces the
 * token the other read with, so the two refuse each other's writes: the loser reads again. `interleave` runs
 * the two ingests one plugin call at a time in the order each script gives.
 */
describe('two ingests of one uri whose cutovers overlap (GitHub issue #283)', () => {
  const run = (docA: string, docB: string, script: string[]) =>
    fake.interleave({ A: () => ingest(docA, 'req-a'), B: () => ingest(docB, 'req-b') }, script);
  /** A claims version 2 (its read, then its first chunk with ifAbsent); B then reads version 2 and claims 3. */
  const CLAIMS = ['A vector_query', 'A vector_store', 'B vector_query', 'B vector_store'];
  const SUPERSEDED_A = { success: false, error: { code: 'INGEST_SUPERSEDED', version: 2, currentVersion: 3 } };

  /** Every lifecycle flip made changed its chunk: no operation re-retired a chunk that was already retired. */
  function expectEveryFlipChangedItsChunk() {
    const flips = fake.writes.filter((write) => write.via === 'vector_update_payload');
    const unchanged = flips.filter((write) => write.previousPayload?.lifecycleState === write.payload.lifecycleState).map((write) => write.id);
    expect(unchanged, 'flips that changed nothing').toEqual([]);
  }

  test('the version-3 cutover reads while version 2 is still being stored and runs whole first: version 2 is superseded and retired whole, each chunk flipped once', async () => {
    fake.seed(version(1, { total: 2 }));

    const results = await run('AAAAAABBBBBBCCCCCCDDDDDD', 'WWWWWWXXXXXX', [
      ...CLAIMS,
      'A vector_store', // version 2: chunk 1 of 4
      'B vector_store', // version 3 is complete
      'B vector_query', // B's cutover read: 1 active, chunks 0 and 1 of 2 active
      ...Array<string>(4).fill('B vector_update_payload'), // B retires 1 and the two chunks of 2 it read
      'A vector_store',
      'A vector_store', // version 2 is complete: chunks 2 and 3 are active, 0 and 1 retired by B
      'A vector_query', // A's cutover read: 3 is complete and active, so A is superseded
    ]);

    expect(results).toMatchObject({ A: SUPERSEDED_A, B: { success: true } });
    expect(fake.activeVersions(URI)).toEqual([3]);
    expectNoVersionPartlyActive();
    expectEveryFlipChangedItsChunk();
  });

  test('the version-2 cutover reads while version 3 is still being stored, and writes first: B is refused, reads again and retires version 2 whole', async () => {
    fake.seed(version(1, { total: 2 }));

    const results = await run('AAAAAABBBBBBCCCCCCDDDDDD', 'WWWWWWXXXXXX', [
      ...CLAIMS,
      'A vector_store',
      'A vector_store',
      'A vector_store', // version 2 is complete
      'A vector_query', // A's cutover read: 3 has one chunk of 2, not complete, so A plans to retire 1
      'B vector_store', // version 3 is complete
      'B vector_query', // B's cutover read, with the same token as A's: B plans to retire 1 and 2
      'A vector_update_payload', // A retires chunk 0 of 1 and replaces the token
      'B vector_update_payload', // refused
      'B vector_query', // B reads again
    ]);

    expect(results).toMatchObject({ A: { success: true }, B: { success: true } });
    expect(fake.activeVersions(URI)).toEqual([3]);
    expectNoVersionPartlyActive();
    expect(fake.refusedWrites.length).toBeGreaterThanOrEqual(1);
    expectEveryFlipChangedItsChunk();
  });

  test('the version-2 cutover reads while version 3 is still being stored, and B writes first: A is refused, reads again, finds 3 complete and stands down', async () => {
    fake.seed(version(1, { total: 2 }));

    const results = await run('AAAAAABBBBBBCCCCCCDDDDDD', 'WWWWWWXXXXXX', [
      ...CLAIMS,
      'A vector_store',
      'A vector_store',
      'A vector_store',
      'A vector_query', // A plans to retire 1 (3 is not complete yet)
      'B vector_store',
      'B vector_query', // B plans to retire 1 and 2, with the same token
      'B vector_update_payload', // B retires chunk 0 of 1
      'A vector_update_payload', // refused
      'A vector_query', // A reads again: 3 is complete and active, so A is superseded
    ]);

    expect(results).toMatchObject({ A: SUPERSEDED_A, B: { success: true } });
    expect(fake.activeVersions(URI)).toEqual([3]);
    expectNoVersionPartlyActive();
    expectEveryFlipChangedItsChunk();
  });

  // The end state CI saw once (run 47096293510): version 1 retired, versions 2 and 3 active, one caller told 409.
  test('the version-3 cutover read part of version 2, and each of its five retirements lands between a read and a write of the superseded version-2 cutover: version 2 still ends retired whole', async () => {
    fake.seed(version(1, { total: 2 }));
    const round = ['B vector_update_payload', 'A vector_update_payload', 'A vector_query']; // B retires one chunk; A's write is refused; A reads again

    const results = await run('AAAAAABBBBBBCCCCCCDDDDDD', 'WWWWWWXXXXXX', [
      ...CLAIMS,
      'A vector_store',
      'A vector_store', // chunks 0 to 2 of version 2 stored
      'B vector_store', // version 3 is complete
      'B vector_query', // B's cutover read: B plans to retire both chunks of 1 and chunks 0 to 2 of 2, five flips
      'A vector_store', // chunk 3 of 2: stored after B's read, so B will not retire it
      'A vector_query', // A's cutover read, with the same token as B's: superseded, A plans to retire its own chunks
      ...round,
      ...round,
      ...round,
      ...round,
      'B vector_update_payload',
      'A vector_update_payload', // A's fifth refused write in a row
    ]);

    expect(results).toMatchObject({ A: SUPERSEDED_A, B: { success: true } });
    expect(fake.activeVersions(URI)).toEqual([3]);
    expectNoVersionPartlyActive();
    expect(fake.refusedWrites.map((write) => write.payload.version)).toEqual([2, 2, 2, 2, 2]);
    expectEveryFlipChangedItsChunk();
  });

  test("the superseded cutover's retries do not re-retire its own retired chunks, so the version-3 cutover is not refused into giving up and version 1 ends retired whole", async () => {
    fake.seed(version(1, { total: 2 }));
    const results = await run('AAAAAABBBBBBCCCCCC', 'WWWWWWXXXXXX', [
      'A vector_query',
      'A vector_store',
      'A vector_store',
      'A vector_store', // A claims 2 and stores all three chunks
      'B vector_query',
      'B vector_store',
      'B vector_store', // B claims 3 and stores both chunks
      'A vector_query', // A's cutover read: superseded, A plans to retire its three chunks
      'B vector_query', // B's cutover read, same token: B plans to retire 1 and 2
      'A vector_update_payload', // A retires chunk 0 of 2
      'B vector_update_payload', // refused
      'B vector_query',
      'A vector_update_payload', // A retires chunk 1 of 2
      'B vector_update_payload', // refused
      'B vector_query',
      'B vector_update_payload', // B retires chunk 0 of 1
      'A vector_update_payload', // refused
      'A vector_query', // A reads again: only chunk 2 of its own is still active
      'A vector_update_payload',
      'B vector_update_payload',
      'B vector_query',
      'A vector_update_payload',
      'B vector_update_payload',
      'B vector_query',
      'A vector_update_payload',
      'B vector_update_payload',
    ]);

    expect(results).toMatchObject({ A: SUPERSEDED_A, B: { success: true } });
    expect(fake.activeVersions(URI)).toEqual([3]);
    expectNoVersionPartlyActive();
    expectEveryFlipChangedItsChunk();
  });
});

describe('which refused cutover attempts count toward the bound of five (GitHub issue #283)', () => {
  /** Index n of a chunk id of version 1. */
  const indexOf = (chunkId: string) => Number(chunkId.slice(chunkId.lastIndexOf('#') + 1));

  test('a cutover whose every write loses to another operation that retires that same chunk reads again for as long as each read shows fewer active chunks, and finishes with version 1 retired', async () => {
    fake.seed(version(1, { total: 6 }));
    // Each retire this ingest sends is refused because another operation has just retired the same chunk.
    fake.staleGuardsOn((args) => {
      setState(args.id as string, 'retired');
      return true;
    });

    expect(await ingest('AAAAAA')).toMatchObject({ success: true });

    expect(fake.activeVersions(URI)).toEqual([2]);
    expect(guardedReads()).toHaveLength(7); // six refused attempts that each saw progress, then one with nothing left to retire
    expect(fake.refusedWrites).toHaveLength(6);
  });

  test('a re-read that shows a chunk active that was not active before counts the attempt, even when fewer chunks are active: after five the cutover gives up as before', async () => {
    fake.seed(version(1, { total: 12, stateOf: (index) => (index < 6 ? 'active' : 'retired') }));
    // Each refused retire coincides with another operation retiring that chunk and the next one and activating a
    // chunk that was retired: one active chunk fewer each time, but never only retirements.
    let nextToActivate = 6;
    fake.staleGuardsOn((args) => {
      const index = indexOf(args.id as string);
      setState(args.id as string, 'retired');
      setState(id(1, index + 1), 'retired');
      setState(id(1, nextToActivate++), 'active');
      return true;
    });

    expect(await ingest('AAAAAA')).toMatchObject({ success: true });

    expect(guardedReads()).toHaveLength(5);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('lost every attempt'), expect.objectContaining({ uri: URI, attempts: 5 }));
  });
});
