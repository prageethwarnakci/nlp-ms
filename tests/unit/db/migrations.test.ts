/**
 * Unit tests for the audit-trail migration runner (PRD #40, Task 1, Subtask 1).
 *
 * TDD red phase: src/db/migrate.ts does not exist yet. These tests define the
 * contract for runMigrations() before any implementation is written.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';

function writeMigrationFile(dir: string, name: string, sql: string): void {
  fs.writeFileSync(path.join(dir, name), sql, 'utf8');
}

describe('runMigrations', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let migrationsDir: string;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    pool = createPostgresPool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  beforeEach(async () => {
    // Fresh migrations directory + fresh schema per test, so tests don't leak into each other.
    migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlp-ms-migrations-'));
    await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  });

  it('creates the _migrations tracking table on first run', async () => {
    writeMigrationFile(migrationsDir, '001_noop.sql', 'SELECT 1;');

    await runMigrations(pool, migrationsDir);

    const result = await pool.query("SELECT to_regclass('_migrations') AS reg");
    expect(result.rows[0].reg).toBe('_migrations');
  });

  it('applies pending migrations in filename order', async () => {
    writeMigrationFile(migrationsDir, '001_create_a.sql', 'CREATE TABLE a (id INT PRIMARY KEY);');
    writeMigrationFile(migrationsDir, '002_create_b.sql', 'CREATE TABLE b (id INT, a_id INT REFERENCES a(id));');

    await runMigrations(pool, migrationsDir);

    const a = await pool.query("SELECT to_regclass('a') AS reg");
    const b = await pool.query("SELECT to_regclass('b') AS reg");
    expect(a.rows[0].reg).toBe('a');
    expect(b.rows[0].reg).toBe('b');
  });

  it('records each applied migration in _migrations', async () => {
    writeMigrationFile(migrationsDir, '001_create_a.sql', 'CREATE TABLE a (id INT);');
    writeMigrationFile(migrationsDir, '002_create_b.sql', 'CREATE TABLE b (id INT);');

    await runMigrations(pool, migrationsDir);

    const result = await pool.query('SELECT version FROM _migrations ORDER BY version');
    expect(result.rows.map((r) => r.version)).toEqual([1, 2]);
  });

  it('is idempotent — re-running does not re-apply already-applied migrations', async () => {
    writeMigrationFile(migrationsDir, '001_create_counter.sql', 'CREATE TABLE counter (n INT); INSERT INTO counter VALUES (1);');

    await runMigrations(pool, migrationsDir);
    await runMigrations(pool, migrationsDir); // second run must be a no-op for 001

    const result = await pool.query('SELECT COUNT(*) AS count FROM counter');
    expect(Number(result.rows[0].count)).toBe(1); // not 2 — INSERT did not re-run
  });

  it('applies only newly-added migrations on a subsequent run', async () => {
    writeMigrationFile(migrationsDir, '001_create_a.sql', 'CREATE TABLE a (id INT);');
    await runMigrations(pool, migrationsDir);

    writeMigrationFile(migrationsDir, '002_create_b.sql', 'CREATE TABLE b (id INT);');
    await runMigrations(pool, migrationsDir);

    const result = await pool.query('SELECT version FROM _migrations ORDER BY version');
    expect(result.rows.map((r) => r.version)).toEqual([1, 2]);
  });

  it('rolls back a failing migration transactionally and does not record it as applied', async () => {
    writeMigrationFile(migrationsDir, '001_create_a.sql', 'CREATE TABLE a (id INT);');
    writeMigrationFile(migrationsDir, '002_broken.sql', 'CREATE TABLE b (id INT); THIS IS NOT VALID SQL;');

    await expect(runMigrations(pool, migrationsDir)).rejects.toThrow();

    // 001 succeeded and should be recorded; 002 failed and must not leave partial state.
    const migrations = await pool.query('SELECT version FROM _migrations ORDER BY version');
    expect(migrations.rows.map((r) => r.version)).toEqual([1]);

    const bTable = await pool.query("SELECT to_regclass('b') AS reg");
    expect(bTable.rows[0].reg).toBeNull(); // rolled back, table b must not exist
  });

  it('throws a descriptive error when the migrations directory does not exist', async () => {
    await expect(runMigrations(pool, path.join(migrationsDir, 'does-not-exist'))).rejects.toThrow(/migrations/i);
  });
});
