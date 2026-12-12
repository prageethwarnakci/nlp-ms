/**
 * Unit Test: how `create eks` and `create upcloud` in scripts/kubernetes.nu (run by `./nlp.nu create kubernetes aws` and
 * `./nlp.nu create kubernetes upcloud`) store the cloud credentials (GitHub issue #553, found in the review of #548; #527
 * fixed the same defects for `setup aws` in scripts/crossplane.nu).
 *
 * `create eks` appended AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and AWS_ACCOUNT_ID to .env with the process umask (a
 * world-readable file under the usual 022), added the same lines again on every run, wrote the access key id to .env before
 * it had asked for the secret key (so a run that failed there left a half-filled .env), and wrote aws-creds.conf (the same two
 * keys, world-readable too), which nothing removed. Nothing reads it either: `setup aws` in scripts/crossplane.nu, the only
 * reader of a file by that name, writes its own. `create upcloud` appended UPCLOUD_USERNAME and UPCLOUD_PASSWORD the same way.
 *
 * Now `create eks` reads and checks both AWS values first (each must be non-empty and a single line) and writes nothing if
 * either is unusable. Two empty values are the one exception: no key was given, so no key is stored, both variables are
 * written to .env with empty values (as it always did: this replaces a key an earlier run left there, which `source .env`
 * would otherwise put back over the credentials chosen now) and the run goes on with the credentials aws and eksctl already
 * have (an AWS profile, an SSO login: no key was given, so none is exported to them; the keys that were given are, see
 * kubernetes-nu-eks-aws-keys.test.ts, GitHub issue #577); exactly one empty value is refused. The credentials go into .env
 * through `dotenv-set` (scripts/common.nu): the file is always a new regular file of mode 0600, created empty and set to 0600
 * before any secret is written, and the line for a key is replaced, not repeated. No aws-creds.conf is written at all.
 * .env stays after a later step fails: it is where these scripts keep the credentials for the user to `source`, and it is
 * 0600 whenever it holds one.
 *
 * The real nlp.nu and every script under scripts/ run in nushell, copied byte for byte into a sandbox project root, so the
 * order in which nlp.nu sources the scripts is the real one (kubernetes.nu calls a helper of common.nu, which must be
 * sourced first). Stub `aws`, `eksctl`, `kubectl` and `upctl` first on PATH record every call; the stub `eksctl` also saves
 * what the project root held when it started the cluster (the long step). Every key and password is a made-up fixture.
 * A real `input` needs a terminal and `create upcloud` ends with a 5 minute `sleep`, so a test that has to get past them
 * shadows them: `create upcloud` answers every prompt with "" and does not sleep, and the tests of keys typed at the
 * prompts of `create eks` answer them with `answerPrompts`. Without a shadow, `input` fails, which the tests of a missing key use.
 *
 * nushell comes from devbox (devbox.json); see _helpers/nu-suite.ts.
 */

import { spawnSync } from 'node:child_process';
import { describe, expect, test } from 'vitest';
import { RECORDING_STUB } from '../ci/_helpers/bash-function';
import { answerPrompts, nlpNuProject } from './_helpers/nlp-ms-nu';
import { nuSuite } from './_helpers/nu-suite';

const ACCESS_KEY_ID = 'AKIAFAKEFIXTURE553X';
const SECRET_ACCESS_KEY = 'fake-aws-secret-553/aaaa1111bbbb2222';
/** The keys an earlier run left in .env, and the ones a shell holds from an earlier session, in the tests of two empty answers. */
const OLD_ACCESS_KEY_ID = 'AKIAOLDFIXTURE553Z';
const OLD_SECRET_ACCESS_KEY = 'fake-old-aws-secret-553/zzzz9999';
const SHELL_ACCESS_KEY_ID = 'AKIASHELLFIXTURE553';
const SHELL_SECRET_ACCESS_KEY = 'fake-shell-aws-secret-553';
const ACCOUNT_ID = '123456789012';
const OIDC_PROVIDER = 'oidc.eks.us-east-1.amazonaws.com/id/FAKEOIDC553';
const UPCLOUD = { UPCLOUD_USERNAME: 'fake-upcloud-user-553', UPCLOUD_PASSWORD: 'fake-upcloud-pass-553/cccc3333' };
const KEYS = { AWS_ACCESS_KEY_ID: ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY };

/** The recording stub with `tail` in place of its final `exit 0`. */
const withTail = (tail: string): string => RECORDING_STUB.replace(/exit 0\n$/, `${tail}\n`);

