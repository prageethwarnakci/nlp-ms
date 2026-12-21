/**
 * Unit tests for the audit repository (PRD #40, Task 2, Subtask 1).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { writeResolution, writeDispatch, auditResolution, auditDispatch } from '../../../src/db/audit-repository';
import { resetAuditPoolForTests } from '../../../src/db/pool';
import { buildResolutionAuditData, type IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { buildDispatchAuditData, type DispatchIntentInput, type DispatchIntentResult } from '../../../src/tools/dispatch-intent';
import type { Logger } from '../../../src/core/error-handling';
import type { ResolutionAuditData, DispatchAuditData } from '../../../src/db/audit-types';
import { createHash, randomBytes } from 'crypto';
import * as path from 'path';

const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');

function baseResolution(overrides: Partial<ResolutionAuditData> = {}): ResolutionAuditData {
  return {
    id: crypto.randomUUID(),
    request_id: `req_${Math.random().toString(36).slice(2)}`,
    session_id: null,
    human_expression: 'create a load balancer in Sydney',
    resolved: true,
    confidence: 0.95,
    entity_confidence: { location: 1, serviceType: 1, spec: 1 },
    domain_key: 'load-balancing',
    spec_id: 'ispec-lb-001',
    spec_key: 'lb-spec',
    location_id: 'AU-NSW-SYD-001',
    constraints: { serviceType: 'load-balancing', serviceClass: 'standard', priority: 'standard', redundancyRequired: false },
    targets: { maxLatencyMs: 50 },
    operation_service: 'ic-ms',
    operation_name: 'createIntent',
    operation_class: 'create',
    resolution_path: 'both',
    dispatch_ready: true,
    request_body: { name: 'Sydney Load Balancer Intent' },
    warnings: null,
    errors: null,
    caller_id: null,
    ...overrides,
  };
}

function baseDispatch(overrides: Partial<DispatchAuditData> = {}): DispatchAuditData {
  return {
    id: crypto.randomUUID(),
    request_id: `disp_${Math.random().toString(36).slice(2)}`,
    resolution_request_id: null,
    target_service: 'ic-ms',
    operation: 'createIntent',
    http_status: 201,
    outcome: 'dispatched',
    downstream_id: 'int-1234',
    downstream_response: { id: 'int-1234' },
    error_detail: null,
    // Issue #237 Phase 1: an ordinary, honest, confirmed create (no override, ready as posted, no mismatch).
    override_accepted: false,
    posted_dispatch_ready: true,
    target_id: null,
    request_path: '/intentManagement/v5/intent',
    operation_class_mismatch: null,
    caller_id: null,
    ...overrides,
  };
}

describe('writeResolution / writeDispatch (DI, testcontainers Postgres)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    pool = createPostgresPool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    });
    await runMigrations(pool, MIGRATIONS_DIR);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it('inserts a resolution row with all fields, jsonb columns parseable', async () => {
    const data = baseResolution();
    await writeResolution(pool, data);

    const result = await pool.query('SELECT * FROM resolutions WHERE request_id = $1', [data.request_id]);
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(row.human_expression).toBe(data.human_expression);
    expect(row.spec_id).toBe(data.spec_id);
    expect(row.entity_confidence).toEqual(data.entity_confidence);
    expect(row.constraints).toEqual(data.constraints);
    expect(row.request_body).toEqual(data.request_body);
  });

  it('inserts a resolution row with null jsonb/optional fields', async () => {
    const data = baseResolution({
      session_id: null, entity_confidence: null, domain_key: null, spec_id: null, spec_key: null,
      location_id: null, constraints: null, targets: null, operation_service: null, operation_name: null,
      operation_class: null, resolution_path: null, dispatch_ready: null, request_body: null,
      warnings: null, errors: null,
    });
    await writeResolution(pool, data);

    const result = await pool.query('SELECT * FROM resolutions WHERE request_id = $1', [data.request_id]);
    expect(result.rows[0].entity_confidence).toBeNull();
    expect(result.rows[0].spec_id).toBeNull();
  });

  // Issue #449: spec_id is btree-indexed; an incompressible value over ~2.7 KB fails the insert ("index row size exceeds btree
  // version 4 maximum 2704") and the fail-open write then loses the whole row. The mapper bounds the id, so the row lands.
  it('stores the row of a resolution whose AI-written specId would not fit the spec_id index (#449)', async () => {
    const specId = randomBytes(1500).toString('hex'); // incompressible, 3000 characters
    const unbounded = baseResolution({ spec_id: specId });
    await writeResolution(pool, unbounded);
    expect((await pool.query('SELECT 1 FROM resolutions WHERE request_id = $1', [unbounded.request_id])).rows).toHaveLength(0);

    const bounded = buildResolutionAuditData('req-449', 'x', undefined, { resolved: true, specification: { specId, specKey: 'k', expressionIri: 'i' } });
    await writeResolution(pool, bounded);
    const row = (await pool.query('SELECT spec_id FROM resolutions WHERE request_id = $1', ['req-449'])).rows[0];
    expect(row.spec_id.length).toBeLessThanOrEqual(64);
  });

  // Issue #484: domain_key, location_id and operation_name are btree-indexed too, so an incompressible AI-written value over ~2.7 KB
  // lost the row the same way. The mapper bounds each, so the row lands.
  it.each([
    ['location_id', (value: string) => ({ resolved: true, constraints: { locationId: value, serviceType: 'load-balancing', serviceClass: 'standard', priority: 'standard', redundancyRequired: false } })],
    ['operation_name', (value: string) => ({ resolved: true, operation: { service: 'ic-ms' as const, operation: value, operationClass: 'write', inScope: true, confidence: 1 } })],
    ['domain_key', (value: string) => ({ resolved: true, constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: value, serviceClass: 'standard', priority: 'standard', redundancyRequired: false } })],
  ])('stores the row of a resolution whose AI-written %s would not fit its index (#484)', async (column, makeResult) => {
    const value = randomBytes(1500).toString('hex'); // incompressible, 3000 characters
    const requestId = `req-484-${column}`;
    const bounded = buildResolutionAuditData(requestId, 'x', undefined, makeResult(value) as IntentResolutionResult);
    await writeResolution(pool, bounded);
    const row = (await pool.query(`SELECT ${column} AS value FROM resolutions WHERE request_id = $1`, [requestId])).rows[0];
    expect(row.value.length).toBeLessThanOrEqual(64);

    // Control: the same value copied unbounded loses the row, so the test fails if the bound is removed.
    const unbounded = baseResolution({ [column]: value } as Partial<ResolutionAuditData>);
    await writeResolution(pool, unbounded);
    expect((await pool.query('SELECT 1 FROM resolutions WHERE request_id = $1', [unbounded.request_id])).rows).toHaveLength(0);
  });

  // Issue #509: Postgres rejects a NUL (U+0000) in TEXT ('invalid byte sequence for encoding "UTF8": 0x00') and in JSONB ('\u0000
  // cannot be converted to text'), and the write is fail-open, so a NUL in any AI-written value lost the whole row. insertResolution
  // is the one place that cleans it, for the text columns and the JSON columns, replacing each NUL with U+FFFD (as insertDispatch does
  // for target_id and request_path).
  describe('a NUL in an AI-written value (#509)', () => {
    const NUL = '\u0000';
    const FFFD = '�';

    it('control: Postgres rejects a NUL in a TEXT parameter and in a JSONB parameter, so a row carrying one is lost without the clean', async () => {
      const insert = (column: string, value: string): Promise<unknown> =>
        pool.query(`INSERT INTO resolutions (id, request_id, human_expression, resolved, ${column}) VALUES ($1, $2, 'x', true, $3)`, [
          crypto.randomUUID(), `req-509-control-${column}`, value,
        ]);
      await expect(insert('location_id', `a${NUL}b`)).rejects.toThrow(/invalid byte sequence|0x00/);
      await expect(insert('constraints', JSON.stringify({ a: `a${NUL}b` }))).rejects.toThrow(/u0000|unsupported Unicode escape/i);
      expect((await pool.query("SELECT 1 FROM resolutions WHERE request_id LIKE 'req-509-control-%'")).rows).toHaveLength(0);
    });

    it('stores the row of a result whose AI-written values carry a NUL, in a text column and in the JSON columns, through the mapper', async () => {
      const requestId = 'req-509-mapper';
      const data = buildResolutionAuditData(requestId, `create${NUL} a load balancer`, undefined, {
        resolved: true,
        constraints: { locationId: `AU-NSW${NUL}-SYD`, serviceType: `load${NUL}-balancing`, serviceClass: 'standard', priority: 'standard', redundancyRequired: false },
        requestBody: { name: `Sydney${NUL} LB`, nested: [{ [`key${NUL}`]: `deep${NUL}value` }] },
        warnings: [{ code: 'W', reason: 'R', message: `warn${NUL}ing` }],
      } as unknown as IntentResolutionResult);
      await writeResolution(pool, data);

      const rows = (await pool.query('SELECT * FROM resolutions WHERE request_id = $1', [requestId])).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0].human_expression).toBe(`create${FFFD} a load balancer`);
      expect(rows[0].constraints.locationId).toBe(`AU-NSW${FFFD}-SYD`);
      expect(rows[0].constraints.serviceType).toBe(`load${FFFD}-balancing`);
      expect(rows[0].request_body).toEqual({ name: `Sydney${FFFD} LB`, nested: [{ [`key${FFFD}`]: `deep${FFFD}value` }] });
      expect(rows[0].warnings[0].message).toBe(`warn${FFFD}ing`);
    });

    it.each([
      ['request_id', { request_id: `req-509-${NUL}-request-id` }],
      ['session_id', { session_id: `sess${NUL}1` }],
      ['human_expression', { human_expression: `${NUL}${NUL}` }],
      ['domain_key', { domain_key: `d${NUL}` }],
      ['spec_id', { spec_id: `s${NUL}` }],
      ['spec_key', { spec_key: `k${NUL}` }],
      ['location_id', { location_id: `l${NUL}` }],
      ['operation_service', { operation_service: `ic${NUL}-ms` }],
      ['operation_name', { operation_name: `op${NUL}` }],
      ['operation_class', { operation_class: `c${NUL}` }],
      ['resolution_path', { resolution_path: `both${NUL}` }],
      ['entity_confidence', { entity_confidence: { [`a${NUL}`]: 1 } }],
      ['targets', { targets: { note: `t${NUL}` } }],
      ['errors', { errors: [{ code: `E${NUL}` }] }],
    ] as [string, Partial<ResolutionAuditData>][])('stores the row when %s carries a NUL, with the NUL replaced by U+FFFD', async (column, overrides) => {
      const data = baseResolution({ request_id: `req-509-${column}`, ...overrides });
      await writeResolution(pool, data);
      const rows = (await pool.query('SELECT * FROM resolutions WHERE id = $1', [data.id])).rows;
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0][column])).not.toContain(NUL);
      expect(JSON.stringify(rows[0][column])).not.toContain('\\u0000');
      expect(JSON.stringify(rows[0][column])).toContain(FFFD);
    });

    it('changes nothing in a value without a NUL, including an escaped backslash-u0000 text, other control characters and non-ASCII text', async () => {
      const data = baseResolution({
        request_id: 'req-509-untouched',
        human_expression: 'tab\there \\u0000 literal, café, \u{1F600}',
        constraints: { locationId: 'AU-NSW-SYD-HOSP-001', note: 'line\nbreak \\u0000 literal', count: 3, ok: true, none: null },
      });
      await writeResolution(pool, data);
      const row = (await pool.query('SELECT * FROM resolutions WHERE request_id = $1', [data.request_id])).rows[0];
      expect(row.human_expression).toBe(data.human_expression);
      expect(row.constraints).toEqual(data.constraints);
      expect(row.location_id).toBe('AU-NSW-SYD-001');
    });

    it('does not mutate the data it was given', async () => {
      const data = baseResolution({ request_id: 'req-509-no-mutation', human_expression: `a${NUL}b`, request_body: { k: `v${NUL}` } });
      await writeResolution(pool, data);
      expect(data.human_expression).toBe(`a${NUL}b`);
      expect(data.request_body).toEqual({ k: `v${NUL}` });
    });
  });

  // Issue #528: JSON.stringify (well-formed since ES2019) writes a lone UTF-16 surrogate as a \udXXX escape, which JSONB rejects
  // ('Unicode low surrogate must follow a high surrogate' / 'Unicode high surrogate must not follow a high surrogate'), while the
  // same value in a TEXT column is stored by the driver as U+FFFD. insertResolution replaces a lone surrogate in a JSON string
  // value or key with U+FFFD and leaves a valid surrogate pair (an emoji) alone.
  describe('a lone UTF-16 surrogate in a JSON value (#528)', () => {
    const HIGH = '\uD83D';
    const LOW = '\uDE00';
    const EMOJI = `${HIGH}${LOW}`;
    const FFFD = '�';

    it('control: Postgres rejects a lone surrogate in a JSONB parameter, and stores one in a TEXT parameter as U+FFFD', async () => {
      const insert = (column: string, value: string): Promise<unknown> =>
        pool.query(`INSERT INTO resolutions (id, request_id, human_expression, resolved, ${column}) VALUES ($1, $2, 'x', true, $3)`, [
          crypto.randomUUID(), `req-528-control-${column}`, value,
        ]);
      await expect(insert('constraints', JSON.stringify({ a: `a${HIGH}b` }))).rejects.toThrow(/invalid input syntax for type json/);
      await expect(insert('constraints', JSON.stringify({ a: `a${LOW}b` }))).rejects.toThrow(/invalid input syntax for type json/);
      await insert('location_id', `a${HIGH}b`);
      const text = (await pool.query("SELECT location_id FROM resolutions WHERE request_id = 'req-528-control-location_id'")).rows[0];
      expect(text.location_id).toBe(`a${FFFD}b`);
      expect((await pool.query("SELECT 1 FROM resolutions WHERE request_id = 'req-528-control-constraints'")).rows).toHaveLength(0);
    });

    it('stores the row of a result whose AI-written values carry a lone surrogate, through the mapper', async () => {
      const requestId = 'req-528-mapper';
      const data = buildResolutionAuditData(requestId, `create ${HIGH} a load balancer`, undefined, {
        resolved: true,
        constraints: { locationId: `AU-NSW${LOW}-SYD`, serviceType: 'load-balancing', serviceClass: 'standard', priority: 'standard', redundancyRequired: false },
        requestBody: { name: `Sydney${HIGH} LB`, nested: [{ [`key${LOW}`]: `deep${HIGH}value` }] },
        warnings: [{ code: 'W', reason: 'R', message: `warn${HIGH}ing` }],
      } as unknown as IntentResolutionResult);
      await writeResolution(pool, data);

      const rows = (await pool.query('SELECT * FROM resolutions WHERE request_id = $1', [requestId])).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0].constraints.locationId).toBe(`AU-NSW${FFFD}-SYD`);
      expect(rows[0].request_body).toEqual({ name: `Sydney${FFFD} LB`, nested: [{ [`key${FFFD}`]: `deep${FFFD}value` }] });
      expect(rows[0].warnings[0].message).toBe(`warn${FFFD}ing`);
    });

    it.each([
      ['entity_confidence', { entity_confidence: { [`a${HIGH}`]: 1 } }],
      ['constraints', { constraints: { note: `c${LOW}` } }],
      ['targets', { targets: { note: `t${HIGH}` } }],
      ['request_body', { request_body: { [`k${LOW}`]: 'v' } }],
      ['warnings', { warnings: [{ code: `W${HIGH}` }] }],
      ['errors', { errors: [{ code: `E${LOW}` }] }],
    ] as [string, Partial<ResolutionAuditData>][])('stores the row when the %s JSON column carries a lone surrogate, as U+FFFD', async (column, overrides) => {
      const data = baseResolution({ request_id: `req-528-${column}`, ...overrides });
      await writeResolution(pool, data);
      const rows = (await pool.query('SELECT * FROM resolutions WHERE id = $1', [data.id])).rows;
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0][column])).toContain(FFFD);
    });

    it('replaces each lone surrogate in a run, and keeps a valid pair that follows or precedes one', async () => {
      const data = baseResolution({
        request_id: 'req-528-runs',
        request_body: {
          highThenPair: `${HIGH}${EMOJI}`,
          pairThenLow: `${EMOJI}${LOW}`,
          twoHighs: `${HIGH}${HIGH}`,
          reversed: `${LOW}${HIGH}`,
          atEnds: `${LOW}x${HIGH}`,
        },
      });
      await writeResolution(pool, data);
      const row = (await pool.query('SELECT request_body FROM resolutions WHERE id = $1', [data.id])).rows[0];
      expect(row.request_body).toEqual({
        highThenPair: `${FFFD}${EMOJI}`,
        pairThenLow: `${EMOJI}${FFFD}`,
        twoHighs: `${FFFD}${FFFD}`,
        reversed: `${FFFD}${FFFD}`,
        atEnds: `${FFFD}x${FFFD}`,
      });
    });

    it('stores a NUL and a lone surrogate in one value, both as U+FFFD', async () => {
      const data = baseResolution({ request_id: 'req-528-both', request_body: { [`k\u0000${HIGH}`]: `v\u0000${LOW}` } });
      await writeResolution(pool, data);
      const row = (await pool.query('SELECT request_body FROM resolutions WHERE id = $1', [data.id])).rows[0];
      expect(row.request_body).toEqual({ [`k${FFFD}${FFFD}`]: `v${FFFD}${FFFD}` });
    });

    it('changes nothing in a value with only valid surrogate pairs, and does not mutate the data it was given', async () => {
      const data = baseResolution({
        request_id: 'req-528-valid',
        constraints: { locationId: `AU-NSW-SYD-HOSP-001 ${EMOJI}`, [`key${EMOJI}`]: ['café', '\\ud83d literal'] },
      });
      const before = JSON.stringify(data.constraints);
      await writeResolution(pool, data);
      const row = (await pool.query('SELECT constraints FROM resolutions WHERE id = $1', [data.id])).rows[0];
      expect(row.constraints).toEqual(data.constraints);
      expect(JSON.stringify(data.constraints)).toBe(before);
    });
  });

  // Issue #529: the dispatches row had the same hazards as the resolutions row. insertDispatch cleaned only target_id and request_path;
  // a NUL in any other text column, or a NUL or a lone surrogate in a JSON column, made Postgres reject the insert, and the fail-open
  // write lost the row. Every text column and every JSON column is cleaned now, in the one place the row is written.
  describe('a NUL or a lone surrogate in a dispatches value (#529)', () => {
    const NUL = '\u0000';
    const HIGH = '\uD83D';
    const LOW = '\uDE00';
    const EMOJI = `${HIGH}${LOW}`;
    const FFFD = '�';
    const TEXT_COLUMNS = ['request_id', 'resolution_request_id', 'target_service', 'operation', 'outcome', 'downstream_id', 'target_id', 'request_path'] as const;
    const JSON_COLUMNS = ['downstream_response', 'error_detail', 'operation_class_mismatch'] as const;

    it('control: Postgres rejects a NUL in a TEXT or JSONB parameter and a lone surrogate in a JSONB parameter of the dispatches table', async () => {
      const insert = (column: string, value: string): Promise<unknown> =>
        pool.query(`INSERT INTO dispatches (id, request_id, ${column}) VALUES ($1, $2, $3)`, [crypto.randomUUID(), `disp-529-control-${column}`, value]);
      await expect(insert('operation', `a${NUL}b`)).rejects.toThrow(/invalid byte sequence|0x00/);
      await expect(insert('downstream_response', JSON.stringify({ a: `a${NUL}b` }))).rejects.toThrow(/u0000|unsupported Unicode escape/i);
      await expect(insert('downstream_response', JSON.stringify({ a: `a${HIGH}b` }))).rejects.toThrow(/invalid input syntax for type json/);
      expect((await pool.query("SELECT 1 FROM dispatches WHERE request_id LIKE 'disp-529-control-%'")).rows).toHaveLength(0);
    });

    it.each(TEXT_COLUMNS)('stores the row when the %s text column carries a NUL, with the NUL replaced by U+FFFD', async (column) => {
      const data = baseDispatch({ [column]: column === 'request_id' ? `disp-529-${NUL}-request-id` : `v${NUL}w${NUL}` });
      await writeDispatch(pool, data);
      const rows = (await pool.query('SELECT * FROM dispatches WHERE id = $1', [data.id])).rows;
      expect(rows).toHaveLength(1);
      expect(rows[0][column]).not.toContain(NUL);
      expect(rows[0][column]).toContain(FFFD);
    });

    it.each(JSON_COLUMNS.flatMap((column) => [[column, 'a NUL', NUL], [column, 'a lone surrogate', HIGH]] as [string, string, string][]))(
      'stores the row when the %s JSON column carries %s in a value and in a key, as U+FFFD',
      async (column, _what, bad) => {
        const data = baseDispatch({ [column]: { [`k${bad}`]: [`v${bad}`, { deep: `d${bad}` }] } });
        await writeDispatch(pool, data);
        const rows = (await pool.query('SELECT * FROM dispatches WHERE id = $1', [data.id])).rows;
        expect(rows).toHaveLength(1);
        expect(rows[0][column]).toEqual({ [`k${FFFD}`]: [`v${FFFD}`, { deep: `d${FFFD}` }] });
      }
    );

    it('stores the downstream response of a call whose service answered with a NUL and a lone surrogate in a string, through the mapper', async () => {
      const data = buildDispatchAuditData('disp-529-mapper', { resolveResult: {} } as DispatchIntentInput, {
        status: 'dispatched',
        response: { status: 200, body: { id: `int-${NUL}1`, note: `n${HIGH}` } },
      } as DispatchIntentResult, { overrideAccepted: false }, { warn: vi.fn(), error: vi.fn() } as unknown as Logger);
      await writeDispatch(pool, data);
      const row = (await pool.query('SELECT downstream_id, downstream_response FROM dispatches WHERE request_id = $1', ['disp-529-mapper'])).rows[0];
      expect(row.downstream_id).toBe(`int-${FFFD}1`);
      expect(row.downstream_response).toEqual({ id: `int-${FFFD}1`, note: `n${FFFD}` });
    });

    it('keeps a valid surrogate pair and a value without a NUL or a lone surrogate as written, and does not mutate the data', async () => {
      const data = baseDispatch({
        operation: 'createIntent',
        downstream_response: { text: `${HIGH}${EMOJI}${LOW}`, literal: '\\u0000 \\ud83d', café: 'é日本', list: [1, true, null] },
        error_detail: { code: 'X', message: `ok ${EMOJI}` },
      });
      const before = JSON.stringify(data);
      await writeDispatch(pool, data);
      const row = (await pool.query('SELECT * FROM dispatches WHERE id = $1', [data.id])).rows[0];
      expect(row.operation).toBe('createIntent');
      expect(row.downstream_response).toEqual({ text: `${FFFD}${EMOJI}${FFFD}`, literal: '\\u0000 \\ud83d', café: 'é日本', list: [1, true, null] });
      expect(row.error_detail).toEqual({ code: 'X', message: `ok ${EMOJI}` });
      expect(JSON.stringify(data)).toBe(before);
    });

    it('keeps a JSON null and an absent value as SQL NULL', async () => {
      const data = baseDispatch({ downstream_response: null, error_detail: null, operation_class_mismatch: null, downstream_id: null });
      await writeDispatch(pool, data);
      const row = (await pool.query('SELECT * FROM dispatches WHERE id = $1', [data.id])).rows[0];
      expect([row.downstream_response, row.error_detail, row.operation_class_mismatch, row.downstream_id]).toEqual([null, null, null, null]);
    });

    // The three indexed identifier columns a caller or a downstream service writes: an incompressible value over ~2.7 KB fails the
    // insert unless the mapper has cut it. The control writes the same value unbounded and shows the row is lost.
    it.each([
      ['resolution_request_id', { requestId: 'PLACEHOLDER' }, { status: 'rejected' }],
      ['operation', { operation: { operation: 'PLACEHOLDER' } }, { status: 'rejected' }],
      ['downstream_id', {}, { status: 'dispatched', response: { status: 201, body: { id: 'PLACEHOLDER' } } }],
    ] as [string, Record<string, unknown>, Record<string, unknown>][])('stores the row of a dispatch whose %s would not fit its index', async (column, posted, result) => {
      const value = randomBytes(1500).toString('hex'); // incompressible, 3000 characters
      const withValue = (source: Record<string, unknown>): Record<string, unknown> =>
        JSON.parse(JSON.stringify(source).replace('PLACEHOLDER', value)) as Record<string, unknown>;
      const input = { resolveResult: withValue(posted) } as unknown as DispatchIntentInput;
      const bounded = buildDispatchAuditData(`disp-529-bound-${column}`, input, withValue(result) as unknown as DispatchIntentResult, { overrideAccepted: false }, { warn: vi.fn(), error: vi.fn() } as unknown as Logger);
      await writeDispatch(pool, bounded);
      const row = (await pool.query(`SELECT ${column} AS value FROM dispatches WHERE request_id = $1`, [bounded.request_id])).rows[0];
      expect(row.value).toBe(value.slice(0, 128));

      const unbounded = baseDispatch({ [column]: value });
      await writeDispatch(pool, unbounded);
      expect((await pool.query('SELECT 1 FROM dispatches WHERE id = $1', [unbounded.id])).rows).toHaveLength(0);
    });
  });

  // Issue #554: a JSON column whose compact text is over 64 KiB is stored as a marker (its size in bytes and the SHA-256 of the text), so
  // the row is still written, the column is valid JSONB, and SQL can tell the marker from a body. The parameter-level cases (every column,
  // every character width, the clean, the digest) are in audit-json-size-bound.test.ts.
  describe('a JSON column over the size bound (#554)', () => {
    const BOUND = 64 * 1024;
    const textOfBytes = (bytes: number): string => 'x'.repeat(bytes - 2); // a JSON string of this many bytes, its two quotes included
    const markerOf = (value: unknown): Record<string, unknown> => {
      const text = JSON.stringify(value);
      return { _truncated: true, original_bytes: Buffer.byteLength(text, 'utf8'), sha256: createHash('sha256').update(text, 'utf8').digest('hex') };
    };

    it('stores a body of exactly 64 KiB whole, and one byte more as a marker that SQL can query', async () => {
      const atBound = baseDispatch({ downstream_response: textOfBytes(BOUND) });
      const over = baseDispatch({ downstream_response: textOfBytes(BOUND + 1) });
      await writeDispatch(pool, atBound);
      await writeDispatch(pool, over);

      expect((await pool.query('SELECT downstream_response FROM dispatches WHERE id = $1', [atBound.id])).rows[0].downstream_response).toBe(textOfBytes(BOUND));
      const marked = (await pool.query(
        `SELECT downstream_response, jsonb_typeof(downstream_response) AS kind, downstream_response ->> 'original_bytes' AS size
           FROM dispatches WHERE id = $1 AND downstream_response @> '{"_truncated": true}'`,
        [over.id]
      )).rows;
      expect(marked).toHaveLength(1);
      expect(marked[0]).toMatchObject({ kind: 'object', size: String(BOUND + 1), downstream_response: markerOf(textOfBytes(BOUND + 1)) });

      // The query docs/nlp-dev-cluster-commands.md gives to list the marker rows, as written there.
      const listed = (await pool.query(`SELECT request_id, downstream_response ->> 'original_bytes' AS bytes FROM dispatches WHERE downstream_response @> '{"_truncated": true}'`)).rows;
      expect(listed).toContainEqual({ request_id: over.request_id, bytes: String(BOUND + 1) });
      expect(listed.map((row) => row.request_id)).not.toContain(atBound.request_id);
    });

    it('writes the row of a call with a large downstream body through the mapper: the marker in downstream_response, the id still in downstream_id, the caller\'s result untouched', async () => {
      const body = { id: 'int-554', filler: 'é日😀'.repeat(20_000) };
      const result = { status: 'dispatched', response: { status: 200, body } } as DispatchIntentResult;
      const data = buildDispatchAuditData('disp-554-mapper', { resolveResult: {} } as DispatchIntentInput, result, { overrideAccepted: false }, { warn: vi.fn(), error: vi.fn() } as unknown as Logger);

      await writeDispatch(pool, data);

      const row = (await pool.query('SELECT downstream_id, downstream_response, http_status, outcome FROM dispatches WHERE request_id = $1', ['disp-554-mapper'])).rows[0];
      expect(row).toEqual({ downstream_id: 'int-554', downstream_response: markerOf(body), http_status: 200, outcome: 'dispatched' });
      expect(result.response?.body).toBe(body);
    });

    it('bounds a resolutions JSON column the same way, and leaves its other columns as written', async () => {
      const data = baseResolution({ request_body: { filler: 'x'.repeat(BOUND) } });
      await writeResolution(pool, data);

      const row = (await pool.query('SELECT request_body, constraints, human_expression FROM resolutions WHERE id = $1', [data.id])).rows[0];
      expect(row).toEqual({ request_body: markerOf(data.request_body), constraints: data.constraints, human_expression: data.human_expression });
    });
  });

  it('does not throw when the insert fails (fail-open) — e.g. NOT NULL violation', async () => {
    const data = baseResolution({ human_expression: null as unknown as string });
    await expect(writeResolution(pool, data)).resolves.toBeUndefined();

    const result = await pool.query('SELECT * FROM resolutions WHERE request_id = $1', [data.request_id]);
    expect(result.rows).toHaveLength(0); // insert failed, nothing written, but no throw
  });

  it('inserts a dispatch row with all fields, jsonb columns parseable', async () => {
    const data = baseDispatch({ resolution_request_id: 'req_correlate_1' });
    await writeDispatch(pool, data);

    const result = await pool.query('SELECT * FROM dispatches WHERE request_id = $1', [data.request_id]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].resolution_request_id).toBe('req_correlate_1');
    expect(result.rows[0].downstream_response).toEqual({ id: 'int-1234' });
  });

  it('does not throw when the dispatch insert fails (fail-open)', async () => {
    const data = baseDispatch({ id: null as unknown as string });
    await expect(writeDispatch(pool, data)).resolves.toBeUndefined();
  });

  // Issue #237 Phase 1 (OpenSpec change audit-accepted-dispatch-overrides): the five override audit columns.
  describe('the override audit fields', () => {
    it('round-trips an accepted override with a JSON class mismatch', async () => {
      const data = baseDispatch({
        operation: 'deleteIntent',
        http_status: null,
        outcome: 'needs_confirmation',
        downstream_id: null,
        downstream_response: null,
        override_accepted: true,
        posted_dispatch_ready: false,
        target_id: 'victim-123',
        request_path: '/intentManagement/v5/intent/victim-123',
        operation_class_mismatch: { supplied: 'read', catalogue: 'destructive' },
      });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT * FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        override_accepted: true,
        posted_dispatch_ready: false,
        target_id: 'victim-123',
        request_path: '/intentManagement/v5/intent/victim-123',
        operation_class_mismatch: { supplied: 'read', catalogue: 'destructive' },
      });
    });

    it('stores override_accepted false as false, not as NULL, and a null mismatch as NULL', async () => {
      const data = baseDispatch({ override_accepted: false, posted_dispatch_ready: true, operation_class_mismatch: null });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT * FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows[0].override_accepted).toBe(false);
      expect(result.rows[0].posted_dispatch_ready).toBe(true);
      expect(result.rows[0].operation_class_mismatch).toBeNull();
    });

    it('stores every field as NULL when the call has none (a call with no resolveResult)', async () => {
      const data = baseDispatch({
        operation: null,
        outcome: 'error',
        override_accepted: false,
        posted_dispatch_ready: null,
        target_id: null,
        request_path: null,
        operation_class_mismatch: null,
      });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT * FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows[0]).toMatchObject({
        override_accepted: false,
        posted_dispatch_ready: null,
        target_id: null,
        request_path: null,
        operation_class_mismatch: null,
      });
    });

    it('a row inserted in the legacy shape (the ten original columns only) reads NULL in all five', async () => {
      const requestId = `legacy_${Math.random().toString(36).slice(2)}`;
      await pool.query(
        `INSERT INTO dispatches (
           id, request_id, resolution_request_id, target_service, operation,
           http_status, outcome, downstream_id, downstream_response, error_detail
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [crypto.randomUUID(), requestId, null, 'ic-ms', 'createIntent', 201, 'dispatched', 'int-9', JSON.stringify({ id: 'int-9' }), null]
      );

      const result = await pool.query('SELECT * FROM dispatches WHERE request_id = $1', [requestId]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0]).toMatchObject({
        outcome: 'dispatched',
        override_accepted: null,
        posted_dispatch_ready: null,
        target_id: null,
        request_path: null,
        operation_class_mismatch: null,
      });
    });
  });

  // Review pass 1, L1 (OpenSpec change audit-accepted-dispatch-overrides, design D2): Postgres rejects a NUL in a
  // TEXT parameter ('invalid byte sequence for encoding "UTF8": 0x00'), the audit write is fail-open, so a caller who
  // put a NUL in the target id would drop its own override row (and three in a row open the breaker the resolution
  // rows share). insertDispatch replaces each NUL with U+FFFD in target_id and request_path, and in nothing else.
  describe('a NUL in the two new text columns', () => {
    it('writes the row and reads back U+FFFD in place of each NUL in target_id and request_path', async () => {
      const data = baseDispatch({
        operation: 'deleteIntent',
        outcome: 'needs_confirmation',
        override_accepted: true,
        posted_dispatch_ready: false,
        target_id: 'victim\u0000-1\u0000',
        request_path: '/intentManagement/v5/intent/victim\u0000-1\u0000\u0000',
      });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT * FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].target_id).toBe('victim\uFFFD-1\uFFFD');
      expect(result.rows[0].request_path).toBe('/intentManagement/v5/intent/victim\uFFFD-1\uFFFD\uFFFD');
      expect(result.rows[0]).toMatchObject({ override_accepted: true, posted_dispatch_ready: false, outcome: 'needs_confirmation' });
    });

    it('stores a NUL-only value as U+FFFD, one per NUL, and keeps the other column untouched', async () => {
      const data = baseDispatch({ target_id: '\u0000\u0000\u0000', request_path: '/p' });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT target_id, request_path FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows).toEqual([{ target_id: '\uFFFD\uFFFD\uFFFD', request_path: '/p' }]);
    });

    it('stores a normal value unchanged (other control characters and non-ASCII text are not touched)', async () => {
      const data = baseDispatch({ target_id: 'victim-\u0001-é-日本-\uFFFD', request_path: '/intentManagement/v5/intent/victim-é%00?x=1' });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT target_id, request_path FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows).toEqual([{ target_id: 'victim-\u0001-é-日本-\uFFFD', request_path: '/intentManagement/v5/intent/victim-é%00?x=1' }]);
    });

    it('keeps null as null (not the string "null", not an empty string)', async () => {
      const data = baseDispatch({ target_id: null, request_path: null });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT target_id, request_path FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows).toEqual([{ target_id: null, request_path: null }]);
    });

    it('does not alter resolution_request_id: a value without a NUL round-trips exactly as before', async () => {
      const data = baseDispatch({ resolution_request_id: 'resolve-req-237-\uFFFD-é', target_id: 'victim\u0000', request_path: '/p\u0000' });
      await writeDispatch(pool, data);

      const result = await pool.query('SELECT resolution_request_id, target_id, request_path FROM dispatches WHERE request_id = $1', [data.request_id]);
      expect(result.rows).toEqual([{ resolution_request_id: 'resolve-req-237-\uFFFD-é', target_id: 'victim\uFFFD', request_path: '/p\uFFFD' }]);
    });
  });
});

// The parameter-level view of the same rule, with a fake pool that captures what is bound.
describe('writeDispatch binds the cleaned text parameters (fake pool, bound parameters)', () => {
  // The order of the placeholders in insertDispatch: $1 is index 0.
  const PARAM = { id: 0, request_id: 1, resolution_request_id: 2, target_service: 3, operation: 4, http_status: 5, outcome: 6, downstream_id: 7, downstream_response: 8, error_detail: 9, override_accepted: 10, posted_dispatch_ready: 11, target_id: 12, request_path: 13, operation_class_mismatch: 14, caller_id: 15 } as const;

  async function boundParams(data: DispatchAuditData): Promise<unknown[]> {
    const query = vi.fn(async () => ({ rows: [] }));
    await writeDispatch({ query } as unknown as Pool, data);
    expect(query).toHaveBeenCalledTimes(1);
    return (query.mock.calls[0] as unknown as [string, unknown[]])[1];
  }

  it('replaces each NUL in $13 target_id and $14 request_path with U+FFFD', async () => {
    const params = await boundParams(baseDispatch({ target_id: 'a\u0000b\u0000', request_path: '/x/\u0000/y' }));

    expect(params[PARAM.target_id]).toBe('a\uFFFDb\uFFFD');
    expect(params[PARAM.request_path]).toBe('/x/\uFFFD/y');
  });

  // Issue #529 reversed the earlier rule that left the older text columns as posted: every text column is cleaned now.
  it('replaces each NUL in every text column (the older columns included) and binds the non-text parameters as given', async () => {
    const data = baseDispatch({
      resolution_request_id: 'req\u0000id',
      operation: 'op\u0000name',
      target_service: 'svc\u0000',
      outcome: 'out\u0000come',
      downstream_id: 'down\u0000id',
      request_id: 'disp\u0000id',
      target_id: 'victim\u0000',
      request_path: '/p\u0000',
      http_status: 201,
      override_accepted: true,
    });

    const params = await boundParams(data);

    expect(params[PARAM.resolution_request_id]).toBe('req\uFFFDid');
    expect(params[PARAM.operation]).toBe('op\uFFFDname');
    expect(params[PARAM.target_service]).toBe('svc\uFFFD');
    expect(params[PARAM.outcome]).toBe('out\uFFFDcome');
    expect(params[PARAM.downstream_id]).toBe('down\uFFFDid');
    expect(params[PARAM.request_id]).toBe('disp\uFFFDid');
    expect(params[PARAM.target_id]).toBe('victim\uFFFD');
    expect(params[PARAM.request_path]).toBe('/p\uFFFD');
    expect([params[PARAM.id], params[PARAM.http_status], params[PARAM.override_accepted]]).toEqual([data.id, 201, true]);
  });

  it('binds null as null for both columns, and every other new column as given', async () => {
    const params = await boundParams(baseDispatch({
      target_id: null,
      request_path: null,
      override_accepted: true,
      posted_dispatch_ready: false,
      operation_class_mismatch: { supplied: 'read', catalogue: 'destructive' },
    }));

    expect(params[PARAM.target_id]).toBeNull();
    expect(params[PARAM.request_path]).toBeNull();
    expect(params[PARAM.override_accepted]).toBe(true);
    expect(params[PARAM.posted_dispatch_ready]).toBe(false);
    expect(params[PARAM.operation_class_mismatch]).toBe(JSON.stringify({ supplied: 'read', catalogue: 'destructive' }));
  });

  it('binds a value without a NUL unchanged', async () => {
    const params = await boundParams(baseDispatch({ target_id: 'victim-123', request_path: '/intentManagement/v5/intent/victim-123' }));

    expect(params[PARAM.target_id]).toBe('victim-123');
    expect(params[PARAM.request_path]).toBe('/intentManagement/v5/intent/victim-123');
  });

  it('binds exactly sixteen parameters, in the column order of the insert, the caller last', async () => {
    const params = await boundParams(baseDispatch({ caller_id: 'alice' }));

    expect(params).toHaveLength(16);
    expect(params[PARAM.caller_id]).toBe('alice');
  });
});

describe('auditResolution / auditDispatch (fail-open wrapper, pool not configured)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;

  beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  });

  afterAll(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    resetAuditPoolForTests();
  });

  it('auditResolution resolves without throwing when Postgres is not configured at all', async () => {
    await expect(auditResolution(baseResolution())).resolves.toBeUndefined();
  });

  it('auditDispatch resolves without throwing when Postgres is not configured at all', async () => {
    await expect(auditDispatch(baseDispatch())).resolves.toBeUndefined();
  });
});
