/**
 * The size bound of the JSON columns of the audit rows (GitHub issue #554, OpenSpec change bound-audit-json-columns), seen on
 * the parameters the insert binds: a fake pool captures them, so no database is needed. The same rule on a real Postgres is
 * in audit-repository.test.ts and audit-query-service.test.ts.
 *
 * Every size and digest below is worked out here from the value's JSON text, never read back from the code under test.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import { writeDispatch, writeResolution, AUDIT_JSON_MAX_BYTES } from '../../../src/db/audit-repository';
import type { DispatchAuditData, ResolutionAuditData } from '../../../src/db/audit-types';
import { dispatchData, resolutionData } from './helpers/audit-rows';

/** The documented bound, written out so that a change of the constant fails a test. */
const BOUND = 64 * 1024;

const bytesOf = (text: string): number => Buffer.byteLength(text, 'utf8');

/** The marker of a value whose compact JSON text is over the bound. */
function markerFor(value: unknown): Record<string, unknown> {
  const text = JSON.stringify(value);
  return { _truncated: true, original_bytes: bytesOf(text), sha256: createHash('sha256').update(text, 'utf8').digest('hex') };
}

/** The columns an INSERT names, each with the parameter bound to it; the names are read from the statement itself. */
async function boundColumns(run: (pool: Pool) => Promise<void>): Promise<Record<string, unknown>> {
  const query = vi.fn(async () => ({ rows: [] }));
  await run({ query } as unknown as Pool);
  expect(query).toHaveBeenCalledTimes(1);
  const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
  const names = /\(([^)]*)\)\s*VALUES/.exec(sql)?.[1].split(',').map((name) => name.trim()) ?? [];
  return Object.fromEntries(names.map((name, index) => [name, params[index]]));
}

const dispatchColumns = (overrides: Partial<DispatchAuditData>): Promise<Record<string, unknown>> =>
  boundColumns((pool) => writeDispatch(pool, { ...dispatchData('disp-554'), ...overrides }));
const resolutionColumns = (overrides: Partial<ResolutionAuditData>): Promise<Record<string, unknown>> =>
  boundColumns((pool) => writeResolution(pool, { ...resolutionData('req-554'), ...overrides }));

/** Every JSON column that goes through the bound, with the table's insert it is read from. */
const JSON_COLUMNS = [
  ...['downstream_response', 'error_detail', 'operation_class_mismatch'].map((column) => ['dispatches', column] as const),
  ...['entity_confidence', 'constraints', 'targets', 'request_body', 'warnings', 'errors'].map((column) => ['resolutions', column] as const),
];
const columnsOf = (table: string): string[] => JSON_COLUMNS.filter(([name]) => name === table).map(([, column]) => column);
const read = (table: string, overrides: Record<string, unknown>): Promise<Record<string, unknown>> =>
  table === 'dispatches' ? dispatchColumns(overrides) : resolutionColumns(overrides);

