/**
 * Unit Tests: a delete of a uri that lands inside a lifecycle flip
 *
 * GitHub issue #278, OpenSpec change stop-lifecycle-flips-recreating-deleted-chunks. The ingest
 * cutover, `rollback` and the cutover reconciler flip chunks between `active` and `retired` from a
 * read of the uri. A delete of the uri (the `deleteByUri` operation, the git-sync worker's delete of a
 * removed document, `deleteAll`) goes through none of them: it reads the uri's points and deletes
 * them one by one. When it lands after a flip has read a chunk and before the flip writes it, the
 * write must not bring the deleted chunk back: a chunk that no longer exists stays deleted, whatever
 * the flip and whoever deleted it.
 *
 * Everything real runs (`ingestKnowledgeDocument`, the `rollback`, `deleteByUri` and `deleteAll`
 * operations of the `manageKnowledge` tool, `deleteKnowledgeByUri`, `reconcileKnowledgeUri`) against
 * the stateful fake of the plugin calls (_helpers/knowledge-store-fake.ts). Each interleaving is made
 * with a gate on the plugin call that writes the flipped chunk, whichever tool that is; nothing
 * sleeps.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { deleteKnowledgeByUri, ingestKnowledgeDocument } from '../../../src/core/knowledge-ingestion.js';
import { reconcileKnowledgeUri } from '../../../src/core/knowledge-cutover-reconciler.js';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge.js';
import type { Logger } from '../../../src/core/error-handling.js';
import { clearPluginStub, createEmbeddingStub } from './_helpers/vector-plugin-stub';
import { buildVersion, chunkIdOf, installKnowledgeStoreFake, type Chunk, type KnowledgeStoreFake, type VersionSpec } from './_helpers/knowledge-store-fake';

const URI = 'https://example.test/docs/deleted.md';
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const GRACE = 3_600_000;

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const reconcileOptions = () => ({ logger, requestId: 'req-reconcile', graceMs: GRACE, now: () => NOW });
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

/** Run one operation of the real `manageKnowledge` tool and return its result. */
async function manage(args: Record<string, unknown>, requestId: string): Promise<Record<string, unknown>> {
  const response = await handleManageKnowledgeTool(args as never, null, logger, requestId);
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

const rollbackTo = (target: number) => manage({ operation: 'rollback', uri: URI, version: target }, 'req-rollback');
const deleteByUri = () => manage({ operation: 'deleteByUri', uri: URI }, 'req-delete');
const deleteAll = () => manage({ operation: 'deleteAll' }, 'req-delete-all');
const ingest = (content: string) => ingestKnowledgeDocument({ content, uri: URI }, logger, 'req-ingest');

/**
 * Hold the plugin call that writes the lifecycle state of `chunkId`, whichever tool makes it (an
 * upsert, or a payload-only update), so that whatever runs meanwhile lands after the flip read the
 * chunk and before it writes it.
 */
const holdFlipOf = (chunkId: string) =>
  fake.hold(['vector_store', 'vector_update_payload'], { when: (args) => args.id === chunkId && args.ifAbsent !== true });

/** Await a gate, or the operation it waits for if that ends first (an operation that never reaches its gate fails the test, it does not hang it). */
const guardedReads = () => fake.queries.filter((query) => query.guard === URI);
const warnedWith = (text: string) => vi.mocked(logger.warn).mock.calls.filter(([message]) => String(message).includes(text));
const flips = () => fake.writes.filter((write) => write.via === 'vector_update_payload');

/** Set one stored chunk's lifecycleState directly: a write by something the test does not run (an older server, an operator). */
function setState(chunkId: string, lifecycleState: 'active' | 'retired') {
  const point = fake.store.get(chunkId);
  if (!point) throw new Error(`no point ${chunkId}`);
  point.payload = { ...point.payload, lifecycleState };
}

async function reach(gate: { reached: Promise<void>; release: () => void }, ...running: Array<Promise<unknown>>) {
  for (const operation of running) void operation.finally(gate.release);
  await Promise.race([gate.reached, ...running]);
}

describe('a delete of the uri between a lifecycle flip and its write (GitHub issue #278)', () => {
  test('the ingest cutover: the lower version it was retiring stays deleted, and the ingest still succeeds', async () => {
    fake.seed(version(1, { total: 1 }));
    const retire = holdFlipOf(id(1, 0));

    const ingesting = ingest('AAAAAA'); // version 2, one chunk
    await reach(retire, ingesting); // version 2 is stored; the cutover is about to retire version 1
    expect(await deleteByUri()).toMatchObject({ success: true, chunksDeleted: 2 });
    retire.release();

    // Serially: the ingest, then the delete. Nothing of the uri is left.
    expect(await ingesting).toMatchObject({ success: true });
    expect(fake.pointsOf(URI)).toEqual([]);
  });

  test('a rollback activating its target: the deleted chunk is not brought back as searchable, and the rollback says the version does not exist', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    const activate = holdFlipOf(id(1, 0));

    const rollback = rollbackTo(1);
    await reach(activate, rollback);
    expect(await deleteByUri()).toMatchObject({ success: true, chunksDeleted: 4 });
    activate.release();

    // Serially: the delete, then the rollback, which finds no version 1.
    expect(await rollback).toMatchObject({ success: false, error: { message: 'Version 1 does not exist for this URI' } });
    expect(fake.activeVersions(URI)).toEqual([]);
    expect(fake.pointsOf(URI)).toEqual([]);
  });

  test('a rollback retiring the version it replaces: the deleted chunk stays deleted and the rollback succeeds', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    const retire = holdFlipOf(id(2, 0));

    const rollback = rollbackTo(1);
    await reach(retire, rollback); // version 1 activated; version 2 about to be retired
    expect(await deleteByUri()).toMatchObject({ success: true, chunksDeleted: 2 });
    retire.release();

    // Serially: the rollback, then the delete.
    expect(await rollback).toMatchObject({ success: true, activeVersion: 1, previousActiveVersion: 2 });
    expect(fake.pointsOf(URI)).toEqual([]);
  });

  test('the cutover reconciler: the chunk it was retiring stays deleted, and the run stops without reporting a failure', async () => {
    fake.seed([...version(1, { total: 1 }), ...version(2, { total: 1 })]); // a stuck cutover
    const retire = holdFlipOf(id(1, 0));

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(retire, reconcile);
    expect(await deleteByUri()).toMatchObject({ success: true, chunksDeleted: 2 });
    retire.release();

    expect(await reconcile).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 0, chunksNotRetired: 0 });
    expect(fake.pointsOf(URI)).toEqual([]);
  });
});

