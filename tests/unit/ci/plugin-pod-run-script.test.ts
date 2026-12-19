/**
 * Unit Test: runScriptInPluginPod names why a script left no output (GitHub issue #753)
 *
 * tests/integration/helpers/plugin-pod.ts: `runScriptInPluginPod` runs a Node script in the plugin pod through
 * `kubectl exec` and parses the JSON the script prints. It read the exec through IntegrationTest#kubectl(), which turns
 * every failure into '', so a script that died (an EPIPE nobody caught), a script that ended without printing and a
 * `kubectl exec` that failed all ended as "kubectl exec produced no output" (the chunked-body case of
 * plugin-body-limit.test.ts failed that way in 2 of 12 mirror runs, and nothing said why).
 *
 * It now runs the exec through kubectlStrict(), and the wrapper around the script reports what the script cannot:
 *  - a script that dies prints its error to stderr (scrubbed of the two tokens) and exits 1, so the rejection names the exit
 *    status and the error;
 *  - a script that ends with nothing printed (its promise never settled, so the process ended quietly with exit 0) prints a
 *    marker, so the rejection says that and the exit code;
 *  - an exec that fails (the stream cut, the pod gone) rejects with kubectl's exit status and stderr.
 *
 * The real helper, the real kubectlStrict() and the real wrapper run here. Only `kubectl` is a fake first on PATH: it does
 * what `kubectl exec ... -- <command>` does for a command that runs in the pod, which is to run the command (here, on this
 * machine, with the plugin's variables set) and give its output and exit status back, with kubectl's own "command terminated
 * with exit code N" line on stderr when it is not 0. No cluster is touched.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { IntegrationTest } from '../../integration/helpers/test-base';
import { runScriptInPluginPod } from '../../integration/helpers/plugin-pod';
import { createSuiteDir, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'plugin-pod-run-script-test');

const SERVER_TOKEN = 'server-secret-0f3a9c';
const WORKER_TOKEN = 'worker-secret-71be42';

// The fake kubectl gets `--kubeconfig=<file> exec -n <ns> deploy/<name> -- node -e <code>`: it runs what follows `--`.
// FAKE_EXEC_FAILURE makes `exec` itself fail before anything runs, FAKE_EXEC_SILENT makes it exit 0 with no output at all.
const FAKE_KUBECTL = `#!/usr/bin/env bash
shift
if [ -n "$FAKE_EXEC_FAILURE" ]; then echo "$FAKE_EXEC_FAILURE" >&2; exit 1; fi
if [ -n "$FAKE_EXEC_SILENT" ]; then exit 0; fi
while [ "$1" != "--" ]; do shift; done
shift
"$@"
status=$?
if [ "$status" -ne 0 ]; then echo "command terminated with exit code $status" >&2; fi
exit $status
`;

// A kubeconfig that parses and points nowhere, only because the constructor of IntegrationTest loads the file that KUBECONFIG names.
const KUBECONFIG = {
  apiVersion: 'v1',
  kind: 'Config',
  clusters: [{ name: 'bogus', cluster: { server: 'http://127.0.0.1:1' } }],
  users: [{ name: 'bogus', user: {} }],
  contexts: [{ name: 'bogus', context: { cluster: 'bogus', user: 'bogus' } }],
  'current-context': 'bogus',
};

let suiteDir = '';
let integrationTest: IntegrationTest;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  fs.mkdirSync(path.join(suiteDir, 'bin'));
  writeExecutable(path.join(suiteDir, 'bin', 'kubectl'), FAKE_KUBECTL);
  fs.writeFileSync(path.join(suiteDir, 'kubeconfig.json'), JSON.stringify(KUBECONFIG));
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

// Every test starts from the same environment and gives it back: a test that sets FAKE_EXEC_* or empties a token stubs it
// itself, and unstubAllEnvs() undoes that after the test.
beforeEach(() => {
  vi.stubEnv('PATH', `${path.join(suiteDir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`);
  vi.stubEnv('KUBECONFIG', path.join(suiteDir, 'kubeconfig.json'));
  vi.stubEnv('AGENTIC_TOOLS_SERVER_TOKEN', SERVER_TOKEN);
  vi.stubEnv('AGENTIC_TOOLS_WORKER_TOKEN', WORKER_TOKEN);
  integrationTest = new IntegrationTest();
});

afterEach(() => vi.unstubAllEnvs());

/** The Error a call rejects with; a call that resolves fails the test. */
const failure = (call: Promise<unknown>): Promise<Error> =>
  call.then(
    () => Promise.reject(new Error('expected the call to reject, but it resolved')),
    (error: Error) => error
  );