/** aws answers the two calls `create eks` makes (the account id, the OIDC issuer URL), and fails when STUB_AWS_FAIL is set. */
const AWS_STUB = withTail(`[ -n "$STUB_AWS_FAIL" ] && { echo 'aws: simulated failure' >&2; exit 1; }
case "$*" in
  *sts*) echo ${ACCOUNT_ID} ;;
  *describe-cluster*) echo https://${OIDC_PROVIDER} ;;
esac
exit 0`);

/**
 * eksctl saves what the project root held when it was asked to create the cluster, the step that takes minutes: the names in
 * it, and .env (a copy and its octal mode). It fails when STUB_EKSCTL_FAIL is set.
 */
const EKSCTL_STUB = withTail(`case "$*" in
  "create cluster"*)
    ls -A > "$STUB_CALLS.files"
    cp .env "$STUB_CALLS.env" 2>/dev/null
    (stat -c %a .env 2>/dev/null || stat -f %Lp .env) > "$STUB_CALLS.envmode" 2>/dev/null ;;
esac
[ -n "$STUB_EKSCTL_FAIL" ] && { echo 'eksctl: simulated failure' >&2; exit 1; }
exit 0`);

/** upctl fails on `kubernetes create` when STUB_UPCTL_FAIL is set (its `network create` is allowed to fail by the script). */
const UPCTL_STUB = withTail(`case "$*" in *"kubernetes create"*) [ -n "$STUB_UPCTL_FAIL" ] && exit 1 ;; esac
exit 0`);

const suite = nuSuite('kubernetes-nu-credential-files', { aws: AWS_STUB, eksctl: EKSCTL_STUB, kubectl: RECORDING_STUB, upctl: UPCTL_STUB });

/**
 * `./nlp.nu create kubernetes aws --name itest`, with `env` as its environment, `.env` pre-seeded with `existing` (none when
 * undefined) and `prelude` (see `answerPrompts`) in front of nlp.nu.
 */
const createEks = (name: string, env: Record<string, string>, existing?: string, prelude?: string) =>
  suite.run(name, nlpNuProject(['create', 'kubernetes', 'aws', '--name', 'itest'], { files: existing === undefined ? undefined : { '.env': existing } }, prelude), env);

/** `./nlp.nu create kubernetes upcloud --name itest`, with `sleep` shadowed and every prompt answered with "" (see the file header). */
const createUpcloud = (name: string, env: Record<string, string>, existing?: string) =>
  suite.run(
    name,
    nlpNuProject(['create', 'kubernetes', 'upcloud', '--name', 'itest'], { files: existing === undefined ? undefined : { '.env': existing } }, `def sleep [d: duration] {}\n${answerPrompts({})}`),
    env
  );

/** The non-empty lines of .env after the run ([] when there is no .env). */
const envLines = (name: string): string[] => (suite.file(name, '.env')?.content ?? '').split('\n').filter(Boolean);

/** The calls of the stub tool `tool` in the run. */
const callsOf = (run: { calls: string[][] }, tool: string): string[][] => run.calls.filter(([name]) => name === tool);

/**
 * The two AWS key variables of a POSIX shell that runs the content of a .env file (what `source .env` does with these
 * lines), as "<access key id>|<secret access key>" ("unset" for a variable that is not set). The shell starts with other keys
 * exported, as one that holds keys from an earlier session would, so the result shows what the content did to them.
 */
function keysAfterSourcing(envContent: string): string {
  const shell = spawnSync('/bin/sh', ['-c', 'eval "$1"; printf "%s|%s" "${AWS_ACCESS_KEY_ID-unset}" "${AWS_SECRET_ACCESS_KEY-unset}"', 'sh', envContent], {
    encoding: 'utf-8',
    env: { PATH: '/usr/bin:/bin', AWS_ACCESS_KEY_ID: SHELL_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: SHELL_SECRET_ACCESS_KEY },
  });
  return shell.stdout;
}

