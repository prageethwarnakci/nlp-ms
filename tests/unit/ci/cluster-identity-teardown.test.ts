/**
 * Unit Test: teardown-cluster.sh tears down the cluster of the identity, and only that one (GitHub #615, OpenSpec change
 * make-test-cluster-identity-one-setting)
 *
 * Runs the REAL tests/integration/infrastructure/teardown-cluster.sh in a scratch directory (it works relative to the directory
 * it is started in, as it always did) with recording stubs of kind and docker first on PATH, so no cluster or image is touched.
 *  - With no setting the calls are the ones the script has always made (recorded from the script before this change), and its
 *    messages are unchanged.
 *  - With NLP_MS_TEST_CLUSTER=nlp-ms-584 it deletes only that cluster, its kubeconfig, its rendered Kind config and its two
 *    images; the default cluster, ./kubeconfig-test.yaml and the default images are left alone.
 *  - A container named qdrant-test is left alone, whatever the identity: the script makes no `docker rm` (GitHub #654).
 *  - An unusable setting is refused before any tool runs. So are the settings that would make this script remove what another
 *    cluster owns (a kubeconfig that is not in the cluster's own directory, such as the default kubeconfig or the one of another
 *    cluster, however it is reached; a name that shares an image tag with another cluster) and a name that is a ./tmp directory
 *    some script deletes the files of (sessions), where this cluster keeps its kubeconfig.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2, which runs this #!/bin/bash script by default).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  BASH,
  LINKED_OWN_KUBECONFIG_CASES,
  OTHER_CLUSTER_CONTENT,
  OTHER_CLUSTER_KUBECONFIG,
  OVERRIDE_SETTINGS,
  Sandbox,
  TEARDOWN_PATH,
  lay,
  type Layout,
  type Run,
} from './_helpers/cluster-identity-harness';

const BOTH_CLUSTERS = 'nlp-ms-test\nnlp-ms-584';
const ALL_IMAGES = 'nlp-ms-test:test\nnlp-ms-test-agentic-tools:test\nnlp-ms-584:test\nnlp-ms-584-agentic-tools:test';
const TABLE = ['--format', 'table {{.Repository}}:{{.Tag}}'];
/** What each cluster has on disk (relative to the directory the teardown runs in). */
const DEFAULT_FILES = { 'kubeconfig-test.yaml': 'default', 'tmp/nlp-ms-test/kind-test.yaml': 'default' };
const OTHER_FILES = { 'tmp/nlp-ms-584/kubeconfig-test.yaml': 'other', 'tmp/nlp-ms-584/kind-test.yaml': 'other' };

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('cluster-identity-teardown-test');
});
afterAll(() => sandbox.dispose());

interface Teardown {
  status: number | null;
  stdout: string;
  stderr: string;
  run: Run;
  /** What the directory held before the script ran: `files`, and nothing else. */
  treeBefore: string[];
}

