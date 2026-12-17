/**
 * Unit Test: the runner and the teardown script do not delete a cluster that another run is using (GitHub #656)
 *
 * Runs the REAL tests/integration/infrastructure/cluster-users.sh, teardown-cluster.sh and run-integration-tests.sh with the
 * recording stubs of GitHub #615 first on PATH, so no cluster or image is touched. "Another run" is a real process (`sleep`)
 * recorded with the library's own cluster_users_register, from a directory other than the one the script under test runs in:
 * a cluster name is shared by every checkout on the machine, so the record must be too.
 *
 * A record says whether its run is about to delete the cluster. A run that deletes is refused while any other run is
 * recorded; a run that only uses the cluster is refused while a deleting one is. Both record first and look second.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { writeExecutable } from './_helpers/bash-function';
import {
  BASH,
  LIBRARY_PATH,
  RUNNER_PATH,
  Sandbox,
  TEARDOWN_PATH,
  USERS_LIBRARY_PATH,
  bashC,
  copyCheckout,
  lay,
  type Layout,
  type Run,
} from './_helpers/cluster-identity-harness';

const FLAG = '--force-delete-cluster';
const RECORDS = '.cache/nlp-ms/test-cluster-users';
const PREVIOUS_LOG = 'the log of the run before\n';
/** Keys that only get the runner past validate_environment: every tool it would hand them to is a stub. */
const KEYS = { AI_PROVIDER_KEY: 'dummy', OPENAI_API_KEY: 'dummy' };
const RUNNER_IN_CHECKOUT = 'tests/integration/infrastructure/run-integration-tests.sh';

let sandbox: Sandbox;
let directories = 0;
const children: ChildProcess[] = [];
let otherRun: number;

/** A process that stays alive until the file ends: what a record names when its run is still going. */
function liveProcess(): number {
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  children.push(child);
  return child.pid!;
}

/** The pid of a process that has already ended. */
function deadProcess(): number {
  return spawnSync(BASH, ['--norc', '-c', ':']).pid!;
}

beforeAll(() => {
  sandbox = new Sandbox('cluster-in-use-test');
  // The runner starts vitest through npx and reads a token from gh, neither of which the shared harness stubs.
  for (const tool of ['npx', 'gh']) writeExecutable(path.join(sandbox.bin, tool), '#!/usr/bin/env bash\nexit 1\n');
  otherRun = liveProcess();
});
afterAll(() => {
  for (const child of children) child.kill();
  sandbox.dispose();
});

/** A HOME of one test's own, outside every run's working directory. */
function newHome(): string {
  const home = path.join(sandbox.dir, `home-of-test-${directories++}`);
  fs.mkdirSync(home);
  return home;
}

const recordsOf = (home: string, cluster = 'nlp-ms-test'): string => path.join(home, RECORDS, cluster);
const recordNames = (home: string, cluster?: string): string[] => {
  const dir = recordsOf(home, cluster);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort((a, b) => Number(a) - Number(b)) : [];
};
const readRecord = (home: string, name: string): string => fs.readFileSync(path.join(recordsOf(home), name), 'utf-8');

/** Make the record store of `home` impossible to write: a file stands where its directory would be. */
function breakRecordStore(home: string): void {
  fs.writeFileSync(path.join(home, '.cache'), 'a file where the directory would be');
}

/** Run `body` with both libraries sourced, from a directory of its own, as a script that has `home` as HOME. */
function library(home: string, body: string, settings: Record<string, string> = {}) {
  const run = sandbox.newRun({ HOME: home, ...settings });
  const script = `source '${LIBRARY_PATH}' || exit 99\nsource '${USERS_LIBRARY_PATH}' || exit 99\n${body}`;
  const result = spawnSync(BASH, bashC(script), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, run };
}

/** Record the process `pid` as a run on `cluster`, from another directory than any script under test. */
function recordRun(home: string, pid: number, cluster = 'nlp-ms-test', deletes: 'yes' | 'no' = 'no'): void {
  const r = library(home, `cluster_users_register 'fresh run' ${deletes} ${pid}`, { NLP_MS_TEST_CLUSTER: cluster });
  expect(r.status, r.stderr).toBe(0);
  expect(recordNames(home, cluster)).toContain(String(pid));
}

