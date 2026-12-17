/**
 * Unit Tests: what the cutover reconciler decides (pure, no plugin)
 *
 * GitHub issue #242, OpenSpec change reconcile-stuck-kb-cutover (design D2, D3, D4; spec
 * knowledge-cutover-reconciliation). `isVersionComplete` is #255's definition of a complete
 * version, shared with the ingest cutover; `planCutoverReconciliation` turns the chunks of one
 * uri into the winner and the chunks to retire. Every case is a table row of stored versions in,
 * a plan out; the clock is an argument, so nothing here depends on the time it runs.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'fs';
import { isVersionComplete } from '../../../src/core/knowledge-ingestion.js';
import { planCutoverReconciliation, type CutoverPlan } from '../../../src/core/knowledge-cutover-reconciler.js';
import { buildVersion, type Chunk, type VersionSpec } from './_helpers/knowledge-store-fake';

const URI = 'https://example.test/docs/plan.md';
const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const GRACE = 3_600_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const OLD = ago(2 * GRACE);
const RECENT = ago(60_000);

const version = (n: number, spec: VersionSpec = {}) => buildVersion(URI, n, spec);
const plan = (...versions: Chunk[][]): CutoverPlan => planCutoverReconciliation(versions.flat(), { nowMs: NOW, graceMs: GRACE });
const ids = (chunks: Chunk[]) => chunks.map((chunk) => chunk.id).sort();
const activeOf = (chunks: Chunk[]) => chunks.filter((chunk) => chunk.payload.lifecycleState !== 'retired');

/** A plan may only name non-retired chunks, and never one of the winner's. */
function expectSafe(result: CutoverPlan) {
  for (const chunk of result.retire) {
    expect(chunk.payload.lifecycleState, `${chunk.id} is already retired`).not.toBe('retired');
    expect(result.winner, `${chunk.id} belongs to the winner`).not.toBe((chunk.payload.version as number | undefined) ?? 1);
  }
}

describe('isVersionComplete (the definition of #255 design D2)', () => {
  test.each([
    ['every index, all active', version(1)],
    ['every index, all retired', version(1, { state: 'retired' })],
    ['every index, a mix of states', version(1, { stateOf: (index) => (index === 1 ? 'retired' : 'active') })],
    ['a single chunk', version(1, { total: 1 })],
    ['chunks with no lifecycleState', version(1, { state: 'none' })],
  ])('complete: %s', (_name, chunks) => {
    expect(isVersionComplete(chunks)).toBe(true);
  });

  test.each([
    ['a hole (0 and 2 of 3)', version(1, { indexes: [0, 2], total: 3 })],
    ['only the first chunk (a bare claim)', version(1, { indexes: [0], total: 3 })],
    ['an index out of range (0, 1, 5 of 3)', version(1, { indexes: [0, 1, 5], total: 3 })],
    ['a repeated index (0, 0 of 2)', version(1, { indexes: [0, 0], total: 2 })],
    ['totalChunks of zero', version(1, { indexes: [0], total: 0 })],
    ['a fractional index', version(1, { indexes: [0, 0.5], total: 2 })],
    ['no chunks at all', []],
  ])('not complete: %s', (_name, chunks) => {
    expect(isVersionComplete(chunks)).toBe(false);
  });

  test('a missing totalChunks is not complete', () => {
    const chunks = version(1, { total: 2 });
    for (const chunk of chunks) delete chunk.payload.totalChunks;
    expect(isVersionComplete(chunks)).toBe(false);
  });

  test('the ingest cutover uses this same function, so there is one definition', () => {
    const source = readFileSync('src/core/knowledge-ingestion.ts', 'utf8');
    const body = source.slice(source.indexOf('function findSupersedingVersion'));
    expect(body.slice(0, body.indexOf('\n}\n'))).toContain('isVersionComplete(');
  });
});

