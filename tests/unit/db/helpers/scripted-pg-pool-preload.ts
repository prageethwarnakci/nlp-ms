/**
 * A scripted `pg` Pool for the migrate CLI's child-process tests (GitHub #662): no database, no socket.
 *
 * migrate-cli.test.ts loads this into the CLI with `node -r ts-node/register/transpile-only -r <this file> src/db/migrate-cli.ts`. It
 * replaces the three methods of `pg`'s Pool that the CLI reaches (`query`, `connect`, `end`), so the real CLI code runs unchanged,
 * `waitForDatabase` and `runMigrations` included, against a pool that behaves as the environment says:
 *
 *   FAKE_PG_REFUSALS=<n>        the first n `SELECT 1` checks fail with ECONNREFUSED, as a database that is still starting does; the
 *                               next one succeeds
 *   FAKE_PG_FAIL_MIGRATION=1    the SQL of the first migration fails (SQLSTATE 42601) once the database answers
 *
 * Every other statement succeeds, and no migration is recorded as applied, so all of them run. When the process exits, one line goes to
 * stderr (written synchronously, so the exit cannot lose it): `FAKE_PG select1=<n> migrations=<n>`, the number of `SELECT 1` checks and
 * the number of migration files whose SQL was run, so a test can say that a retry did not happen.
 */

import * as fs from 'node:fs';
import { Pool } from 'pg';

const refusals = Number(process.env.FAKE_PG_REFUSALS ?? 0);
const failMigration = process.env.FAKE_PG_FAIL_MIGRATION === '1';

let selectOneChecks = 0;
let migrationsRun = 0;

const OTHER_STATEMENTS = new Set(['BEGIN', 'COMMIT', 'ROLLBACK', 'INSERT INTO _migrations (version) VALUES ($1)']);

const refused = (): Error =>
  Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address: '127.0.0.1', port: 5432 });

const fakeClient = {
  async query(text: string): Promise<{ rows: unknown[] }> {
    if (!OTHER_STATEMENTS.has(text)) {
      migrationsRun++;
      if (failMigration) throw Object.assign(new Error('syntax error at or near "BROKEN"'), { code: '42601' });
    }
    return { rows: [] };
  },
  release(): void {},
};

// The CLI's check arrives as a query config (`{ text: 'SELECT 1', query_timeout }`), runMigrations' statements as strings.
Pool.prototype.query = async function query(statement: string | { text: string }): Promise<{ rows: unknown[] }> {
  const text = typeof statement === 'string' ? statement : statement.text;
  if (text === 'SELECT 1') {
    selectOneChecks++;
    if (selectOneChecks <= refusals) throw refused();
  }
  return { rows: [] };
} as unknown as typeof Pool.prototype.query;

Pool.prototype.connect = async function connect(): Promise<typeof fakeClient> {
  return fakeClient;
} as unknown as typeof Pool.prototype.connect;

Pool.prototype.end = async function end(): Promise<void> {} as unknown as typeof Pool.prototype.end;

process.on('exit', () => {
  fs.writeSync(2, `FAKE_PG select1=${selectOneChecks} migrations=${migrationsRun}\n`);
});