/** A copy of the runner in the working directory of a new run, and that run's result. */
function runnerCopy(args: string[], env: Record<string, string>) {
  const run = sandbox.newRun(env);
  const checkout = path.join(run.cwd, 'checkout');
  copyCheckout(checkout);
  lay(checkout, { 'tmp/integration-full.log': PREVIOUS_LOG });
  const result = spawnSync(BASH, [path.join(checkout, RUNNER_IN_CHECKOUT), ...args], { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  const log = () => fs.readFileSync(path.join(checkout, 'tmp/integration-full.log'), 'utf-8');
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, run, log };
}

/** The runner's last lines, from the choice between keeping and cleaning up to its exit. */
function cleanupLines(): string {
  const lines = fs.readFileSync(RUNNER_PATH, 'utf-8').split('\n');
  const start = lines.findIndex((line) => line.includes('if [ $EXIT_CODE -eq 0 ] && [[ "$KEEP_CLUSTER" == "true" ]]; then'));
  const end = lines.findIndex((line) => line === 'exit $EXIT_CODE');
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return lines.slice(start, end + 1).join('\n');
}

/** Run those lines as after a full run that passed, under `set -e` as the runner runs them. */
function cleanupScript(force = false): string {
  return [
    'set -e',
    'log_info()  { echo "[INFO] $1"; }',
    'log_warn()  { echo "[WARN] $1"; }',
    'log_error() { echo "[ERROR] $1"; }',
    `source '${LIBRARY_PATH}' || exit 99`,
    `source '${USERS_LIBRARY_PATH}' || exit 99`,
    `EXIT_CODE=0\nKEEP_CLUSTER=false\nFORCE_DELETE_CLUSTER=${force}`,
    cleanupLines(),
  ].join('\n');
}

describe('cluster-users.sh', () => {
  const MAY_DELETE = "cluster_users_claim_delete 'fresh run' false";
  const MAY_USE = "cluster_users_claim_use '--skip-cluster run'";

  test('finds no other run when nothing is recorded, and says nothing', () => {
    const home = newHome();
    expect(library(home, 'cluster_users_others').status).toBe(1);
    for (const claim of [MAY_DELETE, MAY_USE]) {
      const r = library(home, claim);
      expect([r.status, r.stdout, r.stderr]).toEqual([0, '', '']);
    }
  });

  test('refuses to delete while the recorded run is alive, naming the cluster, the run and the override', () => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = library(home, MAY_DELETE);
    expect(r.status).toBe(1);
    for (const text of ["'nlp-ms-test'", `pid ${otherRun}`, 'fresh run', 'started in ', 'NLP_MS_TEST_CLUSTER', FLAG]) {
      expect(r.stderr).toContain(text);
    }
  });

  test('allows it when the override is given, and says which run it overrides', () => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = library(home, "cluster_users_claim_delete 'fresh run' true");
    expect(r.status).toBe(0);
    expect(r.stderr).toContain(`pid ${otherRun}`);
    expect(r.stderr).toContain(FLAG);
  });

  test('lets a run use a cluster that other runs only use', () => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = library(home, MAY_USE);
    expect([r.status, r.stderr]).toEqual([0, '']);
  });

  test('refuses to use a cluster another run is about to delete', () => {
    const home = newHome();
    recordRun(home, otherRun, 'nlp-ms-test', 'yes');
    const r = library(home, MAY_USE);
    expect(r.status).toBe(1);
    for (const text of ['being deleted or replaced', `pid ${otherRun}`, 'NLP_MS_TEST_CLUSTER']) expect(r.stderr).toContain(text);
  });

  test("does not count the calling script's own record", () => {
    const home = newHome();
    const r = library(home, `cluster_users_register 'fresh run' yes\n${MAY_DELETE}\n${MAY_USE}`);
    expect([r.status, r.stderr]).toEqual([0, '']);
    expect(recordNames(home)).toHaveLength(1);
  });

  test('takes a record of a process that has ended as stale', () => {
    const home = newHome();
    recordRun(home, deadProcess(), 'nlp-ms-test', 'yes');
    for (const claim of [MAY_DELETE, MAY_USE]) {
      const r = library(home, claim);
      expect([r.status, r.stderr]).toEqual([0, '']);
    }
  });

  test('never removes the file of a stale record, which a new run with that pid may have just taken over', () => {
    const home = newHome();
    const pid = deadProcess();
    recordRun(home, pid);
    const file = path.join(recordsOf(home), String(pid));
    // The new run writes its record between the judgement that the old one is stale and whatever follows it.
    const r = library(home, `_cluster_users_alive() { printf 'mode=teardown\\n' > '${file}'; return 1; }\ncluster_users_others`);
    expect(r.status).toBe(1);
    expect(fs.readFileSync(file, 'utf-8')).toBe('mode=teardown\n');
  });

  test('takes a record as stale when its pid now belongs to a process that started at another time', () => {
    const home = newHome();
    recordRun(home, otherRun);
    const text = readRecord(home, String(otherRun));
    expect(text).toMatch(/^start=.+$/m);
    fs.writeFileSync(path.join(recordsOf(home), String(otherRun)), text.replace(/^start=.*$/m, 'start=1'));
    expect(library(home, 'cluster_users_others').status).toBe(1);
  });

  test('takes a record with nothing in it as a run that is alive and deletes', () => {
    const home = newHome();
    fs.mkdirSync(recordsOf(home), { recursive: true });
    fs.writeFileSync(path.join(recordsOf(home), String(otherRun)), '');
    for (const claim of [MAY_DELETE, MAY_USE]) {
      const r = library(home, claim);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`pid ${otherRun}`);
    }
  });

  test('ignores a file that is not named after a pid', () => {
    const home = newHome();
    lay(recordsOf(home), { '.123.tmp': 'x', notes: 'x', '0': 'x' });
    expect(library(home, MAY_DELETE).status).toBe(0);
  });

  test("does not count a run that uses another cluster's name", () => {
    const home = newHome();
    recordRun(home, otherRun, 'nlp-ms-584');
    expect(library(home, MAY_DELETE).status).toBe(0);
    expect(library(home, MAY_DELETE, { NLP_MS_TEST_CLUSTER: 'nlp-ms-584' }).status).toBe(1);
  });

  test.skipIf(process.getuid?.() === 0)('refuses when the records cannot be read, since it cannot tell', () => {
    const home = newHome();
    recordRun(home, otherRun);
    fs.chmodSync(recordsOf(home), 0o300);
    try {
      const r = library(home, MAY_DELETE);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(recordsOf(home));
    } finally {
      fs.chmodSync(recordsOf(home), 0o755);
    }
  });

  test.each([
    ['a run that would delete', MAY_DELETE],
    ['a run that would use the cluster', MAY_USE],
  ])('refuses %s whose own record cannot be written, since no other run would see it', (_label, claim) => {
    const home = newHome();
    breakRecordStore(home);
    const r = library(home, claim);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot record');
  });

  test('lets the override delete even when its record cannot be written', () => {
    const home = newHome();
    breakRecordStore(home);
    const r = library(home, "cluster_users_claim_delete 'teardown' true");
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('cannot record');
  });
});

