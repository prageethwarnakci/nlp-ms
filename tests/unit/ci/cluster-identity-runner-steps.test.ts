/**
 * Unit Test: the steps of a run of run-integration-tests.sh use the cluster identity (GitHub #615, OpenSpec change
 * make-test-cluster-identity-one-setting)
 *
 * A real run needs a cluster, so it cannot run here. What can: the runner's own lines for each step, taken out of the file
 * (never a copy) and run under `set -e`, as the runner runs them, with recording stubs of kind, kubectl, docker, helm and npm
 * first on PATH. Each test states what the step asks of those tools, for the default identity (it must equal what the runner
 * has always asked) and for another name and ingress port (it must name only that cluster, its kubeconfig and its images):
 *  - the fresh path: delete, create (with the rendered Kind config) and export for the named cluster only;
 *  - the corporate CA step and --skip-cluster, which name the cluster and its kubeconfig;
 *  - the environment handed to the test processes (kubeconfig, name, ingress port and URL of the runner);
 *  - the cleanup of a passing run: only the named cluster, its kubeconfig, its rendered config and its two images;
 *  - the image build and load, and the Helm install, which name the images after the cluster;
 *  - the step that cleans old session files and debug output out of ./tmp once the cluster is up, and the other script that
 *    removes a ./tmp directory by name: they wipe the files of a cluster kept in ./tmp/<name>/ for exactly the names the library
 *    refuses.
 * A step whose lines cannot be found fails with the text it looked for, so a restructured runner is noticed.
 *
 * POD_LOG_TEST_BASH=/bin/bash selects another bash (macOS ships 3.2; the default is `bash` on PATH).
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { extractBashFunction } from './_helpers/bash-function';
import {
  BASH,
  DEFAULT_IDENTITY,
  KIND_CONFIG_PATH,
  LIBRARY_PATH,
  LINKED_OWN_KUBECONFIG_CASES,
  OTHER_CLUSTER_KUBECONFIG,
  OVERRIDE_IDENTITY,
  OVERRIDE_SETTINGS,
  REPO_ROOT,
  RUNNER_PATH,
  Sandbox,
  USERS_LIBRARY_PATH,
  bashC,
  lay,
  type Layout,
  type Run,
} from './_helpers/cluster-identity-harness';

const RUNNER_SOURCE = fs.readFileSync(RUNNER_PATH, 'utf-8');
const RUNNER_LINES = RUNNER_SOURCE.split('\n');

/** The runner's lines from the first one containing `from` through the first later one containing `to`. */
function runnerLines(from: string, to: string): string {
  const start = RUNNER_LINES.findIndex((line) => line.includes(from));
  if (start < 0) throw new Error(`no line of the runner contains: ${from}`);
  const end = RUNNER_LINES.findIndex((line, i) => i > start && line.includes(to));
  if (end < 0) throw new Error(`no line of the runner after "${from}" contains: ${to}`);
  return RUNNER_LINES.slice(start, end + 1).join('\n');
}

/** Read per test, so a step whose lines moved fails only its own tests. */
const STEP = {
  fresh: () => runnerLines('log_info "Rendering the Kind configuration for', 'export KUBECONFIG='),
  hints: () => runnerLines('if [ $EXIT_CODE -eq 0 ] && [[ "$KEEP_CLUSTER" == "true" ]]; then', 'exit $EXIT_CODE'),
  reuse: () => runnerLines('log_info "Reusing existing Kind cluster (--skip-cluster)"', 'log_info "✅ Cluster reachable"'),
  exports: () => runnerLines('Export common test env vars', 'export AI_PROVIDER'),
  cleanup: () => runnerLines('log_info "Cleaning up test cluster and resources..."', 'log_info "✅ Docker test images removed"'),
  prepare: () => runnerLines('log_info "Cleaning up old session files and debug prompts/outputs..."', 'mkdir -p ./tmp/sessions ./tmp/debug-ai'),
  config: () => RUNNER_LINES.filter((line) => /^(TEST_AUTH_TOKEN|MCP_URL)=/.test(line)).join('\n'),
};

