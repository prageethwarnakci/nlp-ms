/**
 * Unit Test: no `kind delete cluster` of the integration test cluster runs without its own --kubeconfig (GitHub #672)
 *
 * `kind delete cluster` with no --kubeconfig edits the kubeconfig that the caller's KUBECONFIG names (or ~/.kube/config), not the
 * cluster's own file. Three places delete the test cluster: the fresh path of run-integration-tests.sh, its cleanup after a passing
 * run, and teardown-cluster.sh. The last two run the same delete a second time when the first attempt fails.
 *
 * Each runs here with a recording stub of kind first on PATH (no cluster is touched) and KUBECONFIG set to a scratch file that
 * stands for the caller's: the runner's own lines for the step (never a copy), and the real teardown script. Every
 * `kind delete cluster` call, the second attempt included (the stub fails every delete in half of the runs), must name the
 * cluster of the identity and the kubeconfig of that cluster, and never the caller's file.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  BASH,
  DEFAULT_IDENTITY,
  LIBRARY_PATH,
  OVERRIDE_IDENTITY,
  OVERRIDE_SETTINGS,
  RUNNER_PATH,
  Sandbox,
  TEARDOWN_PATH,
  USERS_LIBRARY_PATH,
  bashC,
  lay,
  type Run,
} from './_helpers/cluster-identity-harness';

const RUNNER_LINES = fs.readFileSync(RUNNER_PATH, 'utf-8').split('\n');

/** The runner's lines from the first one containing `from` through the first later one containing `to`. */
function runnerLines(from: string, to: string): string {
  const start = RUNNER_LINES.findIndex((line) => line.includes(from));
  if (start < 0) throw new Error(`no line of the runner contains: ${from}`);
  const end = RUNNER_LINES.findIndex((line, i) => i > start && line.includes(to));
  if (end < 0) throw new Error(`no line of the runner after "${from}" contains: ${to}`);
  return RUNNER_LINES.slice(start, end + 1).join('\n');
}

const PREAMBLE = [
  'log_info()  { echo "[INFO] $1"; }',
  'log_warn()  { echo "[WARN] $1"; }',
  'log_error() { echo "[ERROR] $1"; }',
  `source '${LIBRARY_PATH}' || exit $?`,
  `source '${USERS_LIBRARY_PATH}' || exit $?`,
].join('\n');

/** The value of `--flag value` or `--flag=value` in a recorded call, or undefined when the call has no such flag. */
function flagValue(call: string[], flag: string): string | undefined {
  const at = call.indexOf(flag);
  if (at >= 0) return call[at + 1];
  return call.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

/**
 * The `kind delete cluster` calls among `calls` that do not name `name` and `kubeconfig` (a path, compared as the directory `cwd`
 * resolves it): no --kubeconfig at all, or another file, such as the caller's.
 */
function wrongDeletes(calls: string[][], cwd: string, name: string, kubeconfig: string): string[][] {
  return calls
    .filter((call) => call.slice(0, 3).join(' ') === 'kind delete cluster')
    .filter((call) => {
      const given = flagValue(call, '--kubeconfig');
      return flagValue(call, '--name') !== name || given === undefined || path.resolve(cwd, given) !== path.resolve(cwd, kubeconfig);
    });
}

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('kind-delete-kubeconfig-test');
});
afterAll(() => sandbox.dispose());

const CALLER_FILE = 'caller-kubeconfig.yaml';
const CALLER_CONTENT = 'the caller\n';

/** One of the three places that delete the test cluster; `retries`: it runs the delete again when the first attempt fails. */
const SUBJECTS = [
  {
    what: 'the fresh path of the runner',
    retries: false,
    start: (run: Run) =>
      spawnSync(BASH, bashC(`${PREAMBLE}\n${runnerLines('log_info "Rendering the Kind configuration for', 'export KUBECONFIG=')}`, ['-e']), { cwd: run.cwd, env: run.env, encoding: 'utf-8' }),
  },
  {
    what: 'the cleanup of the runner after a passing run',
    retries: true,
    start: (run: Run) =>
      spawnSync(BASH, bashC(`${PREAMBLE}\n${runnerLines('log_info "Cleaning up test cluster and resources..."', 'log_info "✅ Docker test images removed"')}`, ['-e']), { cwd: run.cwd, env: run.env, encoding: 'utf-8' }),
  },
  {
    what: 'teardown-cluster.sh',
    retries: true,
    start: (run: Run) => spawnSync(BASH, [TEARDOWN_PATH], { cwd: run.cwd, env: run.env, encoding: 'utf-8' }),
  },
];