describe('teardown-cluster.sh', () => {
  const FILES = { 'kubeconfig-test.yaml': 'default', 'tmp/nlp-ms-test/kind-test.yaml': 'default' };

  function teardown(home: string, args: string[] = [], env: Record<string, string> = {}) {
    const run = sandbox.newRun({
      HOME: home,
      STUB_KIND_CLUSTERS: 'nlp-ms-test',
      STUB_DOCKER_IMAGES: 'nlp-ms-test:test\nnlp-ms-test-agentic-tools:test',
      ...env,
    });
    lay(run.cwd, FILES);
    const treeBefore = run.tree();
    const result = spawnSync(BASH, [TEARDOWN_PATH, ...args], { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, run, treeBefore };
  }
  const changes = (run: Run): string[][] => run.calls().filter((call) => call[1] === 'delete' || call[1] === 'rmi');

  test.each([
    ['kind lists the cluster', {}],
    ['the other run has not created the cluster yet', { STUB_KIND_CLUSTERS: '' }],
  ])('refuses and removes nothing while another run uses the cluster and %s', (_label, env) => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = teardown(home, [], env);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`pid ${otherRun}`);
    expect(r.stderr).toContain(FLAG);
    expect(changes(r.run)).toEqual([]);
    expect(r.run.tree()).toEqual(r.treeBefore);
  });

  test(`deletes it all the same with ${FLAG}`, () => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = teardown(home, [FLAG]);
    expect(r.status, r.stderr).toBe(0);
    expect(changes(r.run).map((call) => call.slice(0, 2))).toEqual([
      ['kind', 'delete'],
      ['docker', 'rmi'],
      ['docker', 'rmi'],
    ]);
    expect(r.run.tree()).toEqual(['tmp/']);
  });

  test.each([
    ['no run is recorded', () => undefined],
    ['the recorded run has ended', (home: string) => recordRun(home, deadProcess())],
    ['the live run uses another cluster', (home: string) => recordRun(home, otherRun, 'nlp-ms-584')],
  ])('tears down as before when %s', (_label, arrange) => {
    const home = newHome();
    arrange(home);
    const r = teardown(home);
    expect(r.status, r.stderr).toBe(0);
    expect(changes(r.run)).toHaveLength(3);
    expect(r.run.tree()).toEqual(['tmp/']);
  });

  test('records itself as a run that deletes', () => {
    const home = newHome();
    expect(teardown(home).status).toBe(0);
    expect(readRecord(home, recordNames(home)[0])).toMatch(/^mode=teardown\ndeletes=yes$/m);
  });

  test('removes nothing when it cannot record itself', () => {
    const home = newHome();
    breakRecordStore(home);
    const r = teardown(home);
    expect(r.status).toBe(1);
    expect(changes(r.run)).toEqual([]);
    expect(r.run.tree()).toEqual(r.treeBefore);
  });
});