describe('every way of deleting, not only deleteByUri', () => {
  test("the git-sync worker's delete of a document no longer in its repository (deleteKnowledgeByUri) beside the ingest cutover", async () => {
    fake.seed(version(1, { total: 2 }));
    const retire = holdFlipOf(id(1, 1));

    const ingesting = ingest('AAAAAA');
    await reach(retire, ingesting); // the cutover has retired chunk 0 of version 1 and is about to retire chunk 1
    expect(await deleteKnowledgeByUri({ uri: URI, logger, requestId: 'req-sync-delete' })).toMatchObject({ success: true, chunksDeleted: 3 });
    retire.release();

    expect(await ingesting).toMatchObject({ success: true });
    expect(fake.pointsOf(URI)).toEqual([]);
  });

  test('deleteAll, which reads no uri at all, beside a rollback activating its target', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    const activate = holdFlipOf(id(1, 0));

    const rollback = rollbackTo(1);
    await reach(activate, rollback);
    expect(await deleteAll()).toMatchObject({ success: true, chunksDeleted: 2 });
    activate.release();

    expect(await rollback).toMatchObject({ success: false, error: { message: 'Version 1 does not exist for this URI' } });
    expect(fake.store.size).toBe(0);
  });
});

describe('a chunk deleted under a flip is reported as gone, never as a chunk that could not be flipped', () => {
  test('an ingest whose cutover finds one of the lower chunks deleted retires the rest and does not warn that it could not retire', async () => {
    fake.seed(version(1, { total: 2 }));
    const retire = holdFlipOf(id(1, 0));

    const ingesting = ingest('AAAAAA');
    await reach(retire, ingesting);
    fake.store.delete(id(1, 0)); // deleted by something this test does not run
    retire.release();

    expect(await ingesting).toMatchObject({ success: true });
    expect(fake.store.has(id(1, 0))).toBe(false);
    expect(fake.store.get(id(1, 1))?.payload.lifecycleState).toBe('retired');
    expect(fake.activeVersions(URI)).toEqual([2]);
    expect(vi.mocked(logger.warn).mock.calls.filter(([message]) => String(message).includes('could not retire'))).toEqual([]);
  });

  test('the reconciler does not count a deleted chunk as retired', async () => {
    fake.seed([...version(1, { total: 2 }), ...version(2, { total: 2 })]);
    const retire = holdFlipOf(id(1, 1));

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(retire, reconcile); // chunk 0 of version 1 retired; chunk 1 about to be
    fake.store.delete(id(1, 1));
    retire.release();

    expect(await reconcile).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 1, chunksNotRetired: 0 });
    expect(fake.store.has(id(1, 1))).toBe(false);
  });
});

