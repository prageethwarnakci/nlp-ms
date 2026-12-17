/**
 * Shared pieces of the cluster-identity unit tests (GitHub #615, OpenSpec change make-test-cluster-identity-one-setting):
 * where the scripts are, the identity they must print with no setting and with the spec's example override, and a
 * sandbox in which one run of a script sees recording stubs of kind, kubectl, docker, helm, npm and curl first on PATH
 * and an environment made of nothing but PATH and the stub log, so a developer's own NLP_MS_TEST_* settings never reach
 * a test.
 *
 * Nothing here starts a process: each *.test.ts file starts its own bash (SonarCloud S4036 flags a by-name spawn in
 * a helper outside a test file). No test cluster, Docker daemon or kubeconfig is ever touched.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createSuiteDir, readStubCalls, removeSuiteDir, writeExecutable } from './bash-function';

export const REPO_ROOT = fs.realpathSync(path.join(__dirname, '../../../..'));
const INFRA = 'tests/integration/infrastructure';

export const LIBRARY_PATH = path.join(REPO_ROOT, INFRA, 'cluster-identity.sh');
export const USERS_LIBRARY_PATH = path.join(REPO_ROOT, INFRA, 'cluster-users.sh');
export const RUNNER_PATH = path.join(REPO_ROOT, INFRA, 'run-integration-tests.sh');
export const TEARDOWN_PATH = path.join(REPO_ROOT, INFRA, 'teardown-cluster.sh');
export const KIND_CONFIG_PATH = path.join(REPO_ROOT, INFRA, 'kind-test.yaml');

/** The files a copy of the runner needs to reach its early exits (it enters the root three levels above itself). */
export const RUNNER_CHECKOUT_FILES = [
  `${INFRA}/run-integration-tests.sh`,
  `${INFRA}/cluster-identity.sh`,
  `${INFRA}/cluster-users.sh`,
  `${INFRA}/kind-test.yaml`,
];

/** The bash that runs the scripts: POD_LOG_TEST_BASH (for example /bin/bash, macOS bash 3.2), else `bash` on PATH. */
export const BASH = process.env.POD_LOG_TEST_BASH ?? 'bash';

/**
 * The arguments that run `script` as `bash -c` with no startup file. Node hands a child its stdin as a socket, which makes
 * bash treat a `-c` command as started by sshd and read ~/.bashrc (and the system bashrc): noise on stderr, and a file that
 * may edit PATH ahead of the stubs. `--norc` stops that; each sandbox run also gets an empty HOME.
 */
export function bashC(script: string, flags: string[] = []): string[] {
  return ['--norc', ...flags, '-c', script];
}

/** sha256 of the committed kind-test.yaml, which the rendering with no setting must equal byte for byte. */
export const KIND_CONFIG_SHA256 = 'e5137505940eb3feac05dc915d7af217bec9fba0f285bfc6f04ec78dd1213b8f';

/** The identity with no NLP_MS_TEST_* setting, as `--print-cluster-identity` prints it (key order is the contract). */
export const DEFAULT_IDENTITY: Record<string, string> = {
  NLP_MS_TEST_CLUSTER: 'nlp-ms-test',
  NLP_MS_TEST_KUBECONFIG: './kubeconfig-test.yaml',
  NLP_MS_TEST_INGRESS_PORT: '8180',
  NLP_MS_TEST_HTTPS_PORT: '8443',
  NLP_MS_TEST_API_PORT: '3100',
  NLP_MS_TEST_JAEGER_PORT: '16686',
  NLP_MS_TEST_OTLP_PORT: '4318',
  NLP_MS_TEST_MCP_URL: 'http://nlp-ms.127.0.0.1.nip.io:8180', // NOSONAR S5332: the ingress of the local Kind test cluster is plain HTTP on 127.0.0.1
  NLP_MS_TEST_IMAGE: 'nlp-ms-test:test',
  NLP_MS_TEST_AGENTIC_IMAGE: 'nlp-ms-test-agentic-tools:test',
  NLP_MS_TEST_KIND_CONFIG: './tmp/nlp-ms-test/kind-test.yaml',
};

/** The settings of the spec's second scenario: NLP_MS_TEST_CLUSTER=nlp-ms-584 and NLP_MS_TEST_INGRESS_PORT=18180. */
export const OVERRIDE_SETTINGS = { NLP_MS_TEST_CLUSTER: 'nlp-ms-584', NLP_MS_TEST_INGRESS_PORT: '18180' };

