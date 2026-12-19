/**
 * Unit Test: IntegrationTest#kubectl returns '' when kubectl fails, IntegrationTest#kubectlStrict rejects (GitHub issue #634)
 *
 * tests/integration/helpers/test-base.ts: `IntegrationTest#kubectl(command)` runs `kubectl --kubeconfig=<file> <command>`
 * through execSync and, on ANY error, returns `error.stdout || ''`. A kubectl that failed (an unreachable API server, a
 * wrong kubeconfig, a denied request, a typo) therefore looks like an empty result, the value that `--ignore-not-found`
 * gives for a resource that does not exist, and a test that asserts absence by comparing the result with '' passes when
 * kubectl itself failed.
 *
 * `kubectlStrict(command)` runs the same command line and rejects when execSync throws (a non-zero exit, a signal, a
 * failure to start, output over the 1 MiB maxBuffer). The Error's message names the command, the reason (`exit status N`,
 * `signal S`, or the error code such as ENOBUFS) and kubectl's stderr, but not its stdout, which can be large or hold a
 * secret. `cause` is a summary (`status`, `signal`, `code`, the stderr as cut for the message, `stdoutLength`) and not the
 * error execSync threw, because a test runner prints a cause in full: the text of stdout is in neither. It resolves with
 * stdout otherwise, '' included (`--ignore-not-found` on a resource that does not exist).
 *
 * Pinned side by side, for the same commands: kubectl() as it is, and stays for the callers that rely on it; then
 * kubectlStrict(); then the command line both run.
 *
 * Why a fake `kubectl` first on PATH, and not a stub of child_process: what matters is what execSync does with a real
 * child's exit status, stderr and output size (an error that keeps the stdout read so far, and, for output over the
 * buffer, a truncated stdout, code ENOBUFS and no exit status). A stub would only test the error shape its author assumed.
 * The fake mirrors three behaviors of kubectl v1.36.1: a resource that does not exist (exit 1 with NotFound on stderr;
 * with --ignore-not-found, exit 0 and nothing printed) and an API server that cannot be reached (exit 1 even with
 * --ignore-not-found, checked against the real binary). Four more commands exercise what execSync does with a child: a
 * failure after some output, a failure that says nothing, a typo, and output over the buffer. No cluster is touched. The kubeconfig is a file that
 * parses and points nowhere, only because the constructor of IntegrationTest loads it (KubeConfig.loadFromDefault throws
 * on a file that is missing or does not parse).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { IntegrationTest } from '../../integration/helpers/test-base';
import { createSuiteDir, readStubCalls, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'integration-test-base-kubectl-test');

// What the fake writes to stderr, in kubectl's own words for each case (the real one adds a hint after the typo's first line).
const NOT_FOUND = 'Error from server (NotFound): configmaps "missing" not found';
const REFUSED = 'The connection to the server 127.0.0.1:1 was refused - did you specify the right host or port?';
const NO_SUCH_TYPE = `error: the server doesn't have a resource type "nosuchtype"`;
const UNKNOWN_COMMAND = 'error: unknown command "gett" for "kubectl"';

// The commands the fake knows: the words after `--kubeconfig=<file>`.
const GET_PRESENT = 'get configmap present -o name';
const GET_MISSING = 'get configmap missing';
const GET_MISSING_IGNORING_NOT_FOUND = `${GET_MISSING} --ignore-not-found`;
const GET_UNREACHABLE = 'get configmap unreachable';
const GET_UNREACHABLE_IGNORING_NOT_FOUND = `${GET_UNREACHABLE} --ignore-not-found`;
const GET_THEN_FAIL = 'get pods,nosuchtype';
const MISTYPED = 'gett configmap x';
const FAILS_SILENTLY = 'get silent';
const LOGS_HUGE = 'logs huge';

/** What `logs huge` writes: well over the 1 MiB (1,048,576 bytes) maxBuffer that execSync has by default. */
const HUGE_BYTES = 3_000_000;

/** `text` as one single-quoted word of the fake's bash script. */
function quote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