/** Run the teardown with `env` in a fresh directory holding `files` (files, directories and symbolic links, see `lay`). */
function teardown(env: Record<string, string>, files: Layout = {}): Teardown {
  const run = sandbox.newRun({ STUB_KIND_CLUSTERS: BOTH_CLUSTERS, STUB_DOCKER_IMAGES: ALL_IMAGES, ...env });
  lay(run.cwd, files);
  const treeBefore = run.tree();
  const result = spawnSync(BASH, [TEARDOWN_PATH], { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, run, treeBefore };
}

/** The calls of a teardown of `name`, whose kubeconfig is `kubeconfig` (an absolute path), when everything exists and is removed. */
function expectedCalls(name: string, kubeconfig: string): string[][] {
  return [
    ['kind', 'get', 'clusters'],
    ['kind', 'delete', 'cluster', `--name=${name}`, `--kubeconfig=${kubeconfig}`],
    ['docker', 'images', ...TABLE],
    ['docker', 'rmi', '-f', `${name}:test`],
    ['docker', 'images', ...TABLE],
    ['docker', 'rmi', '-f', `${name}-agentic-tools:test`],
    ['kind', 'get', 'clusters'],
  ];
}

describe('with the default identity', () => {
  test('makes the calls the script has always made, removes the kubeconfig and the rendered Kind config, and prints the same messages', () => {
    const r = teardown({}, DEFAULT_FILES);
    const cwd = r.run.cwd;
    expect(r.status, r.stderr).toBe(0);
    // Recorded from the unmodified script, with these stubs, on f5ca32e9, less the `docker ps -a` that GitHub #654 removed.
    expect(r.run.calls()).toEqual([
      ['kind', 'get', 'clusters'],
      ['kind', 'delete', 'cluster', '--name=nlp-ms-test', `--kubeconfig=${cwd}/kubeconfig-test.yaml`],
      ['docker', 'images', '--format', 'table {{.Repository}}:{{.Tag}}'],
      ['docker', 'rmi', '-f', 'nlp-ms-test:test'],
      ['docker', 'images', '--format', 'table {{.Repository}}:{{.Tag}}'],
      ['docker', 'rmi', '-f', 'nlp-ms-test-agentic-tools:test'],
      ['kind', 'get', 'clusters'],
    ]);
    expect(r.run.tree()).toEqual(['tmp/']);
    for (const text of [
      '🗑️  Deleting Kind cluster: nlp-ms-test',
      `🗑️  Removing test kubeconfig: ${cwd}/kubeconfig-test.yaml`,
      '  Removing nlp-ms-test:test...',
      '  Removing nlp-ms-test-agentic-tools:test...',
      '✅ Integration test cluster teardown complete!',
    ]) {
      expect(r.stdout).toContain(text);
    }
  });
});

describe('with another cluster name', () => {
  test('deletes only that cluster, its kubeconfig, its rendered Kind config and its two images', () => {
    const r = teardown(OVERRIDE_SETTINGS, { ...DEFAULT_FILES, ...OTHER_FILES });
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls()).toEqual(expectedCalls('nlp-ms-584', `${r.run.cwd}/tmp/nlp-ms-584/kubeconfig-test.yaml`));
    // The default cluster's kubeconfig and rendered config stay; the other cluster's directory is gone with its files.
    expect(r.run.tree()).toEqual(['kubeconfig-test.yaml', 'tmp/', 'tmp/nlp-ms-test/', 'tmp/nlp-ms-test/kind-test.yaml']);
  });

  test('never names the default cluster, its kubeconfig or its images', () => {
    const r = teardown(OVERRIDE_SETTINGS, { ...DEFAULT_FILES, ...OTHER_FILES });
    const defaultThings = ['nlp-ms-test', '--name=nlp-ms-test', 'nlp-ms-test:test', 'nlp-ms-test-agentic-tools:test', `--kubeconfig=${r.run.cwd}/kubeconfig-test.yaml`];
    const arguments_ = r.run.calls().flatMap((call) => call.slice(1));
    expect(arguments_.length).toBeGreaterThan(0);
    for (const thing of defaultThings) expect(arguments_).not.toContain(thing);
  });

  test("removes a kubeconfig given by NLP_MS_TEST_KUBECONFIG in the cluster's own directory, relative to the directory it runs in", () => {
    const own = 'tmp/nlp-ms-584/custom/kubeconfig-test.yaml';
    const r = teardown({ ...OVERRIDE_SETTINGS, NLP_MS_TEST_KUBECONFIG: `./${own}` }, { [own]: 'mine', ...DEFAULT_FILES });
    expect(r.run.calls()[1]).toEqual(['kind', 'delete', 'cluster', '--name=nlp-ms-584', `--kubeconfig=${r.run.cwd}/${own}`]);
    expect(r.run.tree()).not.toContain(own);
    expect(r.run.tree()).toContain('kubeconfig-test.yaml');
  });

  test.each([
    ['the cluster is not listed by kind', 'nlp-ms-test'],
    ['kind lists only names that contain it', 'nlp-ms-5840\nxnlp-ms-584'],
  ])('does not delete anything when %s, and says so', (_label, listed) => {
    const r = teardown({ ...OVERRIDE_SETTINGS, STUB_KIND_CLUSTERS: listed }, DEFAULT_FILES);
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls().filter((call) => call[1] === 'delete')).toEqual([]);
    expect(r.stdout).toContain('Cluster nlp-ms-584 does not exist');
    expect(r.run.tree()).toContain('kubeconfig-test.yaml');
  });
});

