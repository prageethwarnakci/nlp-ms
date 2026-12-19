/**
 * Unit Test: how `setup aws` in scripts/crossplane.nu (run by `main apply crossplane --provider aws`) hands the AWS
 * credentials to kubectl (GitHub issue #501, same pattern as #426).
 *
 * The aws-creds Secret used to be created with `--from-literal accessKeyID=<id>` and
 * `--from-literal secretAccessKey=<secret>` next to `--from-file creds=./aws-creds.conf`, which put both values in
 * kubectl's argv (readable with `ps` or /proc/<pid>/cmdline by other users on the host). The only key anything reads
 * is `creds`: the Crossplane ClusterProviderConfig that `apply providerconfig` writes for aws has
 * secretRef.key = creds, and no other file in the repo reads accessKeyID or secretAccessKey. So the Secret is created
 * from the credentials file alone and no secret value is in any kubectl argument.
 *
 * GitHub issue #527 (found in the review of #522) covers the two files the script writes. aws-creds.conf and .env were
 * created world-readable (umask 022), aws-creds.conf was never deleted once the Secret existed, every run appended the
 * same lines to .env, and a run with the secret key missing had already put the access key id into .env before it
 * failed. Now both are created with mode 0600, aws-creds.conf is removed as soon as kubectl has read it (also when
 * kubectl fails), .env keys are replaced rather than appended (other .env lines stay), and both values are checked
 * before anything is written. The tests run under umask 022 and read the file the stub kubectl saw at call time.
 *
 * The real scripts/crossplane.nu runs in nushell, copied byte for byte into a sandbox project root next to an entry
 * script that sources it and calls `setup aws`. A stub `kubectl` first on PATH records every call and exits 0, so no
 * cluster is reached. The child process gets an explicit, minimal env, never this process's: both keys are made-up
 * fixtures, never real AWS credentials.
 *
 * nushell comes from devbox (devbox.json). The test finds `nu` on PATH or in this checkout's devbox profile; CI's unit
 * job runs after "Install Devbox". Without nushell the suite is skipped locally and fails in CI (CI is set), so CI can
 * never pass it silently.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, RECORDING_STUB, removeSuiteDir, writeExecutable } from '../ci/_helpers/bash-function';
import { findNu, runNu, type NuRun } from './_helpers/nlp-ms-nu';

const REPO_ROOT = path.join(__dirname, '../../..');
const NU = findNu();
// common.nu first, as nlp.nu sources it before crossplane.nu: `setup aws` uses its dotenv-set. umask 022 is the common
// default, the one under which a plain `save` makes a world-readable file.
const CROSSPLANE = { scripts: ['common.nu', 'crossplane.nu'], entryName: 'run.nu', entry: 'source scripts/common.nu\nsource scripts/crossplane.nu\n\nsetup aws\n', umask: '022' };

/**
 * The recording kubectl stub, which also saves what ./aws-creds.conf was at the moment kubectl ran (a copy of it and its
 * octal mode, next to the calls file), and exits with $STUB_KUBECTL_EXIT (default 0) so a test can make kubectl fail.
 */
const KUBECTL_STUB = RECORDING_STUB.replace(
  '\nline=',
  `\ncp aws-creds.conf "$STUB_CALLS.creds" 2>/dev/null\n(stat -c %a aws-creds.conf 2>/dev/null || stat -f %Lp aws-creds.conf) > "$STUB_CALLS.mode" 2>/dev/null\nline=`
).replace(/exit 0\n$/, 'exit "${STUB_KUBECTL_EXIT:-0}"\n');

const AWS_ACCESS_KEY_ID = 'AKIAFAKEFIXTURE501X';
const AWS_SECRET_ACCESS_KEY = 'fake-aws-secret-501/aaaa1111bbbb2222';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'crossplane-nu-aws-creds-tests'); // tmp/ is git-ignored
let suiteDir: string;

/** Run `setup aws` with `env` (and nothing else but PATH, HOME and LC_ALL) as its environment. */
const setupAws = (name: string, env: Record<string, string>, files?: Record<string, string>): NuRun =>
  runNu(NU as string, suiteDir, name, { ...CROSSPLANE, files }, env);