describe('a delete that is still running (it deletes one point at a time)', () => {
  test('the reconciler whose winner was deleted before the chunk it retires is not failed as no-active-version (review CR-001)', async () => {
    fake.seed([...version(1, { total: 1 }), ...version(2, { total: 1 })]); // a stuck cutover
    const retire = holdFlipOf(id(1, 0));

    const reconcile = reconcileKnowledgeUri(URI, reconcileOptions());
    await reach(retire, reconcile);
    fake.store.delete(id(2, 0)); // a deleteByUri has deleted the winner and not yet version 1
    retire.release();

    // A flip never removes a point, so a winner with no chunk left was deleted: the uri changed under the run.
    expect(await reconcile).toMatchObject({ status: 'skipped', reason: 'changed-concurrently', chunksRetired: 1 });
    expect(logger.error).not.toHaveBeenCalled();
  });

  test('a rollback whose target lost a chunk to the delete does not report the rest of it as restored (review CR-002)', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    const second = holdFlipOf(id(1, 1));

    const rollback = rollbackTo(1);
    await reach(second, rollback); // chunk 0 of version 1 is active
    fake.store.delete(id(1, 1)); // a deleteByUri has deleted chunk 1 of version 1 so far
    second.release();

    expect(await rollback).toMatchObject({
      success: false,
      error: { message: expect.stringMatching(/^Version 1 does not exist whole for this URI[\s\S]*may be partly applied/) },
    });
    expect(fake.store.has(id(1, 1))).toBe(false);
    expect(fake.missingUpdates.map((update) => update.id)).toEqual([id(1, 1)]);
  });
});

describe('a flip is a payload-only update, one plugin call per chunk', () => {
  test('the reconciler, a rollback and the cutover flip with vector_update_payload under the guard: the vector is kept and no vector_get or flip upsert is made', async () => {
    fake.seed([...version(1, { total: 1 }), ...version(2, { total: 1 })]); // a stuck cutover

    expect(await reconcileKnowledgeUri(URI, reconcileOptions())).toMatchObject({ status: 'converged', winner: 2 });
    expect(await rollbackTo(1)).toMatchObject({ success: true, activeVersion: 1, previousActiveVersion: 2 });
    expect(await ingest('AAAAAA')).toMatchObject({ success: true }); // version 3

    expect(fake.spy.mock.calls.map(([, tool]) => tool)).not.toContain('vector_get');
    // The only upsert is the ingest storing its own new chunk.
    expect(fake.writes.filter((write) => write.via === 'vector_store').map((write) => write.id)).toEqual([id(3, 0)]);
    expect(flips().map((write) => [write.id, write.payload.lifecycleState])).toEqual([
      [id(1, 0), 'retired'], // the reconciler
      [id(1, 0), 'active'], // the rollback activates its target first
      [id(2, 0), 'retired'], // then retires what was active
      [id(1, 0), 'retired'], // the cutover of version 3
    ]);
    expect(flips().every((write) => write.guarded)).toBe(true);
    expect(fake.store.get(id(1, 0))?.vector).toEqual([0.1, 0.2, 0.3]);
    expect(fake.store.get(id(1, 0))?.payload).toEqual({ ...version(1, { total: 1 })[0].payload, lifecycleState: 'retired' });
    expect(fake.missingUpdates).toEqual([]);
  });

  test('a stale guard still refuses the update: the rollback reads again and restores its target whole', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    let lost = false;
    fake.staleGuardsOn((args) => {
      if (lost || args.id !== id(1, 0)) return false;
      lost = true;
      return true;
    });

    expect(await rollbackTo(1)).toMatchObject({ success: true, activeVersion: 1, previousActiveVersion: 2 });

    expect(fake.refusedWrites.map((write) => write.id)).toEqual([id(1, 0)]);
    expect(guardedReads()).toHaveLength(2);
    expect(fake.activeVersions(URI)).toEqual([1]);
    expect(fake.writes.filter((write) => write.via === 'vector_store')).toEqual([]);
  });

  test('a rollback whose activation finds a deleted chunk on every attempt stops after 5 attempts and creates nothing', async () => {
    const [present, phantom] = version(1, { total: 2, state: 'retired' });
    fake.seed([present, ...version(2, { total: 1 })]);
    // Every guarded read still lists chunk 1 of version 1, which is deleted before each write reaches it.
    fake.rewriteQuery(
      (args) => 'guard' in args,
      (answer) => {
        const result = (answer as { result: { data: Chunk[] } }).result;
        return { ...answer, result: { ...result, data: [...result.data, structuredClone(phantom)] } };
      }
    );

    const result = await rollbackTo(1);

    expect(result).toMatchObject({ success: false, error: { message: 'Rollback operation failed', error: expect.stringMatching(/kept changing[\s\S]*partly applied/) } });
    expect(guardedReads()).toHaveLength(5);
    expect(fake.missingUpdates.map((update) => update.id)).toEqual(Array(5).fill(phantom.id));
    expect(fake.store.has(phantom.id)).toBe(false);
  });
});

