/**
 * Unit Tests: Standalone migration-runner CLI (CR-009 group 6.6)
 *
 * migrate-cli.ts exports nothing — its `main()` is private and reachable only
 * through the `require.main === module` guard. Rather than change production
 * code to make it importable, these tests run the real entry point in a child
 * process and assert on its observable contract: exit code and stderr. That is
 * exactly what the Helm post-install/post-upgrade hook Job observes.
 *
 * Most cases need no running Postgres: they fail *before* or *at* the connection attempt, or run against a scripted pool. The
 * success path of the migrations is covered by the real-database tests in tests/unit/db/migrations.test.ts, which own
 * runMigrations directly. The audit database roles (GitHub #423) are the exception: their cases at the end of this file run the
 * CLI against a real Postgres (testcontainers), because what the Job does with them is privileges in that database.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { execFile } from 'node:child_process';
import * as path from 'node:path';
import { createPostgresPool } from '../../../src/db/client';

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const CLI = path.join('src', 'db', 'migrate-cli.ts');
const TS_NODE = ['-r', 'ts-node/register/transpile-only'];

/**
 * The only parent variables a spawned child may inherit.
 *
 * Determined empirically, not assumed: on macOS/Node 26 the CLI runs correctly
 * with a completely *empty* environment — `process.execPath` is absolute and
 * ts-node resolves from `cwd`, so not even PATH is strictly required. These
 * three are kept because they are the ordinary process essentials another
 * platform's toolchain shim may reach for, and none of them can carry a
 * credential.
 */
const CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR'] as const;

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Build the child environment from the allowlist above instead of copying
 * `process.env`. Two independent reasons, both load-bearing:
 *
 *  - Determinism: the parent may have POSTGRES_* set
 *    (tests/unit/setup/load-local-env.ts sources .env), and inheriting it would
 *    make these cases depend on the developer's local database config.
 *  - Credential hygiene: that same .env sourcing also puts *real* secrets into
 *    the test runner's environment — AI_PROVIDER_KEY, OPENAI_API_KEY, GitHub
 *    and proxy tokens among them. Copying `process.env` would hand every one of
 *    them to each child this file spawns.
 *
 * The 'child process environment' suite at the bottom of this file asserts the
 * second property against this exact function, so it stays a fact rather than a
 * comment nobody re-checks.
 */
function buildChildEnv(extraEnv: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...extraEnv };
}

/** Single spawn path for the whole file, so every child goes through buildChildEnv. */
function runNode(args: string[], extraEnv: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      args,
      { cwd: REPO_ROOT, env: buildChildEnv(extraEnv), timeout: 25_000 },
      (error, stdout, stderr) => {
        const code = error && typeof (error as { code?: unknown }).code === 'number'
          ? ((error as { code: number }).code)
          : error
            ? 1
            : 0;
        resolve({ code, stdout, stderr });
      }
    );
  });
}

function runCli(postgresEnv: Record<string, string> = {}): Promise<RunResult> {
  return runNode([...TS_NODE, CLI], postgresEnv);
}

/** A complete POSTGRES_* configuration that points at a port where nothing listens (the cases with a scripted pool never connect to it). */
const POSTGRES_ENV = {
  POSTGRES_HOST: '127.0.0.1',
  POSTGRES_PORT: '1',
  POSTGRES_DB: 'nlp_audit_trail',
  POSTGRES_USER: 'nlp_audit',
  POSTGRES_PASSWORD: 'secret',
};

