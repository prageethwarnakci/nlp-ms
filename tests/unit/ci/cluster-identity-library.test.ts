/**
 * Unit Test: tests/integration/infrastructure/cluster-identity.sh (GitHub #615, OpenSpec change
 * make-test-cluster-identity-one-setting, capability integration-test-cluster-identity)
 *
 * The integration test cluster has one identity (name, kubeconfig, two host ports, ingress URL, two image names, rendered
 * Kind config path), set in one place so that two runs on one machine can use different clusters. The library is sourced by
 * the runner, the teardown script and the local server script. This file pins, for the REAL library in
 * bash: the defaults (today's values), the overrides, the derived values, the strict validation (a refused setting names the
 * setting and the rule, exits non-zero, runs no kind/docker/kubectl/helm and writes no file), and that sourcing is silent and
 * safe under `set -e`, `set -u` and plain bash. Three refusals keep two clusters from sharing a file or an image (review CR-001,
 * CR-002, CR-003): an explicit kubeconfig must belong to its cluster, that is be the file an unset setting would give or lie inside
 * the cluster's directory ./tmp/<name>/, so no cluster can take the default cluster's ./kubeconfig-test.yaml or another cluster's
 * file however the path is written, nor reach one through a symbolic link; and no cluster name may end with -agentic-tools, so that
 * no two accepted names share an image tag. A fourth keeps a cluster out of a directory that a script deletes the files of: no
 * cluster may be named sessions, debug-ai or gitlab-export, because its kubeconfig and its Kind config live in ./tmp/<name>/.
 *
 * Each run gets an environment made of PATH (recording stubs of kind, docker, kubectl, helm first) and the settings under test
 * only, so a developer's own NLP_MS_TEST_* variables cannot reach a test.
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
  OWN_KUBECONFIG,
  OWN_KUBECONFIG_SETTINGS,
  REPO_ROOT,
  STUB_TOOLS,
  Sandbox,
  bashC,
  identityText,
  lay,
  type Layout,
  type Run,
} from './_helpers/cluster-identity-harness';

const PORT_SETTINGS = ['NLP_MS_TEST_INGRESS_PORT', 'NLP_MS_TEST_HTTPS_PORT'];
const NAME_RULE = 'must be 1 to 50 characters';
const PORT_RULE = 'must be a whole number from 1 to 65535';

let sandbox: Sandbox;
beforeAll(() => {
  sandbox = new Sandbox('cluster-identity-library-test');
});
afterAll(() => sandbox.dispose());

interface Probe {
  status: number | null;
  stdout: string;
  stderr: string;
  run: Run;
  /** What the run's directory held before the library was sourced: `layout`, and nothing else. */
  treeBefore: string[];
}

/**
 * Source the library in a bash started with `flags`, then run `snippet`. A refusal by the library ends the run with its status.
 * `layout` (files, directories and symbolic links) is laid out in the run's directory first.
 */
function probe(settings: Record<string, string>, snippet = 'cluster_identity_print', flags: string[] = [], layout: Layout = {}): Probe {
  const run = sandbox.newRun(settings);
  lay(run.cwd, layout);
  const treeBefore = run.tree();
  const script = `source '${LIBRARY_PATH}' || exit $?\n${snippet}`;
  const result = spawnSync(BASH, bashC(script, flags), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, run, treeBefore };
}