describe('run-integration-tests.sh', () => {
  // `kind create` fails, so a run that gets past the delete stops right after it.
  const runner = (home: string, args: string[], env: Record<string, string> = {}) =>
    runnerCopy(args, { HOME: home, STUB_KIND_CLUSTERS: 'nlp-ms-test', STUB_KIND_CREATE_STATUS: '1', ...KEYS, ...env });
  const deletes = (run: Run): string[][] => run.calls().filter((call) => call[0] === 'kind' && call[1] === 'delete');
  const onlyRecord = (home: string): string => {
    const names = recordNames(home);
    expect(names).toHaveLength(1);
    return readRecord(home, names[0]);
  };

  test.each([[[]], [['--batch', 'intent']], [['--file', 'version.test.ts']], [['--skip-build']]])(
    'a fresh run %j exits non-zero while another run uses the cluster: it calls no tool and keeps the last run log',
    (args) => {
      const home = newHome();
      recordRun(home, otherRun);
      const r = runner(home, args);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`pid ${otherRun}`);
      expect(r.stderr).toContain(FLAG);
      expect(r.run.calls()).toEqual([]);
      expect(r.log()).toBe(PREVIOUS_LOG);
    }
  );

  test.each([
    ['no run is recorded', () => undefined],
    ['the recorded run has ended', (home: string) => recordRun(home, deadProcess())],
  ])('a fresh run replaces the cluster as before when %s', (_label, arrange) => {
    const home = newHome();
    arrange(home);
    const r = runner(home, ['--skip-build']);
    expect(deletes(r.run)).toEqual([['kind', 'delete', 'cluster', '--name', 'nlp-ms-test', '--kubeconfig', './kubeconfig-test.yaml']]);
  });

  test(`a fresh run replaces a cluster in use with ${FLAG}, which is not passed to the tests`, () => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = runner(home, ['--skip-build', FLAG]);
    expect(deletes(r.run)).toHaveLength(1);
    expect(r.log()).not.toContain(`Running tests matching: ${FLAG}`);
  });

  test.each([
    ['still says it deletes when it stops before the new cluster exists', {}, 'yes'],
    ['says it only uses the cluster once the new one is created', { STUB_KIND_CREATE_STATUS: '0', STUB_KIND_EXPORT_STATUS: '1' }, 'no'],
  ])("a fresh run's record %s", (_label, env, value) => {
    const home = newHome();
    runner(home, ['--skip-build'], env);
    expect(onlyRecord(home)).toMatch(new RegExp(`^mode=fresh run\\ndeletes=${value}$`, 'm'));
  });

  test.each([[['--skip-build']], [['--skip-cluster', '--skip-build']]])('a run %j that cannot record itself calls no tool', (args) => {
    const home = newHome();
    breakRecordStore(home);
    const r = runner(home, args);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('cannot record');
    expect(r.run.calls()).toEqual([]);
  });

  test('a --skip-cluster run is refused while another run is about to delete the cluster', () => {
    const home = newHome();
    recordRun(home, otherRun, 'nlp-ms-test', 'yes');
    const r = runner(home, ['--skip-cluster', '--skip-build']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('being deleted or replaced');
    expect(r.run.calls()).toEqual([]);
    expect(r.log()).toBe(PREVIOUS_LOG);
  });

  test('--skip-cluster deletes nothing, so a run that only uses the cluster does not stop it; it records itself', () => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = runner(home, ['--skip-cluster', '--skip-build'], { STUB_KUBECTL_CLUSTER_INFO_STATUS: '1' });
    expect(r.stdout).toContain('--skip-cluster was set but no active cluster found');
    expect(deletes(r.run)).toEqual([]);
    const own = recordNames(home).filter((name) => name !== String(otherRun));
    expect(own).toHaveLength(1);
    expect(readRecord(home, own[0])).toMatch(/^mode=--skip-cluster run\ndeletes=no$/m);
  });

  test.each(['--dry-run', '--check-cluster', '--print-cluster-identity', '--list-batches'])('%s records nothing', (mode) => {
    const home = newHome();
    runner(home, [mode]);
    expect(recordNames(home)).toEqual([]);
  });
});