describe.skipIf(!suite.nu)('scripts/kubernetes.nu: `create eks` stores the AWS credentials privately (GitHub issue #553)', () => {
  test('1. both keys set: .env is mode 0600 under umask 022 and holds each AWS line once, the account id and the OIDC provider', () => {
    const run = createEks('modes', KEYS);
    expect(run.status).toBe(0);
    expect(suite.file('modes', '.env')?.mode).toBe('600');
    const lines = envLines('modes');
    expect(lines.filter((line) => line.includes('AWS_'))).toEqual([
      `export AWS_ACCESS_KEY_ID=${ACCESS_KEY_ID}`,
      `export AWS_SECRET_ACCESS_KEY=${SECRET_ACCESS_KEY}`,
      `export AWS_ACCOUNT_ID=${ACCOUNT_ID}`,
    ]);
    expect(lines).toContain(`export OIDC_PROVIDER=${OIDC_PROVIDER}`);
    expect(lines.filter((line) => line.startsWith('export KUBECONFIG'))).toHaveLength(2); // the non-secret lines the script appends first stay
  });

  test('2. no aws-creds.conf exists when eksctl starts the cluster or afterwards, and .env was already 0600 and held the keys by then', () => {
    expect(createEks('no-creds-file', KEYS).status).toBe(0);
    const atCreateCluster = suite.saved('no-creds-file', 'files') ?? '';
    expect(atCreateCluster).toContain('.env'); // the snapshot was taken
    expect(atCreateCluster).not.toContain('aws-creds.conf');
    expect(suite.names('no-creds-file')).not.toContain('aws-creds.conf');
    expect(suite.saved('no-creds-file', 'envmode')?.trim()).toBe('600');
    expect(suite.saved('no-creds-file', 'env')).toContain(`export AWS_SECRET_ACCESS_KEY=${SECRET_ACCESS_KEY}`);
  });

  test('3. an existing world-readable .env is tightened to 0600, its other lines stay and each old AWS line is replaced, not repeated', () => {
    const run = createEks('existing-env', KEYS, 'export OTHER=keep-me\nexport AWS_ACCESS_KEY_ID=old-id\nexport LAST=1\n');
    expect(run.status).toBe(0);
    expect(suite.file('existing-env', '.env')?.mode).toBe('600');
    const lines = envLines('existing-env');
    expect(lines.slice(0, 2)).toEqual(['export OTHER=keep-me', `export AWS_ACCESS_KEY_ID=${ACCESS_KEY_ID}`]); // replaced where it was
    expect(lines).toEqual(expect.arrayContaining(['export LAST=1']));
    expect(lines.filter((line) => line.startsWith('export AWS_ACCESS_KEY_ID='))).toHaveLength(1);
  });

  test('4. running it twice leaves one line per AWS key, the later values', () => {
    expect(createEks('twice', KEYS).status).toBe(0); // the first run must have worked, or the second one adds nothing to repeat
    const second = createEks('twice', { AWS_ACCESS_KEY_ID: 'AKIAFAKEFIXTURE553Y', AWS_SECRET_ACCESS_KEY: 'fake-aws-secret-553/second' });
    expect(second.status).toBe(0);
    const aws = envLines('twice').filter((line) => line.includes('AWS_'));
    expect(aws).toEqual(['export AWS_ACCESS_KEY_ID=AKIAFAKEFIXTURE553Y', 'export AWS_SECRET_ACCESS_KEY=fake-aws-secret-553/second', `export AWS_ACCOUNT_ID=${ACCOUNT_ID}`]);
    expect(suite.file('twice', '.env')?.mode).toBe('600');
  });

  test.each([
    ['secret key missing', { AWS_ACCESS_KEY_ID: ACCESS_KEY_ID }],
    ['access key id missing', { AWS_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY }],
    ['access key id empty', { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: SECRET_ACCESS_KEY }],
    ['secret key holds a line break', { AWS_ACCESS_KEY_ID: ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY: 'fake-553\nexport INJECTED=1' }],
  ])('5. %s: it fails before any AWS value reaches .env, calls neither aws nor eksctl, writes no credentials file and prints no value', (label, env) => {
    const name = `invalid-${label.replace(/\W+/g, '-')}`;
    const run = createEks(name, env);
    expect(run.status).not.toBe(0);
    expect(envLines(name).filter((line) => line.includes('AWS_') || line.includes('INJECTED'))).toEqual([]);
    expect(suite.names(name).filter((file) => file.includes('creds') || file.includes('.tmp'))).toEqual([]);
    expect([...callsOf(run, 'aws'), ...callsOf(run, 'eksctl')]).toEqual([]);
    expect(run.output).not.toContain(ACCESS_KEY_ID);
    expect(run.output).not.toContain(SECRET_ACCESS_KEY);
    expect(run.output).not.toContain('INJECTED');
  });

  test('6. when `aws sts` fails, .env keeps the two keys it already holds, at mode 0600, with no account id, no credentials file and no temp file', () => {
    const run = createEks('sts-fails', { ...KEYS, STUB_AWS_FAIL: '1' });
    expect(run.status).not.toBe(0);
    expect(suite.file('sts-fails', '.env')?.mode).toBe('600');
    expect(envLines('sts-fails').filter((line) => line.includes('AWS_'))).toEqual([`export AWS_ACCESS_KEY_ID=${ACCESS_KEY_ID}`, `export AWS_SECRET_ACCESS_KEY=${SECRET_ACCESS_KEY}`]);
    expect(suite.names('sts-fails').filter((file) => file.includes('creds') || file.includes('.tmp'))).toEqual([]);
    expect(callsOf(run, 'eksctl')).toEqual([]);
  });

  test('7. keys typed at the prompts, not set in the environment, are stored like keys from the environment: .env mode 0600, one line each', () => {
    const typed = answerPrompts({ Secret: 'fake-secret-typed-553', 'Access Key ID': 'AKIATYPEDFIXTURE553' });
    const run = createEks('typed', {}, undefined, typed);
    expect(run.status).toBe(0);
    expect(suite.file('typed', '.env')?.mode).toBe('600');
    expect(envLines('typed').filter((line) => line.includes('AWS_'))).toEqual([
      'export AWS_ACCESS_KEY_ID=AKIATYPEDFIXTURE553',
      'export AWS_SECRET_ACCESS_KEY=fake-secret-typed-553',
      `export AWS_ACCOUNT_ID=${ACCOUNT_ID}`,
    ]);
    expect(suite.names('typed').filter((file) => file.includes('creds'))).toEqual([]);
  });

  test.each([
    ['Enter at both prompts', {}, answerPrompts({})],
    ['only blanks typed at both prompts', {}, answerPrompts({ Secret: '  ', 'Access Key ID': ' ' })],
    ['both variables set but empty', { AWS_ACCESS_KEY_ID: '', AWS_SECRET_ACCESS_KEY: '' }, undefined],
  ])('8. %s: no key was given, so .env gets both key variables with empty values (also when blanks were typed) and the run goes on with the credentials aws and eksctl already have', (label, env, prompts) => {
    const name = `ambient-${label.replace(/\W+/g, '-')}`;
    const run = createEks(name, env, undefined, prompts);
    expect(run.status).toBe(0);
    expect(envLines(name).filter((line) => line.includes('AWS_'))).toEqual(['export AWS_ACCESS_KEY_ID=', 'export AWS_SECRET_ACCESS_KEY=', `export AWS_ACCOUNT_ID=${ACCOUNT_ID}`]);
    expect(suite.file(name, '.env')?.mode).toBe('600');
    expect(callsOf(run, 'aws').length).toBeGreaterThan(0);
    expect(callsOf(run, 'eksctl')).toHaveLength(3); // the cluster, the add-on, the OIDC provider
    expect(suite.names(name).filter((file) => file.includes('creds') || file.includes('.tmp'))).toEqual([]);
  });

  test('8c. keys an earlier run left in .env are replaced by empty values, once each, so sourcing .env clears them instead of putting them back over the credentials chosen now', () => {
    const existing = `export OTHER=keep-me\nexport AWS_ACCESS_KEY_ID=${OLD_ACCESS_KEY_ID}\nexport LAST=1\nexport AWS_SECRET_ACCESS_KEY=${OLD_SECRET_ACCESS_KEY}\n`;
    expect(keysAfterSourcing(existing)).toBe(`${OLD_ACCESS_KEY_ID}|${OLD_SECRET_ACCESS_KEY}`); // control: the .env of the earlier run puts its keys in the shell
    const run = createEks('stale-keys', {}, existing, answerPrompts({}));
    expect(run.status).toBe(0);
    const env = suite.file('stale-keys', '.env');
    const lines = envLines('stale-keys');
    expect(lines.filter((line) => line.startsWith('export AWS_ACCESS_KEY_ID='))).toEqual(['export AWS_ACCESS_KEY_ID=']); // (a) once each, empty
    expect(lines.filter((line) => line.startsWith('export AWS_SECRET_ACCESS_KEY='))).toEqual(['export AWS_SECRET_ACCESS_KEY=']);
    expect(lines).toEqual(expect.arrayContaining(['export OTHER=keep-me', 'export LAST=1'])); // the other lines stay
    expect(env?.mode).toBe('600'); // (b) a world-readable .env is tightened
    expect(keysAfterSourcing(env?.content ?? '')).toBe('|'); // (c) both variables empty, not the old keys and not unset
    expect(`${env?.content}${run.output}`).not.toContain(OLD_ACCESS_KEY_ID);
    expect(`${env?.content}${run.output}`).not.toContain(OLD_SECRET_ACCESS_KEY);
  });

  test.each([
    ['access key id typed, secret key left empty', answerPrompts({ 'Access Key ID': ACCESS_KEY_ID }), 'AWS_SECRET_ACCESS_KEY'],
    ['secret key typed, access key id left empty', answerPrompts({ Secret: SECRET_ACCESS_KEY }), 'AWS_ACCESS_KEY_ID'],
  ])('8b. %s: one key without the other is refused, naming the empty one, before anything reaches .env, and neither aws nor eksctl runs', (label, prompts, empty) => {
    const name = `half-${label.replace(/\W+/g, '-')}`;
    const run = createEks(name, {}, undefined, prompts);
    expect(run.status).not.toBe(0);
    expect(run.output).toContain(`${empty} must not be empty`);
    expect(envLines(name).filter((line) => line.includes('AWS_'))).toEqual([]);
    expect([...callsOf(run, 'aws'), ...callsOf(run, 'eksctl')]).toEqual([]);
    expect(run.output).not.toContain(ACCESS_KEY_ID);
    expect(run.output).not.toContain(SECRET_ACCESS_KEY);
  });

  test('9. when eksctl fails, .env stays mode 0600 with the three AWS lines and there is no credentials file', () => {
    const run = createEks('eksctl-fails', { ...KEYS, STUB_EKSCTL_FAIL: '1' });
    expect(run.status).not.toBe(0);
    expect(callsOf(run, 'eksctl')).toHaveLength(1);
    expect(suite.file('eksctl-fails', '.env')?.mode).toBe('600');
    expect(envLines('eksctl-fails').filter((line) => line.includes('AWS_'))).toHaveLength(3);
    expect(suite.names('eksctl-fails').filter((file) => file.includes('creds') || file.includes('.tmp'))).toEqual([]);
  });
});