const KEYS = { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY };

/** A file the script left in (or never put in) the sandbox project root of case `name`, or undefined when absent. */
function sandboxFile(name: string, file: string): { content: string; mode: string } | undefined {
  const full = path.join(suiteDir, `case-${name}`, 'project', file);
  return fs.existsSync(full) ? { content: fs.readFileSync(full, 'utf-8'), mode: (fs.statSync(full).mode & 0o777).toString(8) } : undefined;
}

/** What the stub kubectl saw of ./aws-creds.conf when it ran (its content and octal mode, next to the calls file). */
const seenByKubectl = (name: string): { creds: string; mode: string } => ({
  creds: fs.readFileSync(path.join(suiteDir, `case-${name}`, 'calls.creds'), 'utf-8'),
  mode: fs.readFileSync(path.join(suiteDir, `case-${name}`, 'calls.mode'), 'utf-8').trim(),
});

/** The one `kubectl ... create secret generic aws-creds` call, after the tool name. */
function createAwsCreds(run: NuRun): string[] {
  const creates = run.calls.filter(([tool, ...args]) => tool === 'kubectl' && args.includes('create') && args.includes('aws-creds'));
  expect(creates).toHaveLength(1);
  return creates[0].slice(1);
}

beforeAll(() => {
  if (!NU) return;
  suiteDir = createSuiteDir(BASE_DIR);
  const stubs = path.join(suiteDir, 'stubs');
  fs.mkdirSync(stubs);
  writeExecutable(path.join(stubs, 'kubectl'), KUBECTL_STUB);
});

afterAll(() => {
  if (suiteDir) removeSuiteDir(suiteDir, BASE_DIR);
});

// Locally, without nushell, this and the suite below are skipped; in CI (CI is set) this fails instead.
test.skipIf(!NU && !process.env.CI)('nushell is available to run scripts/crossplane.nu (required in CI)', () => {
  expect(NU, 'nu not found on PATH or in .devbox/nix/profile/default/bin (devbox install)').toBeDefined();
});

describe.skipIf(!NU)('scripts/crossplane.nu: `setup aws` keeps the AWS credentials off kubectl argv (GitHub issue #501)', () => {
  test('1. both keys set: aws-creds is created from the credentials file only, with no --from-literal and no key value in any kubectl argument', () => {
    const run = setupAws('both-set', { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY });
    expect(run.status).toBe(0);

    const args = createAwsCreds(run);
    expect(args).toEqual(expect.arrayContaining(['--namespace', 'crossplane-system', 'secret', 'generic', 'aws-creds']));
    // Exactly the creds key the ClusterProviderConfig reads (secretRef.key = creds), from the file.
    expect(args).toContain('--from-file');
    expect(args[args.indexOf('--from-file') + 1]).toBe('creds=./aws-creds.conf');
    expect(args.filter((arg) => arg.startsWith('--from-literal'))).toEqual([]);

    const everyArgument = run.calls.flat().join('\n');
    expect(everyArgument).not.toContain(AWS_ACCESS_KEY_ID);
    expect(everyArgument).not.toContain(AWS_SECRET_ACCESS_KEY);
  });

  test('2. the file kubectl reads still carries both values in the [default] profile, and the script prints neither', () => {
    const run = setupAws('creds-file', KEYS);
    expect(run.status).toBe(0);
    const { creds } = seenByKubectl('creds-file');
    expect(creds).toContain('[default]');
    expect(creds).toContain(`aws_access_key_id = ${AWS_ACCESS_KEY_ID}`);
    expect(creds).toContain(`aws_secret_access_key = ${AWS_SECRET_ACCESS_KEY}`);
    expect(run.output).not.toContain(AWS_ACCESS_KEY_ID);
    expect(run.output).not.toContain(AWS_SECRET_ACCESS_KEY);
  });

  test('3. a key missing from the environment stops the script before any kubectl call (nothing is created from a half-filled file)', () => {
    const run = setupAws('no-secret-key', { AWS_ACCESS_KEY_ID });
    expect(run.status).not.toBe(0);
    expect(run.calls.filter(([tool]) => tool === 'kubectl')).toEqual([]);
  });
});