function identityCase(label: string, settings: Record<string, string>, identity: Record<string, string>) {
  return {
    label,
    settings,
    name: identity.NLP_MS_TEST_CLUSTER,
    kubeconfig: identity.NLP_MS_TEST_KUBECONFIG,
    kindConfig: identity.NLP_MS_TEST_KIND_CONFIG,
    image: identity.NLP_MS_TEST_IMAGE,
    agentic: identity.NLP_MS_TEST_AGENTIC_IMAGE,
    ingressPort: identity.NLP_MS_TEST_INGRESS_PORT,
    url: identity.NLP_MS_TEST_MCP_URL,
  };
}
const DEFAULT_CASE = identityCase('the default identity', {}, DEFAULT_IDENTITY);
const OVERRIDE_CASE = identityCase('another name and ingress port', OVERRIDE_SETTINGS, OVERRIDE_IDENTITY);
const CASES = [DEFAULT_CASE, OVERRIDE_CASE];

const PREAMBLE = [
  'log_info()  { echo "[INFO] $1"; }',
  'log_warn()  { echo "[WARN] $1"; }',
  'log_error() { echo "[ERROR] $1"; }',
  `source '${LIBRARY_PATH}' || exit $?`,
  `source '${USERS_LIBRARY_PATH}' || exit $?`,
].join('\n');

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('cluster-identity-runner-steps-test');
});
afterAll(() => sandbox.dispose());

interface StepResult {
  status: number | null;
  stdout: string;
  stderr: string;
  run: Run;
  /** What the directory held before `body` ran: `files`, and nothing else. */
  treeBefore: string[];
}

/** Run `body` after the library is sourced, under `set -e` as the runner runs, with `files` (see `lay`) in the directory. */
function runSteps(settings: Record<string, string>, body: string, files: Layout = {}): StepResult {
  const run = sandbox.newRun(settings);
  lay(run.cwd, files);
  const treeBefore = run.tree();
  const result = spawnSync(BASH, bashC(`${PREAMBLE}\n${body}`, ['-e']), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, run, treeBefore };
}

const printKubeconfig = `\nprintf 'KUBECONFIG=%s\\n' "$KUBECONFIG"`;

describe('creating the cluster (the fresh path)', () => {
  test.each(CASES)('$label: deletes, creates and exports only its own cluster, with its own kubeconfig and the rendered Kind config', (c) => {
    const r = runSteps(c.settings, STEP.fresh() + printKubeconfig);
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls()).toEqual([
      ['kind', 'delete', 'cluster', '--name', c.name, '--kubeconfig', c.kubeconfig],
      ['kind', 'create', 'cluster', '--name', c.name, `--config=${c.kindConfig}`, '--kubeconfig', c.kubeconfig],
      ['kind', 'export', 'kubeconfig', '--name', c.name, '--kubeconfig', c.kubeconfig],
    ]);
    expect(r.stdout).toContain(`KUBECONFIG=${c.kubeconfig}\n`);
  });

  test('hands kind the committed Kind config for the default identity, and the host ports of the settings for another', () => {
    const asCommitted = runSteps({}, STEP.fresh()).run.handedConfig();
    expect(asCommitted?.equals(fs.readFileSync(KIND_CONFIG_PATH))).toBe(true);

    const text = runSteps(OVERRIDE_SETTINGS, STEP.fresh()).run.handedConfig()?.toString('utf-8') ?? '';
    expect(text).toContain('name: nlp-ms-584\n');
    expect(text).toContain('    hostPort: 18180\n');
    expect(text).not.toContain('hostPort: 8180');
  });

  test("a Kind config that is a link to another cluster's kubeconfig is refused before the cluster is deleted, and that kubeconfig stays", () => {
    // The renderer writes with a redirect, which follows a link (review CR-004); the fresh path renders first, so nothing has been deleted yet.
    const files = { [OTHER_CLUSTER_KUBECONFIG]: 'the other cluster', 'tmp/nlp-ms-615/kind-test.yaml': { link: '../nlp-ms-584/kubeconfig-test.yaml' } };
    const r = runSteps({ NLP_MS_TEST_CLUSTER: 'nlp-ms-615' }, STEP.fresh(), files);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('[ERROR] Failed to render the Kind configuration');
    expect(r.stderr).toContain('is a symbolic link');
    expect(r.run.calls()).toEqual([]);
    expect(fs.readFileSync(path.join(r.run.cwd, OTHER_CLUSTER_KUBECONFIG), 'utf-8')).toBe('the other cluster');
  });

  test('trusts the corporate CA inside the nodes of its own cluster', () => {
    const r = runSteps(OVERRIDE_SETTINGS, STEP.fresh(), { 'corporate-ca.pem': 'not a real certificate' });
    const node = 'nlp-ms-584-control-plane';
    expect(r.run.calls().slice(3)).toEqual([
      ['kind', 'get', 'nodes', '--name', 'nlp-ms-584'],
      ['docker', 'cp', './corporate-ca.pem', `${node}:/usr/local/share/ca-certificates/corporate-ca.crt`],
      ['docker', 'exec', node, 'update-ca-certificates'],
      ['docker', 'exec', node, 'systemctl', 'restart', 'containerd'],
    ]);
  });
});

