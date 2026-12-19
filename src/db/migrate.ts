/**
 * Ordered SQL migration runner for the audit trail (PRD #40).
 *
 * Deliberately hand-rolled rather than a migration framework — the schema is
 * two tables. Migration files are plain `.sql`, named `<version>_<name>.sql`,
 * applied in filename order, each inside its own transaction so a failing
 * migration never leaves partial schema behind.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Pool } from 'pg';

const MIGRATION_FILE_PATTERN = /^(\d+)_.+\.sql$/;

interface MigrationFile {
  version: number;
  filename: string;
  sql: string;
}

function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  if (!fs.existsSync(migrationsDir)) {
    throw new Error(`Migrations directory does not exist: ${migrationsDir}`);
  }

  return fs
    .readdirSync(migrationsDir)
    .filter((filename) => MIGRATION_FILE_PATTERN.test(filename))
    .sort()
    .map((filename) => {
      const match = filename.match(MIGRATION_FILE_PATTERN) as RegExpMatchArray;
      return {
        version: Number(match[1]),
        filename,
        sql: fs.readFileSync(path.join(migrationsDir, filename), 'utf8'),
      };
    });
}

/**
 * Apply every pending migration in `migrationsDir` to `pool`, in filename
 * order, each in its own transaction. Idempotent — migrations already
 * recorded in `_migrations` are skipped. Throws on the first failing
 * migration; migrations applied before the failure remain applied (each
 * commits independently), but the failing migration itself is rolled back
 * and not recorded.
 */
export async function runMigrations(pool: Pool, migrationsDir: string): Promise<{ applied: number[] }> {
  const files = loadMigrationFiles(migrationsDir);

  await pool.query(
    `CREATE TABLE IF NOT EXISTS _migrations (
       version INT PRIMARY KEY,
       applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`
  );

  const appliedResult = await pool.query('SELECT version FROM _migrations');
  const alreadyApplied = new Set<number>(appliedResult.rows.map((row) => row.version));

  const applied: number[] = [];

  for (const file of files) {
    if (alreadyApplied.has(file.version)) continue;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(file.sql);
      await client.query('INSERT INTO _migrations (version) VALUES ($1)', [file.version]);
      await client.query('COMMIT');
      applied.push(file.version);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(
        `Migration ${file.filename} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      client.release();
    }
  }

  return { applied };
}
