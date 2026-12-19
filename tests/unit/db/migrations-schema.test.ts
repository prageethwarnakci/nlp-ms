/**
 * Validates the REAL migration files in migrations/ (not synthetic
 * fixtures) apply cleanly and produce the exact schema described in
 * prds/40-audit-trail.md.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import * as path from 'path';
import { readFileSync } from 'fs';
import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { SPENT_NONCE_RETENTION_MS } from '../../../src/tools/confirmation-tokens';

const REAL_MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');

const RESOLUTIONS_COLUMNS = [
  'id', 'request_id', 'session_id', 'created_at', 'human_expression', 'resolved', 'confidence',
  'entity_confidence', 'domain_key', 'spec_id', 'spec_key', 'location_id', 'constraints', 'targets',
  'operation_service', 'operation_name', 'operation_class', 'resolution_path', 'dispatch_ready',
  'request_body', 'warnings', 'errors',
  // Migration 006 (OpenSpec change add-per-caller-authentication): who asked.
  'caller_id',
];

// The last five are migration 003 (issue #237 Phase 1, OpenSpec change audit-accepted-dispatch-overrides): what the
// audit row says about an accepted override, the readiness the caller posted, the target and path, and a class mismatch.
const DISPATCHES_COLUMNS = [
  'id', 'request_id', 'resolution_request_id', 'created_at', 'target_service', 'operation',
  'http_status', 'outcome', 'downstream_id', 'downstream_response', 'error_detail',
  'override_accepted', 'posted_dispatch_ready', 'target_id', 'request_path', 'operation_class_mismatch',
  // Migration 006 (OpenSpec change add-per-caller-authentication): who dispatched.
  'caller_id',
];

// Column, type and nullability of the five columns migration 003 adds (no default on any of them: a default on
// override_accepted would make every earlier row read as "no override", which is false for rows nobody can check).
const OVERRIDE_AUDIT_COLUMNS: Array<[column: string, dataType: string]> = [
  ['override_accepted', 'boolean'],
  ['posted_dispatch_ready', 'boolean'],
  ['target_id', 'text'],
  ['request_path', 'text'],
  ['operation_class_mismatch', 'jsonb'],
];

async function columnsOf(pool: Pool, table: string): Promise<string[]> {
  const result = await pool.query(
    'SELECT column_name FROM information_schema.columns WHERE table_name = $1 ORDER BY ordinal_position',
    [table]
  );
  return result.rows.map((r) => r.column_name);
}

async function indexNamesOf(pool: Pool, table: string): Promise<string[]> {
  const result = await pool.query('SELECT indexname FROM pg_indexes WHERE tablename = $1', [table]);
  return result.rows.map((r) => r.indexname);
}

describe('real migration files (migrations/)', () => {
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
    await runMigrations(pool, REAL_MIGRATIONS_DIR);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it('applies all six migrations and records them', async () => {
    const result = await pool.query('SELECT version FROM _migrations ORDER BY version');
    expect(result.rows.map((r) => r.version)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  // Migration 004 (GitHub issue #350, OpenSpec change share-dispatch-spent-nonce-store, design D6): the spent dispatch
  // token and verdict nonces, shared by every server process. Not audit data: no audit prefix, and the audit purge does
  // not touch it.
  it('creates the spent_nonces table: a text primary key, its expiry and when it was spent, none nullable', async () => {
    const result = await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default IS NOT NULL AS has_default
         FROM information_schema.columns
        WHERE table_name = 'spent_nonces'
        ORDER BY ordinal_position`
    );
    expect(result.rows).toEqual([
      { column_name: 'nonce_key', data_type: 'text', is_nullable: 'NO', has_default: false },
      { column_name: 'expires_at', data_type: 'timestamp with time zone', is_nullable: 'NO', has_default: false },
      { column_name: 'spent_at', data_type: 'timestamp with time zone', is_nullable: 'NO', has_default: true },
    ]);
  });

  it('keys spent_nonces by nonce_key and indexes expires_at for the prune', async () => {
    const result = await pool.query("SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'spent_nonces'");
    const definitions = result.rows.map((r) => r.indexdef as string);
    expect(definitions.some((d) => /UNIQUE INDEX \S+ ON public\.spent_nonces USING btree \(nonce_key\)/.test(d))).toBe(true);
    expect(result.rows.map((r) => r.indexname)).toContain('idx_spent_nonces_expires_at');
    expect(definitions.find((d) => d.includes('idx_spent_nonces_expires_at'))).toMatch(/\(expires_at\)/);
    expect(result.rows).toHaveLength(2);
  });

  it('refuses a second row with the same nonce_key', async () => {
    await pool.query(`INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ('token:${'0'.repeat(32)}', now())`);
    await expect(
      pool.query(`INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ('token:${'0'.repeat(32)}', now())`)
    ).rejects.toThrow(/duplicate key/);
  });

  it('migration 004 can be applied again by hand (IF NOT EXISTS), changing nothing', async () => {
    const sql = readFileSync(path.join(REAL_MIGRATIONS_DIR, '004_create_spent_nonces.sql'), 'utf-8');
    await expect(pool.query(sql)).resolves.toBeDefined();
    const count = await pool.query("SELECT count(*)::int AS n FROM pg_indexes WHERE tablename = 'spent_nonces'");
    expect(count.rows[0].n).toBe(2);
  });

  // Migration 005 (GitHub issue #423, OpenSpec change least-privilege-spent-nonces, design D2): the pruning function. Its behaviour, as
  // each database role, is in audit-roles-postgres.test.ts.
  it('migration 005 pins the function and keeps the retention literal in step with SPENT_NONCE_RETENTION_MS', () => {
    const sql = readFileSync(path.join(REAL_MIGRATIONS_DIR, '005_create_prune_spent_nonces_function.sql'), 'utf-8');
    expect(sql).toContain('SECURITY DEFINER');
    expect(sql).toContain('SET search_path = pg_catalog, pg_temp');
    expect(sql).toContain('REVOKE ALL ON FUNCTION public.prune_spent_nonces(integer) FROM PUBLIC');
    const seconds = /interval '(\d+) seconds'/.exec(sql)?.[1];
    expect(Number(seconds)).toBe(SPENT_NONCE_RETENTION_MS / 1000);
  });

  it('migration 005 can be applied again by hand (CREATE OR REPLACE), changing nothing', async () => {
    const describeFunction = () =>
      pool.query("SELECT prosecdef, proconfig, proacl::text AS acl FROM pg_proc WHERE oid = 'public.prune_spent_nonces(integer)'::regprocedure");
    const before = (await describeFunction()).rows;
    await expect(pool.query(readFileSync(path.join(REAL_MIGRATIONS_DIR, '005_create_prune_spent_nonces_function.sql'), 'utf-8'))).resolves.toBeDefined();
    expect((await describeFunction()).rows).toEqual(before);
    expect(before).toMatchObject([{ prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'] }]);
  });

  it('creates the resolutions table with exactly the PRD-specified columns', async () => {
    const columns = await columnsOf(pool, 'resolutions');
    expect(columns.sort()).toEqual([...RESOLUTIONS_COLUMNS].sort());
  });

  it('creates the dispatches table with exactly the PRD-specified columns', async () => {
    const columns = await columnsOf(pool, 'dispatches');
    expect(columns.sort()).toEqual([...DISPATCHES_COLUMNS].sort());
  });

  it('creates the required indexes on resolutions', async () => {
    const indexes = await indexNamesOf(pool, 'resolutions');
    expect(indexes).toContain('idx_resolutions_request_id');
    expect(indexes).toContain('idx_resolutions_session_id');
    expect(indexes).toContain('idx_resolutions_created_at');
    expect(indexes).toContain('idx_resolutions_spec_id');
    expect(indexes).toContain('idx_resolutions_domain_key');
    expect(indexes).toContain('idx_resolutions_operation_name');
    expect(indexes).toContain('idx_resolutions_location_id');
  });

  it('creates the required indexes on dispatches', async () => {
    const indexes = await indexNamesOf(pool, 'dispatches');
    expect(indexes).toContain('idx_dispatches_request_id');
    expect(indexes).toContain('idx_dispatches_resolution_request_id');
    expect(indexes).toContain('idx_dispatches_created_at');
    expect(indexes).toContain('idx_dispatches_target_service');
    expect(indexes).toContain('idx_dispatches_operation');
    expect(indexes).toContain('idx_dispatches_downstream_id');
  });

  it('adds the five override audit columns to dispatches after the original ones, all nullable and with no default', async () => {
    const ordered = await columnsOf(pool, 'dispatches');
    // Migration 006 then appends caller_id.
    expect(ordered.slice(-6)).toEqual([...OVERRIDE_AUDIT_COLUMNS.map(([column]) => column), 'caller_id']);

    const result = await pool.query(
      `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
        WHERE table_name = 'dispatches' AND column_name = ANY($1)
        ORDER BY ordinal_position`,
      [OVERRIDE_AUDIT_COLUMNS.map(([column]) => column)]
    );
    expect(result.rows).toEqual(
      OVERRIDE_AUDIT_COLUMNS.map(([column, dataType]) => ({ column_name: column, data_type: dataType, is_nullable: 'YES', column_default: null }))
    );
  });

  it('adds no index on the override audit columns (nothing queries by them)', async () => {
    const result = await pool.query("SELECT indexdef FROM pg_indexes WHERE tablename = 'dispatches'");
    const onNewColumns = result.rows
      .map((r) => r.indexdef as string)
      .filter((definition) => /\b(override_accepted|posted_dispatch_ready|target_id|request_path|operation_class_mismatch)\b/.test(definition));
    expect(onNewColumns).toEqual([]);
    // The six indexes migration 002 created, and the primary key: nothing else.
    expect(result.rows).toHaveLength(7);
  });

  it('a dispatch row written without the new columns reads NULL in all five, override_accepted included (never false)', async () => {
    await pool.query(`INSERT INTO dispatches (id, request_id) VALUES (gen_random_uuid(), 'legacy-shape-row')`);

    const result = await pool.query(
      `SELECT override_accepted, posted_dispatch_ready, target_id, request_path, operation_class_mismatch
         FROM dispatches WHERE request_id = 'legacy-shape-row'`
    );
    expect(result.rows).toEqual([
      { override_accepted: null, posted_dispatch_ready: null, target_id: null, request_path: null, operation_class_mismatch: null },
    ]);
  });

  it('enforces uniqueness on request_id in both tables', async () => {
    await pool.query(
      `INSERT INTO resolutions (id, request_id, human_expression, resolved)
       VALUES (gen_random_uuid(), 'dup-request-id', 'test', true)`
    );
    await expect(
      pool.query(
        `INSERT INTO resolutions (id, request_id, human_expression, resolved)
         VALUES (gen_random_uuid(), 'dup-request-id', 'test again', true)`
      )
    ).rejects.toThrow(/duplicate key/);

    await pool.query(
      `INSERT INTO dispatches (id, request_id) VALUES (gen_random_uuid(), 'dup-dispatch-id')`
    );
    await expect(
      pool.query(`INSERT INTO dispatches (id, request_id) VALUES (gen_random_uuid(), 'dup-dispatch-id')`)
    ).rejects.toThrow(/duplicate key/);
  });

  it('accepts jsonb payloads on the jsonb columns', async () => {
    await pool.query(
      `INSERT INTO resolutions (id, request_id, human_expression, resolved, entity_confidence, constraints, targets, request_body, warnings, errors)
       VALUES (gen_random_uuid(), 'jsonb-check', 'test', true, $1, $2, $3, $4, $5, $6)`,
      [
        JSON.stringify({ location: 1, serviceType: 1, spec: 1 }),
        JSON.stringify({ serviceType: 'load-balancing' }),
        JSON.stringify({ maxLatencyMs: 50 }),
        JSON.stringify({ name: 'Sydney Load Balancer Intent' }),
        JSON.stringify([]),
        JSON.stringify([]),
      ]
    );

    const result = await pool.query(
      "SELECT entity_confidence->>'location' AS location_confidence FROM resolutions WHERE request_id = 'jsonb-check'"
    );
    expect(result.rows[0].location_confidence).toBe('1');
  });
});
