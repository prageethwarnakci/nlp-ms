/**
 * GitHub issue #691: the kind of a failed kubectl call, as `executeKubectl` produces it from real child processes.
 *
 * A fake `kubectl`, a small Node script, is first on PATH. It prints what the test gives it to stderr and then exits with
 * the test's exit code, stays alive for a while (so that the timeout of the call kills it), or kills itself with SIGKILL
 * (a signal that Node did not send). The same cases run through both paths of the runner: `execFile` for a call without
 * stdin, whose error is Node's own, and `spawn` for a call with stdin, whose error the runner builds itself. For each, the
 * kind is the one of `kubectlFailureKind`, and the text of the error (`message`) is what the runner threw before the kind
 * existed. The handlers' own use of the kind is in kubectl-failure-kind-handlers.test.ts.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { executeKubectl, kubectlFailureKind } from '../../../src/tools/base';
import type { KubectlConfig } from '../../../src/tools/base';
import { kubectlGetResourceJson } from '../../../src/tools/kubectl-get-resource-json';

/** FAKE_STDERR is what it prints to stderr, FAKE_EXIT its exit code, FAKE_SLEEP_MS how long it stays alive (at most 3000), FAKE_KILL_SELF=1 makes it end itself with SIGKILL. */
const FAKE_KUBECTL_SOURCE = `#!${process.execPath}
const env = process.env;
if (env.FAKE_STDERR) process.stderr.write(env.FAKE_STDERR);
if (env.FAKE_KILL_SELF === '1') process.kill(process.pid, 'SIGKILL');
setTimeout(() => { process.exitCode = Number(env.FAKE_EXIT || 0); }, Math.min(Number(env.FAKE_SLEEP_MS || 0), 3000));
`;

const NOT_FOUND_FRAME = 'Error from server (NotFound): pods "x" not found\n';
const FORBIDDEN_FRAME = 'Error from server (Forbidden): pods "x" is forbidden: User "u" cannot get resource "pods"\n';

let root: string;
let savedPath: string | undefined;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kubectl-failure-kind-'));
  // A package.json beside the fake makes it a CommonJS script wherever os.tmpdir() is.
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"commonjs"}\n');
  fs.writeFileSync(path.join(root, 'kubectl'), FAKE_KUBECTL_SOURCE);
  fs.chmodSync(path.join(root, 'kubectl'), 0o755);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  savedPath = process.env.PATH;
  process.env.PATH = `${root}${path.delimiter}${savedPath ?? ''}`;
});

afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('FAKE_')) delete process.env[name];
  }
});

/** Tells the fake kubectl what to do: FAKE_<NAME> is set for each entry. */
function fake(settings: Record<string, string>): void {
  for (const [name, value] of Object.entries(settings)) process.env[`FAKE_${name}`] = value;
}

/** The error of a call that must fail. */
async function failureOf(config: KubectlConfig): Promise<Error> {
  try {
    await executeKubectl(['get', 'pod/x'], config);
  } catch (error) {
    return error as Error;
  }
  throw new Error('executeKubectl did not fail');
}

/** The two paths of the runner, and the text each one's error has for the stderr `stderr`. */
const PATHS = [
  { path: 'execFile (no stdin)', config: { timeout: 400 } as KubectlConfig, text: (stderr: string) => `Command failed: kubectl get pod/x\n${stderr}` },
  { path: 'spawn (with stdin)', config: { timeout: 400, stdin: 'apiVersion: v1\n' } as KubectlConfig, text: (stderr: string) => `kubectl command failed: ${stderr}` },
];

interface Scenario {
  label: string;
  /** What the fake kubectl does, and the stderr it prints (which is part of the text of the error). */
  fake: Record<string, string>;
  stderr: string;
  kind: string;
}