describe('reusing the cluster (--skip-cluster)', () => {
  test.each(CASES)('$label: checks the cluster through its own kubeconfig', (c) => {
    const r = runSteps(c.settings, STEP.reuse() + printKubeconfig);
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls()).toEqual([['kubectl', 'cluster-info', '--kubeconfig', c.kubeconfig]]);
    expect(r.stdout).toContain(`KUBECONFIG=${c.kubeconfig}\n`);
  });
});

describe('the environment of the test processes', () => {
  const printEnvironment = `\n"$BASH" --norc -c 'printf "%s\\n" "$KUBECONFIG" "$NLP_MS_TEST_CLUSTER" "$NLP_MS_TEST_KUBECONFIG" "$NLP_MS_TEST_INGRESS_PORT" "$MCP_BASE_URL"'`;

  test.each(CASES)('$label: they get the kubeconfig, the name, the ingress port and the URL of the runner, whatever MCP_URL the caller has', (c) => {
    const r = runSteps({ ...c.settings, MCP_URL: 'http://elsewhere.test:1' }, `${STEP.config()}\n${STEP.exports()}${printEnvironment}`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.split('\n').slice(0, 5)).toEqual([c.kubeconfig, c.name, c.kubeconfig, c.ingressPort, c.url]);
  });
});

