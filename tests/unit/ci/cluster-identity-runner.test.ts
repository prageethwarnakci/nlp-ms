/**
 * Unit Test: run-integration-tests.sh takes the cluster identity from cluster-identity.sh (GitHub #615, OpenSpec change
 * make-test-cluster-identity-one-setting)
 *
 * Runs a copy of the REAL runner (plus the library and the Kind config it reads) in a scratch checkout, with recording stubs of
 * kind, kubectl, docker and helm first on PATH and an environment made of PATH and the settings under test only. No cluster is
 * touched, no AI provider key is set, and the scratch checkout lets each test prove that a mode wrote no file.
 *
 *  - `--print-cluster-identity` prints the identity as KEY=value lines and exits 0 before `--validate-env` and the environment
 *    gate, running no tool and writing nothing;
 *  - an unusable setting refuses every mode, before anything happens: also a kubeconfig that is not the cluster's own (another
 *    cluster's, or the default cluster's), whose fresh run would write over it and whose cleanup would remove it;
 *  - `--check-cluster` names the cluster it checks and uses its kubeconfig, and keeps today's texts for the default cluster;
 *  - the runner takes MCP_URL from the identity, never from the caller's environment;
 *  - one identity line is logged before the first change of a run.
 * The steps of a real run (create, load, clean up) are in cluster-identity-runner-steps.test.ts.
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
  LINKED_OWN_KUBECONFIG_CASES,
  OTHER_CLUSTER_CONTENT,
  OTHER_CLUSTER_KUBECONFIG,
  OVERRIDE_IDENTITY,
  OVERRIDE_SETTINGS,
  RUNNER_PATH,
  Sandbox,
  bashC,
  copyCheckout,
  identityText,
  lay,
  type Layout,
  type Run,
} from './_helpers/cluster-identity-harness';

const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
const plain = (text: string): string => text.replace(ANSI_COLOUR, '');
const KUBECTL_CALLS = (run: Run): string[][] => run.calls().filter((call) => call[0] === 'kubectl');

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('cluster-identity-runner-test');
});
afterAll(() => sandbox.dispose());

interface RunnerResult {
  status: number | null;
  stdout: string;
  stderr: string;
  run: Run;
  treeBefore: string[];
}

/** Run a copy of the runner from a directory outside its checkout, as `bash <script> <args>`; `layout` (see `lay`) is laid out in the checkout first. */
function runRunner(args: string[], env: Record<string, string> = {}, layout: Layout = {}): RunnerResult {
  const run = sandbox.newRun(env);
  const checkout = path.join(run.cwd, 'checkout');
  copyCheckout(checkout);
  lay(checkout, layout);
  const treeBefore = run.tree();
  const script = path.join(checkout, 'tests/integration/infrastructure/run-integration-tests.sh');
  const result = spawnSync(BASH, [script, ...args], { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status: result.status, stdout: plain(result.stdout), stderr: plain(result.stderr), run, treeBefore };
}

function expectNoSideEffects(r: RunnerResult): void {
  expect(r.run.calls()).toEqual([]);
  expect(r.run.tree()).toEqual(r.treeBefore);
}

describe('--print-cluster-identity', () => {
  test.each([
    ['with no setting', {}, DEFAULT_IDENTITY],
    ['with NLP_MS_TEST_CLUSTER=nlp-ms-584 and NLP_MS_TEST_INGRESS_PORT=18180', OVERRIDE_SETTINGS, OVERRIDE_IDENTITY],
  ])('%s prints the identity and exits 0, with no AI key, no tool run and no file written', (_label, settings, identity) => {
    const r = runRunner(['--print-cluster-identity'], settings);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(identityText(identity));
    expectNoSideEffects(r);
  });

  test.each([['--validate-env'], ['--check-cluster'], ['--dry-run']])('exits before %s and before the AI_STUB override, so it prints nothing but the identity', (mode) => {
    const r = runRunner([mode, '--print-cluster-identity'], { AI_STUB: 'true' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(identityText(DEFAULT_IDENTITY));
    expectNoSideEffects(r);
  });

  test("a kubeconfig in the cluster's own directory is printed as it was given, and nothing is written", () => {
    const r = runRunner(['--print-cluster-identity'], { NLP_MS_TEST_CLUSTER: 'nlp-ms-615', NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615/sub/kubeconfig-test.yaml' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-615/sub/kubeconfig-test.yaml\n');
    expectNoSideEffects(r);
  });

  test('a checkout whose ./tmp is a link to another place is as good as any other: the identity is printed, and nothing is written', () => {
    const r = runRunner(['--print-cluster-identity'], OVERRIDE_SETTINGS, { 'elsewhere/': '', tmp: { link: 'elsewhere' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(identityText(OVERRIDE_IDENTITY));
    expectNoSideEffects(r);
  });

  test('prints the ingress URL derived from the ingress port, whatever MCP_URL the caller has set', () => {
    const r = runRunner(['--print-cluster-identity'], { ...OVERRIDE_SETTINGS, MCP_URL: 'http://elsewhere.test:1' });
    expect(r.stdout).toContain('NLP_MS_TEST_MCP_URL=http://nlp-ms.127.0.0.1.nip.io:18180\n');
  });
});

describe('an unusable setting refuses every mode, naming the setting', () => {
  test.each(['--print-cluster-identity', '--check-cluster', '--dry-run', '--validate-env', '--list-batches'])('%s', (mode) => {
    const r = runRunner([mode], { NLP_MS_TEST_CLUSTER: 'My_Cluster' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('NLP_MS_TEST_CLUSTER');
    expect(r.stdout).toBe('');
    expectNoSideEffects(r);
  });

  test('a port that is not a whole number from 1 to 65535, and two ports that are equal', () => {
    const port = runRunner(['--print-cluster-identity'], { NLP_MS_TEST_HTTPS_PORT: '0' });
    expect(port.status).not.toBe(0);
    expect(port.stderr).toContain('NLP_MS_TEST_HTTPS_PORT');
    const same = runRunner(['--check-cluster'], { NLP_MS_TEST_INGRESS_PORT: '9000', NLP_MS_TEST_HTTPS_PORT: '9000' });
    expect(same.status).not.toBe(0);
    expect(same.stderr).toContain('NLP_MS_TEST_INGRESS_PORT');
    expect(same.stderr).toContain('NLP_MS_TEST_HTTPS_PORT');
    expectNoSideEffects(port);
    expectNoSideEffects(same);
  });

  // The library is sourced before the modes are read, so a kubeconfig that is not the cluster's own stops every one of them (review CR-003).
  test.each([
    ["another cluster's kubeconfig (the reviewer's example)", { NLP_MS_TEST_CLUSTER: 'nlp-ms-615', NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-584/kubeconfig-test.yaml' }],
    ['the same, with the default cluster', { NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-584/kubeconfig-test.yaml' }],
  ])('%s', (_what, settings) => {
    for (const mode of ['--print-cluster-identity', '--check-cluster', '--dry-run']) {
      const r = runRunner([mode], settings);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('NLP_MS_TEST_KUBECONFIG');
      expect(r.stdout).toBe('');
      expectNoSideEffects(r);
    }
  });

  // The kubeconfig that a cluster derives for itself is checked for links like one that is set (review CR-004): in every mode, the setting not set
  // or set to the derived path, the runner stops before it runs a tool or writes a file, and the file of the other cluster is as it was.
  test.each(LINKED_OWN_KUBECONFIG_CASES)('$what is refused in every mode', ({ layout, settings }) => {
    for (const mode of ['--print-cluster-identity', '--check-cluster', '--dry-run']) {
      const r = runRunner([mode], settings, layout);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('NLP_MS_TEST_KUBECONFIG');
      expect(r.stdout).toBe('');
      expectNoSideEffects(r);
      expect(fs.readFileSync(path.join(r.run.cwd, 'checkout', OTHER_CLUSTER_KUBECONFIG), 'utf-8')).toBe(OTHER_CLUSTER_CONTENT);
    }
  });

  test('a name that is a ./tmp directory the runner deletes the files of once the cluster is up', () => {
    const r = runRunner(['--print-cluster-identity'], { NLP_MS_TEST_CLUSTER: 'sessions' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('NLP_MS_TEST_CLUSTER');
    expect(r.stderr).toContain("'sessions'");
    expect(r.stdout).toBe('');
    expectNoSideEffects(r);
  });
});

describe('--check-cluster', () => {
  test('names the cluster it checks, and finds none when kind lists only the default cluster', () => {
    const r = runRunner(['--check-cluster'], { NLP_MS_TEST_CLUSTER: 'nlp-ms-584', STUB_KIND_CLUSTERS: 'nlp-ms-test' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("[WARN] No cluster named 'nlp-ms-584' found");
    expect(r.run.calls()).toEqual([['kind', 'get', 'clusters']]);
  });

  test.each(['nlp-ms-5840\nxnlp-ms-584', 'nlp-ms-58'])('looks the name up as a whole line: kind lists %j, so it finds nothing', (listed) => {
    const r = runRunner(['--check-cluster'], { NLP_MS_TEST_CLUSTER: 'nlp-ms-584', STUB_KIND_CLUSTERS: listed });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("No cluster named 'nlp-ms-584' found");
  });

  test('uses the kubeconfig of the cluster for every kubectl call', () => {
    const r = runRunner(['--check-cluster'], { NLP_MS_TEST_CLUSTER: 'nlp-ms-584', STUB_KIND_CLUSTERS: 'nlp-ms-test\nnlp-ms-584' });
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain('Cluster is healthy');
    const kubectl = KUBECTL_CALLS(r.run);
    expect(kubectl).toHaveLength(2);
    for (const call of kubectl) expect(call[call.indexOf('--kubeconfig') + 1]).toBe('./tmp/nlp-ms-584/kubeconfig-test.yaml');
  });

  test('keeps today\'s texts and kubeconfig for the default cluster', () => {
    const missing = runRunner(['--check-cluster'], { STUB_KIND_CLUSTERS: 'other' });
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("[WARN] No cluster named 'nlp-ms-test' found");
    const healthy = runRunner(['--check-cluster'], { STUB_KIND_CLUSTERS: 'nlp-ms-test' });
    expect(healthy.status).toBe(0);
    expect(healthy.stdout).toContain('[INFO] ✅ Cluster is healthy');
    for (const call of KUBECTL_CALLS(healthy.run)) expect(call[call.indexOf('--kubeconfig') + 1]).toBe('./kubeconfig-test.yaml');
  });
});

describe('MCP_URL and the identity line', () => {
  const lines = fs.readFileSync(RUNNER_PATH, 'utf-8').split('\n');
  const indexOf = (needle: string): number => {
    const index = lines.findIndex((line) => line.includes(needle));
    expect(index, `no line of the runner contains ${needle}`).toBeGreaterThanOrEqual(0);
    return index;
  };

  test('the runner assigns MCP_URL from the ingress port of the identity, not from the caller\'s environment', () => {
    const assignments = lines.filter((line) => /^MCP_URL=/.test(line));
    expect(assignments).toHaveLength(1);
    const run = sandbox.newRun({ MCP_URL: 'http://elsewhere.test:1', NLP_MS_TEST_INGRESS_PORT: '18180' });
    const script = `source '${LIBRARY_PATH}' || exit $?\n${assignments[0]}\nprintf '%s' "$MCP_URL"`;
    const result = spawnSync(BASH, bashC(script), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
    expect(result.stdout).toBe('http://nlp-ms.127.0.0.1.nip.io:18180');
  });

  test('one identity line is logged after the environment gate and the run log starts, before the first change', () => {
    const uses = lines.filter((line) => line.includes('cluster_identity_summary'));
    expect(uses).toHaveLength(1);
    expect(uses[0]).toMatch(/^\s*log_info\b/);
    const identity = indexOf('cluster_identity_summary');
    expect(identity).toBeGreaterThan(indexOf('if ! validate_environment'));
    expect(identity).toBeGreaterThan(indexOf('exec > >(tee ./tmp/integration-full.log) 2>&1'));
    expect(identity).toBeLessThan(indexOf('log_info "Building project..."'));
    expect(identity).toBeLessThan(indexOf('log_info "Deleting existing Kind cluster (if any)..."'));
  });

  test('the usage comment documents --print-cluster-identity and the NLP_MS_TEST_* settings', () => {
    const usage = lines.slice(0, 60).join('\n');
    expect(usage).toContain('--print-cluster-identity');
    expect(usage).toContain('NLP_MS_TEST_CLUSTER');
  });
});