describe.skipIf(!NU)('scripts/crossplane.nu: `setup aws` writes aws-creds.conf and .env privately and tidily (GitHub issue #527)', () => {
  test('1. under umask 022 the credentials file kubectl reads and .env are both mode 0600', () => {
    expect(setupAws('modes', KEYS).status).toBe(0);
    expect(seenByKubectl('modes').mode).toBe('600');
    expect(sandboxFile('modes', '.env')?.mode).toBe('600');
  });

  test('2. an existing world-readable .env is tightened to 0600 and keeps its other lines', () => {
    const run = setupAws('existing-env', KEYS, { '.env': 'export OTHER=keep-me\n' });
    expect(run.status).toBe(0);
    const env = sandboxFile('existing-env', '.env');
    expect(env?.mode).toBe('600');
    expect(env?.content).toContain('export OTHER=keep-me\n');
  });

  test('3. aws-creds.conf is removed once kubectl has created the Secret', () => {
    expect(setupAws('removed', KEYS).status).toBe(0);
    expect(seenByKubectl('removed').creds).toContain(AWS_SECRET_ACCESS_KEY); // it existed while kubectl ran
    expect(sandboxFile('removed', 'aws-creds.conf')).toBeUndefined();
  });

  test('4. aws-creds.conf is removed when kubectl fails too, and the failure is still reported', () => {
    const run = setupAws('kubectl-fails', { ...KEYS, STUB_KUBECTL_EXIT: '1' });
    expect(run.status).not.toBe(0);
    expect(run.calls.filter(([tool]) => tool === 'kubectl')).toHaveLength(1);
    expect(sandboxFile('kubectl-fails', 'aws-creds.conf')).toBeUndefined();
  });

  test('5. running twice with new values leaves one line per key in .env, the new one, and the other lines untouched', () => {
    setupAws('twice', KEYS, { '.env': 'export BEFORE=1\nexport AWS_ACCESS_KEY_ID=old-id\nexport AFTER=2\n' });
    const second = setupAws('twice', { AWS_ACCESS_KEY_ID: 'AKIAFAKEFIXTURE527Y', AWS_SECRET_ACCESS_KEY: 'fake-aws-secret-527/second' });
    expect(second.status).toBe(0);
    const lines = (sandboxFile('twice', '.env')?.content ?? '').split('\n').filter(Boolean);
    expect(lines.filter((line) => line.startsWith('export AWS_ACCESS_KEY_ID='))).toEqual(['export AWS_ACCESS_KEY_ID=AKIAFAKEFIXTURE527Y']);
    expect(lines.filter((line) => line.startsWith('export AWS_SECRET_ACCESS_KEY='))).toEqual(['export AWS_SECRET_ACCESS_KEY=fake-aws-secret-527/second']);
    expect(lines).toEqual(expect.arrayContaining(['export BEFORE=1', 'export AFTER=2']));
    expect(lines).toHaveLength(4);
  });

  test.each([
    ['secret key missing', { AWS_ACCESS_KEY_ID }],
    ['access key id missing', { AWS_SECRET_ACCESS_KEY }],
    ['access key id empty', { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY }],
    ['secret key holds a line break', { AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: 'fake-527\nexport INJECTED=1' }],
  ])('6. %s: the script fails before it writes .env or aws-creds.conf, and prints no key value', (label, env) => {
    const name = `invalid-${label.replace(/\W+/g, '-')}`;
    const run = setupAws(name, env);
    expect(run.status).not.toBe(0);
    expect(sandboxFile(name, '.env')).toBeUndefined();
    expect(sandboxFile(name, 'aws-creds.conf')).toBeUndefined();
    expect(run.calls.filter(([tool]) => tool === 'kubectl')).toEqual([]);
    expect(run.output).not.toContain(AWS_ACCESS_KEY_ID);
    expect(run.output).not.toContain(AWS_SECRET_ACCESS_KEY);
    expect(run.output).not.toContain('INJECTED');
  });
});