describe('a container named qdrant-test (GitHub #654)', () => {
  // The script once force-removed any container of this name. The runner has deployed Qdrant inside the Kind cluster since 13008d57, so only
  // somebody else's container can have it. The script makes no `docker rm` and names the container in no call; it still runs to its end (so
  // it cannot pass by stopping where the removal was), and prints nothing about Qdrant (the integration guide quotes its output).
  test.each([
    ['the default identity', {}],
    ['another name', OVERRIDE_SETTINGS],
  ])('leaves a container that `docker ps -a` lists as qdrant-test alone, with %s', (_label, settings) => {
    const r = teardown({ ...settings, STUB_DOCKER_PS: 'qdrant-test' });
    // The run's directory is under the checkout, whose own name may hold "qdrant-test": compare what the script did, not where it ran.
    const here = (text: string) => text.split(r.run.cwd).join('<cwd>');
    const calls = r.run.calls().map((call) => call.map(here));
    expect(calls.filter(([tool, verb]) => tool === 'docker' && verb === 'rm')).toEqual([]);
    expect(calls.filter((call) => call.some((arg) => arg.includes('qdrant-test')))).toEqual([]);
    expect(r.status, r.stderr).toBe(0);
    expect(here(r.stdout)).toContain('✅ Integration test cluster teardown complete!');
    expect(here(r.stdout)).not.toMatch(/qdrant/i);
  });
});

describe('an unusable setting', () => {
  // The third name would share a tag with the cluster nlp-ms-584: its main image nlp-ms-584-agentic-tools:test is that cluster's agentic
  // image, which this script would remove while the other cluster's run expects it (review CR-002). The last is a directory of ./tmp
  // that the runner deletes the files of once a cluster is up, where this cluster would keep its kubeconfig (GitHub #615).
  test.each([
    ['NLP_MS_TEST_CLUSTER', 'My_Cluster'],
    ['NLP_MS_TEST_HTTPS_PORT', '65536'],
    ['NLP_MS_TEST_CLUSTER', 'nlp-ms-584-agentic-tools'],
    ['NLP_MS_TEST_CLUSTER', 'sessions'],
  ])('%s=%s is refused before any tool runs, and nothing is removed', (setting, value) => {
    const r = teardown({ [setting]: value }, DEFAULT_FILES);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(setting);
    expect(r.run.calls()).toEqual([]);
    expect(r.run.tree()).toEqual(['kubeconfig-test.yaml', 'tmp/', 'tmp/nlp-ms-test/', 'tmp/nlp-ms-test/kind-test.yaml']);
  });
});

describe('another cluster given the default kubeconfig', () => {
  // The runner would write the other cluster's kubeconfig over ./kubeconfig-test.yaml, and this script would then remove it: the
  // file of the default cluster, which another run may be using (review CR-001). `<cwd>` is the directory the script is started in.
  test.each(['./kubeconfig-test.yaml', 'kubeconfig-test.yaml', '<cwd>/kubeconfig-test.yaml'])('%s is refused before any tool runs, and the default kubeconfig stays', (value) => {
    const r = teardown({ ...OVERRIDE_SETTINGS, NLP_MS_TEST_KUBECONFIG: value }, { ...DEFAULT_FILES, ...OTHER_FILES });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('NLP_MS_TEST_KUBECONFIG');
    expect(r.stderr).toContain('NLP_MS_TEST_CLUSTER');
    expect(r.run.calls()).toEqual([]);
    expect(r.run.tree()).toEqual(['kubeconfig-test.yaml', 'tmp/', 'tmp/nlp-ms-584/', 'tmp/nlp-ms-584/kind-test.yaml', 'tmp/nlp-ms-584/kubeconfig-test.yaml', 'tmp/nlp-ms-test/', 'tmp/nlp-ms-test/kind-test.yaml']);
  });

  test('the default cluster may still be torn down with its own kubeconfig named, and it is removed', () => {
    const r = teardown({ NLP_MS_TEST_KUBECONFIG: './kubeconfig-test.yaml' }, DEFAULT_FILES);
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls()[1]).toEqual(['kind', 'delete', 'cluster', '--name=nlp-ms-test', `--kubeconfig=${r.run.cwd}/kubeconfig-test.yaml`]);
    expect(r.run.tree()).toEqual(['tmp/']);
  });
});

