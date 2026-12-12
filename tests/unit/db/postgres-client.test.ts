/**
 * Unit tests for the audit-trail Postgres client (PRD #40, Task 1, Subtask 1).
 *
 * TDD red phase: src/db/client.ts does not exist yet. These tests define the
 * contract for createPostgresPool/getPostgresConfigFromEnv before any
 * implementation is written.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import {
  createPostgresPool,
  getPostgresConfigFromEnv,
  type PostgresConfig,
} from '../../../src/db/client';

describe('getPostgresConfigFromEnv', () => {
  const REQUIRED_KEYS = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(() => {
    for (const key of REQUIRED_KEYS) savedEnv[key] = process.env[key];
  });

  afterAll(() => {
    for (const key of REQUIRED_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('builds a PostgresConfig from POSTGRES_* env vars', () => {
    process.env.POSTGRES_HOST = 'db.example.internal';
    process.env.POSTGRES_PORT = '5433';
    process.env.POSTGRES_DB = 'nlp_audit_trail';
    process.env.POSTGRES_USER = 'nlp_audit';
    process.env.POSTGRES_PASSWORD = 'secret';

    const config = getPostgresConfigFromEnv();

    expect(config).toEqual({
      host: 'db.example.internal',
      port: 5433,
      database: 'nlp_audit_trail',
      user: 'nlp_audit',
      password: 'secret',
    });
  });

  it('throws when a required POSTGRES_* env var is missing', () => {
    delete process.env.POSTGRES_HOST;
    process.env.POSTGRES_PORT = '5432';
    process.env.POSTGRES_DB = 'nlp_audit_trail';
    process.env.POSTGRES_USER = 'nlp_audit';
    process.env.POSTGRES_PASSWORD = 'secret';

    expect(() => getPostgresConfigFromEnv()).toThrow(/POSTGRES_HOST/);
  });

  it.each(['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const)(
    'throws, naming the variable and not its value, when %s is whitespace-only (issue #421)',
    (key) => {
      process.env.POSTGRES_HOST = 'db.example.internal';
      process.env.POSTGRES_PORT = '5432';
      process.env.POSTGRES_DB = 'nlp_audit_trail';
      process.env.POSTGRES_USER = 'nlp_audit';
      process.env.POSTGRES_PASSWORD = 'secret';
      process.env[key] = '   ';

      expect(() => getPostgresConfigFromEnv()).toThrow(new RegExp(`Missing required environment variable: ${key}`));
    }
  );

  it('throws when POSTGRES_PORT is not a valid integer', () => {
    process.env.POSTGRES_HOST = 'db.example.internal';
    process.env.POSTGRES_PORT = 'not-a-number';
    process.env.POSTGRES_DB = 'nlp_audit_trail';
    process.env.POSTGRES_USER = 'nlp_audit';
    process.env.POSTGRES_PASSWORD = 'secret';

    expect(() => getPostgresConfigFromEnv()).toThrow(/POSTGRES_PORT/);
  });
});

describe('createPostgresPool (against a real Postgres via testcontainers)', () => {
  let container: StartedPostgreSqlContainer;
  let config: PostgresConfig;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    config = {
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    };
    pool = createPostgresPool(config);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  it('executes a simple query against the real database', async () => {
    const result = await pool.query('SELECT 1 + 1 AS sum');
    expect(result.rows[0]).toEqual({ sum: 2 });
  });

  it('executes parameterized queries safely', async () => {
    await pool.query('CREATE TABLE IF NOT EXISTS t40_probe (id INT PRIMARY KEY, label TEXT)');
    await pool.query('INSERT INTO t40_probe (id, label) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING', [1, "it's a test; DROP TABLE t40_probe;--"]);

    const result = await pool.query('SELECT label FROM t40_probe WHERE id = $1', [1]);
    expect(result.rows[0].label).toBe("it's a test; DROP TABLE t40_probe;--");

    // Table must still exist — proves the malicious-looking string was bound as data, not executed as SQL.
    const stillExists = await pool.query("SELECT to_regclass('t40_probe') AS reg");
    expect(stillExists.rows[0].reg).toBe('t40_probe');
  });

  it('applies the configured pool size (max connections)', () => {
    const bounded = createPostgresPool({ ...config, max: 3 });
    expect(bounded.options.max).toBe(3);
    return bounded.end();
  });

  it('defaults max connections to 10 when not specified', () => {
    expect(pool.options.max).toBe(10);
  });

  it('defaults connectionTimeoutMillis to a bounded value (fail fast, never hang) when not specified', () => {
    expect(pool.options.connectionTimeoutMillis).toBe(3000);
  });

  it('applies a configured connectionTimeoutMillis override', () => {
    const bounded = createPostgresPool({ ...config, connectionTimeoutMillis: 500 });
    expect(bounded.options.connectionTimeoutMillis).toBe(500);
    return bounded.end();
  });

  it('rejects with a connection error for an unreachable host, without throwing synchronously', async () => {
    const unreachable = createPostgresPool({
      host: '127.0.0.1',
      port: 1, // nothing listens here
      database: 'nope',
      user: 'nope',
      password: 'nope',
    });

    await expect(unreachable.query('SELECT 1')).rejects.toThrow();
    await unreachable.end();
  });
});

// OpenSpec change share-dispatch-spent-nonce-store (GitHub issue #350, design D5 "The pool error listener"). pg-pool re-emits
// an idle client's connection error on the pool. With no 'error' listener Node throws it, and the server's uncaughtException
// handler exits the process, so a Postgres restart or a CNPG switchover with idle pooled connections would kill nlp-ms. The
// listener logs only the allowlisted fields (operation, reason, sqlstate), never the error's text: a database error's
// message or detail can quote row data, such as a spent nonce.
describe('createPostgresPool: the pool error listener', () => {
  const NONCE = '0123456789abcdef0123456789abcdef';
  const TOKEN = `v3.1700000000000.${NONCE}.${'a'.repeat(64)}`;

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function hostileError(): Error {
    const error = new Error(`terminating connection: Key (nonce_key)=(token:${NONCE}) for ${TOKEN}`);
    Object.assign(error, { code: '57P01', detail: `Key (nonce_key)=(token:${NONCE}) already exists.`, hint: TOKEN, where: TOKEN });
    error.stack = `Error: ${TOKEN}\n    at ${NONCE}`;
    return error;
  }

  function idlePool(): Pool {
    return createPostgresPool({ host: '127.0.0.1', port: 1, database: 'nope', user: 'nope', password: 'nope' });
  }

  it('an error emitted on the pool does not throw', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const pool = idlePool();
    expect(pool.listenerCount('error')).toBeGreaterThan(0);
    expect(() => pool.emit('error', hostileError())).not.toThrow();
    await pool.end();
  });

  it('logs one warning with only the allowlisted fields, and none of the error text', async () => {
    const lines: string[] = [];
    for (const method of ['debug', 'info', 'warn', 'error', 'log'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map(String).join(' '));
      });
    }
    const pool = idlePool();
    pool.emit('error', hostileError());
    await pool.end();

    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('WARN');
    for (const secret of [NONCE, TOKEN, 'terminating connection', 'already exists']) {
      expect(lines[0]).not.toContain(secret);
    }
    const data = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
    expect(data).toEqual({ operation: 'pool', reason: 'connection_lost', sqlstate: '57P01' });
  });

  it('logs no sqlstate for an error whose code is not a five-character SQLSTATE', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    const pool = idlePool();
    pool.emit('error', Object.assign(new Error(`read ECONNRESET ${NONCE}`), { code: 'ECONNRESET', errno: -104, syscall: 'read' }));
    await pool.end();

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(NONCE);
    expect(JSON.parse(lines[0].slice(lines[0].indexOf('{')))).toEqual({ operation: 'pool', reason: 'connection_lost' });
  });
});