describe('planCutoverReconciliation: what is retired', () => {
  test('a stuck cutover: the lower complete version is retired, the higher one wins', () => {
    const v1 = version(1);
    const result = plan(v1, version(2));

    expect(result.winner).toBe(2);
    expect(result.retireVersions).toEqual([1]);
    expect(ids(result.retire)).toEqual(ids(v1));
    expect(result.inFlightVersions).toEqual([]);
    expectSafe(result);
  });

  test('of three complete active versions the highest wins and both lower ones are retired', () => {
    const [v1, v2] = [version(1), version(2)];
    const result = plan(v1, v2, version(3));

    expect(result.winner).toBe(3);
    expect(result.retireVersions).toEqual([1, 2]);
    expect(ids(result.retire)).toEqual(ids([...v1, ...v2]));
    expectSafe(result);
  });

  test('only the active chunks of a partly retired lower version are named, never a retired one', () => {
    const v1 = version(1, { stateOf: (index) => (index === 0 ? 'retired' : 'active') });
    const result = plan(v1, version(2));

    expect(ids(result.retire)).toEqual(ids(activeOf(v1)));
    expect(result.retire).toHaveLength(2);
    expectSafe(result);
  });

  test('a chunk written before versioning (no version, no lifecycleState) is version 1 and active', () => {
    const legacy = version(1, { legacy: true, state: 'none' });
    const result = plan(legacy, version(2));

    expect(result.winner).toBe(2);
    expect(ids(result.retire)).toEqual(ids(legacy));
  });

  test('a uri with one non-retired version has nothing to retire', () => {
    const result = plan(version(1));

    expect(result.winner).toBe(1);
    expect(result.retire).toEqual([]);
  });

  test('a rolled-back uri is left as it is: the retired higher version does not win and is not reactivated', () => {
    const result = plan(version(1), version(2, { state: 'retired' }));

    expect(result.winner).toBe(1);
    expect(result.retire).toEqual([]);
    expect(result.retireVersions).toEqual([]);
  });
});

describe('planCutoverReconciliation: a rollback that is in flight or stopped half way (CR-001)', () => {
  const halfRetired = (index: number) => (index === 0 ? 'retired' : 'active');

  test('a winner that has a retired chunk is not acted on: nothing is retired and the plan says why', () => {
    const result = plan(version(1), version(2, { stateOf: halfRetired }));

    expect(result.winner).toBe(2);
    expect(result.winnerPartlyRetired).toBe(true);
    expect(result.retire).toEqual([]);
    expect(result.retireVersions).toEqual([]);
  });

  test('retiring the lower version then would leave only the winner\'s unretired chunks visible: a truncated document', () => {
    const result = plan(version(1), version(2, { stateOf: halfRetired }));

    expect(result.retire).toEqual([]);
  });

  test('a winner with no retired chunk is acted on as before', () => {
    const result = plan(version(1), version(2));

    expect(result.winnerPartlyRetired).toBeFalsy();
    expect(result.retireVersions).toEqual([1]);
  });

  test('a partly retired lower version is not a reason to hold back: only the winner is checked', () => {
    const result = plan(version(1, { stateOf: halfRetired }), version(2));

    expect(result.winnerPartlyRetired).toBeFalsy();
    expect(result.retireVersions).toEqual([1]);
    expect(ids(result.retire)).toEqual(ids(activeOf(version(1, { stateOf: halfRetired }))));
  });
});

describe('planCutoverReconciliation: an incomplete version never wins', () => {
  test('with no complete version there is no winner and nothing is retired', () => {
    const result = plan(version(1, { indexes: [0, 1], total: 3, ingestedAt: OLD }));

    expect(result.winner).toBeUndefined();
    expect(result.retire).toEqual([]);
  });

  test('two incomplete versions, however old, retire nothing without a complete one', () => {
    const result = plan(version(1, { indexes: [0], total: 3, ingestedAt: OLD }), version(2, { indexes: [0, 1], total: 3, ingestedAt: OLD }));

    expect(result.winner).toBeUndefined();
    expect(result.retire).toEqual([]);
  });

  test('a complete retired version above an incomplete active one is not a winner', () => {
    const result = plan(version(1, { indexes: [0], total: 3, ingestedAt: OLD }), version(2, { state: 'retired' }));

    expect(result.winner).toBeUndefined();
    expect(result.retire).toEqual([]);
  });

  test('an incomplete version with more chunks stored than the complete one still does not win', () => {
    const v1 = version(1, { total: 2 });
    const result = plan(v1, version(2, { indexes: [0, 1, 2, 3], total: 6, ingestedAt: RECENT }));

    expect(result.winner).toBe(1);
    expect(result.retire).toEqual([]);
    expect(result.inFlightVersions).toEqual([2]);
  });
});