describe('a kubeconfig that belongs to another cluster (review CR-003)', () => {
  // The teardown removes the kubeconfig it is given, and a fresh run writes the cluster's kubeconfig there: a value left over in a shell
  // that names the file of another cluster must stop the script before any tool runs and before any file goes. Both clusters have files.
  const BOTH = { ...DEFAULT_FILES, ...OTHER_FILES };
  // The kubeconfig derived for nlp-ms-584: the file of another cluster for nlp-ms-615 and for the default cluster, its own for nlp-ms-584.
  const KUBECONFIG_584 = './tmp/nlp-ms-584/kubeconfig-test.yaml';
  const MINE = { NLP_MS_TEST_CLUSTER: 'nlp-ms-615' };

  // Review CR-004: the kubeconfig that nlp-ms-615 derives for itself is the file of nlp-ms-584 reached through a link, with the setting not set or
  // set to that path. The rows come from the harness, and the script must stop on each before any tool runs.
  const REFUSED: Array<[string, Record<string, string>, Layout]> = [
    ["another cluster's derived kubeconfig (the reviewer's example)", { ...MINE, NLP_MS_TEST_KUBECONFIG: KUBECONFIG_584 }, BOTH],
    ['the same, with the default cluster', { NLP_MS_TEST_KUBECONFIG: KUBECONFIG_584 }, BOTH],
    ["a directory that only starts with the cluster's own name", { ...MINE, NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615-b/kubeconfig-test.yaml' }, { ...BOTH, 'tmp/nlp-ms-615-b/kubeconfig-test.yaml': 'b' }],
    ["a .. part that leads to another cluster's kubeconfig", { ...MINE, NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615/../nlp-ms-584/kubeconfig-test.yaml' }, BOTH],
    ["a directory link to another cluster's directory", { ...MINE, NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615/link/kubeconfig-test.yaml' }, { ...BOTH, 'tmp/nlp-ms-615/link': { link: '../nlp-ms-584' } }],
    ...LINKED_OWN_KUBECONFIG_CASES.map(({ what, settings, layout }): [string, Record<string, string>, Layout] => [what, settings, { ...BOTH, ...layout }]),
  ];

  test.each(REFUSED)('%s is refused before any tool runs, and every file stays as it was', (_what, env, files) => {
    const r = teardown(env, files);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('NLP_MS_TEST_KUBECONFIG');
    expect(r.stderr).toContain('NLP_MS_TEST_CLUSTER');
    expect(r.run.calls()).toEqual([]);
    expect(r.run.tree()).toEqual(r.treeBefore);
    expect(fs.readFileSync(path.join(r.run.cwd, OTHER_CLUSTER_KUBECONFIG), 'utf-8')).toBe(OTHER_CLUSTER_CONTENT);
  });

  test("removes the cluster's own kubeconfig when it is given as the derived path, and nothing of the other cluster", () => {
    const r = teardown({ ...OVERRIDE_SETTINGS, NLP_MS_TEST_KUBECONFIG: KUBECONFIG_584 }, BOTH);
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.tree()).toEqual(['kubeconfig-test.yaml', 'tmp/', 'tmp/nlp-ms-test/', 'tmp/nlp-ms-test/kind-test.yaml']);
  });
});

describe("the default cluster's ./kubeconfig-test.yaml as a link (a developer may keep it so, and it always worked)", () => {
  // The default file is today's file and is not looked at (cluster-identity-library.test.ts): the teardown removes the link, with `rm`, and never
  // the file it leads to, which may be the kubeconfig of the shared cluster that other worktrees use too.
  test('removes the link and leaves the file it leads to', () => {
    const r = teardown({}, { 'shared/kubeconfig-test.yaml': 'the shared cluster', 'kubeconfig-test.yaml': { link: 'shared/kubeconfig-test.yaml' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls()[1]).toEqual(['kind', 'delete', 'cluster', '--name=nlp-ms-test', `--kubeconfig=${r.run.cwd}/kubeconfig-test.yaml`]);
    expect(r.run.tree()).toEqual(['shared/', 'shared/kubeconfig-test.yaml']);
    expect(fs.readFileSync(path.join(r.run.cwd, 'shared/kubeconfig-test.yaml'), 'utf-8')).toBe('the shared cluster');
  });
});