describe('cleaning up after a passing run', () => {
  // Both clusters have files here: whatever the run removes, the other's stay.
  const FILES = {
    'kubeconfig-test.yaml': 'the default cluster',
    'tmp/nlp-ms-test/kind-test.yaml': 'the default cluster',
    'tmp/nlp-ms-584/kubeconfig-test.yaml': 'the other cluster',
    'tmp/nlp-ms-584/kind-test.yaml': 'the other cluster',
  };
  const BOTH_LISTED = { STUB_KIND_CLUSTERS: 'nlp-ms-test\nnlp-ms-584' };
  const otherLeft = ['tmp/', 'tmp/nlp-ms-584/', 'tmp/nlp-ms-584/kind-test.yaml', 'tmp/nlp-ms-584/kubeconfig-test.yaml'];
  const defaultLeft = ['kubeconfig-test.yaml', 'tmp/', 'tmp/nlp-ms-test/', 'tmp/nlp-ms-test/kind-test.yaml'];

  test.each([
    { c: DEFAULT_CASE, left: otherLeft },
    { c: OVERRIDE_CASE, left: defaultLeft },
  ])('$c.label: deletes its cluster, its kubeconfig, its rendered config and its two images, and nothing of the other', ({ c, left }) => {
    const r = runSteps({ ...c.settings, ...BOTH_LISTED }, STEP.cleanup(), FILES);
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls()).toEqual([
      ['kind', 'get', 'clusters'],
      ['kind', 'delete', 'cluster', `--name=${c.name}`, `--kubeconfig=${c.kubeconfig}`],
      ['docker', 'rmi', '-f', c.image],
      ['docker', 'rmi', '-f', c.agentic],
    ]);
    expect(r.run.tree()).toEqual(left);
  });

  test.each(['nlp-ms-test', 'nlp-ms-5840\nxnlp-ms-584'])('does not delete a cluster that kind does not list under exactly its name (kind lists %j), and still removes its images', (listed) => {
    const r = runSteps({ ...OVERRIDE_SETTINGS, STUB_KIND_CLUSTERS: listed }, STEP.cleanup(), FILES);
    expect(r.run.calls()).toEqual([
      ['kind', 'get', 'clusters'],
      ['docker', 'rmi', '-f', OVERRIDE_CASE.image],
      ['docker', 'rmi', '-f', OVERRIDE_CASE.agentic],
    ]);
  });

  // Another cluster's kubeconfig, by its path (review CR-003) or reached through a link from the kubeconfig the cluster derives for itself, with the
  // setting not set or set to that path (review CR-004): refused before the fresh path can write over it or the cleanup remove it.
  test.each([
    ["another cluster's kubeconfig", { NLP_MS_TEST_CLUSTER: 'nlp-ms-615', NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-584/kubeconfig-test.yaml' }, FILES],
    ...LINKED_OWN_KUBECONFIG_CASES.map(({ what, settings, layout }): [string, Record<string, string>, Layout] => [what, settings, { ...FILES, ...layout }]),
  ])('%s is refused before its fresh path can write over it or its cleanup remove it', (_what, settings, files) => {
    for (const step of [STEP.fresh(), STEP.cleanup()]) {
      const r = runSteps({ ...settings, ...BOTH_LISTED }, step, files);
      expect(r.status).not.toBe(0);
      expect(r.run.calls()).toEqual([]);
      expect(r.run.tree()).toEqual(r.treeBefore);
      expect(fs.readFileSync(path.join(r.run.cwd, OTHER_CLUSTER_KUBECONFIG), 'utf-8')).toBe(files[OTHER_CLUSTER_KUBECONFIG]);
    }
  });

  test("a default kubeconfig that is a link to the shared cluster's file is removed as a link, and the file it leads to stays", () => {
    // Today's behaviour, kept (cluster-identity-library.test.ts, "the default cluster's own file"): `rm` takes the link and not its target.
    const r = runSteps(BOTH_LISTED, STEP.cleanup(), { 'shared/kubeconfig-test.yaml': 'the shared cluster', 'kubeconfig-test.yaml': { link: 'shared/kubeconfig-test.yaml' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.tree()).toEqual(['shared/', 'shared/kubeconfig-test.yaml']);
    expect(fs.readFileSync(path.join(r.run.cwd, 'shared/kubeconfig-test.yaml'), 'utf-8')).toBe('the shared cluster');
  });

  test('keeps ./tmp/<name>/ when it still holds a file of its own', () => {
    const r = runSteps({ ...OVERRIDE_SETTINGS, ...BOTH_LISTED }, STEP.cleanup(), { ...FILES, 'tmp/nlp-ms-584/notes.txt': 'mine' });
    expect(r.run.tree()).toEqual(expect.arrayContaining(['tmp/nlp-ms-584/', 'tmp/nlp-ms-584/notes.txt']));
    expect(r.run.tree()).not.toContain('tmp/nlp-ms-584/kind-test.yaml');
    expect(r.run.tree()).not.toContain('tmp/nlp-ms-584/kubeconfig-test.yaml');
  });
});

describe('the hints at the end of a run', () => {
  const finish = (c: (typeof CASES)[number], exitCode: number, keepCluster: boolean) =>
    runSteps(c.settings, `EXIT_CODE=${exitCode}\nKEEP_CLUSTER=${keepCluster}\n${STEP.hints()}`);
  // A command pasted from a hint without the settings would act on the default cluster, which another run may hold.
  const prefixOf = (c: (typeof CASES)[number]) => (c === DEFAULT_CASE ? '' : 'NLP_MS_TEST_CLUSTER=nlp-ms-584 NLP_MS_TEST_INGRESS_PORT=18180 ');

  test.each(CASES)('$label: the re-run hint carries the settings that differ from the defaults, and is today\'s text when none does', (c) => {
    const r = finish(c, 0, true);
    expect(r.stdout).toContain(`[INFO] Re-run fast:  ${prefixOf(c)}./run-integration-tests.sh --skip-build --skip-cluster --batch <name>\n`);
  });

  test.each(CASES)('$label: the hints after a failure name the cluster the teardown and the re-run must act on', (c) => {
    const r = finish(c, 1, false);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`[ERROR] Run '${prefixOf(c)}./tests/integration/infrastructure/teardown-cluster.sh' to clean up.\n`);
    expect(r.stdout).toContain(`[ERROR]   ${prefixOf(c)}./run-integration-tests.sh --batch <name> --skip-cluster\n`);
  });
});

describe('the images', () => {
  const buildFunction = () => extractBashFunction(RUNNER_SOURCE, 'build_and_load_app_images', RUNNER_PATH);
  const loads = (c: (typeof CASES)[number]) => [
    ['kind', 'load', 'docker-image', c.image, '--name', c.name],
    ['kind', 'load', 'docker-image', c.agentic, '--name', c.name],
  ];

  test.each(CASES)('$label: are built, tagged and loaded under names made from the cluster name', (c) => {
    const r = runSteps(c.settings, `${buildFunction()}\nbuild_and_load_app_images`);
    expect(r.status, r.stderr).toBe(0);
    expect(r.run.calls()).toEqual([
      ['npm', 'pack'],
      ['docker', 'build', '-t', c.image, '.'],
      ['docker', 'build', '-t', c.agentic, './packages/agentic-tools'],
      ...loads(c),
    ]);
  });

  test.each(CASES)('$label: with SKIP_DOCKER_BUILD only the loads run, and the message names the two images', (c) => {
    const r = runSteps({ ...c.settings, SKIP_DOCKER_BUILD: 'true' }, `${buildFunction()}\nbuild_and_load_app_images`);
    expect(r.run.calls()).toEqual(loads(c));
    expect(r.stdout).toContain(`using already-loaded ${c.image} / ${c.agentic} images`);
  });

  test.each(CASES)('$label: the Helm install names the same two images', (c) => {
    const body = [
      'write_nlp_ms_helm_values() { NLP_MS_HELM_VALUES_FILE=./helm-values.json; : > "$NLP_MS_HELM_VALUES_FILE"; }',
      'AI_PROVIDER=custom',
      'DEPLOY_AI_MODEL=ai-stub',
      'postgres_enabled_flag=false',
      'MCP_SERVERS_JSON={}',
      'CORPORATE_CA_FLAGS=()',
      'EMBEDDINGS_HELM_FLAGS=()',
      extractBashFunction(RUNNER_SOURCE, 'helm_install_nlp_ms', RUNNER_PATH),
      'helm_install_nlp_ms',
    ].join('\n');
    const r = runSteps(c.settings, body);
    expect(r.status, r.stderr).toBe(0);
    const helm = r.run.calls().filter((call) => call[0] === 'helm');
    expect(helm).toHaveLength(1);
    const imageSettings = helm[0].filter((arg, i) => helm[0][i - 1] === '--set' && arg.includes('image.'));
    expect(imageSettings).toEqual([
      `image.repository=${c.name}`,
      'image.tag=test',
      'image.pullPolicy=Never',
      `plugins.agentic-tools.image.repository=${c.name}-agentic-tools`,
      'plugins.agentic-tools.image.tag=test',
      'plugins.agentic-tools.image.pullPolicy=Never',
    ]);
  });
});

describe('the scripts that delete the files of a ./tmp directory by name', () => {
  // A cluster that is not the default keeps its kubeconfig and its rendered Kind config in ./tmp/<name>/ (GitHub #615). Each script's
  // own lines below run for real in a scratch directory that holds those two files for one name at a time. Every ./tmp directory the
  // lines name wipes them, and the library refuses every such name: a cleanup added later for another directory fails here until the
  // library lists that directory too.
  const EXPORT_LINES = fs.readFileSync(path.join(REPO_ROOT, 'scripts/export-to-gitlab.sh'), 'utf-8').split('\n');
  /** The export's staging directory and the line that removes it before every build. REPO_ROOT must be set, or `rm -rf` would reach /tmp. */
  const exportCleanup = (): string => {
    const wanted = ['STAGING="$REPO_ROOT/tmp/gitlab-export"', 'rm -rf "$STAGING"'];
    const missing = wanted.filter((line) => !EXPORT_LINES.includes(line));
    if (missing.length > 0) throw new Error(`no line of scripts/export-to-gitlab.sh is: ${missing.join(' | ')}`);
    return [': "${REPO_ROOT:?}"', ...wanted].join('\n');
  };
  const CLEANUPS: Array<{ what: string; lines: () => string; env: Record<string, string> }> = [
    { what: 'the runner step that cleans old session files and debug output once the cluster is up', lines: STEP.prepare, env: {} },
    { what: 'the export to GitLab, which removes its staging directory before every build', lines: exportCleanup, env: { REPO_ROOT: '<cwd>' } },
  ];
  const directoriesNamedBy = (script: string): string[] => [...new Set([...script.matchAll(/\btmp\/([a-z0-9][a-z0-9-]*)/g)].map((match) => match[1]))];

  /** Whether `lines`, run where a cluster named `name` keeps its kubeconfig and its Kind config, leave neither of them. */
  function wipes(lines: string, env: Record<string, string>, name: string): boolean {
    const kept = [`tmp/${name}/kubeconfig-test.yaml`, `tmp/${name}/kind-test.yaml`];
    const r = runSteps(env, lines, Object.fromEntries(kept.map((file) => [file, 'a file of the cluster'])));
    expect(r.status, r.stderr).toBe(0);
    return kept.every((file) => !r.run.tree().includes(file));
  }
  const refuses = (name: string): boolean => runSteps({ NLP_MS_TEST_CLUSTER: name }, ':').status !== 0;

  test.each(CLEANUPS)('$what wipes the files of a cluster named after each ./tmp directory it names, and the library refuses those names', ({ lines, env }) => {
    const script = lines();
    const named = directoriesNamedBy(script);
    expect(named, 'the lines name no ./tmp directory').not.toEqual([]);
    expect(named.map((name) => ({ name, wiped: wipes(script, env, name), refused: refuses(name) }))).toEqual(named.map((name) => ({ name, wiped: true, refused: true })));
  });

  test.each(['nlp-ms-sessions', 'debug', 'nlp-ms-584'])('a cluster named %s keeps its files in the runner step, and the library accepts the name', (name) => {
    expect({ wiped: wipes(STEP.prepare(), {}, name), refused: refuses(name) }).toEqual({ wiped: false, refused: false });
  });

  test('the library lists the directories those scripts name, and no other', () => {
    const listed = /^_NLP_MS_TEST_CLEANED_TMP_DIRS='([^']*)'$/m.exec(fs.readFileSync(LIBRARY_PATH, 'utf-8'))?.[1].split(' ') ?? [];
    const named = CLEANUPS.flatMap(({ lines }) => directoriesNamedBy(lines()));
    expect([...listed].sort()).toEqual([...new Set(named)].sort());
  });
});