/** What those settings derive; the ports not set keep their defaults. */
export const OVERRIDE_IDENTITY: Record<string, string> = {
  NLP_MS_TEST_CLUSTER: 'nlp-ms-584',
  NLP_MS_TEST_KUBECONFIG: './tmp/nlp-ms-584/kubeconfig-test.yaml',
  NLP_MS_TEST_INGRESS_PORT: '18180',
  NLP_MS_TEST_HTTPS_PORT: '8443',
  NLP_MS_TEST_API_PORT: '3100',
  NLP_MS_TEST_JAEGER_PORT: '16686',
  NLP_MS_TEST_OTLP_PORT: '4318',
  NLP_MS_TEST_MCP_URL: 'http://nlp-ms.127.0.0.1.nip.io:18180', // NOSONAR S5332: the ingress of the local Kind test cluster is plain HTTP on 127.0.0.1
  NLP_MS_TEST_IMAGE: 'nlp-ms-584:test',
  NLP_MS_TEST_AGENTIC_IMAGE: 'nlp-ms-584-agentic-tools:test',
  NLP_MS_TEST_KIND_CONFIG: './tmp/nlp-ms-584/kind-test.yaml',
};

/** `KEY=value` lines, one per entry in order, each ended by a newline: the text `--print-cluster-identity` prints. */
export function identityText(identity: Record<string, string>): string {
  return Object.entries(identity)
    .map(([key, value]) => `${key}=${value}\n`)
    .join('');
}

/** The tools no test may run for real: each is replaced by the recording stub in every sandbox. */
export const STUB_TOOLS = ['kind', 'kubectl', 'docker', 'helm', 'npm', 'curl'];

/** Every file and directory under `dir` (a directory with a trailing slash), relative to it, sorted. */
export function listTree(dir: string, prefix = ''): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = path.join(prefix, entry.name);
    if (entry.isDirectory()) {
      found.push(`${relative}/`, ...listTree(dir, relative));
    } else {
      found.push(relative);
    }
  }
  return found.sort((a, b) => Number(a > b) - Number(a < b));
}

/**
 * What to lay out under a run's working directory: a name ending in / is a directory, a string value is the content of a file, and
 * `{ link }` is a symbolic link to that target (written as `ln -s` takes it, relative to the directory of the link).
 */
export type Layout = Record<string, string | { link: string }>;

/** Create `layout` under `dir`, with the directories above each entry; never touches anything outside `dir` except through a link it makes. */
export function lay(dir: string, layout: Layout): void {
  for (const [name, entry] of Object.entries(layout)) {
    const target = path.join(dir, name);
    const isDirectory = name.endsWith('/');
    fs.mkdirSync(isDirectory ? target : path.dirname(target), { recursive: true });
    if (typeof entry !== 'string') fs.symlinkSync(entry.link, target);
    else if (!isDirectory) fs.writeFileSync(target, entry);
  }
}

/** The kubeconfig of the cluster nlp-ms-584, which no run of another cluster may write over or remove, and what it holds. */
export const OTHER_CLUSTER_KUBECONFIG = 'tmp/nlp-ms-584/kubeconfig-test.yaml';
export const OTHER_CLUSTER_CONTENT = 'other';

/** The kubeconfig the cluster nlp-ms-615 derives for itself (the reviewer's example, review CR-004). */
export const OWN_KUBECONFIG = './tmp/nlp-ms-615/kubeconfig-test.yaml';

/** The two ways a run names that kubeconfig: by not setting NLP_MS_TEST_KUBECONFIG (derived), and by setting it to the derived path. */
export const OWN_KUBECONFIG_SETTINGS: Array<[string, Record<string, string>]> = [
  ['not set', { NLP_MS_TEST_CLUSTER: 'nlp-ms-615' }],
  ['set to the derived path', { NLP_MS_TEST_CLUSTER: 'nlp-ms-615', NLP_MS_TEST_KUBECONFIG: OWN_KUBECONFIG }],
];