describe('migrate-cli — invoked as a CLI', () => {
  test('exits 1 with the missing-variable name when POSTGRES_* is unconfigured', async () => {
    const result = await runCli();

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Missing required environment variable: POSTGRES_HOST');
    expect(result.stdout).toBe('');
  });

  test('exits 1 naming the specific missing variable, not just the first one checked', async () => {
    const result = await runCli({
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: '5432',
      POSTGRES_DB: 'nlp_audit_trail',
      POSTGRES_USER: 'nlp_audit',
      // POSTGRES_PASSWORD deliberately absent
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Missing required environment variable: POSTGRES_PASSWORD');
  });

  test('exits 1 with an actionable message on an invalid POSTGRES_PORT', async () => {
    const result = await runCli({
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: 'not-a-number',
      POSTGRES_DB: 'nlp_audit_trail',
      POSTGRES_USER: 'nlp_audit',
      POSTGRES_PASSWORD: 'secret',
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Invalid POSTGRES_PORT');
    expect(result.stderr).toContain('not-a-number');
  });

  // MIGRATE_DATABASE_WAIT_SECONDS=0 turns the wait off (GitHub #662): the CLI makes no check of its own and fails on the first refused
  // connection, with the error and stack it reported before the wait existed. Without it the case would wait out the 240 s default.
  test('with the wait turned off, exits 1 on the first refused connection and surfaces the connection error', async () => {
    const result = await runCli({ ...POSTGRES_ENV, MIGRATE_DATABASE_WAIT_SECONDS: '0' });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('ECONNREFUSED');
    // Reaching runMigrations proves config -> pool -> migration-runner wiring
    // held, and that the migrations/ directory resolved (a bad path would fail
    // with ENOENT here instead).
    expect(result.stderr).toContain('runMigrations');
    expect(result.stderr).not.toContain('[MigrateCLI]');
    expect(result.stdout).toBe('');
  });

  test('writes diagnostics to stderr, never stdout — the Job log stays parseable', async () => {
    const result = await runCli();

    expect(result.stdout).toBe('');
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  test('reports a stack trace, not a bare message, so a failed hook Job is diagnosable', async () => {
    const result = await runCli();

    expect(result.stderr).toMatch(/\n\s+at /);
  });
}, 60_000);

// GitHub #662 (OpenSpec change migrate-cli-wait-for-database): before it applies a migration the CLI waits for the database, for at
// most MIGRATE_DATABASE_WAIT_SECONDS. The loop itself is tested with a fake clock in wait-for-database.test.ts; these cases pin what the
// Job sees: the budget is read first and strictly, and a database that never answers fails at the budget with the cause in stderr.
describe('migrate-cli — MIGRATE_DATABASE_WAIT_SECONDS', () => {
  test.each(['abc', '-1', '2.5', '3601'])(
    'refuses %s before it connects, naming the variable and the value, even with POSTGRES_* unset',
    async (value) => {
      const result = await runCli({ MIGRATE_DATABASE_WAIT_SECONDS: value });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('MIGRATE_DATABASE_WAIT_SECONDS');
      expect(result.stderr).toContain(`"${value}"`);
      // The budget is read before anything else: the missing POSTGRES_HOST is not what the Job reports.
      expect(result.stderr).not.toContain('Missing required environment variable');
      expect(result.stdout).toBe('');
    }
  );

  test('refuses a bad budget before it connects, with a complete configuration too: no wait line, no connection error', async () => {
    const result = await runCli({ ...POSTGRES_ENV, MIGRATE_DATABASE_WAIT_SECONDS: 'abc' });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('MIGRATE_DATABASE_WAIT_SECONDS');
    expect(result.stderr).not.toContain('ECONNREFUSED');
    expect(result.stderr).not.toContain('[MigrateCLI]');
  });

  test('a budget of 2 s against nothing listening: waits and says so, then exits 1 with the budget and the last error, stdout empty', async () => {
    const started = Date.now();
    const result = await runCli({ ...POSTGRES_ENV, MIGRATE_DATABASE_WAIT_SECONDS: '2' });
    const elapsedMs = Date.now() - started;

    expect(result.code).toBe(1);
    expect(elapsedMs).toBeLessThan(10_000);
    expect(result.stdout).toBe('');

    // One WARN line per wait: the check number, the seconds waited so far, the budget and the socket code.
    const waitLines = result.stderr.split('\n').filter((line) => line.includes('[MigrateCLI]'));
    expect(waitLines.length).toBeGreaterThanOrEqual(1);
    for (const line of waitLines) {
      expect(line).toContain('WARN');
      expect(line).toContain('"code":"ECONNREFUSED"');
      expect(line).toContain('"budgetSeconds":2');
      expect(line).toMatch(/"check":\d+/);
      expect(line).toMatch(/"waitedSeconds":\d+/);
    }

    // The final message: the budget and the last error.
    expect(result.stderr).toMatch(/within 2 seconds/);
    expect(result.stderr).toContain('ECONNREFUSED');
    expect(result.stderr).not.toContain('secret');
  });
}, 60_000);

// The same CLI, unchanged, against a scripted pool (helpers/scripted-pg-pool-preload.ts): no database and no socket, so the whole flow of main()
// can be seen: the check, the wait, and the migrations after it. The preload ends its stderr with `FAKE_PG select1=<n> migrations=<n>`, the number
// of SELECT 1 checks and of migration files whose SQL was run.
describe('migrate-cli — the flow of main() against a scripted pool', () => {
  const PRELOAD = path.join('tests', 'unit', 'db', 'helpers', 'scripted-pg-pool-preload.ts');
  const runScripted = (env: Record<string, string>) => runNode([...TS_NODE, '-r', `./${PRELOAD}`, CLI], { ...POSTGRES_ENV, ...env });
  const counts = (stderr: string) => /FAKE_PG select1=(\d+) migrations=(\d+)/.exec(stderr)?.slice(1).map(Number);
  const waitLines = (stderr: string) => stderr.split('\n').filter((line) => line.includes('[MigrateCLI]'));

  test('a database that is up: one check, the migrations are applied once, no wait line, exit 0', async () => {
    const result = await runScripted({});

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Migrations applied');
    expect(waitLines(result.stderr)).toEqual([]);
    expect(counts(result.stderr)).toEqual([1, 6]);
  });

  test('a database that refuses twice and then accepts: two wait lines, then the migrations are applied once, exit 0', async () => {
    const result = await runScripted({ FAKE_PG_REFUSALS: '2' });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Migrations applied');
    expect(waitLines(result.stderr)).toHaveLength(2);
    expect(waitLines(result.stderr).join('\n')).toContain('"code":"ECONNREFUSED"');
    expect(counts(result.stderr)).toEqual([3, 6]);
  });

  test('the wait turned off makes no check of its own: no SELECT 1, the migrations are applied', async () => {
    const result = await runScripted({ MIGRATE_DATABASE_WAIT_SECONDS: '0' });

    expect(result.code).toBe(0);
    expect(waitLines(result.stderr)).toEqual([]);
    expect(counts(result.stderr)).toEqual([0, 6]);
  });

  test('a database that never accepts within the budget: no migration is run, exit 1 with the budget', async () => {
    const result = await runScripted({ FAKE_PG_REFUSALS: '1000', MIGRATE_DATABASE_WAIT_SECONDS: '2' });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/within 2 seconds/);
    expect(counts(result.stderr)?.[1]).toBe(0);
  });

  // The migration is rolled back by runMigrations (migrations.test.ts); what is pinned here is that the CLI does not run it again, and does not wait.
  test.each([
    ['a database that is up', '0', 0],
    ['a database that accepted after one refusal', '1', 1],
  ])('a failing migration is not retried (%s): one SELECT 1 per refusal plus one, the migration run once, exit 1, stdout empty', async (_label, refusals, waits) => {
    const result = await runScripted({ FAKE_PG_REFUSALS: refusals, FAKE_PG_FAIL_MIGRATION: '1' });

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('failed and was rolled back');
    expect(result.stderr).toContain('001_create_resolutions_table.sql');
    expect(waitLines(result.stderr)).toHaveLength(waits);
    expect(counts(result.stderr)).toEqual([waits + 1, 1]);
  });
}, 60_000);

describe('migrate-cli — imported as a module', () => {
  test('the require.main guard means importing it runs no migrations and does not exit', async () => {
    // The guard is what lets audit-retention-worker.ts and this CLI share
    // ../db/migrate without either one's import triggering the other's run.
    const result = await runNode([
      ...TS_NODE,
      '-e',
      "require('./src/db/migrate-cli.ts'); process.stdout.write('imported-without-running');",
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('imported-without-running');
    expect(result.stderr).toBe('');
  });
}, 60_000);

// GitHub #423 (OpenSpec change least-privilege-spent-nonces, design D4): the roles the chart names in AUDIT_DB_SERVER_ROLE and
// AUDIT_DB_RETENTION_ROLE. A name that cannot work fails before anything is changed.
describe('migrate-cli — audit database role names', () => {
  const PRELOAD = path.join('tests', 'unit', 'db', 'helpers', 'scripted-pg-pool-preload.ts');
  const runScripted = (env: Record<string, string>) => runNode([...TS_NODE, '-r', `./${PRELOAD}`, CLI], { ...POSTGRES_ENV, ...env });

  test.each([
    ['an empty server role', { AUDIT_DB_SERVER_ROLE: '' }],
    ['an empty retention role', { AUDIT_DB_SERVER_ROLE: 'nlp_ms_server', AUDIT_DB_RETENTION_ROLE: '' }],
    ['the retention role without the server role', { AUDIT_DB_RETENTION_ROLE: 'nlp_ms_retention' }],
    ['the same name twice', { AUDIT_DB_SERVER_ROLE: 'nlp_ms_server', AUDIT_DB_RETENTION_ROLE: 'nlp_ms_server' }],
    ['PUBLIC', { AUDIT_DB_SERVER_ROLE: 'PUBLIC' }],
    ['a pg_ name', { AUDIT_DB_SERVER_ROLE: 'nlp_ms_server', AUDIT_DB_RETENTION_ROLE: 'pg_write_all_data' }],
  ])('refuses %s before it connects: exit 1, no migration run, the variable named', async (_label, roles) => {
    const result = await runScripted(roles);

    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/AUDIT_DB_(SERVER|RETENTION)_ROLE/);
    expect(result.stderr).toContain('FAKE_PG select1=0 migrations=0');
    expect(result.stdout).toBe('');
  });

  test('with no role configured, the Job says that one credential can delete spent nonces, and grants nothing', async () => {
    const result = await runScripted({});

    expect(result.code).toBe(0);
    expect(result.stderr).toContain('WARN [AuditRoles]');
    expect(result.stderr).toContain('can delete spent nonces');
  });
}, 60_000);

describe('migrate-cli — audit database roles against a real Postgres', () => {
  const OWNER = 'nlp_audit';
  const OWNER_PASSWORD = 'owner-fixture-secret';
  let container: StartedPostgreSqlContainer;
  let env: Record<string, string>;

  async function query(sql: string, database = container.getDatabase()) {
    const pool = createPostgresPool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database,
      user: container.getUsername(),
      password: container.getPassword(),
    });
    try {
      return await pool.query(sql);
    } finally {
      await pool.end();
    }
  }
  const run = (roles: Record<string, string>, wait = '10') => runCli({ ...env, MIGRATE_DATABASE_WAIT_SECONDS: wait, ...roles });
  const holds = async (role: string, privilege: string) =>
    (await query(`SELECT has_table_privilege('${role}', 'public.spent_nonces', '${privilege}') AS held`, 'audit_cli')).rows[0].held as boolean;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await query(`CREATE ROLE ${OWNER} LOGIN PASSWORD '${OWNER_PASSWORD}'`);
    await query('CREATE ROLE nlp_ms_server LOGIN');
    await query('CREATE ROLE nlp_ms_retention LOGIN');
    await query('CREATE ROLE too_powerful LOGIN SUPERUSER CREATEDB');
    await query(`CREATE DATABASE audit_cli OWNER ${OWNER}`);
    env = {
      POSTGRES_HOST: container.getHost(),
      POSTGRES_PORT: String(container.getMappedPort(5432)),
      POSTGRES_DB: 'audit_cli',
      POSTGRES_USER: OWNER,
      POSTGRES_PASSWORD: OWNER_PASSWORD,
    };
  }, 120_000);

  afterAll(async () => {
    await container?.stop();
  });

  test('a role equal to the connected role fails before a migration runs', async () => {
    const result = await run({ AUDIT_DB_SERVER_ROLE: OWNER });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(OWNER);
    expect((await query("SELECT to_regclass('public._migrations') AS found", 'audit_cli')).rows[0].found).toBeNull();
  });

  test('a role that never appears: exit 1 naming the role and the budget, after the migrations', async () => {
    const result = await run({ AUDIT_DB_SERVER_ROLE: 'nlp_ms_never' }, '1');

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('nlp_ms_never');
    expect(result.stderr).toContain('1 second');
    expect(result.stderr).not.toContain(OWNER_PASSWORD);
  });

  test('a role with too much: exit 1, every violation named, nothing granted', async () => {
    const result = await run({ AUDIT_DB_SERVER_ROLE: 'too_powerful' });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('superuser');
    expect(result.stderr).toContain('CREATEDB');
    expect(result.stderr).not.toContain(OWNER_PASSWORD);
    expect(await holds('nlp_ms_server', 'INSERT')).toBe(false);
  });

  test('both roles: exit 0, the privileges granted, no credential in the output', async () => {
    const result = await run({ AUDIT_DB_SERVER_ROLE: 'nlp_ms_server', AUDIT_DB_RETENTION_ROLE: 'nlp_ms_retention' });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Audit database roles');
    expect(result.stdout + result.stderr).not.toContain(OWNER_PASSWORD);
    expect(await holds('nlp_ms_server', 'INSERT')).toBe(true);
    expect(await holds('nlp_ms_server', 'DELETE')).toBe(false);
    expect(await holds('nlp_ms_retention', 'SELECT')).toBe(false);
    expect(result.stderr).not.toContain('nothing is enforced yet');
  });

  test('provision: exit 0, and the Job says that nothing is enforced yet', async () => {
    const result = await run({ AUDIT_DB_SERVER_ROLE: 'nlp_ms_server', AUDIT_DB_ROLES_PROVISION_ONLY: 'true' });

    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain('nothing is enforced yet');
  });

  test('neither variable: exit 0, and the run grants nothing to a role that had none', async () => {
    await query('CREATE ROLE bystander LOGIN');
    const result = await run({});

    expect(result.code, result.stderr).toBe(0);
    expect(await holds('bystander', 'INSERT')).toBe(false);
  });
}, 120_000);

// ---------------------------------------------------------------------------
// CR-001: these tests spawn real child processes from a runner whose
// environment holds real developer credentials (load-local-env.ts sources
// .env). buildChildEnv's allowlist is what keeps those out of the children —
// so assert it, rather than trusting the docstring above to stay accurate.
// ---------------------------------------------------------------------------

const SENTINEL_VAR = 'CR009_SENTINEL';
/** Names that look like a credential. POSTGRES_PASSWORD is the one exception:
 *  the tests supply it deliberately as a fixture value, it is not inherited. */
const CREDENTIAL_SHAPED = /KEY|TOKEN|SECRET|CREDENTIAL|PASSWORD|API/i;

describe('migrate-cli — child process environment', () => {
  // This is the suite whose whole point is environment hygiene, so it restores
  // what it mutates rather than unconditionally deleting: an inherited
  // CR009_SENTINEL keeps its original value. vitest runs afterAll even when a
  // test in the suite throws, which is what makes the restore unconditional.
  let priorSentinel: string | undefined;

  beforeAll(() => {
    priorSentinel = process.env[SENTINEL_VAR];
    process.env[SENTINEL_VAR] = 'leaked';
  });

  afterAll(() => {
    if (priorSentinel === undefined) {
      delete process.env[SENTINEL_VAR];
    } else {
      process.env[SENTINEL_VAR] = priorSentinel;
    }
  });

  test('a credential-shaped variable set in the parent is absent in the child', async () => {
    expect(process.env[SENTINEL_VAR]).toBe('leaked'); // the parent really does hold it

    const result = await runNode([
      ...TS_NODE,
      '-e',
      `process.stdout.write(String(process.env.${SENTINEL_VAR}));`,
    ]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe('undefined');
  });

  test('the child inherits nothing credential-shaped, only its POSTGRES fixture', async () => {
    const result = await runNode(
      [...TS_NODE, '-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)));'],
      { POSTGRES_HOST: '127.0.0.1', POSTGRES_PASSWORD: 'fixture-not-inherited' }
    );

    expect(result.code).toBe(0);
    const childKeys = JSON.parse(result.stdout) as string[];

    const leaked = childKeys.filter(
      (key) => CREDENTIAL_SHAPED.test(key) && key !== 'POSTGRES_PASSWORD'
    );
    expect(leaked).toEqual([]);

    // Named explicitly because these are the ones .env actually carries. Each
    // assertion is only meaningful when the parent holds that variable, which
    // is why the sentinel test above exists as the unconditional guarantee.
    for (const key of ['AI_PROVIDER_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN']) {
      expect(childKeys).not.toContain(key);
    }
  });

  test('everything the child does inherit is on the allowlist', async () => {
    const result = await runNode([...TS_NODE, '-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)));']);

    const childKeys = JSON.parse(result.stdout) as string[];
    const unexpected = childKeys.filter(
      // __CF_USER_TEXT_ENCODING is injected by macOS CoreFoundation into every
      // process regardless of the env passed to execFile — not an inheritance leak.
      (key) => !CHILD_ENV_ALLOWLIST.includes(key as (typeof CHILD_ENV_ALLOWLIST)[number])
        && key !== '__CF_USER_TEXT_ENCODING'
    );

    expect(unexpected).toEqual([]);
  });
}, 60_000);