// The fake kubectl. It gets `--kubeconfig=<file>` first, then the helper's words. It records its arguments in the format of
// RECORDING_STUB (_helpers/bash-function.ts), then does what kubectl does for those words. Other words fail loudly (stdout
// and stderr both name them, exit 3), so that a mistyped command in a test cannot pass as an empty result.
const FAKE_KUBECTL = `#!/usr/bin/env bash
line=kubectl
for a in "$@"; do line+=$'\\037'"$a"; done
printf '%s\\n' "$line" >> "$STUB_CALLS"
shift
case "$*" in
  ${quote(GET_PRESENT)}) echo configmap/present ;;
  ${quote(GET_MISSING)}) echo ${quote(NOT_FOUND)} >&2; exit 1 ;;
  ${quote(GET_MISSING_IGNORING_NOT_FOUND)}) ;;
  ${quote(GET_UNREACHABLE)}|${quote(GET_UNREACHABLE_IGNORING_NOT_FOUND)}) echo ${quote(REFUSED)} >&2; exit 1 ;;
  ${quote(GET_THEN_FAIL)}) echo pod/one; echo ${quote(NO_SUCH_TYPE)} >&2; exit 1 ;;
  ${quote(MISTYPED)}) echo ${quote(UNKNOWN_COMMAND)} >&2; exit 1 ;;
  ${quote(FAILS_SILENTLY)}) exit 1 ;;
  ${quote(LOGS_HUGE)}) head -c ${HUGE_BYTES} /dev/zero | tr '\\0' x ;;
  *) msg="fake kubectl has no behavior for: $*"; echo "$msg"; echo "$msg" >&2; exit 3 ;;
esac
`;

const KUBECONFIG_YAML = `apiVersion: v1
kind: Config
clusters:
  - name: bogus
    cluster:
      server: http://127.0.0.1:1
users:
  - name: bogus
    user: {}
contexts:
  - name: bogus
    context:
      cluster: bogus
      user: bogus
current-context: bogus
`;

// Read at load time, before anything here can fail, so that afterAll always puts back what the process had.
const ENV_NAMES = ['PATH', 'KUBECONFIG', 'STUB_CALLS'];
const SAVED_ENV = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));

let suiteDir = '';
let kubeconfigFile = '';
let callsFile = '';
let integrationTest: IntegrationTest;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  fs.mkdirSync(path.join(suiteDir, 'bin'));
  writeExecutable(path.join(suiteDir, 'bin', 'kubectl'), FAKE_KUBECTL);
  kubeconfigFile = path.join(suiteDir, 'kubeconfig.yaml');
  fs.writeFileSync(kubeconfigFile, KUBECONFIG_YAML);
  callsFile = path.join(suiteDir, 'calls.log');

  process.env.PATH = `${path.join(suiteDir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`;
  process.env.KUBECONFIG = kubeconfigFile;
  process.env.STUB_CALLS = callsFile;
  // Built after the environment is set: the constructor loads the kubeconfig that KUBECONFIG names.
  integrationTest = new IntegrationTest();
});

