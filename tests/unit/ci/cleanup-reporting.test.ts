/**
 * Unit Test: the cleanup after a passing run says what it could not remove, and a kubeconfig link that leads nowhere is removed (GitHub #681)
 *
 * Two limits of the cleanup after a passing run of run-integration-tests.sh and of teardown-cluster.sh:
 *  - The runner's cleanup discarded the exit status of `kind delete` and `docker rmi` and logged the cluster and the images as removed whether or
 *    not the commands worked (and a failed `kind get clusters` was read as "no such cluster"). It must report a failure the way the teardown does,
 *    and stay non-fatal: a passing run still exits 0.
 *  - Both scripts tested the kubeconfig with `[[ -f ]]`, which follows a link and is false for one that leads nowhere, so a dangling
 *    ./kubeconfig-test.yaml survived. A link is removed as a link, whatever it leads to.
 *
 * The runner's own lines run (never a copy): its whole final `if` chain, from the passing-run branches to `exit $EXIT_CODE`, so what it logs,
 * what it leaves and the exit status are all seen. teardown-cluster.sh runs as a script. Both run with recording stubs of kind and docker first on
 * PATH (no cluster, image or kubeconfig of the developer is touched) and in a scratch directory. A link to a file that exists is removed as a link
 * with the file left alone: that is pinned for both scripts in cluster-identity-runner-steps.test.ts and cluster-identity-teardown.test.ts.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import {
  BASH,
  DEFAULT_IDENTITY,
  LIBRARY_PATH,
  RUNNER_PATH,
  Sandbox,
  TEARDOWN_PATH,
  USERS_LIBRARY_PATH,
  bashC,
  lay,
  type Layout,
  type Run,
} from './_helpers/cluster-identity-harness';

const RUNNER = fs.readFileSync(RUNNER_PATH, 'utf-8');
const TAIL_FROM = 'if [ $EXIT_CODE -eq 0 ] && [[ "$KEEP_CLUSTER" == "true" ]]; then';
const TAIL_TO = 'exit $EXIT_CODE';

/** The runner's final `if` chain, from its first branch through `exit $EXIT_CODE`: what a finished run does with the cluster. */
function runnerTail(): string {
  const from = RUNNER.indexOf(TAIL_FROM);
  const to = from < 0 ? -1 : RUNNER.indexOf(TAIL_TO, from);
  if (to < 0) throw new Error(`the runner has no chain from "${TAIL_FROM}" through "${TAIL_TO}"`);
  return RUNNER.slice(from, to + TAIL_TO.length);
}

/** The runner's log functions as plain echoes, and the two libraries it has sourced by then. */
const PREAMBLE = [
  ...['info', 'warn', 'error'].map((level) => `log_${level}() { echo "[${level.toUpperCase()}] $1"; }`),
  `source '${LIBRARY_PATH}' || exit $?`,
  `source '${USERS_LIBRARY_PATH}' || exit $?`,
].join('\n');

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('cleanup-reporting-test');
});
afterAll(() => sandbox.dispose());

const NAME = DEFAULT_IDENTITY.NLP_MS_TEST_CLUSTER;
const IMAGE = DEFAULT_IDENTITY.NLP_MS_TEST_IMAGE;
const AGENTIC = DEFAULT_IDENTITY.NLP_MS_TEST_AGENTIC_IMAGE;
const KUBECONFIG = 'kubeconfig-test.yaml';

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
  run: Run;
}