/** The KEY=value lines `cluster_identity_print` printed, as a record. */
function fieldsOf(stdout: string): Record<string, string> {
  return Object.fromEntries(stdout.split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

/** What `cluster_identity_print` printed for `settings`, as a record. */
function printed(settings: Record<string, string>): Record<string, string> {
  const r = probe(settings);
  expect(r.status, r.stderr).toBe(0);
  return fieldsOf(r.stdout);
}

/** A refusal: a message naming the setting and the rule, a non-zero status, nothing printed, no tool run, no file written. */
function expectRefused(r: Probe, setting: string, rule: string, shown?: string): void {
  expect(r.status).not.toBe(0);
  expect(r.stderr).toContain(setting);
  expect(r.stderr).toContain(rule);
  if (shown) expect(r.stderr).toContain(shown);
  expect(r.stdout).toBe('');
  expect(r.run.calls()).toEqual([]);
  expect(r.run.tree()).toEqual(r.treeBefore);
}

/** `value` as the sandbox hands it to the run: each `<cwd>` is the directory the run starts in. */
function inCwd(r: Probe, value: string): string {
  return value.split('<cwd>').join(r.run.cwd);
}

describe('the sandbox these tests run in', () => {
  // Every cluster-identity test file builds its runs with the same Sandbox, so this one check covers them all: none of them can
  // reach a real kind, docker, kubectl or helm (they would create, delete or load into a real cluster).
  test('puts a recording stub in front of every cluster tool', () => {
    const run = sandbox.newRun();
    const lookups = STUB_TOOLS.map((tool) => `command -v ${tool}`).join('\n');
    const result = spawnSync(BASH, bashC(lookups), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
    expect(result.stdout.split('\n').filter(Boolean)).toEqual(STUB_TOOLS.map((tool) => path.join(sandbox.bin, tool)));
    expect(STUB_TOOLS).toEqual(expect.arrayContaining(['kind', 'docker', 'kubectl', 'helm']));
  });
});

describe('the identity with and without settings', () => {
  test('with no NLP_MS_TEST_* setting it is the one the project has always used', () => {
    const r = probe({});
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(identityText(DEFAULT_IDENTITY));
    expect(r.stderr).toBe('');
  });

  test('a name and an ingress port override; the ports not set keep their defaults', () => {
    expect(probe(OVERRIDE_SETTINGS).stdout).toBe(identityText(OVERRIDE_IDENTITY));
  });

  test('each of the two ports is read from its own setting, and the ingress URL follows the ingress port', () => {
    const ports = { NLP_MS_TEST_INGRESS_PORT: '11111', NLP_MS_TEST_HTTPS_PORT: '22222' };
    expect(printed(ports)).toMatchObject({ ...ports, NLP_MS_TEST_MCP_URL: 'http://nlp-ms.127.0.0.1.nip.io:11111' });
  });

  test('a URL, image or Kind config path already in the environment does not win: those values are derived', () => {
    const stray = {
      MCP_URL: 'http://elsewhere.test:1',
      NLP_MS_TEST_MCP_URL: 'http://elsewhere.test:2',
      NLP_MS_TEST_IMAGE: 'other:image',
      NLP_MS_TEST_AGENTIC_IMAGE: 'other:agentic',
      NLP_MS_TEST_KIND_CONFIG: '/etc/other.yaml',
    };
    expect(probe(stray).stdout).toBe(identityText(DEFAULT_IDENTITY));
  });

  test('the summary line names the cluster, the kubeconfig and the ingress URL', () => {
    expect(probe({}, 'cluster_identity_summary').stdout).toBe('name=nlp-ms-test kubeconfig=./kubeconfig-test.yaml ingress=http://nlp-ms.127.0.0.1.nip.io:8180\n');
    expect(probe(OVERRIDE_SETTINGS, 'cluster_identity_summary').stdout).toBe(
      'name=nlp-ms-584 kubeconfig=./tmp/nlp-ms-584/kubeconfig-test.yaml ingress=http://nlp-ms.127.0.0.1.nip.io:18180\n'
    );
  });

  test('the header comment shows the lines that are printed with no setting, one after the other, in the order they are printed', () => {
    const comment = fs.readFileSync(LIBRARY_PATH, 'utf-8').split('\n').filter((line) => line.startsWith('#')).map((line) => line.replace(/^#\s*/, ''));
    const documented = Object.entries(DEFAULT_IDENTITY).map(([key, value]) => `${key}=${value}`);
    const first = comment.indexOf(documented[0]);
    expect(first, 'the first printed line is not in the header').toBeGreaterThanOrEqual(0);
    expect(comment.slice(first, first + documented.length)).toEqual(documented);
  });
});

describe('the settings a pasted command needs', () => {
  // Hints print a command to run next; without the settings that differ from the defaults it would act on the default cluster.
  test.each([
    ['no setting: nothing, so the hint of a default run is unchanged', {}, ''],
    ['another name', { NLP_MS_TEST_CLUSTER: 'nlp-ms-584' }, 'NLP_MS_TEST_CLUSTER=nlp-ms-584 '],
    ['a name and an ingress port, in the order of the identity', OVERRIDE_SETTINGS, 'NLP_MS_TEST_CLUSTER=nlp-ms-584 NLP_MS_TEST_INGRESS_PORT=18180 '],
    ['a port alone, and a port set to its default is not a difference', { NLP_MS_TEST_HTTPS_PORT: '18443', NLP_MS_TEST_INGRESS_PORT: '8180' }, 'NLP_MS_TEST_HTTPS_PORT=18443 '],
    ['a kubeconfig that is not the derived one, quoted for a shell', { NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-test/a b/kubeconfig-test.yaml' }, 'NLP_MS_TEST_KUBECONFIG=./tmp/nlp-ms-test/a\\ b/kubeconfig-test.yaml '],
    ['the derived kubeconfig is not a setting', { NLP_MS_TEST_CLUSTER: 'nlp-ms-584', NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-584/kubeconfig-test.yaml' }, 'NLP_MS_TEST_CLUSTER=nlp-ms-584 '],
  ])('%s', (_label, settings, expected) => {
    expect(probe(settings, 'cluster_identity_env_prefix').stdout).toBe(expected);
  });
});

describe('the kubeconfig', () => {
  test.each([
    ['the default name keeps ./kubeconfig-test.yaml', {}, './kubeconfig-test.yaml'],
    ['another name gets its own directory under ./tmp, with the file name the tests look for', { NLP_MS_TEST_CLUSTER: 'nlp-ms-584' }, './tmp/nlp-ms-584/kubeconfig-test.yaml'],
    ['an explicit path in the directory of the cluster wins, with the default name', { NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-test/a/kubeconfig-test.yaml' }, './tmp/nlp-ms-test/a/kubeconfig-test.yaml'],
    ['an explicit path in the directory of the cluster wins, with another name', { NLP_MS_TEST_CLUSTER: 'nlp-ms-584', NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-584/x/kubeconfig-test.yaml' }, './tmp/nlp-ms-584/x/kubeconfig-test.yaml'],
    ['an empty explicit path counts as not set (as in PR #650 setup.ts)', { NLP_MS_TEST_CLUSTER: 'nlp-ms-584', NLP_MS_TEST_KUBECONFIG: '' }, './tmp/nlp-ms-584/kubeconfig-test.yaml'],
  ])('%s', (_label, settings, expected) => {
    expect(printed(settings).NLP_MS_TEST_KUBECONFIG).toBe(expected);
  });

  test.each(['./tmp/other/my-kubeconfig.yaml', './tmp/kubeconfig-test.yaml.bak', '/work/kubeconfig-test.yaml/'])('a kubeconfig set to %s is refused, with the file name it must have', (value) => {
    expectRefused(probe({ NLP_MS_TEST_KUBECONFIG: value }), 'NLP_MS_TEST_KUBECONFIG', 'must be a file named kubeconfig-test.yaml');
  });
});

describe('an explicit kubeconfig belongs to its cluster', () => {
  // A run writes its kubeconfig to NLP_MS_TEST_KUBECONFIG, and the cleanup after it (and the teardown script) removes that file. A setting
  // can arrive without malice, left over in a shell, and name the file of another cluster: the default one (review CR-001) or the one of
  // another name (CR-003). So the library accepts an explicit kubeconfig only where it can tell that it is the cluster's own: the file an
  // unset setting would give, or a file inside the cluster's directory ./tmp/<name>/ (design D3). `<cwd>` is the directory a run starts
  // in; for the runner that is the repository root, and the library takes the repository root too.
  const MINE = { NLP_MS_TEST_CLUSTER: 'nlp-ms-615' };
  const MINE_RULE = 'must lie inside ./tmp/nlp-ms-615/';
  const DEFAULT_RULE = 'must be ./kubeconfig-test.yaml or lie inside ./tmp/nlp-ms-test/';
  const DOTDOT_RULE = 'must not contain a .. part';
  const CHECKOUT = path.join(path.dirname(REPO_ROOT), 'another-checkout');

  // Not in the directory of nlp-ms-615: the first is the reviewer's example (the derived kubeconfig of another cluster), then a name that
  // starts with its own, a file of ./tmp, the default file in every way a run could be given it (design D3), and files of other places.
  const NOT_MINE = [
    './tmp/nlp-ms-584/kubeconfig-test.yaml',
    '<cwd>/tmp/nlp-ms-584/kubeconfig-test.yaml',
    './tmp/nlp-ms-615-b/kubeconfig-test.yaml',
    './tmp/kubeconfig-test.yaml',
    './nlp-ms-615/kubeconfig-test.yaml',
    '/elsewhere/kubeconfig-test.yaml',
    './kubeconfig-test.yaml',
    'kubeconfig-test.yaml',
    '<cwd>/kubeconfig-test.yaml',
    './/kubeconfig-test.yaml',
    '././kubeconfig-test.yaml',
    '<cwd>//kubeconfig-test.yaml',
    '<cwd>/./kubeconfig-test.yaml',
    `${REPO_ROOT}/kubeconfig-test.yaml`,
    `${CHECKOUT}/tmp/nlp-ms-615/kubeconfig-test.yaml`,
  ];
  // Its own file in every way of writing it, and files in its directory, at any depth, or the same file in the repository root.
  const MINE_OK = [
    './tmp/nlp-ms-615/kubeconfig-test.yaml',
    'tmp/nlp-ms-615/kubeconfig-test.yaml',
    '<cwd>/tmp/nlp-ms-615/kubeconfig-test.yaml',
    './/tmp/./nlp-ms-615//kubeconfig-test.yaml',
    './tmp/nlp-ms-615/sub/kubeconfig-test.yaml',
    './tmp/nlp-ms-615/a/b/kubeconfig-test.yaml',
    `${REPO_ROOT}/tmp/nlp-ms-615/kubeconfig-test.yaml`,
  ];
  // A .. part is followed by the file system through symbolic links, which a comparison of the text cannot see: it is refused even where
  // the text stays inside the directory.
  const DOTDOT = [
    './tmp/nlp-ms-615/../nlp-ms-584/kubeconfig-test.yaml',
    './tmp/nlp-ms-615/x/../kubeconfig-test.yaml',
    './tmp/../kubeconfig-test.yaml',
    'a/b/../../kubeconfig-test.yaml',
    '<cwd>/x/../kubeconfig-test.yaml',
    '../kubeconfig-test.yaml',
  ];
  // The default cluster: its own file and its directory, and not another cluster's, a directory a script cleans out, or a file elsewhere.
  const DEFAULT_NOT_OWN = [
    './tmp/nlp-ms-584/kubeconfig-test.yaml',
    './tmp/nlp-ms-test-b/kubeconfig-test.yaml',
    './tmp/sessions/kubeconfig-test.yaml',
    './tmp/debug-ai/kubeconfig-test.yaml',
    './tmp/gitlab-export/kubeconfig-test.yaml',
    './tmp/kubeconfig-test.yaml',
    '/work/a/kubeconfig-test.yaml',
  ];
  const DEFAULT_OWN = ['./kubeconfig-test.yaml', 'kubeconfig-test.yaml', '<cwd>/kubeconfig-test.yaml', './tmp/nlp-ms-test/kubeconfig-test.yaml', './tmp/nlp-ms-test/sub/kubeconfig-test.yaml'];

  test.each(NOT_MINE)('nlp-ms-615 may not take %s, which is not in its directory', (value) => {
    const r = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: value });
    expectRefused(r, 'NLP_MS_TEST_KUBECONFIG', MINE_RULE, inCwd(r, value));
    expect(r.stderr).toContain("NLP_MS_TEST_CLUSTER='nlp-ms-615'");
    expect(r.stderr).toContain('Leave NLP_MS_TEST_KUBECONFIG unset to use ./tmp/nlp-ms-615/kubeconfig-test.yaml');
  });

  test.each(DOTDOT)('%s is refused: it has a .. part', (value) => {
    const r = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: value });
    expectRefused(r, 'NLP_MS_TEST_KUBECONFIG', DOTDOT_RULE, inCwd(r, value));
  });

  test.each(MINE_OK)('nlp-ms-615 may use %s, its own file or one in its directory', (value) => {
    const r = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: value });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain(`NLP_MS_TEST_KUBECONFIG=${inCwd(r, value)}\n`);
  });

  test.each(DEFAULT_NOT_OWN)('the default cluster may not take %s, which is not its file or in its directory', (value) => {
    expectRefused(probe({ NLP_MS_TEST_KUBECONFIG: value }), 'NLP_MS_TEST_KUBECONFIG', DEFAULT_RULE, value);
  });

  test.each(DEFAULT_OWN)('the default cluster may use %s, whether its name is set or not', (value) => {
    const names: Record<string, string>[] = [{}, { NLP_MS_TEST_CLUSTER: 'nlp-ms-test' }];
    for (const settings of names) {
      const r = probe({ ...settings, NLP_MS_TEST_KUBECONFIG: value });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain(`NLP_MS_TEST_KUBECONFIG=${inCwd(r, value)}\n`);
    }
  });

  describe('symbolic links', () => {
    // Laid out in the run's own scratch directory, so nothing outside it is linked. tmp/nlp-ms-584/ holds the file of another cluster.
    const OTHER_FILE = { 'tmp/nlp-ms-584/kubeconfig-test.yaml': 'the other cluster' };
    const LINK_TO_OTHER = { ...OTHER_FILE, 'tmp/nlp-ms-615/link': { link: '../nlp-ms-584' } };
    const OUT = `${MINE_RULE} once symbolic links are followed`;
    const A_LINK = 'must not be a symbolic link';
    // [what, what is laid out, the kubeconfig, the rule it breaks]
    const LEADS_OUT: Array<[string, Layout, string, string]> = [
      ["a directory link to another cluster's directory", LINK_TO_OTHER, './tmp/nlp-ms-615/link/kubeconfig-test.yaml', OUT],
      ['the same, with a directory that does not exist yet below it', LINK_TO_OTHER, './tmp/nlp-ms-615/link/new/kubeconfig-test.yaml', OUT],
      ['a directory link to the directory of the default kubeconfig', { 'tmp/nlp-ms-615/up': { link: '../..' } }, './tmp/nlp-ms-615/up/kubeconfig-test.yaml', OUT],
      ["a link in place of the cluster's own directory", { ...OTHER_FILE, 'tmp/nlp-ms-615': { link: 'nlp-ms-584' } }, './tmp/nlp-ms-615/sub/kubeconfig-test.yaml', OUT],
      ['a kubeconfig that is itself a link', { ...OTHER_FILE, 'tmp/nlp-ms-615/sub/kubeconfig-test.yaml': { link: '../../nlp-ms-584/kubeconfig-test.yaml' } }, './tmp/nlp-ms-615/sub/kubeconfig-test.yaml', A_LINK],
    ];
    const STAYS_IN: Array<[string, Layout, string]> = [
      ['a directory link to a place inside its own directory', { 'tmp/nlp-ms-615/real/': '', 'tmp/nlp-ms-615/safe': { link: 'real' } }, './tmp/nlp-ms-615/safe/kubeconfig-test.yaml'],
      ['./tmp itself a link to another place', { 'elsewhere/': '', tmp: { link: 'elsewhere' } }, './tmp/nlp-ms-615/sub/kubeconfig-test.yaml'],
      ['a directory of its own that already exists', { 'tmp/nlp-ms-615/sub/': '' }, './tmp/nlp-ms-615/sub/kubeconfig-test.yaml'],
    ];

    test.each(LEADS_OUT)('nlp-ms-615 may not take a kubeconfig behind %s, and nothing is written', (_what, layout, value, rule) => {
      const r = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: value }, 'cluster_identity_print', [], layout);
      expectRefused(r, 'NLP_MS_TEST_KUBECONFIG', rule, value);
    });

    test.each(STAYS_IN)('nlp-ms-615 may use a kubeconfig behind %s', (_what, layout, value) => {
      const r = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: value }, 'cluster_identity_print', [], layout);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain(`NLP_MS_TEST_KUBECONFIG=${value}\n`);
      expect(r.run.tree()).toEqual(r.treeBefore);
    });

    test('a directory that exists but cannot be entered cannot be checked, so the setting is refused', () => {
      // A directory of mode 0 would not do: root can enter it. A cd that fails stands for it.
      const run = sandbox.newRun({ ...MINE, NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615/sub/kubeconfig-test.yaml' });
      lay(run.cwd, { 'tmp/nlp-ms-615/sub/': '' });
      const script = `cd() { return 1; }\nsource '${LIBRARY_PATH}' || exit $?\ncluster_identity_print`;
      const result = spawnSync(BASH, bashC(script), { cwd: run.cwd, env: run.env, encoding: 'utf-8' });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('NLP_MS_TEST_KUBECONFIG cannot be checked');
      expect(result.stdout).toBe('');
      expect(run.calls()).toEqual([]);
    });

    test('names the directory the link leads to, and the directory it must lie in', () => {
      const r = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615/link/kubeconfig-test.yaml' }, 'cluster_identity_print', [], LINK_TO_OTHER);
      expect(r.stderr).toContain(`resolves to ${fs.realpathSync(r.run.cwd)}/tmp/nlp-ms-584`);
      expect(r.stderr).toContain(`${fs.realpathSync(r.run.cwd)}/tmp/nlp-ms-615`);
    });
  });

  test('is checked the same under set -eu', () => {
    const bad = './tmp/nlp-ms-584/kubeconfig-test.yaml';
    expectRefused(probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: bad }, 'cluster_identity_print', ['-eu']), 'NLP_MS_TEST_KUBECONFIG', MINE_RULE);
    const linked = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615/link/kubeconfig-test.yaml' }, 'cluster_identity_print', ['-eu'], { 'tmp/nlp-ms-584/': '', 'tmp/nlp-ms-615/link': { link: '../nlp-ms-584' } });
    expectRefused(linked, 'NLP_MS_TEST_KUBECONFIG', 'once symbolic links are followed');
    const accepted = probe({ ...MINE, NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-615/sub/kubeconfig-test.yaml' }, 'cluster_identity_print', ['-eu'], { 'tmp/nlp-ms-615/sub/': '' });
    expect(accepted.status, accepted.stderr).toBe(0);
  });
});

describe('the kubeconfig of a cluster is checked for links whether it is set or derived (review CR-004)', () => {
  // The first version of the ownership check returned early for the path the library derives itself, so a cluster whose directory
  // ./tmp/<name> already was a link to another cluster's directory, or whose derived file was a link, was handed the other cluster's file: a
  // run writes there and its cleanup removes it. Not setting the kubeconfig and setting it to the derived path are the same path, so they get
  // the same verdict (a script that exports the derived path and a child that reads it again as a setting must agree). Laid out in the run's
  // own scratch directory, so nothing outside it is linked. The file of nlp-ms-584 must keep its content in every refused case.
  const SAFE_LAYOUTS: Array<[string, Layout]> = [
    ['a fresh run, where nothing of the cluster exists yet', {}],
    ['./tmp exists and the cluster directory does not', { 'tmp/': '' }],
    ['the cluster directory exists and is empty', { 'tmp/nlp-ms-615/': '' }],
    ['the kubeconfig exists as a file of its own', { 'tmp/nlp-ms-615/kubeconfig-test.yaml': 'mine' }],
    ["another cluster's files beside it", { [OTHER_CLUSTER_KUBECONFIG]: OTHER_CLUSTER_CONTENT }],
    ['./tmp a link to another place, with nothing of the cluster in it yet', { 'elsewhere/': '', tmp: { link: 'elsewhere' } }],
    ['./tmp a link to another place, with the cluster directory in it', { 'elsewhere/nlp-ms-615/': '', tmp: { link: 'elsewhere' } }],
  ];
  // A link that leads nowhere is not a directory, so it was taken for a directory that does not exist yet, and it passed: whatever is created
  // at its target later (another run's directory, say) would be written to. It cannot be checked, so it is refused.
  const LEADS_NOWHERE: Array<[string, Layout, string]> = [
    ['its directory a link to a directory that does not exist', { 'tmp/nlp-ms-615': { link: 'nlp-ms-584' } }, 'cannot be checked'],
    ['./tmp a link to a directory that does not exist', { tmp: { link: 'nowhere' } }, 'cannot be checked'],
    ['the file itself a link to a file that does not exist', { 'tmp/nlp-ms-615/kubeconfig-test.yaml': { link: '../nlp-ms-584/kubeconfig-test.yaml' } }, 'must not be a symbolic link'],
  ];

  test.each(LINKED_OWN_KUBECONFIG_CASES)('$what is refused, naming both settings and the path, and nothing is written', ({ layout, settings, rule }) => {
    const r = probe(settings, 'cluster_identity_print', [], layout);
    expectRefused(r, 'NLP_MS_TEST_KUBECONFIG', rule, OWN_KUBECONFIG);
    expect(r.stderr).toContain("NLP_MS_TEST_CLUSTER='nlp-ms-615'");
    expect(fs.readFileSync(path.join(r.run.cwd, OTHER_CLUSTER_KUBECONFIG), 'utf-8')).toBe(OTHER_CLUSTER_CONTENT);
  });

  test('the refusal of a derived path says it is derived and what to do; the one of a set path does not', () => {
    const [derived, set] = OWN_KUBECONFIG_SETTINGS.map(([, settings]) => probe(settings, 'cluster_identity_print', [], LINKED_OWN_KUBECONFIG_CASES[0].layout));
    expect(derived.stderr).toContain('NLP_MS_TEST_KUBECONFIG (not set, so derived from NLP_MS_TEST_CLUSTER)');
    expect(derived.stderr).toContain('set NLP_MS_TEST_CLUSTER to another name');
    expect(set.stderr).not.toContain('not set');
  });

  test('is refused the same under set -eu', () => {
    for (const { layout, settings, rule } of LINKED_OWN_KUBECONFIG_CASES) {
      expectRefused(probe(settings, 'cluster_identity_print', ['-eu'], layout), 'NLP_MS_TEST_KUBECONFIG', rule);
    }
  });

  test.each(LEADS_NOWHERE.flatMap(([what, layout, rule]) => OWN_KUBECONFIG_SETTINGS.map(([how, settings]) => ({ what: `${what}, the setting ${how},`, layout, settings, rule }))))(
    '$what is refused',
    ({ layout, settings, rule }) => {
      expectRefused(probe(settings, 'cluster_identity_print', [], layout), 'NLP_MS_TEST_KUBECONFIG', rule, OWN_KUBECONFIG);
    }
  );

  describe.each(OWN_KUBECONFIG_SETTINGS)('with the setting %s', (_how, settings) => {
    test.each(SAFE_LAYOUTS)('accepts the derived kubeconfig, and creates nothing: %s', (_what, layout) => {
      const r = probe(settings, 'cluster_identity_print', ['-eu'], layout);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain(`NLP_MS_TEST_KUBECONFIG=${OWN_KUBECONFIG}\n`);
      expect(r.run.tree()).toEqual(r.treeBefore);
    });
  });

  test.each(SAFE_LAYOUTS)('a derived path that a parent exports comes out the same in a child that reads it as a setting: %s', (_what, layout) => {
    const child = `"$BASH" --norc -c "source '${LIBRARY_PATH}' || exit \\$?; cluster_identity_print"`;
    const r = probe({ NLP_MS_TEST_CLUSTER: 'nlp-ms-615' }, `cluster_identity_print\nexport NLP_MS_TEST_CLUSTER NLP_MS_TEST_KUBECONFIG\n${child}`, [], layout);
    expect(r.status, r.stderr).toBe(0);
    const [parentText, childText] = [r.stdout.slice(0, r.stdout.length / 2), r.stdout.slice(r.stdout.length / 2)];
    expect(parentText).toContain(`NLP_MS_TEST_KUBECONFIG=${OWN_KUBECONFIG}\n`);
    expect(childText).toBe(parentText);
  });

  describe("the default cluster's own file ./kubeconfig-test.yaml, as it always was", () => {
    // It is today's file, so it is accepted whatever it is, and not looked at: absent, a regular file, or a link. A developer may keep it as a
    // link to the kubeconfig of the shared cluster, and the scripts treat it so: the runner and the teardown script remove the link and not
    // what it leads to (cluster-identity-teardown.test.ts), and three consumers only read it. Where a link leads cannot be read without
    // a tool, so the only rule available would refuse every link; that would change the default, which this change promises not to do. A link
    // someone pointed at another cluster's kubeconfig is outside the guarantee (design D3).
    const ROOT_FILES: Array<[string, Layout]> = [
      ['absent', {}],
      ['a regular file', { 'kubeconfig-test.yaml': 'mine' }],
      ['a link to the kubeconfig of the shared cluster, kept elsewhere', { 'shared/kubeconfig-test.yaml': 'shared', 'kubeconfig-test.yaml': { link: 'shared/kubeconfig-test.yaml' } }],
      ["a link to another cluster's kubeconfig (not looked at)", { [OTHER_CLUSTER_KUBECONFIG]: OTHER_CLUSTER_CONTENT, 'kubeconfig-test.yaml': { link: OTHER_CLUSTER_KUBECONFIG } }],
      ['a link that leads nowhere', { 'kubeconfig-test.yaml': { link: 'nowhere/kubeconfig-test.yaml' } }],
    ];
    const WAYS: Array<[string, Record<string, string>]> = [
      ['not set', {}],
      ['set to ./kubeconfig-test.yaml', { NLP_MS_TEST_KUBECONFIG: './kubeconfig-test.yaml' }],
      ['set to its absolute path', { NLP_MS_TEST_KUBECONFIG: '<cwd>/kubeconfig-test.yaml' }],
    ];

    test.each(ROOT_FILES.flatMap(([what, layout]) => WAYS.map(([how, settings]) => ({ what: `${what}, the setting ${how},`, layout, settings }))))('is accepted, and nothing changes: $what', ({ layout, settings }) => {
      const r = probe(settings, 'cluster_identity_print', ['-eu'], layout);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toBe('');
      expect(r.stdout).toContain(`NLP_MS_TEST_KUBECONFIG=${inCwd(r, settings.NLP_MS_TEST_KUBECONFIG ?? './kubeconfig-test.yaml')}\n`);
      expect(r.run.tree()).toEqual(r.treeBefore);
    });

    // Its directory ./tmp/nlp-ms-test/ is a directory of its own, where a run keeps the rendered Kind config: a kubeconfig set inside it is
    // checked as any cluster's is.
    test.each([
      ["its directory a link to another cluster's directory", { 'tmp/nlp-ms-test': { link: 'nlp-ms-584' } }, 'once symbolic links are followed'],
      ["itself a link to another cluster's file", { 'tmp/nlp-ms-test/kubeconfig-test.yaml': { link: '../nlp-ms-584/kubeconfig-test.yaml' } }, 'must not be a symbolic link'],
    ] as Array<[string, Layout, string]>)('a kubeconfig set in ./tmp/nlp-ms-test/ is refused with %s', (_what, links, rule) => {
      const layout = { [OTHER_CLUSTER_KUBECONFIG]: OTHER_CLUSTER_CONTENT, ...links };
      const r = probe({ NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-test/kubeconfig-test.yaml' }, 'cluster_identity_print', [], layout);
      expectRefused(r, 'NLP_MS_TEST_KUBECONFIG', rule, './tmp/nlp-ms-test/kubeconfig-test.yaml');
      expect(fs.readFileSync(path.join(r.run.cwd, OTHER_CLUSTER_KUBECONFIG), 'utf-8')).toBe(OTHER_CLUSTER_CONTENT);
    });
  });
});

describe('the cluster name', () => {
  // The empty name is a name that is set, not an unset one: it is refused like the other unusable ones.
  test.each(['My_Cluster', '-x', 'x-', 'a'.repeat(51), 'two words', 'dotted.name', 'ünï', '-', ''])('%j is refused', (name) => {
    expectRefused(probe({ NLP_MS_TEST_CLUSTER: name }), 'NLP_MS_TEST_CLUSTER', NAME_RULE, name === '' ? undefined : name);
  });

  test.each(['x', '0', 'a-b', 'nlp-ms-584', '9a', 'a'.repeat(50)])('%j is accepted', (name) => {
    const identity = printed({ NLP_MS_TEST_CLUSTER: name });
    expect(identity).toMatchObject({ NLP_MS_TEST_CLUSTER: name, NLP_MS_TEST_IMAGE: `${name}:test`, NLP_MS_TEST_AGENTIC_IMAGE: `${name}-agentic-tools:test` });
  });
});

describe('the image tags are one to one with the cluster name', () => {
  // The cluster x has the images x:test and x-agentic-tools:test, so a cluster named x-agentic-tools would have the agentic image of x
  // as its main image: two runs on one Docker daemon would retag and remove each other's image. A tag names one cluster only when no
  // accepted name ends with -agentic-tools. Each row: a name, and the name that would share a tag with it. nlp-ms-test is the
  // default cluster, whose two tags CI builds and loads by name, so they cannot change.
  const CLASHES = [
    ['nlp-ms-584', 'nlp-ms-584-agentic-tools'],
    ['nlp-ms-test', 'nlp-ms-test-agentic-tools'],
    ['a', 'a-agentic-tools'],
  ];

  test.each(CLASHES)('%s keeps its two images, and %s, which would share one of them, is refused', (name, clash) => {
    expect(printed({ NLP_MS_TEST_CLUSTER: name })).toMatchObject({ NLP_MS_TEST_IMAGE: `${name}:test`, NLP_MS_TEST_AGENTIC_IMAGE: `${name}-agentic-tools:test` });
    expectRefused(probe({ NLP_MS_TEST_CLUSTER: clash }), 'NLP_MS_TEST_CLUSTER', 'must not end with -agentic-tools', clash);
  });

  test('no two accepted names share an image tag, whichever image the tag belongs to', () => {
    // Every base with every tail: the clashing names, and the look-alikes that do not clash and must stay accepted.
    const bases = ['nlp-ms-584', 'nlp-ms-test', 'a'];
    const tails = ['', '-agentic', '-agentic-tool', '-agentic-tools', '-agentic-tools-x', '-agentic-tools-agentic-tools'];
    const names = bases.flatMap((base) => tails.map((tail) => base + tail));
    // One process per name, as every script sources the library: a second load in one shell would read the first one's derived values.
    const runs = names.map((name) => ({ name, r: probe({ NLP_MS_TEST_CLUSTER: name }) }));
    const accepted = runs.filter(({ r }) => r.status === 0);
    const tags = accepted.flatMap(({ r }) => {
      const identity = fieldsOf(r.stdout);
      return [identity.NLP_MS_TEST_IMAGE, identity.NLP_MS_TEST_AGENTIC_IMAGE];
    });
    expect(
      tags.filter((tag, i) => tags.indexOf(tag) !== i),
      'a tag that two accepted names share'
    ).toEqual([]);
    expect(runs.filter(({ r }) => r.status !== 0).map(({ name }) => name)).toEqual(names.filter((name) => name.endsWith('-agentic-tools')));
    expect(runs.flatMap(({ r }) => r.run.calls())).toEqual([]);
    expect(runs.flatMap(({ r }) => r.run.tree())).toEqual([]);
  });
});

describe('the name is not a ./tmp directory that a script of this repository cleans out', () => {
  // A cluster that is not the default keeps its kubeconfig and its rendered Kind config in ./tmp/<name>/. After the cluster is up, the
  // runner runs `rm -rf ./tmp/sessions/*` and `find ./tmp/debug-ai -type f ! -name '*.jsonl' -delete`, and scripts/export-to-gitlab.sh
  // runs `rm -rf` on ./tmp/gitlab-export: a cluster with one of those names would lose both files, the first two in the middle of its
  // own run (cluster-identity-runner-steps.test.ts runs those lines for real). A name that only contains one is another directory.
  const CLEANED = ['sessions', 'debug-ai', 'gitlab-export'];
  const OTHER_DIRECTORIES = ['nlp-ms-sessions', 'sessions-2', 'my-debug-ai', 'debug', 'ai', 'export', 'gitlab-export-1'];
  const RULE = `must not be one of ${CLEANED.join(', ')}`;

  test.each(CLEANED)('%s is refused, with the setting, the rule and the reason', (name) => {
    const r = probe({ NLP_MS_TEST_CLUSTER: name });
    expectRefused(r, 'NLP_MS_TEST_CLUSTER', RULE, `'${name}'`);
    expect(r.stderr).toContain('delete the files in ./tmp/');
  });

  test.each(OTHER_DIRECTORIES)('%s is accepted, with ./tmp/%s/ as its own directory', (name) => {
    expect(printed({ NLP_MS_TEST_CLUSTER: name })).toMatchObject({
      NLP_MS_TEST_CLUSTER: name,
      NLP_MS_TEST_KUBECONFIG: `./tmp/${name}/kubeconfig-test.yaml`,
      NLP_MS_TEST_KIND_CONFIG: `./tmp/${name}/kind-test.yaml`,
    });
  });

  test('is refused under set -eu, and whatever kubeconfig is set (the rendered Kind config is still kept in ./tmp/<name>/)', () => {
    expectRefused(probe({ NLP_MS_TEST_CLUSTER: 'sessions' }, 'cluster_identity_print', ['-eu']), 'NLP_MS_TEST_CLUSTER', RULE);
    expectRefused(probe({ NLP_MS_TEST_CLUSTER: 'debug-ai', NLP_MS_TEST_KUBECONFIG: '/work/a/kubeconfig-test.yaml' }), 'NLP_MS_TEST_CLUSTER', RULE);
  });
});

describe('the host ports', () => {
  // The spec's four unusable values, for each of the two settings: each setting has its own check.
  const spec = PORT_SETTINGS.flatMap((setting) => ['0', '65536', '80a', ''].map((value) => [setting, value]));
  test.each(spec)('%s=%j is refused', (setting, value) => {
    expectRefused(probe({ [setting]: value }), setting, PORT_RULE, value === '' ? undefined : value);
  });

  // Other ways to write what is not a plain whole number: a sign, a leading zero (bash arithmetic would read 080 as octal), spaces, a float, an overflow.
  test.each(['+80', '-80', '080', ' 80', '80 ', '1e3', '99999999999999999999'])('NLP_MS_TEST_HTTPS_PORT=%j is refused', (value) => {
    expectRefused(probe({ NLP_MS_TEST_HTTPS_PORT: value }), 'NLP_MS_TEST_HTTPS_PORT', PORT_RULE);
  });

  test.each(PORT_SETTINGS.flatMap((setting) => ['1', '65535'].map((value) => [setting, value])))('%s=%s is accepted', (setting, value) => {
    expect(printed({ [setting]: value })[setting]).toBe(value);
  });

  test.each([
    ['NLP_MS_TEST_INGRESS_PORT', 'NLP_MS_TEST_HTTPS_PORT', '9000'],
  ])('%s and %s both set to %s are refused, and the message names both', (first, second, value) => {
    const r = probe({ [first]: value, [second]: value });
    expectRefused(r, first, 'must differ', second);
  });

  test('a port equal to the default of another setting is refused too', () => {
    // 8443 is the default of NLP_MS_TEST_HTTPS_PORT.
    expectRefused(probe({ NLP_MS_TEST_INGRESS_PORT: '8443' }), 'NLP_MS_TEST_INGRESS_PORT', 'must differ', 'NLP_MS_TEST_HTTPS_PORT');
  });

  // The API, Jaeger and OTLP settings went with their port mappings (GitHub #655): a value left in a shell or in .env is not read.
  test.each(['13100', '0', '8180'])('the removed port settings, set to %j, are neither checked nor printed', (value) => {
    const removed = { NLP_MS_TEST_API_PORT: value, NLP_MS_TEST_JAEGER_PORT: value, NLP_MS_TEST_OTLP_PORT: value };
    expect(probe(removed).stdout).toBe(identityText(DEFAULT_IDENTITY));
    expect(probe(removed, 'cluster_identity_env_prefix').stdout).toBe('');
  });

  test('a port that was the default of a removed setting is free to use', () => {
    expect(printed({ NLP_MS_TEST_INGRESS_PORT: '3100' }).NLP_MS_TEST_INGRESS_PORT).toBe('3100');
  });
});

describe('sourcing the library', () => {
  test.each([[[]], [['-e']], [['-u']], [['-eu']]])('is silent, and leaves no file and runs no tool, under bash %j', (flags) => {
    for (const settings of [{}, OVERRIDE_SETTINGS]) {
      const r = probe(settings, ':', flags);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('');
      expect(r.run.calls()).toEqual([]);
      expect(r.run.tree()).toEqual([]);
    }
  });

  test.each([[['-e']], [['-u']], [['-eu']]])('prints the same identity under bash %j as under plain bash', (flags) => {
    expect(probe(OVERRIDE_SETTINGS, 'cluster_identity_print', flags).stdout).toBe(identityText(OVERRIDE_IDENTITY));
  });

  test('a refusal under set -e still reports the setting', () => {
    const r = probe({ NLP_MS_TEST_CLUSTER: 'My_Cluster' }, 'cluster_identity_print', ['-eu']);
    expectRefused(r, 'NLP_MS_TEST_CLUSTER', NAME_RULE);
  });

  test('sourcing it twice gives the same identity', () => {
    expect(probe(OVERRIDE_SETTINGS, `source '${LIBRARY_PATH}'\ncluster_identity_print`).stdout).toBe(identityText(OVERRIDE_IDENTITY));
  });
});
