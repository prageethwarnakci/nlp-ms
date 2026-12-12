/**
 * Unit Tests: Standalone migration-runner CLI (CR-009 group 6.6)
 *
 * migrate-cli.ts exports nothing — its `main()` is private and reachable only
 * through the `require.main === module` guard. Rather than change production
 * code to make it importable, these tests run the real entry point in a child
 * process and assert on its observable contract: exit code and stderr. That is
 * exactly what the Helm post-install/post-upgrade hook Job observes.
 *
 * No test needs a running Postgres. Every case here fails *before* or *at* the
 * connection attempt, which is the CLI's whole failure surface without a DB.
 * The success path (migrations actually applied) is covered by the real-database
 * tests in tests/unit/db/migrations.test.ts, which own runMigrations directly.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import * as path from 'node:path';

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

  test('exits 1 and surfaces the connection error when the database is unreachable', async () => {
    const result = await runCli({
      POSTGRES_HOST: '127.0.0.1',
      POSTGRES_PORT: '1', // nothing listens here
      POSTGRES_DB: 'nlp_audit_trail',
      POSTGRES_USER: 'nlp_audit',
      POSTGRES_PASSWORD: 'secret',
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('ECONNREFUSED');
    // Reaching runMigrations proves config -> pool -> migration-runner wiring
    // held, and that the migrations/ directory resolved (a bad path would fail
    // with ENOENT here instead).
    expect(result.stderr).toContain('runMigrations');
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