/**
 * A real `--skip-cluster` run that starts inside another run's `kind delete`: the setting that makes the stubbed `kind`
 * start it there, and how it ended.
 */
function joinDuringDelete() {
  const joiner = path.join(sandbox.dir, `joiner-${directories++}`);
  copyCheckout(joiner);
  const output = path.join(joiner, 'output');
  const status = path.join(joiner, 'status');
  const command =
    `STUB_ON_KIND_DELETE= STUB_CALLS='${joiner}/calls' STUB_KUBECTL_CLUSTER_INFO_STATUS=1 ` +
    `'${BASH}' '${path.join(joiner, RUNNER_IN_CHECKOUT)}' --skip-cluster --skip-build > '${output}' 2>&1; echo $? > '${status}'`;
  return {
    env: { ...KEYS, STUB_ON_KIND_DELETE: command },
    outcome: () => ({ status: fs.readFileSync(status, 'utf-8').trim(), output: fs.readFileSync(output, 'utf-8') }),
  };
}

describe('a run that starts to use the cluster while it is being deleted', () => {
  test.each([
    [
      'the teardown',
      (env: Record<string, string>) => {
        const run = sandbox.newRun(env);
        spawnSync(BASH, [TEARDOWN_PATH], { cwd: run.cwd, env: run.env });
      },
    ],
    [
      'a fresh run',
      (env: Record<string, string>) => {
        runnerCopy(['--skip-build'], { STUB_KIND_CREATE_STATUS: '1', ...env });
      },
    ],
    [
      'the cleanup after a passing run',
      (env: Record<string, string>) => {
        const run = sandbox.newRun(env);
        spawnSync(BASH, bashC(cleanupScript()), { cwd: run.cwd, env: run.env });
      },
    ],
  ])('is refused, when %s deletes it', (_label, deleteCluster) => {
    const joiner = joinDuringDelete();
    deleteCluster({ HOME: newHome(), STUB_KIND_CLUSTERS: 'nlp-ms-test', ...joiner.env });
    const outcome = joiner.outcome();
    expect(outcome.output).toContain('being deleted or replaced');
    expect(outcome.status).toBe('1');
  });
});

describe('the cleanup after a passing run', () => {
  function cleanup(home: string, force = false) {
    const run = sandbox.newRun({ HOME: home, STUB_KIND_CLUSTERS: 'nlp-ms-test' });
    const files: Layout = { 'kubeconfig-test.yaml': 'default', 'tmp/nlp-ms-test/kind-test.yaml': 'default' };
    lay(run.cwd, files);
    const treeBefore = run.tree();
    const result = spawnSync(BASH, bashC(cleanupScript(force)), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, run, treeBefore };
  }

  test.each([false, true])('keeps the cluster, its files and its images when another run has joined it (override given: %s)', (force) => {
    const home = newHome();
    recordRun(home, otherRun);
    const r = cleanup(home, force);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Cluster kept');
    expect(r.stderr).toContain(`pid ${otherRun}`);
    expect(r.run.calls()).toEqual([]);
    expect(r.run.tree()).toEqual(r.treeBefore);
  });

  test('keeps the cluster when it cannot record that it is about to delete it', () => {
    const home = newHome();
    breakRecordStore(home);
    const r = cleanup(home);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('Cluster kept');
    expect(r.run.calls()).toEqual([]);
    expect(r.run.tree()).toEqual(r.treeBefore);
  });

  test('deletes it as before when no other run uses it', () => {
    const r = cleanup(newHome());
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls().filter((call) => call[1] === 'delete')).toHaveLength(1);
    expect(r.run.tree()).toEqual(['tmp/']);
  });
});