describe('the size bound of the JSON columns of the audit rows (#554)', () => {
  it('is a documented constant of 64 KiB, 65,536 bytes', () => {
    expect(AUDIT_JSON_MAX_BYTES).toBe(65_536);
    expect(AUDIT_JSON_MAX_BYTES).toBe(BOUND);
  });

  // The text of a JSON string is the string and its two quotes. For each width of a UTF-8 character: the most characters that
  // keep the text at or under the bound, and one more, which is over it. One-byte characters reach the bound exactly, and the
  // one more is exactly one byte over it.
  it.each([
    ['one-byte', 'a', 1],
    ['two-byte', 'é', 2],
    ['three-byte', '日', 3],
    ['four-byte (a surrogate pair)', '😀', 4],
  ] as const)('counts %s characters in bytes: the text at the bound is stored whole, one character more is a marker', async (_label, character, width) => {
    const count = Math.floor((BOUND - 2) / width);
    const atBound = character.repeat(count);
    const overBound = character.repeat(count + 1);

    const whole = (await dispatchColumns({ downstream_response: atBound })).downstream_response;
    expect(whole).toBe(JSON.stringify(atBound));
    expect(bytesOf(whole as string)).toBeLessThanOrEqual(BOUND);

    const over = (await dispatchColumns({ downstream_response: overBound })).downstream_response;
    expect(JSON.parse(over as string)).toEqual(markerFor(overBound));
    // Counted in characters, the string is under the bound: it is the bytes that put it over.
    expect([...overBound].length).toBeLessThan(BOUND);
  });

  it('stores the text of exactly 65,536 bytes whole, and the text of 65,537 bytes as a marker that says 65,537', async () => {
    const exact = 'a'.repeat(BOUND - 2);
    expect(bytesOf(JSON.stringify(exact))).toBe(65_536);
    expect((await dispatchColumns({ downstream_response: exact })).downstream_response).toBe(JSON.stringify(exact));

    const oneOver = (await dispatchColumns({ downstream_response: `${exact}a` })).downstream_response;
    expect(JSON.parse(oneOver as string)).toMatchObject({ _truncated: true, original_bytes: 65_537 });
  });

  it.each([
    ['an object that holds a large string inside an array', { outer: [{ inner: 'x'.repeat(BOUND) }] }],
    ['an array of numbers', Array.from({ length: 20_000 }, (_, index) => index)],
  ])('replaces the whole column, not a part of it, when %s is over the bound', async (_label, value) => {
    expect(bytesOf(JSON.stringify(value))).toBeGreaterThan(BOUND);
    const stored = (await dispatchColumns({ downstream_response: value })).downstream_response;
    expect(JSON.parse(stored as string)).toEqual(markerFor(value));
  });

  it.each([
    ['an object', { a: { b: [1, 'x', null, true] }, 'é日': '😀' }],
    ['an array', [1, 'two', [3, { four: 4 }]]],
    ['a string', 'text'],
    ['a number', 7],
    ['false', false],
  ])('stores %s under the bound exactly as JSON.stringify writes it', async (_label, value) => {
    expect((await dispatchColumns({ downstream_response: value })).downstream_response).toBe(JSON.stringify(value));
  });

  it('keeps null as NULL, an absent value as NULL, and a value with no JSON text as NULL, never a thrown error', async () => {
    const columns = await dispatchColumns({
      downstream_response: null,
      error_detail: undefined as unknown as null,
      operation_class_mismatch: (() => undefined) as unknown as null,
    });
    expect([columns.downstream_response, columns.error_detail]).toEqual([null, null]);
    expect([null, undefined]).toContain(columns.operation_class_mismatch);
  });

  describe('the size is that of the text after the NUL and lone surrogate clean (#529)', () => {
    it('stores a value whole when the clean brings its text under the bound: a NUL is six bytes as an escape, three as U+FFFD', async () => {
      const value = '\u0000'.repeat(15_000);
      expect(bytesOf(JSON.stringify(value))).toBeGreaterThan(BOUND);
      const cleaned = '\uFFFD'.repeat(15_000);
      expect(bytesOf(JSON.stringify(cleaned))).toBeLessThanOrEqual(BOUND);
      expect((await dispatchColumns({ downstream_response: value })).downstream_response).toBe(JSON.stringify(cleaned));
    });

    it('measures and hashes the cleaned text when that is over the bound: its size and digest, not the escapes', async () => {
      const cleaned = '\uFFFD'.repeat(21_846);
      expect(bytesOf(JSON.stringify(cleaned))).toBeGreaterThan(BOUND);
      const stored = (await dispatchColumns({ downstream_response: '\uD83D'.repeat(21_846) })).downstream_response;
      expect(JSON.parse(stored as string)).toEqual(markerFor(cleaned));
    });
  });

  it('writes a marker that is valid JSON with these three keys only, a lowercase hexadecimal digest of 64 characters, and nothing of the value', async () => {
    const value = { secret: 'token-in-a-large-body', filler: 'x'.repeat(BOUND) };
    const stored = (await dispatchColumns({ downstream_response: value })).downstream_response as string;
    const parsed = JSON.parse(stored) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(['_truncated', 'original_bytes', 'sha256']);
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toContain('token-in-a-large-body');
    expect(bytesOf(stored)).toBeLessThan(200);
  });

  it.each(JSON_COLUMNS)('bounds the %s.%s column, and leaves the other JSON columns of the row as written', async (table, column) => {
    const big = { filler: 'x'.repeat(BOUND) };
    const small = { small: true };
    const siblings = Object.fromEntries(columnsOf(table).filter((name) => name !== column).map((name) => [name, small]));

    const columns = await read(table, { ...siblings, [column]: big });

    expect(JSON.parse(columns[column] as string)).toEqual(markerFor(big));
    for (const sibling of Object.keys(siblings)) expect(columns[sibling]).toBe(JSON.stringify(small));
  });

  it('leaves a text column alone, however long: the bound is for the JSON columns', async () => {
    const long = 'é'.repeat(BOUND);
    expect((await resolutionColumns({ human_expression: long })).human_expression).toBe(long);
    expect((await dispatchColumns({ request_path: long })).request_path).toBe(long);
  });

  it('does not change the value it is given, so the caller still holds the whole body', async () => {
    const body = { items: Array.from({ length: 3_000 }, (_, index) => ({ id: index, text: 'x'.repeat(30) })) };
    const before = JSON.stringify(body);
    const data = { ...dispatchData('disp-554'), downstream_response: body };

    await writeDispatch({ query: vi.fn(async () => ({ rows: [] })) } as unknown as Pool, data);

    expect(bytesOf(before)).toBeGreaterThan(BOUND);
    expect(data.downstream_response).toBe(body);
    expect(JSON.stringify(body)).toBe(before);
  });
});