afterAll(() => {
  for (const name of ENV_NAMES) {
    const saved = SAVED_ENV[name];
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
  removeSuiteDir(suiteDir, BASE_DIR);
});

/** The Error a promise rejects with. A promise that resolves, or rejects with something that is not an Error, fails the test. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`expected a rejection with an Error, got: ${String(error)}`, { cause: error });
  }
  throw new Error('expected the promise to reject, but it resolved');
}

/** The words of the one kubectl call that `run` makes (the first is --kubeconfig=<file>), read back from the fake's record. */
async function wordsOfTheCall(run: () => Promise<unknown>): Promise<string[]> {
  fs.rmSync(callsFile, { force: true });
  await run();
  const calls = readStubCalls(callsFile);
  expect(calls).toHaveLength(1);
  return calls[0].slice(1);
}

describe('IntegrationTest#kubectl: the helper as it is, which the callers that keep it rely on', () => {
  test('returns "" for a command that exits 1 with only stderr (a typo)', async () => {
    expect(await integrationTest.kubectl(MISTYPED)).toBe('');
  });

  test('returns the same "" for a missing resource and for an API server it could not reach, both with --ignore-not-found', async () => {
    const missing = await integrationTest.kubectl(GET_MISSING_IGNORING_NOT_FOUND);
    const unreachable = await integrationTest.kubectl(GET_UNREACHABLE_IGNORING_NOT_FOUND);

    expect({ missing, unreachable }).toEqual({ missing: '', unreachable: '' });
  });

  test('returns what a failing command printed before it failed, not ""', async () => {
    expect(await integrationTest.kubectl(GET_THEN_FAIL)).toBe('pod/one\n');
  });

  test('returns the text cut off at the 1 MiB buffer, with no error, for more output than that', async () => {
    const text = await integrationTest.kubectl(LOGS_HUGE);

    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThan(HUGE_BYTES);
  });
});

describe('IntegrationTest#kubectlNonBlocking: the words as a list, run without blocking, answering as kubectl() does', () => {
  test.each([
    ['the stdout of a command that succeeds', GET_PRESENT, 'configmap/present\n'],
    ['"" for a command that fails with only stderr', MISTYPED, ''],
    ['what a failing command printed before it failed', GET_THEN_FAIL, 'pod/one\n'],
  ])('resolves with %s', async (_name, command, expected) => {
    expect(await integrationTest.kubectlNonBlocking(command.split(' '))).toBe(expected);
  });
});

describe('IntegrationTest#kubectlStrict: the same command line, but a failure rejects', () => {
  test.each([
    ['the stdout of a command that succeeds, verbatim', GET_PRESENT, 'configmap/present\n'],
    [
      'the stdout of a command line that the shell evaluates, as callers end theirs with "&& echo <marker>"',
      `${GET_PRESENT} && echo done`,
      'configmap/present\ndone\n',
    ],
    [
      '"" for --ignore-not-found on a resource that does not exist (exit 0, nothing printed)',
      GET_MISSING_IGNORING_NOT_FOUND,
      '',
    ],
  ])('resolves with %s', async (_what, command, stdout) => {
    await expect(integrationTest.kubectlStrict(command)).resolves.toBe(stdout);
  });

  test.each([
    ['a resource that does not exist, read without --ignore-not-found', GET_MISSING, NOT_FOUND],
    ['an API server that cannot be reached, even with --ignore-not-found', GET_UNREACHABLE_IGNORING_NOT_FOUND, REFUSED],
    ['a command that printed before it failed', GET_THEN_FAIL, NO_SUCH_TYPE],
    ['a typo in the command', MISTYPED, UNKNOWN_COMMAND],
    ['a failing command that callers end with "&& echo <marker>" (the marker must not hide the failure)', `${GET_MISSING} && echo done`, NOT_FOUND],
  ])('rejects for %s (message: the command, exit status 1, stderr; cause: the status)', async (_what, command, stderr) => {
    const error = await rejection(integrationTest.kubectlStrict(command));

    expect(error.message).toContain(command);
    expect(error.message).toContain('exit status 1');
    expect(error.message).toContain(stderr);
    expect(error.cause).toMatchObject({ status: 1 });
  });

  test('rejects for a command that printed before it failed, and keeps the text of that stdout out of the message and the cause', async () => {
    const error = await rejection(integrationTest.kubectlStrict(GET_THEN_FAIL));

    expect(error.message).not.toContain('pod/one');
    // A test runner prints a cause in full, so the cause holds the length of stdout and not its text.
    expect(error.cause).toMatchObject({ stdoutLength: 'pod/one\n'.length });
    expect(JSON.stringify(error.cause)).not.toContain('pod/one');
  });

  test('says "(empty)" for the stderr of a failing command that wrote nothing to it', async () => {
    const error = await rejection(integrationTest.kubectlStrict(FAILS_SILENTLY));

    expect(error.message).toContain('exit status 1');
    expect(error.message).toContain('stderr: (empty)');
  });

  test('cuts a long command at 500 characters and a long stderr at 2000, in the message and on the cause', async () => {
    // A command the fake does not know: it answers `fake kubectl has no behavior for: <the words>` on stderr and exits 3, so
    // the stderr is as long as the command.
    const command = `${MISTYPED} ${'a'.repeat(2500)}`;
    const error = await rejection(integrationTest.kubectlStrict(command));
    const [commandPart, stderrPart] = error.message.split('\nstderr: ');

    expect(commandPart).toContain('exit status 3');
    expect(commandPart.endsWith(`${command.slice(0, 500)}…`)).toBe(true);
    expect(commandPart).not.toContain(command.slice(0, 501));
    expect(stderrPart).toHaveLength(2001);
    expect(stderrPart.endsWith('…')).toBe(true);
    expect(error.cause).toMatchObject({ stderr: stderrPart });
  });

  test('rejects for output over the 1 MiB buffer and names the signal and ENOBUFS, where kubectl() returns the cut-off text', async () => {
    const error = await rejection(integrationTest.kubectlStrict(LOGS_HUGE));

    expect(error.message).toContain(LOGS_HUGE);
    expect(error.message).toContain('signal SIGTERM, error code ENOBUFS');
    expect(error.cause).toMatchObject({ code: 'ENOBUFS' });
  });

  test('runs the same command line as kubectl(): --kubeconfig=<the KUBECONFIG file>, then the command words', async () => {
    const expected = [`--kubeconfig=${kubeconfigFile}`, ...GET_PRESENT.split(' ')];

    expect(await wordsOfTheCall(() => integrationTest.kubectl(GET_PRESENT))).toEqual(expected);
    expect(await wordsOfTheCall(() => integrationTest.kubectlStrict(GET_PRESENT))).toEqual(expected);
  });

  test('both methods work taken off the object and called alone, as kubectl() did before the runner was shared', async () => {
    const { kubectl, kubectlStrict } = integrationTest;

    expect(await kubectl(GET_PRESENT)).toBe('configmap/present\n');
    await expect(kubectlStrict(GET_PRESENT)).resolves.toBe('configmap/present\n');
  });
});