describe('runScriptInPluginPod: what a call that works returns does not change', () => {
  test('parses the JSON the script prints, and replaces both tokens in it with [token]', async () => {
    const answer = await runScriptInPluginPod<{ sum: number; server: string; worker: string }>(
      integrationTest,
      `process.stdout.write(JSON.stringify({ sum: 1 + 2, server: SERVER_TOKEN, worker: WORKER_TOKEN }));`,
      'a script that works',
      { tokens: ['server', 'worker'] }
    );

    expect(answer).toEqual({ sum: 3, server: '[token]', worker: '[token]' });
  });

  test('still reports a missing credential by the name of its variable', async () => {
    vi.stubEnv('AGENTIC_TOOLS_WORKER_TOKEN', '');

    const error = await failure(
      runScriptInPluginPod(integrationTest, `process.stdout.write('{}');`, 'needs the worker token', { tokens: ['worker'] })
    );

    expect(error.message).toContain('needs the worker token: the plugin pod has no AGENTIC_TOOLS_WORKER_TOKEN');
  });
});

describe('runScriptInPluginPod: a script that leaves no output says why', () => {
  test.each([
    ['a rejection nobody handles (an await that throws)', `await Promise.reject(new Error('boom ' + SERVER_TOKEN));`],
    [
      'an error nobody catches (an "error" event with no listener, as a write after the server closed)',
      `setTimeout(() => new (require('node:events'))().emit('error', new Error('boom ' + SERVER_TOKEN)), 1);
       await new Promise((resolve) => setTimeout(resolve, 1000));`,
    ],
  ])('rejects with the exit status and the error of %s, with the token replaced', async (_what, script) => {
    const error = await failure(runScriptInPluginPod(integrationTest, script, 'a script that dies'));

    expect(error.message).toContain('a script that dies: kubectl failed (exit status 1)');
    expect(error.message).toContain('boom [token]');
    expect(error.message).toContain('command terminated with exit code 1');
    expect(error.message).not.toContain(SERVER_TOKEN);
    expect(error.message).not.toContain('produced no output');
  });

  test('rejects with the exit code when the script ends without printing (a promise that never settles)', async () => {
    const error = await failure(runScriptInPluginPod(integrationTest, `await new Promise(() => {});`, 'a script that ends quietly'));

    expect(error.message).toContain('a script that ends quietly: the script ended with exit code 0 before it printed anything');
    expect(error.message).not.toContain('produced no output');
  });

  test('rejects with kubectl\'s exit status and stderr when the exec itself fails', async () => {
    vi.stubEnv('FAKE_EXEC_FAILURE', 'error: unable to upgrade connection: container not found ("nlp-ms-agentic-tools")');

    const error = await failure(runScriptInPluginPod(integrationTest, `process.stdout.write('{}');`, 'an exec that fails'));

    expect(error.message).toContain('an exec that fails: kubectl failed (exit status 1)');
    expect(error.message).toContain('unable to upgrade connection: container not found');
  });

  test('rejects with a message of its own when the exec exits 0 and nothing at all arrives', async () => {
    vi.stubEnv('FAKE_EXEC_SILENT', '1');

    const error = await failure(runScriptInPluginPod(integrationTest, `process.stdout.write('{}');`, 'an exec that says nothing'));

    expect(error.message).toContain('an exec that says nothing: kubectl exec exited 0 and printed nothing');
  });
});