/**
 * Review CR-004: the kubeconfig that nlp-ms-615 derives for itself, ./tmp/nlp-ms-615/kubeconfig-test.yaml, is the file of nlp-ms-584 reached
 * through a symbolic link: its directory ./tmp/nlp-ms-615 is a link to ../nlp-ms-584, or the file itself is a link to that cluster's file. With
 * the setting not set and with it set to the derived path, which is every way the path can reach a run. Every consumer of the library must
 * refuse each case before a tool runs or a file changes. `rule` is the part of the library's message that names the rule broken, and
 * `layout` holds the file of nlp-ms-584 (OTHER_CLUSTER_KUBECONFIG, which must still hold OTHER_CLUSTER_CONTENT afterwards).
 */
const OWN_KUBECONFIG_LINKS: Array<[string, Layout, string]> = [
  ["its directory a link to another cluster's directory", { 'tmp/nlp-ms-615': { link: 'nlp-ms-584' } }, 'once symbolic links are followed'],
  ["itself a link to another cluster's file", { 'tmp/nlp-ms-615/kubeconfig-test.yaml': { link: '../nlp-ms-584/kubeconfig-test.yaml' } }, 'must not be a symbolic link'],
];
export const LINKED_OWN_KUBECONFIG_CASES = OWN_KUBECONFIG_LINKS.flatMap(([link, links, rule]) =>
  OWN_KUBECONFIG_SETTINGS.map(([how, settings]) => ({
    what: `the derived kubeconfig of nlp-ms-615 with ${link}, the setting ${how},`,
    layout: { [OTHER_CLUSTER_KUBECONFIG]: OTHER_CLUSTER_CONTENT, ...links } as Layout,
    settings,
    rule,
  }))
);

/** Copy repo-relative `files` into `into` at the same relative paths, plus the marker file the runner looks for. */
export function copyCheckout(into: string, files: string[] = RUNNER_CHECKOUT_FILES): void {
  for (const file of files) {
    const target = path.join(into, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, file), target);
  }
  fs.writeFileSync(path.join(into, 'vitest.integration.config.ts'), '');
}

/** One run of a script: its working directory, its environment, the stub calls it made and what it left behind. */
export interface Run {
  cwd: string;
  env: Record<string, string>;
  calls: () => string[][];
  /** The bytes of the file a stub was handed as `--config=<file>`, as they were at the moment of the call. */
  handedConfig: () => Buffer | undefined;
  tree: () => string[];
}

/** In a value of a run's environment, this stands for the run's working directory (see Sandbox.newRun). */
const CWD_TOKEN = '<cwd>';

/** A scratch directory under the git-ignored tmp/ holding the stub tools, with a fresh working directory per run. */
export class Sandbox {
  readonly dir: string;
  readonly bin: string;
  private readonly home: string;
  private readonly base: string;
  private runs = 0;

  constructor(name: string) {
    this.base = path.join(REPO_ROOT, 'tmp', name);
    this.dir = createSuiteDir(this.base);
    this.bin = path.join(this.dir, 'bin');
    this.home = path.join(this.dir, 'home');
    fs.mkdirSync(this.bin);
    fs.mkdirSync(this.home);
    const stub = fs.readFileSync(path.join(__dirname, 'recording-tool-stub.sh'), 'utf-8');
    for (const tool of STUB_TOOLS) writeExecutable(path.join(this.bin, tool), stub);
  }

  /**
   * An empty working directory and an environment of PATH (stubs first), an empty HOME, STUB_CALLS and `env`, nothing else. A
   * `<cwd>` in a value of `env` is replaced by the working directory, so a test can name a path inside it (an absolute
   * kubeconfig path, say) before the run exists.
   */
  newRun(env: Record<string, string> = {}): Run {
    const n = this.runs++;
    const cwd = path.join(this.dir, `work-${n}`);
    fs.mkdirSync(cwd);
    const callsFile = path.join(this.dir, `calls-${n}.log`);
    const resolved = Object.fromEntries(Object.entries(env).map(([key, value]) => [key, value.split(CWD_TOKEN).join(cwd)]));
    return {
      cwd,
      env: { PATH: `${this.bin}${path.delimiter}${process.env.PATH ?? ''}`, HOME: this.home, STUB_CALLS: callsFile, ...resolved },
      calls: () => readStubCalls(callsFile),
      handedConfig: () => (fs.existsSync(`${callsFile}.config`) ? fs.readFileSync(`${callsFile}.config`) : undefined),
      tree: () => listTree(cwd),
    };
  }

  dispose(): void {
    removeSuiteDir(this.dir, this.base);
  }
}