describe('a plugin that has the guard but not the payload-only update (the server deployed first)', () => {
  beforeEach(() => {
    fake.payloadUpdates('unknown-tool');
  });

  test('a rollback writes nothing and says the plugin is older than the server and that nothing was written', async () => {
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);

    const result = await rollbackTo(1);

    expect(result).toMatchObject({
      success: false,
      error: { message: 'Rollback operation failed', error: expect.stringMatching(/older than the server[\s\S]*Nothing was written/) },
    });
    expect(fake.writes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([2]);
  });

  test('the reconciler skips the uri as unguarded-plugin, counts nothing, writes nothing, and warns with the requestId and uri', async () => {
    fake.seed([...version(1, { total: 2 }), ...version(2, { total: 2 })]);

    const result = await reconcileKnowledgeUri(URI, reconcileOptions());

    expect(result).toMatchObject({ status: 'skipped', reason: 'unguarded-plugin', chunksRetired: 0, chunksNotRetired: 0 });
    expect(fake.writes).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('older than the server'), expect.objectContaining({ requestId: 'req-reconcile', uri: URI }));
  });

  test('the ingest cutover stores its version, retires nothing, succeeds, and warns once that the plugin is older than the server', async () => {
    fake.seed(version(1, { total: 2 }));

    expect(await ingest('AAAAAABBBBBB')).toMatchObject({ success: true });

    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(flips()).toEqual([]);
    expect(warnedWith('older than the server')).toHaveLength(1);
  });

  test('a superseded ingest that cannot retire its own chunks says so (retired: false)', async () => {
    fake.seed([...version(1, { total: 1, state: 'retired' }), ...version(2, { total: 1 })]);
    const lastChunk = fake.hold('vector_store', { when: (args) => args.id === id(3, 1) });

    const ingesting = ingest('AAAAAABBBBBB'); // version 3, two chunks
    await reach(lastChunk, ingesting);
    // A rollback to version 1 made by an older server, which retired the chunk of version 3 it saw.
    setState(id(1, 0), 'active');
    setState(id(2, 0), 'retired');
    setState(id(3, 0), 'retired');
    lastChunk.release();

    expect(await ingesting).toMatchObject({ success: false, error: { code: 'INGEST_SUPERSEDED', version: 3, currentVersion: 1, retired: false } });
    expect(flips()).toEqual([]);
    expect(warnedWith('older than the server')).toHaveLength(1);
  });

  test('a fresh read without a guard token (it reached a pod older than the guard) makes the cutover write no flip, even when its writes would reach a newer pod', async () => {
    fake.payloadUpdates('supported');
    fake.seed(version(1, { total: 2 }));
    fake.rewriteQuery(
      (args) => 'guard' in args,
      (answer) => {
        const result = { ...(answer as { result: Record<string, unknown> }).result };
        delete result.guardToken;
        return { ...answer, result };
      }
    );

    expect(await ingest('AAAAAABBBBBB')).toMatchObject({ success: true });

    // An unguarded flip would be the race of GitHub issue #263; the reconciler retires version 1 once the plugin is current.
    expect(fake.spy.mock.calls.filter(([, tool]) => tool === 'vector_update_payload')).toEqual([]);
    expect(fake.activeVersions(URI)).toEqual([1, 2]);
    expect(warnedWith('older than the server')).toHaveLength(1);
  });

  test('a plugin replaced by one without the tool during a rollback: the rollback stops and says it may be partly applied', async () => {
    fake.payloadUpdates('supported');
    fake.seed([...version(1, { total: 2, state: 'retired' }), ...version(2, { total: 2 })]);
    const second = holdFlipOf(id(1, 1));

    const rollback = rollbackTo(1);
    await reach(second, rollback); // chunk 0 of version 1 is active
    fake.payloadUpdates('unknown-tool');
    second.release();

    expect(await rollback).toMatchObject({
      success: false,
      error: { message: 'Rollback operation failed', error: expect.stringMatching(/older than the server[\s\S]*partly applied/) },
    });
    expect(flips().map((write) => write.id)).toEqual([id(1, 0)]);
    expect(fake.missingUpdates).toEqual([]);
  });
});