/** Run bash with `args` in a new run of the sandbox (stubs first on PATH) whose directory holds `files`. */
function execute(env: Record<string, string>, files: Layout, args: string[]): Result {
  const run = sandbox.newRun({ STUB_KIND_CLUSTERS: NAME, ...env });
  lay(run.cwd, files);
  const { status, stdout, stderr } = spawnSync(BASH, args, { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status, stdout, stderr, run };
}

/** The runner's end of a run that passed and does not keep the cluster, with kind listing the cluster. */
const cleanup = (env: Record<string, string>, files: Layout) =>
  execute(env, files, bashC(`${PREAMBLE}\nEXIT_CODE=0\nKEEP_CLUSTER=false\n${runnerTail()}`, ['-e']));

/** The teardown script, with docker listing both images. */
const teardown = (files: Layout) => execute({ STUB_DOCKER_IMAGES: `${IMAGE}\n${AGENTIC}` }, files, [TEARDOWN_PATH]);

/** One way the cleanup can fail: the stub environment that causes it, and what the run must and must not say. */
interface Failure {
  what: string;
  env: Record<string, string>;
  warned: string[];
  notLogged: string[];
  stillLogged: string[];
  deletes: number;
}

const KUBECONFIG_FILE: Layout = { [KUBECONFIG]: 'the cluster' };

describe('the cleanup after a passing run reports what it removed and what it could not', () => {
  test('logs the cluster and the images as removed when the commands worked', () => {
    const r = cleanup({}, KUBECONFIG_FILE);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('[INFO] ✅ Kind cluster deleted\n');
    expect(r.stdout).toContain('[INFO] ✅ Docker test images removed\n');
    expect(r.stdout).toContain('[INFO] 🎉 All tests passed and resources cleaned up!\n');
    expect(r.stdout).not.toContain('[WARN]');
    expect(r.run.tree()).not.toContain(KUBECONFIG);
  });

  test.each<Failure>([
    {
      // kind still prints the cluster here: a listing that failed is not trusted, so nothing is deleted on its word (review CR-001).
      what: 'a kind get clusters that fails (the cluster is not known to be gone)',
      env: { STUB_KIND_GET_CLUSTERS_STATUS: '1' },
      warned: [`Could not list the Kind clusters: ${NAME} was not checked and may still exist`],
      notLogged: ['✅ Kind cluster deleted'],
      stillLogged: ['✅ Docker test images removed'],
      deletes: 0,
    },
    {
      what: 'a kind delete that fails (both attempts)',
      env: { STUB_KIND_DELETE_STATUS: '1' },
      warned: [`Could not delete Kind cluster ${NAME}`],
      notLogged: ['✅ Kind cluster deleted'],
      stillLogged: ['✅ Docker test images removed'],
      deletes: 2,
    },
    {
      what: 'a docker rmi that fails (both images)',
      env: { STUB_DOCKER_RMI_STATUS: '1' },
      warned: [`Failed to remove Docker test image ${IMAGE}`, `Failed to remove Docker test image ${AGENTIC}`],
      notLogged: ['✅ Docker test images removed'],
      stillLogged: ['✅ Kind cluster deleted'],
      deletes: 1,
    },
  ])('reports $what, and does not turn the passing run into a failure', ({ env, warned, notLogged, stillLogged, deletes }) => {
    const r = cleanup(env, KUBECONFIG_FILE);

    expect(r.status, r.stderr).toBe(0);
    for (const text of warned) expect(r.stdout).toContain(`[WARN] ⚠️  ${text}\n`);
    for (const text of notLogged) expect(r.stdout).not.toContain(text);
    for (const text of stillLogged) expect(r.stdout).toContain(`[INFO] ${text}\n`);
    // The run does not say that everything was cleaned up, and says how to remove what is left.
    expect(r.stdout).not.toContain('resources cleaned up!');
    expect(r.stdout).toMatch(/\[WARN\] .*teardown-cluster\.sh/);
    // What does not depend on the failed command still happens: both images are tried and the kubeconfig goes.
    const calls = r.run.calls();
    expect(calls.filter((call) => call.slice(0, 3).join(' ') === 'kind delete cluster')).toHaveLength(deletes);
    expect(calls.filter((call) => call.slice(0, 2).join(' ') === 'docker rmi').map((call) => call[3])).toEqual([IMAGE, AGENTIC]);
    expect(r.run.tree()).not.toContain(KUBECONFIG);
  });
});

describe('a kubeconfig that is a symbolic link leading nowhere', () => {
  const DANGLING: Layout = { [KUBECONFIG]: { link: 'missing/kubeconfig-test.yaml' } };

  test('is removed by the runner\'s cleanup after a passing run', () => {
    const r = cleanup({}, DANGLING);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('[INFO] ✅ Test kubeconfig removed\n');
    expect(r.run.tree()).not.toContain(KUBECONFIG);
  });

  test('is removed by teardown-cluster.sh', () => {
    const r = teardown(DANGLING);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('✅ Kubeconfig removed successfully');
    expect(r.stdout).not.toContain('Test kubeconfig does not exist');
    expect(r.run.tree()).not.toContain(KUBECONFIG);
  });

  // The test is "a file or a link", not "anything there": `rm` cannot remove a directory, which would stop the runner (set -e) after a passing run.
  test.each([
    ["the runner's cleanup", (files: Layout) => cleanup({}, files)],
    ['teardown-cluster.sh', (files: Layout) => teardown(files)],
  ])('a directory at the kubeconfig path is left alone by %s, as before', (_what, start) => {
    const r = start({ [`${KUBECONFIG}/`]: '' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.tree()).toContain(`${KUBECONFIG}/`);
  });
});