const SCENARIOS: Scenario[] = [
  { label: 'a NotFound frame, exit 1', fake: { EXIT: '1' }, stderr: NOT_FOUND_FRAME, kind: 'NotFound' },
  { label: 'a Forbidden frame, exit 1', fake: { EXIT: '1' }, stderr: FORBIDDEN_FRAME, kind: 'Forbidden' },
  { label: 'a frame of a reason that is not on the list', fake: { EXIT: '1' }, stderr: 'Error from server (Conflict): the object has been modified\n', kind: 'Other' },
  { label: 'kubectl outlives the timeout of the call', fake: { SLEEP_MS: '3000' }, stderr: '', kind: 'Timeout' },
  { label: 'kubectl outlives the timeout after it printed a NotFound frame (the timeout ended it)', fake: { SLEEP_MS: '3000' }, stderr: NOT_FOUND_FRAME, kind: 'Timeout' },
  { label: 'a signal that Node did not send ends kubectl (a signal alone is not a timeout)', fake: { KILL_SELF: '1', SLEEP_MS: '3000' }, stderr: '', kind: 'Other' },
  { label: 'a NotFound frame, then a signal that Node did not send ends kubectl', fake: { KILL_SELF: '1', SLEEP_MS: '3000' }, stderr: NOT_FOUND_FRAME, kind: 'Other' },
  { label: 'a Forbidden frame, then a signal that Node did not send ends kubectl', fake: { KILL_SELF: '1', SLEEP_MS: '3000' }, stderr: FORBIDDEN_FRAME, kind: 'Other' },
  { label: 'timeout and NotFound as words of a connection failure', fake: { EXIT: '1' }, stderr: 'Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout (NotFound)\n', kind: 'Other' },
  { label: 'a NotFound frame that does not start its line', fake: { EXIT: '1' }, stderr: 'error: see above: Error from server (NotFound): pods "x" not found\n', kind: 'Other' },
  { label: 'a NotFound frame after a frame of another reason', fake: { EXIT: '1' }, stderr: `Error from server (Conflict): changed\n${NOT_FOUND_FRAME}`, kind: 'Other' },
];

describe.each(PATHS)('executeKubectl, $path', ({ config, text }) => {
  it.each(SCENARIOS)('$label: the text of the error is as before', async ({ fake: settings, stderr }) => {
    fake({ ...settings, STDERR: stderr });

    expect((await failureOf(config)).message).toBe(text(stderr));
  });

  it.each(SCENARIOS)('$label: the kind is $kind', async ({ fake: settings, stderr, kind }) => {
    fake({ ...settings, STDERR: stderr });

    expect(kubectlFailureKind(await failureOf(config))).toBe(kind);
  });
});

describe('executeKubectl, the failures that no kubectl answer explains', () => {
  it('exit 0 with a frame on stderr (which the runner treats as a failure): the kind of the frame, the text as before', async () => {
    fake({ STDERR: FORBIDDEN_FRAME, EXIT: '0' });

    const error = await failureOf({});

    expect(kubectlFailureKind(error)).toBe('Forbidden');
    expect(error.message).toBe(`kubectl command failed: ${FORBIDDEN_FRAME}`);
  });

  it('exit 0 with a frame on stderr, with stdin: the same', async () => {
    fake({ STDERR: NOT_FOUND_FRAME, EXIT: '0' });

    const error = await failureOf({ stdin: 'x' });

    expect(kubectlFailureKind(error)).toBe('NotFound');
    expect(error.message).toBe(`kubectl command failed: ${NOT_FOUND_FRAME}`);
  });

  it('kubectl missing from PATH: Other, and the text as before', async () => {
    process.env.PATH = path.join(root, 'no-such-directory');

    const error = await failureOf({});

    expect(kubectlFailureKind(error)).toBe('Other');
    expect(error.message).toBe("kubectl binary not found. Please install kubectl and ensure it's in your PATH.");
  });
});

describe('a handler on the real runner', () => {
  it('kubectl_get_resource_json: a NotFound frame gives errorKind NotFound next to the text of the runner', async () => {
    fake({ STDERR: NOT_FOUND_FRAME, EXIT: '1' });
    const runnerText = `Command failed: kubectl get pod/x -o json\n${NOT_FOUND_FRAME}`;

    expect(await kubectlGetResourceJson.handler({ resource: 'pod/x' })).toStrictEqual({
      success: false,
      error: runnerText,
      errorKind: 'NotFound',
      message: `Failed to get pod/x as JSON: ${runnerText}`,
    });
  });
});