describe.skipIf(!suite.nu)('scripts/kubernetes.nu: `create upcloud` stores the UpCloud credentials privately (GitHub issue #553)', () => {
  test('1. credentials in the environment: .env is mode 0600 and holds the username and the password once each', () => {
    const run = createUpcloud('modes', UPCLOUD);
    expect(run.status).toBe(0);
    expect(callsOf(run, 'upctl').length).toBeGreaterThan(1); // it went on to create the cluster
    expect(suite.file('modes', '.env')?.mode).toBe('600');
    expect(envLines('modes').filter((line) => line.includes('UPCLOUD_'))).toEqual([`export UPCLOUD_USERNAME=${UPCLOUD.UPCLOUD_USERNAME}`, `export UPCLOUD_PASSWORD=${UPCLOUD.UPCLOUD_PASSWORD}`]);
    expect(run.output).not.toContain(UPCLOUD.UPCLOUD_PASSWORD);
  });

  test('2. an existing world-readable .env is tightened to 0600, its other lines stay and the old password line is replaced', () => {
    const run = createUpcloud('existing-env', UPCLOUD, 'export OTHER=keep-me\nexport UPCLOUD_PASSWORD=old-password\n');
    expect(run.status).toBe(0);
    expect(suite.file('existing-env', '.env')?.mode).toBe('600');
    const lines = envLines('existing-env');
    expect(lines[0]).toBe('export OTHER=keep-me');
    expect(lines.filter((line) => line.startsWith('export UPCLOUD_PASSWORD='))).toEqual([`export UPCLOUD_PASSWORD=${UPCLOUD.UPCLOUD_PASSWORD}`]);
  });

  test('3. when upctl fails, .env stays mode 0600 with the credentials and no temp file is left', () => {
    const run = createUpcloud('upctl-fails', { ...UPCLOUD, STUB_UPCTL_FAIL: '1' });
    expect(run.status).not.toBe(0);
    expect(suite.file('upctl-fails', '.env')?.mode).toBe('600');
    expect(envLines('upctl-fails').filter((line) => line.includes('UPCLOUD_'))).toHaveLength(2);
    expect(suite.names('upctl-fails').filter((file) => file.includes('.tmp'))).toEqual([]);
  });
});
