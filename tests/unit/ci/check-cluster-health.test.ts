/**
 * Unit Test: check_cluster_health (tests/integration/infrastructure/run-integration-tests.sh)
 *
 * GitHub issue #420. `--check-cluster` runs check_cluster_health and exits with its status. Its nlp-ms
 * pod test used to be `if ! kubectl get pod -n nlp-ms -l app.kubernetes.io/name=nlp-ms &>/dev/null`,
 * which fails only when kubectl itself fails: `kubectl get` exits 0 with "No resources found" when the
 * selector matches nothing, and the label also matches the chart's CronJob and Job pods (#404).
 *
 * The function now passes only when a SERVER pod (app.kubernetes.io/name=nlp-ms plus
 * app.kubernetes.io/component=server, the labels charts/templates/_helpers.tpl gives the Deployment's
 * pods) exists and reports the Ready condition True. It tests kubectl's output, not its exit status.
 *
 * The real function body is extracted from the runner (never a copy) and run in bash with stub `kind`
 * and `kubectl` first on PATH; no cluster is touched. The kubectl stub prints $STUB_PODS_OUTPUT for the
 * pod query. Contract this test fixes: that query prints one line per pod holding the pod's Ready
 * condition status (True, False or Unknown; an empty line when the pod has no Ready condition yet).
 *
 * Not testable here: the jsonpath template itself (a stub cannot evaluate it, and `kubectl create
 * --dry-run` runs a template once per object, not over `.items[*]`). It was checked by hand against a
 * real kubectl reading a canned PodList.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  createSuiteDir,
  extractBashFunction,
  readStubCalls,
  removeSuiteDir,
  writeExecutable,
} from './_helpers/bash-function';

const REPO_ROOT = path.join(__dirname, '../../..');
const RUNNER_PATH = path.join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh');
// The cluster name and kubeconfig the function reads come from this library (GitHub #615), which the runner sources before it
// defines anything. This environment sets no NLP_MS_TEST_* variable, so they are the defaults the assertions below pin.
const IDENTITY_LIBRARY_PATH = path.join(REPO_ROOT, 'tests/integration/infrastructure/cluster-identity.sh');
const BASH = process.env.POD_LOG_TEST_BASH ?? 'bash';
const SERVER_SELECTOR = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server';
const WARNING = '[WARN] nlp-ms pod not found or not healthy';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'check-cluster-health-test');
let suiteDir = '';
let functionBody = '';

// kubectl stub: records every call; `get nodes` succeeds; any other call prints STUB_PODS_OUTPUT and exits
// with STUB_PODS_EXIT (default 0). Like the real `kubectl get`, it exits 0 and only writes "No resources
// found" to stderr when it has nothing to print.
const KUBECTL_STUB = `#!/usr/bin/env bash
line="kubectl"
for a in "$@"; do line+=$'\\037'"$a"; done
printf '%s\\n' "$line" >> "$STUB_CALLS"
case "$*" in
  *"get nodes"*) exit 0 ;;
esac
if [ -n "\${STUB_PODS_OUTPUT:-}" ]; then
  printf '%b\\n' "$STUB_PODS_OUTPUT"
else
  echo "No resources found in nlp-ms namespace." >&2
fi
exit "\${STUB_PODS_EXIT:-0}"
`;
const KIND_STUB = `#!/usr/bin/env bash
echo "\${STUB_KIND_CLUSTERS-nlp-ms-test}"
`;

interface RunResult {
  status: number | null;
  stdout: string;
  podCalls: string[][];
}

interface StubEnv {
  STUB_PODS_OUTPUT?: string;
  STUB_PODS_EXIT?: string;
  STUB_KIND_CLUSTERS?: string;
}

let runCount = 0;
function run(stubEnv: StubEnv): RunResult {
  const calls = path.join(suiteDir, `calls-${runCount++}.log`);
  const script = [
    'log_info()  { echo "[INFO] $1"; }',
    'log_warn()  { echo "[WARN] $1"; }',
    `source '${IDENTITY_LIBRARY_PATH}' || exit 1`,
    functionBody,
    'check_cluster_health',
  ].join('\n');
  // --norc: Node gives a child its stdin as a socket, which makes `bash -c` read ~/.bashrc, where a NLP_MS_TEST_* setting could
  // change the identity this test pins as the default.
  const result = spawnSync(BASH, ['--norc', '-c', script], {
    cwd: suiteDir,
    encoding: 'utf-8',
    env: { PATH: `${path.join(suiteDir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`, STUB_CALLS: calls, ...stubEnv },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    podCalls: readStubCalls(calls).filter((c) => c[1] === 'get' && c[2] === 'pod'),
  };
}

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  fs.mkdirSync(path.join(suiteDir, 'bin'));
  writeExecutable(path.join(suiteDir, 'bin', 'kubectl'), KUBECTL_STUB);
  writeExecutable(path.join(suiteDir, 'bin', 'kind'), KIND_STUB);
  functionBody = extractBashFunction(fs.readFileSync(RUNNER_PATH, 'utf-8'), 'check_cluster_health', RUNNER_PATH);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

describe('check_cluster_health nlp-ms pod test (#420)', () => {
  test('fails when no pod matches (kubectl exits 0 with no output)', () => {
    const r = run({});
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(WARNING);
    expect(r.stdout).not.toContain('Cluster is healthy');
  });

  test('fails when the server pod exists but is not Ready', () => {
    const r = run({ STUB_PODS_OUTPUT: 'False' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(WARNING);
  });

  test('fails when the server pod has no Ready condition yet (empty status line)', () => {
    const r = run({ STUB_PODS_OUTPUT: '\\n' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(WARNING);
  });

  test('fails when the server pod Ready condition is Unknown', () => {
    expect(run({ STUB_PODS_OUTPUT: 'Unknown' }).status).toBe(1);
  });

  test('fails on a status that only contains True (not exactly True)', () => {
    expect(run({ STUB_PODS_OUTPUT: 'NotTrue' }).status).toBe(1);
  });

  test('passes when a server pod is Ready', () => {
    const r = run({ STUB_PODS_OUTPUT: 'True' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Cluster is healthy');
    expect(r.stdout).not.toContain('[WARN]');
  });

  test('passes when one server pod is Ready and another (a rolling update) is not', () => {
    expect(run({ STUB_PODS_OUTPUT: 'False\\nTrue' }).status).toBe(0);
  });

  test('fails when kubectl itself fails, even if it printed a Ready line', () => {
    const r = run({ STUB_PODS_OUTPUT: 'True', STUB_PODS_EXIT: '1' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(WARNING);
  });

  test('queries only server pods, in the nlp-ms namespace, against the test cluster kubeconfig', () => {
    const r = run({ STUB_PODS_OUTPUT: 'True' });
    expect(r.podCalls).toHaveLength(1);
    const args = r.podCalls[0].slice(1);
    expect(args[args.indexOf('-n') + 1]).toBe('nlp-ms');
    expect(args[args.indexOf('-l') + 1]).toBe(SERVER_SELECTOR);
    expect(args[args.indexOf('--kubeconfig') + 1]).toBe('./kubeconfig-test.yaml');
  });

  test('still fails first when the kind cluster is missing, without querying pods', () => {
    const r = run({ STUB_KIND_CLUSTERS: 'other', STUB_PODS_OUTPUT: 'True' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("[WARN] No cluster named 'nlp-ms-test' found");
    expect(r.podCalls).toHaveLength(0);
  });
});