describe('planCutoverReconciliation: a version that may still be written is never retired', () => {
  test('a recent incomplete higher version (a live claimer) is left alone', () => {
    const result = plan(version(1), version(2, { indexes: [0, 1], total: 3, ingestedAt: RECENT }));

    expect(result.winner).toBe(1);
    expect(result.retire).toEqual([]);
    expect(result.inFlightVersions).toEqual([2]);
  });

  test('an old incomplete higher version (a dead writer) is retired and the complete one stays', () => {
    const v2 = version(2, { indexes: [0, 1], total: 3, ingestedAt: OLD });
    const result = plan(version(1), v2);

    expect(result.winner).toBe(1);
    expect(result.retireVersions).toEqual([2]);
    expect(ids(result.retire)).toEqual(ids(v2));
    expect(result.inFlightVersions).toEqual([]);
    expectSafe(result);
  });

  test('a bare claim (only chunk 0) follows the same rule', () => {
    const claim = version(2, { indexes: [0], total: 3, ingestedAt: OLD });

    expect(ids(plan(version(1), claim).retire)).toEqual(ids(claim));
    expect(plan(version(1), version(2, { indexes: [0], total: 3, ingestedAt: RECENT })).retire).toEqual([]);
  });

  test('the grace boundary: exactly the grace period old is not stale, one millisecond more is', () => {
    const at = (age: number) => plan(version(1), version(2, { indexes: [0], total: 3, ingestedAt: ago(age) }));

    expect(at(GRACE).retire).toEqual([]);
    expect(at(GRACE).inFlightVersions).toEqual([2]);
    expect(at(GRACE + 1).retire).toHaveLength(1);
  });

  test.each([
    ['no ingestedAt', null],
    ['an ingestedAt that is not a date', 'not-a-date'],
  ])('an unknown age is never stale: %s', (_name, ingestedAt) => {
    const result = plan(version(1), version(2, { indexes: [0], total: 3, ingestedAt }));

    expect(result.retire).toEqual([]);
    expect(result.inFlightVersions).toEqual([2]);
  });

  test('the newest ingestedAt of a version counts: one recent chunk keeps the whole version in flight', () => {
    const v2 = version(2, { indexes: [0, 1], total: 3, ingestedAt: OLD });
    v2[1].payload.ingestedAt = RECENT;

    expect(plan(version(1), v2).retire).toEqual([]);
  });

  test('a recent incomplete version below the winner is left to retire itself; the complete lower one is retired', () => {
    const v1 = version(1);
    const result = plan(v1, version(2, { indexes: [0], total: 3, ingestedAt: RECENT }), version(3));

    expect(result.winner).toBe(3);
    expect(result.retireVersions).toEqual([1]);
    expect(ids(result.retire)).toEqual(ids(v1));
    expect(result.inFlightVersions).toEqual([2]);
  });

  test('an old incomplete version below the winner (a dead writer overtaken by a later one) is retired', () => {
    const v1 = version(1, { indexes: [0, 1], total: 3, ingestedAt: OLD });
    const result = plan(v1, version(2));

    expect(result.winner).toBe(2);
    expect(ids(result.retire)).toEqual(ids(v1));
  });

  test('a complete version is never in flight, however recent: it is retired when it is not the winner', () => {
    const v1 = version(1, { ingestedAt: RECENT });
    const result = plan(v1, version(2, { ingestedAt: RECENT }));

    expect(result.winner).toBe(2);
    expect(ids(result.retire)).toEqual(ids(v1));
    expect(result.inFlightVersions).toEqual([]);
  });
});
