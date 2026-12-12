/**
 * Unit Test: the integration runner works from any directory (GitHub issue #458)
 *
 * tests/integration/infrastructure/run-integration-tests.sh uses repo-relative paths throughout
 * (./kubeconfig-test.yaml, ./tmp, ./charts, tests/integration/...). It never changed to the repo root, so
 * `--check-cluster` run from any other directory failed at its node check and reported "Cluster exists but
 * kubectl cannot access it", which blames the cluster, not the working directory.
 *
 * The runner now resolves the repo root from its own path and changes to it before anything else. This test
 * runs the REAL script (never a copy) with `--check-cluster`, from a scratch directory, from a subdirectory of
 * the repo and from the repo root, with stub `kind` and `kubectl` first on PATH. The kubectl stub records the
 * directory each call runs in; a relative `--kubeconfig ./kubeconfig-test.yaml` points at the repo root's file
 * only when that directory is the repo root. No cluster is touched and no kubeconfig file is read.
 *
 * Also pinned (PR #464 review): the cd ignores an exported CDPATH, and a copy of the script placed where
 * ../../.. is not the repo root (no vitest.integration.config.ts there) stops with a clear error.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { createSuiteDir, readStubCalls, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

const REPO_ROOT = fs.realpathSync(path.join(__dirname, '../../..'));
const RUNNER_PATH = path.join(REPO_ROOT, 'tests/integration/infrastructure/run-integration-tests.sh');
const BASH = process.env.POD_LOG_TEST_BASH ?? 'bash';

const BASE_DIR = path.join(REPO_ROOT, 'tmp', 'runner-repo-root-test');
let suiteDir = '';
let otherDir = '';

// kubectl stub: records "kubectl<US>$PWD<US>args..." per call. `get nodes` and the pod query both succeed, the
// pod query printing a Ready server pod, so the run is healthy whatever directory it ran in; the assertions
// look at the recorded directory instead.
const KUBECTL_STUB = `#!/usr/bin/env bash
line="kubectl"$'\\037'"$PWD"
for a in "$@"; do line+=$'\\037'"$a"; done
printf '%s\\n' "$line" >> "$STUB_CALLS"
case "$*" in
  *"get nodes"*) exit 0 ;;
esac
echo True
exit 0
`;
const KIND_STUB = `#!/usr/bin/env bash
echo "nlp-ms-test"
`;

interface RunResult {
  status: number | null;
  output: string;
  /** [directory the call ran in, ...kubectl arguments] for each call */
  calls: string[][];
}

let runCount = 0;
interface RunOptions {
  /** the script to run when it is not the repo's runner, as an absolute path */
  script?: string;
  /** bash's arguments before --check-cluster, in place of the script path (the script path, as bash is given it) */
  args?: string[];
  /** more environment variables */
  env?: Record<string, string>;
}

function runCheckCluster(cwd: string, options: RunOptions = {}): RunResult {
  const callsFile = path.join(suiteDir, `calls-${runCount++}.log`);
  const scriptArgs = options.args ?? [options.script ?? RUNNER_PATH];
  const result = spawnSync(BASH, [...scriptArgs, '--check-cluster'], {
    cwd,
    encoding: 'utf-8',
    env: {
      PATH: `${path.join(suiteDir, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
      STUB_CALLS: callsFile,
      ...options.env,
    },
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
    calls: readStubCalls(callsFile).map((c) => c.slice(1)),
  };
}

function expectEveryCallInRepoRoot(r: RunResult): void {
  expect(r.calls.length).toBeGreaterThan(0);
  for (const [dir, ...args] of r.calls) {
    expect(fs.realpathSync(dir)).toBe(REPO_ROOT);
    expect(args).toContain('./kubeconfig-test.yaml');
  }
}

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  fs.mkdirSync(path.join(suiteDir, 'bin'));
  otherDir = path.join(suiteDir, 'elsewhere');
  fs.mkdirSync(otherDir);
  writeExecutable(path.join(suiteDir, 'bin', 'kubectl'), KUBECTL_STUB);
  writeExecutable(path.join(suiteDir, 'bin', 'kind'), KIND_STUB);
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

describe('run-integration-tests.sh working directory (#458)', () => {
  test('--check-cluster run from another directory resolves ./kubeconfig-test.yaml at the repo root', () => {
    const r = runCheckCluster(otherDir);
    expect(r.output).not.toContain('Cluster exists but kubectl cannot access it');
    expect(r.output).toContain('Cluster is healthy');
    expect(r.status).toBe(0);
    expectEveryCallInRepoRoot(r);
  });

  test('--check-cluster run from a subdirectory of the repo resolves it at the repo root', () => {
    const r = runCheckCluster(path.join(REPO_ROOT, 'tests', 'integration'));
    expect(r.status).toBe(0);
    expectEveryCallInRepoRoot(r);
  });

  test('--check-cluster run from the repo root is unchanged', () => {
    const r = runCheckCluster(REPO_ROOT);
    expect(r.output).toContain('Cluster is healthy');
    expect(r.status).toBe(0);
    expectEveryCallInRepoRoot(r);
  });

  // PR #464 review CR-001: `cd <relative path>` looks the path up in $CDPATH first (and prints the directory it
  // lands in). Started as `bash infrastructure/run-integration-tests.sh` from tests/integration, the runner's
  // own directory is the relative path `infrastructure`. This CDPATH holds a lookalike `infrastructure` whose
  // `../../..` is a different directory, so the cd must not follow it.
  test('an exported CDPATH does not redirect the cd away from the repo root', () => {
    const decoyBase = path.join(suiteDir, 'decoy', 'a', 'b', 'c');
    fs.mkdirSync(path.join(decoyBase, 'infrastructure'), { recursive: true });
    const r = runCheckCluster(path.join(REPO_ROOT, 'tests', 'integration'), {
      args: [path.join('infrastructure', 'run-integration-tests.sh')],
      env: { CDPATH: decoyBase },
    });
    expect(r.output).not.toContain(path.join(suiteDir, 'decoy'));
    expect(r.output).toContain('Cluster is healthy');
    expect(r.status).toBe(0);
    expectEveryCallInRepoRoot(r);
  });

  // PR #464 review CR-002: a failing `dirname` inside $(...) does not trip `set -e`, and a copy of the script
  // outside the repo (a symlink, a copied file) resolves a directory that is not the repo root. The runner must
  // stop with a clear error, not carry on in the wrong directory.
  test('a script whose ../../.. is not the repo root stops with a clear error', () => {
    const fakeInfra = path.join(suiteDir, 'fake-checkout', 'tests', 'integration', 'infrastructure');
    fs.mkdirSync(fakeInfra, { recursive: true });
    const copy = path.join(fakeInfra, 'run-integration-tests.sh');
    fs.copyFileSync(RUNNER_PATH, copy);
    const r = runCheckCluster(otherDir, { script: copy });
    expect(r.status).not.toBe(0);
    expect(r.output).toContain('cannot find the repo root');
    expect(r.output).toContain('vitest.integration.config.ts');
    expect(r.output).not.toContain('Cluster is healthy');
    expect(r.calls).toEqual([]);
  });
});