const IDENTITIES = [
  { label: 'the default identity', settings: {}, identity: DEFAULT_IDENTITY },
  { label: 'another name and ingress port', settings: OVERRIDE_SETTINGS, identity: OVERRIDE_IDENTITY },
];

describe('every kind delete cluster of the test cluster names its own kubeconfig', () => {
  describe.each(SUBJECTS)('$what', ({ retries, start }) => {
    test.each(
      IDENTITIES.flatMap((i) => [
        { ...i, deleteFails: false },
        { ...i, deleteFails: true },
      ])
    )('$label, a delete that fails: $deleteFails', ({ settings, identity, deleteFails }) => {
      const name = identity.NLP_MS_TEST_CLUSTER;
      const run = sandbox.newRun({
        ...settings,
        KUBECONFIG: `<cwd>/${CALLER_FILE}`,
        STUB_KIND_CLUSTERS: name,
        STUB_KIND_DELETE_STATUS: deleteFails ? '1' : '0',
      });
      lay(run.cwd, { [CALLER_FILE]: CALLER_CONTENT });

      const result = start(run);

      expect(result.status, result.stderr).toBe(0);
      const deletes = run.calls().filter((call) => call.slice(0, 3).join(' ') === 'kind delete cluster');
      // The second attempt is made too when there is one: otherwise a fallback without the flag would not be seen.
      expect(deletes).toHaveLength(retries && deleteFails ? 2 : 1);
      expect(wrongDeletes(deletes, run.cwd, name, identity.NLP_MS_TEST_KUBECONFIG)).toEqual([]);
      expect(fs.readFileSync(path.join(run.cwd, CALLER_FILE), 'utf-8')).toBe(CALLER_CONTENT);
    });
  });
});

describe('the check itself', () => {
  const cwd = '/work';
  const own = './kubeconfig-test.yaml';
  const del = (...args: string[]) => ['kind', 'delete', 'cluster', ...args];

  test.each([
    ['no --kubeconfig, as the fresh path was', del('--name', 'nlp-ms-test')],
    ['no --kubeconfig, in the form of the fallbacks', del('--name=nlp-ms-test')],
    ["the caller's file", del('--name=nlp-ms-test', '--kubeconfig=/work/caller-kubeconfig.yaml')],
    ['an empty --kubeconfig', del('--name=nlp-ms-test', '--kubeconfig=')],
    ['no value after --kubeconfig', del('--name', 'nlp-ms-test', '--kubeconfig')],
    ['the name of another cluster', del('--name', 'nlp-ms-584', '--kubeconfig', own)],
  ])('fails a delete with %s', (_what, call) => {
    expect(wrongDeletes([call], cwd, 'nlp-ms-test', own)).toEqual([call]);
  });

  test.each([
    ['--name and --kubeconfig, each with a space', del('--name', 'nlp-ms-test', '--kubeconfig', own)],
    ['--name= and --kubeconfig=, as the teardown has them', del('--name=nlp-ms-test', '--kubeconfig=/work/kubeconfig-test.yaml')],
  ])('accepts %s', (_what, call) => {
    expect(wrongDeletes([call], cwd, 'nlp-ms-test', own)).toEqual([]);
  });

  test('looks only at delete calls of a cluster', () => {
    expect(wrongDeletes([['kind', 'get', 'clusters'], ['docker', 'rmi', '-f', 'nlp-ms-test:test']], cwd, 'nlp-ms-test', own)).toEqual([]);
  });
});
