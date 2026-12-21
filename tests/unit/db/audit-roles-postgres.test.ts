/**
 * Least-privilege database roles for the audit Postgres (GitHub issue #423, OpenSpec change least-privilege-spent-nonces,
 * design D1, D2 and D4; capability audit-database-roles).
 *
 * Against a real Postgres (testcontainers, the real migrations applied by an owner role that stands for the CNPG application
 * role: not a superuser, owner of the database). The rights are asserted by running statements as each role, not only by
 * asking `has_*_privilege`:
 *   - migration 005's function removes a row only past the retention bound, whatever the argument or the caller's search path;
 *   - `reconcileAuditRoles` grants the server and retention roles exactly their rights, checks them, and commits only when
 *     every check passed, so a role with too much gets nothing from the run that found it;
 *   - another application's table is left alone, and a table a later migration adds is closed to both roles.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool, PoolClient } from 'pg';
import { readdirSync, readFileSync } from 'fs';
import * as path from 'path';
import { createPostgresPool, type PostgresConfig } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { createPostgresSpentNonceStore } from '../../../src/db/spent-nonce-store';
import {
  SPENT_NONCE_RETENTION_MS,
  activeSpentNonceStoreForTests,
  setSpentNonceStoreForTests,
  spendConfirmationAndVerdict,
} from '../../../src/tools/confirmation-tokens';
import type { PostgresSpentNonceStore } from '../../../src/db/spent-nonce-store';
import {
  AuditRolesCheckError,
  OWNER_ONLY_TABLES,
  RELEASE_TABLES,
  reconcileAuditRoles,
  waitForAuditRoles,
  type AuditRoleNames,
  type ReconcileOptions,
} from '../../../src/db/audit-roles';

const REAL_MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');

const OWNER = 'nlp_audit';
const SERVER = 'nlp_ms_server';
const RETENTION = 'nlp_ms_retention';
const PASSWORD = 'fixture-only';
const ROLES: AuditRoleNames = { server: SERVER, retention: RETENTION };

/** SQLSTATE 42501: the statement was refused for want of a privilege, or because the role does not own the object. */
const REFUSED = { code: '42501' };

function recordingLogger() {
  const lines: string[] = [];
  return {
    lines,
    warn: (message: string, data?: Record<string, unknown>) => void lines.push(`WARN ${message} ${JSON.stringify(data ?? {})}`),
    info: (message: string, data?: Record<string, unknown>) => void lines.push(`INFO ${message} ${JSON.stringify(data ?? {})}`),
  };
}

describe('least-privilege audit database roles (GitHub #423)', () => {
  let container: StartedPostgreSqlContainer;
  /** The container's superuser, on its own default database: roles and databases are made with it. */
  let superuser: Pool;
  /** Per test, on the test's own database: the superuser, the owner role and the two restricted roles. */
  let admin: Pool;
  let owner: Pool;
  let server: Pool;
  let retention: Pool;
  let perTest: Pool[] = [];
  let databaseCount = 0;
  let database = '';

  function config(user: string, password: string, db: string): PostgresConfig {
    return { host: container.getHost(), port: container.getMappedPort(5432), database: db, user, password, max: 4 };
  }
  function pool(user: string): Pool {
    const password = user === container.getUsername() ? container.getPassword() : PASSWORD;
    const created = createPostgresPool(config(user, password, database));
    perTest.push(created);
    return created;
  }

  const sql = (p: Pool | PoolClient, text: string, values?: unknown[]) => p.query(text, values);

  async function reconcile(options: Partial<ReconcileOptions> = {}) {
    const logger = recordingLogger();
    await reconcileAuditRoles(owner, { roles: ROLES, logger, ...options });
    return logger.lines;
  }

  /** The violations of a run that must fail. */
  async function refusedRun(options: Partial<ReconcileOptions> = {}): Promise<string> {
    const error = await reconcile(options).then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(AuditRolesCheckError);
    return (error as AuditRolesCheckError).message;
  }

  /**
   * Whether the server role has been granted anything on the release's tables: what a rolled-back first run must leave false. It reads
   * the grants themselves, since a superuser or a member of a privileged role passes `has_table_privilege` with no grant at all.
   */
  async function serverHasRights(): Promise<boolean> {
    const result = await sql(
      admin,
      `SELECT EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
         WHERE c.relname IN ('spent_nonces', 'resolutions', 'dispatches') AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = $1)) AS any`,
      [SERVER]
    );
    return result.rows[0].any as boolean;
  }

  async function plantRows(entries: Array<[key: string, ageSeconds: number]>): Promise<void> {
    for (const [key, ageSeconds] of entries) {
      await sql(owner, 'INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ($1, now() - make_interval(secs => $2))', [key, ageSeconds]);
    }
  }
  const remainingKeys = async (): Promise<string[]> =>
    (await sql(owner, 'SELECT nonce_key FROM spent_nonces ORDER BY nonce_key')).rows.map((row) => row.nonce_key as string);

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    superuser = createPostgresPool(config(container.getUsername(), container.getPassword(), container.getDatabase()));
    for (const role of [OWNER, SERVER, RETENTION]) {
      await superuser.query(`CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`);
    }
  }, 120_000);

  afterAll(async () => {
    await superuser?.end();
    await container?.stop();
  });

  /** A database of its own for each test, owned by the owner role, with the real migrations applied and clean role attributes. */
  beforeEach(async () => {
    databaseCount += 1;
    database = `audit_${databaseCount}`;
    await superuser.query(`CREATE DATABASE ${database} OWNER ${OWNER}`);
    // As CNPG 1.31 bootstraps the application database (design, check L1): PUBLIC may not connect.
    await superuser.query(`REVOKE CONNECT ON DATABASE ${database} FROM PUBLIC`);
    for (const role of [SERVER, RETENTION]) {
      await superuser.query(`ALTER ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`);
    }
    admin = pool(container.getUsername());
    owner = pool(OWNER);
    server = pool(SERVER);
    retention = pool(RETENTION);
    await runMigrations(owner, REAL_MIGRATIONS_DIR);
  }, 60_000);

  afterEach(async () => {
    await Promise.all(perTest.map((created) => created.end().catch(() => undefined)));
    perTest = [];
  });

  describe('the pruning function of migration 005 (design D2)', () => {
    beforeEach(() => reconcile());

    it('the server role removes a row past the bound and keeps one inside it, a live one and one just expired', async () => {
      await plantRows([
        ['past', 86_461],
        ['inside', 86_430],
        ['live', -900],
        ['just-expired', 10],
      ]);
      const result = await sql(server, 'SELECT public.prune_spent_nonces(1000) AS removed');
      expect(result.rows[0].removed).toBe(1);
      expect(await remainingKeys()).toEqual(['inside', 'just-expired', 'live']);
    });

    it.each([0, -5, null, 100_000_000])('an argument of %s neither errors nor removes a row inside the bound', async (argument) => {
      await plantRows([
        ['past', 86_461],
        ['inside', 86_430],
      ]);
      await sql(server, 'SELECT public.prune_spent_nonces($1)', [argument]);
      expect(await remainingKeys()).toEqual(['inside']);
    });

    it('an argument below 1 gives 1 and above 10000 gives 10000', async () => {
      await sql(owner, "INSERT INTO spent_nonces (nonce_key, expires_at) SELECT 'old-' || n, now() - interval '2 days' FROM generate_series(1, 10001) n");
      const removed = async (argument: number) => (await sql(server, 'SELECT public.prune_spent_nonces($1) AS removed', [argument])).rows[0].removed;
      expect(await removed(0)).toBe(1);
      expect(await removed(100_000)).toBe(10_000);
      expect(await remainingKeys()).toHaveLength(0);
    });

    // The body names its functions and tables with their schema, so a look-alike now() alone cannot redirect it. Operators cannot be
    // named that way in this statement, so the control is a look-alike `<`: without SET search_path it drives the delete.
    it('a caller whose search_path puts a hostile now() and < first removes nothing inside the bound, and the pin is what protects', async () => {
      await sql(admin, `GRANT CREATE ON SCHEMA public TO ${SERVER}`);
      await sql(server, "CREATE FUNCTION public.now() RETURNS timestamptz LANGUAGE sql AS $$ SELECT '2100-01-01'::timestamptz $$");
      await sql(server, 'CREATE FUNCTION public.always(timestamptz, timestamptz) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$');
      await sql(server, 'CREATE OPERATOR public.< (LEFTARG = timestamptz, RIGHTARG = timestamptz, FUNCTION = public.always)');
      await plantRows([
        ['inside', 86_430],
        ['live', -900],
      ]);
      const client = await server.connect();
      try {
        await client.query('SET search_path = public, pg_catalog');
        await client.query('SELECT public.prune_spent_nonces(1000)');
        expect(await remainingKeys()).toEqual(['inside', 'live']);

        // The control: the same function without SET search_path, which the hostile operator then drives. It deletes every row.
        const definition = (await sql(owner, "SELECT pg_get_functiondef('public.prune_spent_nonces(integer)'::regprocedure) AS def")).rows[0].def as string;
        const unpinned = definition.replace('public.prune_spent_nonces', 'public.prune_unpinned').replace(/\n\s*SET search_path TO [^\n]*/, '');
        expect(unpinned).not.toContain('search_path');
        await sql(owner, unpinned);
        await client.query('SELECT public.prune_unpinned(1000)');
        expect(await remainingKeys()).toEqual([]);
      } finally {
        client.release(true);
      }
    });

    it.each(['retention', 'a role granted nothing'])('refuses %s', async (who) => {
      const stranger = who === 'retention' ? retention : await grantedNothing();
      await expect(sql(stranger, 'SELECT public.prune_spent_nonces(1)')).rejects.toMatchObject(REFUSED);
    });

    async function grantedNothing(): Promise<Pool> {
      const name = `nobody_${databaseCount}`;
      await superuser.query(`CREATE ROLE ${name} LOGIN PASSWORD '${PASSWORD}'`);
      await superuser.query(`GRANT CONNECT ON DATABASE ${database} TO ${name}`);
      return pool(name);
    }
  });

  describe('the privileges of each role (design D1)', () => {
    beforeEach(() => reconcile());

    it('the server role spends, replays and reads, and writes and reads the audit rows', async () => {
      const spend = "INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ('token:a', now()) ON CONFLICT (nonce_key) DO NOTHING RETURNING nonce_key";
      expect((await sql(server, spend)).rows).toEqual([{ nonce_key: 'token:a' }]);
      expect((await sql(server, spend)).rows).toEqual([]);
      expect((await sql(server, "SELECT 1 FROM spent_nonces WHERE nonce_key = 'token:a'")).rowCount).toBe(1);
      await sql(server, "INSERT INTO resolutions (id, request_id, created_at, human_expression, resolved) VALUES (gen_random_uuid(), 'r', now(), 'x', true)");
      await sql(server, "INSERT INTO dispatches (id, request_id, created_at) VALUES (gen_random_uuid(), 'd', now())");
      expect((await sql(server, 'SELECT human_expression FROM resolutions')).rows).toHaveLength(1);
      expect((await sql(server, 'SELECT * FROM dispatches')).rows).toHaveLength(1);
    });

    it.each([
      'DELETE FROM spent_nonces',
      "DELETE FROM spent_nonces WHERE expires_at < now() - interval '2 days'",
      'DELETE FROM spent_nonces WHERE ctid IN (SELECT ctid FROM spent_nonces LIMIT 1)',
      'TRUNCATE spent_nonces',
      'UPDATE spent_nonces SET expires_at = now()',
      'DROP TABLE spent_nonces',
      'ALTER TABLE spent_nonces DISABLE ROW LEVEL SECURITY',
      'DELETE FROM dispatches',
      'TRUNCATE dispatches',
      'DELETE FROM resolutions',
      'UPDATE resolutions SET resolved = false',
      'SELECT * FROM _migrations',
      'CREATE TABLE public.made_by_the_server (n int)',
    ])('refuses the server role: %s', async (statement) => {
      await plantRows([['row', -900]]);
      await expect(sql(server, statement)).rejects.toMatchObject(REFUSED);
      expect(await remainingKeys()).toEqual(['row']);
    });

    it('a GRANT by the server role to itself gives no privilege', async () => {
      await sql(server, `GRANT DELETE ON spent_nonces TO ${SERVER}`);
      await expect(sql(server, 'DELETE FROM spent_nonces')).rejects.toMatchObject(REFUSED);
    });

    it('the retention role deletes audit rows by age', async () => {
      await sql(owner, "INSERT INTO dispatches (id, request_id, created_at) VALUES (gen_random_uuid(), 'old', now() - interval '100 days')");
      await sql(owner, "INSERT INTO resolutions (id, request_id, created_at, human_expression, resolved) VALUES (gen_random_uuid(), 'old', now() - interval '100 days', 'x', true)");
      for (const table of ['dispatches', 'resolutions']) {
        expect((await sql(retention, `DELETE FROM ${table} WHERE created_at < now() - interval '90 days'`)).rowCount).toBe(1);
      }
    });

    it.each([
      'SELECT human_expression FROM resolutions',
      'SELECT request_id FROM dispatches',
      'SELECT * FROM spent_nonces',
      'DELETE FROM spent_nonces',
      'TRUNCATE spent_nonces',
      'SELECT public.prune_spent_nonces(1)',
      'SELECT * FROM _migrations',
      'TRUNCATE dispatches',
      "INSERT INTO dispatches (id, request_id, created_at) VALUES (gen_random_uuid(), 'x', now())",
    ])('refuses the retention role: %s', async (statement) => {
      await expect(sql(retention, statement)).rejects.toMatchObject(REFUSED);
    });
  });

  describe('the reconcile step (design D4)', () => {
    it('runs twice and leaves the same privileges, logging no removal', async () => {
      const acls = async () =>
        (await sql(admin, "SELECT relname, relacl::text FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' ORDER BY relname")).rows;
      await reconcile();
      const first = await acls();
      const lines = await reconcile();
      expect(await acls()).toEqual(first);
      expect(lines.filter((line) => line.startsWith('WARN'))).toEqual([]);
    });

    it('only the server role is configured: the server is granted and the retention role gets nothing', async () => {
      await reconcile({ roles: { server: SERVER } });
      expect(await serverHasRights()).toBe(true);
      await expect(sql(retention, 'SELECT 1')).rejects.toMatchObject(REFUSED);
    });

    it('removes a privilege granted by hand on one of the four tables, and says which', async () => {
      await reconcile();
      await sql(owner, `GRANT DELETE, TRUNCATE ON spent_nonces TO ${SERVER}`);
      await sql(owner, `GRANT SELECT ON spent_nonces TO ${RETENTION}`);
      await sql(owner, `GRANT UPDATE (request_id) ON dispatches TO ${SERVER}`);
      await sql(owner, 'GRANT SELECT ON resolutions TO PUBLIC');

      const lines = (await reconcile()).filter((line) => line.startsWith('WARN')).join('\n');

      for (const removed of [
        `"role":"${SERVER}","object":"public.spent_nonces","privilege":"DELETE"`,
        `"role":"${SERVER}","object":"public.spent_nonces","privilege":"TRUNCATE"`,
        `"role":"${RETENTION}","object":"public.spent_nonces","privilege":"SELECT"`,
        `"role":"${SERVER}","object":"public.dispatches (request_id)","privilege":"UPDATE"`,
        '"role":"PUBLIC","object":"public.resolutions","privilege":"SELECT"',
      ]) {
        expect(lines).toContain(removed);
      }
      await expect(sql(server, 'DELETE FROM spent_nonces')).rejects.toMatchObject(REFUSED);
      await expect(sql(retention, 'SELECT * FROM spent_nonces')).rejects.toMatchObject(REFUSED);
    });

    it('a failed check after the grants rolls the whole run back, and a rerun after the fix passes', async () => {
      // PUBLIC given EXECUTE is what the reset does not repair: the function's REVOKE names the two roles only.
      await sql(owner, 'GRANT EXECUTE ON FUNCTION public.prune_spent_nonces(integer) TO PUBLIC');

      const message = await refusedRun();

      expect(message).toContain('PUBLIC');
      expect(message).toContain('prune_spent_nonces');
      expect(await serverHasRights()).toBe(false);

      await sql(owner, 'REVOKE EXECUTE ON FUNCTION public.prune_spent_nonces(integer) FROM PUBLIC');
      await reconcile();
      expect(await serverHasRights()).toBe(true);
    });

    it('a restricted role holding a privilege on an owner-only table fails the run, naming both', async () => {
      await sql(owner, 'CREATE TABLE public.operator_only (n int)');
      await sql(owner, `GRANT SELECT ON public.operator_only TO ${RETENTION}`);

      const message = await refusedRun({ ownerOnlyTables: ['operator_only'] });

      expect(message).toContain(RETENTION);
      expect(message).toContain('public.operator_only');
      expect(await serverHasRights()).toBe(false);
    });

    it.each([
      ['a superuser', `ALTER ROLE ${SERVER} SUPERUSER`, 'superuser'],
      ['BYPASSRLS', `ALTER ROLE ${SERVER} BYPASSRLS`, 'BYPASSRLS'],
      ['CREATEROLE', `ALTER ROLE ${SERVER} CREATEROLE`, 'CREATEROLE'],
      ['no login', `ALTER ROLE ${SERVER} NOLOGIN`, 'cannot log in'],
      ['a member of the owner role', `GRANT ${OWNER} TO ${SERVER}`, OWNER],
      ['a member of pg_write_all_data', `GRANT pg_write_all_data TO ${SERVER}`, 'pg_write_all_data'],
    ])('a role that is %s fails the run before anything is granted', async (_label, change, named) => {
      await superuser.query(change);
      try {
        const message = await refusedRun();
        expect(message).toContain(SERVER);
        expect(message).toContain(named);
        expect(await serverHasRights()).toBe(false);
      } finally {
        await superuser.query(`REVOKE ${OWNER}, pg_write_all_data FROM ${SERVER}`).catch(() => undefined);
      }
    });

    it('a membership that does not inherit still fails, although the privilege check on the role alone would pass', async () => {
      await superuser.query('CREATE ROLE deleter_role NOLOGIN');
      await sql(owner, 'GRANT DELETE ON spent_nonces TO deleter_role');
      await superuser.query(`GRANT deleter_role TO ${SERVER} WITH INHERIT FALSE, SET TRUE`);
      try {
        const privilege = await sql(admin, "SELECT has_table_privilege($1, 'public.spent_nonces', 'DELETE') AS held", [SERVER]);
        expect(privilege.rows[0]).toEqual({ held: false });

        expect(await refusedRun()).toContain('deleter_role');
        expect(await serverHasRights()).toBe(false);
      } finally {
        await sql(owner, 'REVOKE DELETE ON spent_nonces FROM deleter_role');
        await superuser.query(`REVOKE deleter_role FROM ${SERVER}`);
        await superuser.query('DROP ROLE deleter_role');
      }
    });

    it('a role that owns a relation fails the run', async () => {
      await sql(admin, `GRANT CREATE ON SCHEMA public TO ${SERVER}`);
      await superuser.query(`GRANT CONNECT ON DATABASE ${database} TO ${SERVER}`);
      await sql(server, 'CREATE TABLE public.owned_by_the_server (n int)');

      const message = await refusedRun();
      expect(message).toContain(SERVER);
      expect(message).toContain('owned_by_the_server');
      expect(await serverHasRights()).toBe(false);
    });

    it.each([
      ['the server role', `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT DELETE, TRUNCATE ON TABLES TO ${SERVER}`, SERVER],
      ['PUBLIC, with no schema named', 'ALTER DEFAULT PRIVILEGES GRANT DELETE ON TABLES TO PUBLIC', 'PUBLIC'],
    ])('a default privilege of the owner role that hands new tables to %s fails the run before any grant', async (_label, change, named) => {
      await sql(owner, change);

      const message = await refusedRun();

      expect(message).toContain('default privilege');
      expect(message).toContain(named);
      expect(await serverHasRights()).toBe(false);
    });

    it('a failed run after a successful one keeps the earlier grants: the server still spends and prunes', async () => {
      await reconcile();
      await superuser.query(`GRANT pg_read_all_data TO ${SERVER}`);
      try {
        await refusedRun();
        await plantRows([['past', 86_461]]);
        await sql(server, "INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ('token:b', now())");
        expect((await sql(server, 'SELECT public.prune_spent_nonces(10) AS removed')).rows[0].removed).toBe(1);
      } finally {
        await superuser.query(`REVOKE pg_read_all_data FROM ${SERVER}`);
      }
    });

    it('leaves another application\'s tables alone, owned by another role or by the owner role', async () => {
      await superuser.query('CREATE ROLE other_app');
      await sql(admin, 'GRANT CREATE ON SCHEMA public TO other_app');
      await sql(admin, 'SET ROLE other_app; CREATE TABLE public.other_owned (n int); GRANT SELECT ON public.other_owned TO PUBLIC; RESET ROLE');
      await sql(admin, `GRANT SELECT ON public.other_owned TO ${SERVER}`);
      await sql(owner, 'CREATE TABLE public.same_owner (n int)');
      await sql(owner, 'GRANT SELECT ON public.same_owner TO PUBLIC');
      await sql(owner, `GRANT SELECT ON public.same_owner TO ${SERVER}`);
      const acls = async () =>
        (await sql(admin, "SELECT relname, relacl::text FROM pg_class WHERE relname IN ('other_owned', 'same_owner') ORDER BY relname")).rows;
      const before = await acls();

      await reconcile();

      expect(await acls()).toEqual(before);
    });

    it('a table created by a later migration is invisible to both roles', async () => {
      await reconcile();
      await sql(owner, 'CREATE TABLE public.added_later (n int)');
      for (const restricted of [server, retention]) {
        await expect(sql(restricted, 'SELECT * FROM added_later')).rejects.toMatchObject(REFUSED);
      }
    });

    it('does not wait for a spend that is open, and both of its inserts commit', async () => {
      await reconcile();
      const spender = await server.connect();
      try {
        await spender.query('BEGIN');
        await spender.query("INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ('token:first', now())");
        const started = Date.now();
        await reconcile();
        expect(Date.now() - started).toBeLessThan(5_000);
        await spender.query("INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ('token:second', now())");
        await spender.query('COMMIT');
      } finally {
        spender.release();
      }
      expect(await remainingKeys()).toEqual(['token:first', 'token:second']);
    });

    it('works on a database whose PUBLIC keeps CONNECT', async () => {
      await superuser.query(`GRANT CONNECT ON DATABASE ${database} TO PUBLIC`);
      await reconcile();
      expect((await sql(server, "SELECT 1 FROM spent_nonces WHERE nonce_key = 'none'")).rowCount).toBe(0);
    });

    // The connected role must own the database: GRANT CONNECT by another role is only a warning, so the run checks it.
    it('fails when the connected role cannot give the roles CONNECT', async () => {
      await superuser.query(`ALTER DATABASE ${database} OWNER TO ${container.getUsername()}`);
      await superuser.query(`GRANT CONNECT ON DATABASE ${database} TO ${OWNER}`);
      const message = await refusedRun();
      expect(message).toContain('CONNECT');
      expect(await serverHasRights()).toBe(false);
    });
  });

  // The server's store against the rights the run gives it (tasks 4.1 and 4.3, design D3 and D8).
  describe('the store as the restricted server role', () => {
    const NOT_ENFORCED = /spent_nonces can be deleted by this server's database role: least-privilege roles are not in force/;
    const spendable = () => ({ nonce: `n${Math.random().toString(36).slice(2)}`, expiresAt: Date.now() + 900_000 });

    function storeOn(onPool: Pool) {
      const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
      const store = createPostgresSpentNonceStore({ pool: onPool, retentionMs: SPENT_NONCE_RETENTION_MS, logger, checkRolePrivileges: true });
      return { store, warnings: () => logger.warn.mock.calls.filter(([message]) => NOT_ENFORCED.test(message as string)) };
    }

    beforeEach(() => reconcile());

    it('spends, checks and prunes, and warns of nothing', async () => {
      await plantRows([['past', 86_461]]);
      const { store, warnings } = storeOn(server);
      const token = spendable();

      expect(await store.spend(token)).toBe('spent');
      expect(await store.spend(token)).toBe('token-used');
      await store.currentPrune();
      await store.roleCheck();
      expect(await remainingKeys()).toEqual([`token:${token.nonce}`]);
      expect(warnings()).toEqual([]);
    });

    it('the raw batched DELETE the store used before is refused to that role', async () => {
      await expect(
        sql(server, 'DELETE FROM spent_nonces WHERE ctid IN (SELECT ctid FROM spent_nonces WHERE expires_at < now() - make_interval(secs => $1) LIMIT $2)', [86_460, 1000])
      ).rejects.toMatchObject(REFUSED);
    });

    it.each([
      ['the owner of the table', () => owner, OWNER],
      ['a member of another role', () => server, SERVER],
    ])('warns once, naming the role, when its role is %s', async (label, on, role) => {
      if (label === 'a member of another role') await superuser.query(`GRANT pg_read_all_data TO ${SERVER}`);
      try {
        const { store, warnings } = storeOn(on());
        expect(await store.spend(spendable())).toBe('spent');
        await store.roleCheck();
        expect(await store.spend(spendable())).toBe('spent');
        await store.isVerdictSpent(spendable());
        await store.roleCheck();

        expect(warnings()).toEqual([[expect.stringMatching(NOT_ENFORCED), { role }]]);
        expect(JSON.stringify(warnings())).not.toContain(PASSWORD);
      } finally {
        await superuser.query(`REVOKE pg_read_all_data FROM ${SERVER}`);
      }
    });
  });

  // The store the server itself selects from POSTGRES_* must have the check switched on.
  describe("the server's own store selection", () => {
    const VARIABLES = ['SPENT_NONCE_STORE', 'POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'];
    const saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));

    afterEach(() => {
      setSpentNonceStoreForTests(undefined);
      for (const name of VARIABLES) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
      vi.restoreAllMocks();
    });

    it('warns when the configured user owns the table', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      Object.assign(process.env, {
        SPENT_NONCE_STORE: 'postgres',
        POSTGRES_HOST: container.getHost(),
        POSTGRES_PORT: String(container.getMappedPort(5432)),
        POSTGRES_DB: database,
        POSTGRES_USER: OWNER,
        POSTGRES_PASSWORD: PASSWORD,
      });
      setSpentNonceStoreForTests(undefined);

      expect(await spendConfirmationAndVerdict({ nonce: 'selection', expiresAt: Date.now() + 900_000 }, undefined)).toBe('spent');
      const store = activeSpentNonceStoreForTests() as PostgresSpentNonceStore;
      await store.roleCheck();
      await store.currentPrune();

      expect(warn.mock.calls.flat().join('\n')).toContain('least-privilege roles are not in force');
    });
  });

  describe('waiting for the roles', () => {
    it('grants once a role that was missing appears', async () => {
      const late = `late_role_${databaseCount}`;
      const logger = recordingLogger();
      let sleeps = 0;
      await waitForAuditRoles(owner, { server: SERVER, retention: late }, {
        budgetSeconds: 240,
        logger,
        now: () => sleeps * 1_000,
        sleep: async () => {
          sleeps += 1;
          if (sleeps === 3) await superuser.query(`CREATE ROLE ${late} LOGIN PASSWORD '${PASSWORD}'`);
        },
      });
      expect(sleeps).toBe(3);
      expect(logger.lines).toHaveLength(3);
      expect(logger.lines[0]).toContain(late);
      expect(logger.lines[0]).toContain('"budgetSeconds":240');
    });

    it.each([0, 30])('a role that never appears fails after the budget of %s s, naming the role and the budget', async (budgetSeconds) => {
      let clock = 0;
      const error = await waitForAuditRoles(owner, { server: 'role_that_never_appears' }, {
        budgetSeconds,
        logger: recordingLogger(),
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      }).then(() => undefined, (thrown: Error) => thrown);
      expect(error?.message).toContain('role_that_never_appears');
      expect(error?.message).toContain(`${budgetSeconds} second`);
      expect(clock).toBeLessThanOrEqual(budgetSeconds * 1000);
    });
  });

  describe('every table a migration creates decides its privileges (task 3.2)', () => {
    it('each CREATE TABLE in migrations/ is in the grant list or in the owner-only list', () => {
      const created = readdirSync(REAL_MIGRATIONS_DIR)
        .filter((file) => file.endsWith('.sql'))
        .flatMap((file) => {
          const text = readFileSync(path.join(REAL_MIGRATIONS_DIR, file), 'utf-8').replace(/--[^\n]*/g, '');
          return [...text.matchAll(/CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?(\w+)"?/gi)].map((match) => match[1]);
        });
      expect(created).toEqual(expect.arrayContaining(['resolutions', 'dispatches', 'spent_nonces']));
      const listed: readonly string[] = [...RELEASE_TABLES, ...OWNER_ONLY_TABLES];
      expect(created.filter((table) => !listed.includes(table))).toEqual([]);
    });

    it('the grant list is this release\'s four tables, and the owner-only list is empty', () => {
      expect([...RELEASE_TABLES].sort()).toEqual(['_migrations', 'dispatches', 'resolutions', 'spent_nonces']);
      expect(OWNER_ONLY_TABLES).toEqual([]);
    });
  });
});
