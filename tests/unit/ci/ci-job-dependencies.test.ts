/**
 * Unit guard: what each job of ci.yml waits for, and what the final report reads
 * (OpenSpec change cut-ci-wall-clock-without-skipping-tests, capability ci-job-dependencies; GitHub issue #746).
 *
 * A full CI run used to start its integration jobs only after `build`, the job that also runs lint, the
 * type-checks and the unit tests, though they use only its `secrets-available` output and the `docker-images`
 * artifact. Now a job `images` builds and uploads the images, the integration jobs wait for `images` and the
 * coverage audit, `build` keeps its checks and still counts, and the final report gets one result per job. The
 * disk cleanup that began every integration job runs in the background while the job installs its dependencies,
 * and the job waits for it before the step that creates the cluster; the cleanup is skipped when the runner already
 * has enough free space (GitHub issue #766), and every job records its disk use. Nothing is skipped: every job and
 * test that ran before still runs, which is what these checks pin, one requirement of the capability at a time.
 *
 * ci.yml, scripts/post-mirror-ci-status.sh and the steps themselves are read from the real files, never from a
 * copy. The cleanup steps and the disk-use steps are executed for real with bash, in a temporary directory, with
 * `sudo`, `df`, `docker` (and for most cases `sleep`) replaced by stubs first on PATH that record their arguments (precedent:
 * mirror-ci-status-script.test.ts stubs `gh` the same way). Nothing is removed from this machine, and no cluster,
 * network or token is used. Helpers that decide a check are self-tested at the end against synthetic data, so each
 * check is shown to fail for the case it exists for, not only to pass on today's workflow.
 */

import { afterEach, describe, expect, test } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { MIRROR_REPO, SOURCE_REPO, evaluateCondition, type GithubContext } from './_helpers/workflow-conditions';

const REPO_ROOT = path.join(__dirname, '../../..');
const STATUS_SCRIPT = fs.readFileSync(path.join(REPO_ROOT, 'scripts/post-mirror-ci-status.sh'), 'utf8');

interface WorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  shell?: string;
  env?: Record<string, string | number>;
  with?: Record<string, unknown>;
  'working-directory'?: string;
  'continue-on-error'?: boolean | string;
  'timeout-minutes'?: number | string;
}
interface MatrixEntry {
  name: string;
  tests: string;
}
interface WorkflowJob {
  name?: string;
  if?: string;
  needs?: string | string[];
  'runs-on'?: string;
  'timeout-minutes'?: number | string;
  permissions?: Record<string, string> | string;
  outputs?: Record<string, string>;
  strategy?: { matrix?: { include?: MatrixEntry[] } };
  steps?: WorkflowStep[];
}

const workflow = yaml.load(fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8')) as { jobs: Record<string, WorkflowJob> };
const jobs = workflow.jobs;

// A job or step that is missing fails the test that reads it, by name, instead of failing the whole file when it loads.
function jobNamed(name: string): WorkflowJob {
  const found = jobs[name];
  if (!found) throw new Error(`ci.yml has no job "${name}"`);
  return found;
}
const stepsOf = (job: string): WorkflowStep[] => jobNamed(job).steps ?? [];
function stepWithId(job: string, id: string): WorkflowStep {
  const found = stepsOf(job).find((step) => step.id === id);
  if (!found) throw new Error(`the ${job} job has no step with id "${id}"`);
  return found;
}
function stepNamed(job: string, name: string): WorkflowStep {
  const found = stepsOf(job).find((step) => step.name === name);
  if (!found) throw new Error(`the ${job} job has no step named "${name}"`);
  return found;
}
function needsOf(job: string): string[] {
  const needs = jobNamed(job).needs;
  return needs === undefined ? [] : Array.isArray(needs) ? needs : [needs];
}
const scriptOf = (step: WorkflowStep): string => step.run ?? '';

// ---------------------------------------------------------------------------------------------------
// Pure helpers (self-tested at the end of the file)
// ---------------------------------------------------------------------------------------------------

/** Why `names` does not hold every name of `expected` exactly once, in that order; each problem names the step. */
function orderProblems(names: string[], expected: string[]): string[] {
  const problems: string[] = [];
  let previous = -1;
  for (const wanted of expected) {
    const positions = names.flatMap((name, index) => (name === wanted ? [index] : []));
    if (positions.length !== 1) {
      problems.push(`${positions.length} steps are named "${wanted}", not exactly one`);
      continue;
    }
    if (positions[0] < previous) problems.push(`"${wanted}" runs before a step that must run before it`);
    previous = Math.max(previous, positions[0]);
  }
  return problems;
}

/**
 * The one condition shape the integration job may have: `needs.<job>.outputs.<name> == '<literal>'`, with or
 * without the `${{ }}` wrapper. Anything else throws, so a new shape fails loudly here instead of passing vacuously.
 */
function parseOutputCondition(condition: string | undefined): { job: string; output: string; literal: string } {
  const match = /^\s*(?:\$\{\{\s*)?needs\.([\w-]+)\.outputs\.([\w-]+)\s*==\s*'([^']*)'\s*(?:\}\}\s*)?$/.exec(condition ?? '');
  if (!match) throw new Error(`Unsupported job condition (expected needs.<job>.outputs.<name> == '<literal>'): ${String(condition)}`);
  return { job: match[1], output: match[2], literal: match[3] };
}

/** Whether a job with this condition runs, given what the jobs it needs output. GitHub compares strings without regard to case. */
function runsGiven(condition: string | undefined, outputs: Record<string, Record<string, string>>): boolean {
  const { job, output, literal } = parseOutputCondition(condition);
  return (outputs[job]?.[output] ?? '').toLowerCase() === literal.toLowerCase();
}

/** The `RESULT_*` names that scripts/post-mirror-ci-status.sh reads in its loop over the job results. */
function resultNamesReadByScript(script: string): string[] {
  const loop = /for name in ((?:RESULT_[A-Z_]+[ \t]*)+);/.exec(script);
  if (!loop) throw new Error('post-mirror-ci-status.sh has no `for name in RESULT_...` loop');
  return loop[1].trim().split(/\s+/);
}

/** The job a `${{ needs.<job>.result }}` value names, or undefined. */
const jobOfResultValue = (value: string | number | undefined): string | undefined =>
  /^\$\{\{\s*needs\.([\w-]+)\.result\s*\}\}$/.exec(String(value ?? ''))?.[1];

// Where a workflow run happens: the same scenarios mirror-workflows.test.ts uses for the root-job guards.
const SCENARIOS: Array<[string, GithubContext]> = [
  ['a pull request here', { repository: SOURCE_REPO, event_name: 'pull_request', ref: 'refs/pull/9/merge' }],
  ['a push to main here', { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/main' }],
  ['a push to an agent branch here', { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/agent/x' }],
  ['a manual dispatch here', { repository: SOURCE_REPO, event_name: 'workflow_dispatch', ref: 'refs/heads/agent/x' }],
  ['a push to an agent branch in the mirror', { repository: MIRROR_REPO, event_name: 'push', ref: 'refs/heads/agent/x' }],
  ['a push to main in the mirror', { repository: MIRROR_REPO, event_name: 'push', ref: 'refs/heads/main' }],
  ['a manual dispatch in the mirror', { repository: MIRROR_REPO, event_name: 'workflow_dispatch', ref: 'refs/heads/agent/x' }],
  ['a pull request opened in the mirror', { repository: MIRROR_REPO, event_name: 'pull_request', ref: 'refs/pull/3/merge' }],
  ['a pull request in a fork', { repository: 'someone/nlp-ms', event_name: 'pull_request', ref: 'refs/pull/3/merge' }],
  ['a push to an agent branch in a fork', { repository: 'someone/nlp-ms', event_name: 'push', ref: 'refs/heads/agent/x' }],
];

// ---------------------------------------------------------------------------------------------------
// Requirement: integration jobs wait only for the image build and the coverage audit
// ---------------------------------------------------------------------------------------------------

// Every integration job that ran before this change besides the AI shards (which ai-integration-shards.test.ts pins), with the
// tests it runs. Removing, renaming or narrowing one of them would skip tests, which the change must never do.
const UNCHANGED_MATRIX_ENTRIES: MatrixEntry[] = [
  { name: 'version', tests: 'version' },
  { name: 'base-group-1', tests: 'manage-knowledge auth-rejection' },
  {
    name: 'base-group-2',
    tests: 'openapi plugin.test plugin-auth plugin-body-limit plugin-job-admission plugin-reply-timeout dispatch-rest-envelope dispatch-class-trust dispatch-target-id-path malformed-request-target request-url-userinfo-logs ingress-slow-transfers',
  },
  { name: 'infrastructure', tests: 'infrastructure' },
  { name: 'knowledge-rest-api', tests: 'knowledge-rest-api' },
  { name: 'intent-edge-cases', tests: 'intent-edge-cases domain-ambiguity-override-gate dispatch-intent-no-bearer-in-response dispatch-verdict-tokens' },
  { name: 'kb-deduplication-reingest', tests: 'kb-deduplication kb-concurrent-ingest kb-reingest' },
  { name: 'kb-gitknowledgesource-sync', tests: 'kb-gitknowledgesource-sync' },
  { name: 'mcp-client-auth', tests: 'mcp-client-auth' },
  { name: 'spec', tests: 'spec-authoring-end-to-end' },
  { name: 'audit-trail-e2e', tests: 'audit-trail-e2e' },
  { name: 'dispatch-spent-nonce-restart', tests: '--batch spent-nonce' },
  { name: 'multi-replica-mcp-and-nonce', tests: '--batch multi-replica' },
  { name: 'ai-stub', tests: '--batch ai-stub' },
];

describe('integration jobs wait only for the image build and the coverage audit', () => {
  test('integration-test needs exactly images and audit-test-coverage', () => {
    expect([...needsOf('integration-test')].sort()).toEqual(['audit-test-coverage', 'images']);
  });

  test('integration-test does not wait for build, so lint, the type-checks and the unit tests cannot delay it', () => {
    expect(needsOf('integration-test')).not.toContain('build');
  });

  test('a failed image build starts no integration job: the condition has no status function, so the implicit success() of every needed job applies', () => {
    // GitHub adds `success() &&` to a condition that holds none of success(), failure(), cancelled() and always().
    expect(String(jobNamed('integration-test').if)).not.toMatch(/\b(always|cancelled|failure|success)\s*\(/);
  });

  test('build still runs in every workflow run that runs the integration jobs (it has the same condition as images)', () => {
    expect(jobNamed('images').if).toBe(jobNamed('build').if);
    const outcomes = SCENARIOS.map(([, github]) => [evaluateCondition(jobNamed('images').if, github), evaluateCondition(jobNamed('build').if, github)]);
    for (const [label, github] of SCENARIOS) {
      expect(evaluateCondition(jobNamed('build').if, github), `build runs whenever images runs: ${label}`).toBe(evaluateCondition(jobNamed('images').if, github));
    }
    // The table is not vacuous: the guard lets some runs through and keeps others out.
    expect(outcomes.some(([ran]) => ran)).toBe(true);
    expect(outcomes.some(([ran]) => !ran)).toBe(true);
  });

  test('the result of build still counts in the run result: the final report needs it and reads RESULT_BUILD', () => {
    expect(needsOf('report-to-source')).toContain('build');
    const report = stepsOf('report-to-source').find((step) => scriptOf(step).includes('post-mirror-ci-status.sh'));
    expect(report?.env?.RESULT_BUILD).toBe('${{ needs.build.result }}');
  });

  test('every integration job and its tests that ran before the change are still in the matrix, with the same names', () => {
    const matrix = jobNamed('integration-test').strategy?.matrix?.include ?? [];
    for (const entry of UNCHANGED_MATRIX_ENTRIES) {
      expect(matrix.find((candidate) => candidate.name === entry.name), `matrix entry ${entry.name}`).toMatchObject(entry);
    }
  });

  test('the integration jobs keep the check name integration-test (<matrix name>), so no required check is renamed', () => {
    expect(jobNamed('integration-test').name).toBe('integration-test (${{ matrix.name }})');
  });
});

// ---------------------------------------------------------------------------------------------------
// Requirement: the integration jobs run only when the secrets are available
// ---------------------------------------------------------------------------------------------------

describe('the integration jobs run only when the secrets are available', () => {
  test('images outputs secrets-available, taken from the secrets-check step', () => {
    expect(jobNamed('images').outputs).toEqual({ 'secrets-available': '${{ steps.secrets-check.outputs.available }}' });
    expect(stepWithId('images', 'secrets-check').name).toBe('Check if secrets are available');
  });

  test('build no longer outputs it: nothing reads secrets-available from build', () => {
    expect(jobNamed('build').outputs).toBeUndefined();
    expect(stepsOf('build').map((step) => step.id)).not.toContain('secrets-check');
  });

  test('integration-test reads exactly the secrets-available output of images and compares it with "true"', () => {
    expect(parseOutputCondition(jobNamed('integration-test').if)).toEqual({ job: 'images', output: 'secrets-available', literal: 'true' });
  });

  test.each<[string, string | undefined, boolean]>([
    ['the key is found', 'true', true],
    ['the key is not found (a pull request from a fork)', 'false', false],
    ['the output is empty (the image build did not get that far)', '', false],
    ['the output is not set', undefined, false],
    ['the output is a word the job never writes', 'maybe', false],
  ])('the integration jobs %s: output %j runs them: %s', (_label, output, runs) => {
    const outputs: Record<string, Record<string, string>> = { images: output === undefined ? {} : { 'secrets-available': output } };
    expect(runsGiven(jobNamed('integration-test').if, outputs)).toBe(runs);
  });

  test('the output of another job does not start them: build reporting true while images reports false runs nothing', () => {
    expect(runsGiven(jobNamed('integration-test').if, { build: { 'secrets-available': 'true' }, images: { 'secrets-available': 'false' } })).toBe(false);
  });

  describe('the secrets-check step (run for real)', () => {
    // The step reads the key from its own env mapping, which this file maps to the repository secret, and writes the output.
    function runCheck(key: string | undefined): { code: number | null; stdout: string; githubOutput: string } {
      const tree = makeTree();
      const outputFile = path.join(tree, 'github-output');
      const scriptFile = path.join(tree, 'secrets-check.sh');
      fs.writeFileSync(outputFile, '');
      fs.writeFileSync(scriptFile, scriptOf(stepWithId('images', 'secrets-check')));
      const result = spawnSync('bash', ['-e', scriptFile], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: outputFile, ...(key === undefined ? {} : { AI_PROVIDER_KEY: key }) } as NodeJS.ProcessEnv,
      });
      return { code: result.status, stdout: result.stdout, githubOutput: fs.readFileSync(outputFile, 'utf8') };
    }

    test('it takes the key from the AI_PROVIDER_KEY secret', () => {
      expect(stepWithId('images', 'secrets-check').env?.AI_PROVIDER_KEY).toBe('${{ secrets.AI_PROVIDER_KEY }}');
    });

    test('a key that is set makes the output true, with no warning', () => {
      const result = runCheck('a-non-empty-test-value');
      expect(result.code).toBe(0);
      expect(result.githubOutput).toBe('available=true\n');
      expect(result.stdout).not.toContain('::warning::');
    });

    test.each<[string, string | undefined]>([
      ['empty', ''],
      ['not set', undefined],
    ])('a key that is %s makes the output false and warns that this is expected for a fork', (_label, key) => {
      const result = runCheck(key);
      expect(result.code).toBe(0);
      expect(result.githubOutput).toBe('available=false\n');
      expect(result.stdout).toMatch(/^::warning::.*fork/m);
    });
  });

  describe('the Docker images are uploaded only with the secrets, and the log says why when they are not', () => {
    test('Upload Docker images runs only when the secrets are available', () => {
      const upload = stepNamed('images', 'Upload Docker images');
      expect(upload.if).toBe("steps.secrets-check.outputs.available == 'true'");
      expect(upload.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/);
      expect(upload.with?.name).toBe('docker-images');
    });

    test('the fork notice runs only when they are not, and says the integration tests were skipped because of the secrets', () => {
      const notice = stepNamed('images', 'Skip integration tests (fork PR)');
      expect(notice.if).toBe("steps.secrets-check.outputs.available == 'false'");
      expect(scriptOf(notice)).toMatch(/::notice::Integration tests skipped - secrets not available/);
    });

    test('the upload and the notice exclude each other', () => {
      const conditions = ['Upload Docker images', 'Skip integration tests (fork PR)'].map((name) => stepNamed('images', name).if);
      expect(conditions[0]).not.toBe(conditions[1]);
      expect(conditions).toEqual(["steps.secrets-check.outputs.available == 'true'", "steps.secrets-check.outputs.available == 'false'"]);
    });
  });
});

// ---------------------------------------------------------------------------------------------------
// The images job and the trimmed build job
// ---------------------------------------------------------------------------------------------------

describe('the images job', () => {
  test('has a display name of its own, and the same runner, timeout and permissions as build', () => {
    const images = jobNamed('images');
    expect(typeof images.name).toBe('string');
    expect(images.name).not.toBe(jobNamed('build').name);
    expect(images['runs-on']).toBe(jobNamed('build')['runs-on']);
    expect(images['timeout-minutes']).toBe(15);
    expect(jobNamed('build')['timeout-minutes']).toBe(15);
    expect(images.permissions).toEqual({ contents: 'read' });
    expect(images.permissions).toEqual(jobNamed('build').permissions);
  });

  test('is a root job: it needs nothing, so it starts with the other first jobs', () => {
    expect(needsOf('images')).toEqual([]);
  });

  test('holds exactly the steps the integration jobs need, in order, and no lint, type-check or unit-test step', () => {
    expect(stepsOf('images').map((step) => step.name)).toEqual([
      "Hide the words in LOG_MASK_VALUES from this job's log",
      'Checkout code',
      'Setup Node.js',
      'Install dependencies',
      'Build project',
      'Check if secrets are available',
      'Build Docker images',
      'Upload Docker images',
      'Skip integration tests (fork PR)',
    ]);
  });

  test('installs no Devbox and runs no lint, type-check or unit test of its own', () => {
    for (const step of stepsOf('images')) {
      expect(step.uses ?? '', step.name ?? '').not.toMatch(/devbox/i);
      expect(scriptOf(step), step.name ?? '').not.toMatch(/devbox|npm run lint\b|typecheck|test:unit|vitest/);
    }
  });

  test('builds the project with plain npm: the job has no Devbox to run the build in', () => {
    expect(scriptOf(stepNamed('images', 'Build project')).trim()).toBe('npm run build');
  });

  // The steps it shares with build keep the same pins and inputs, so nothing about the checkout or Node changed with the move.
  test.each(["Hide the words in LOG_MASK_VALUES from this job's log", 'Checkout code', 'Setup Node.js'])(
    'its step "%s" is the same as the one in build',
    (name) => {
      const mine = stepNamed('images', name);
      const theirs = stepNamed('build', name);
      expect({ uses: mine.uses, with: mine.with, env: mine.env, run: mine.run }).toEqual({ uses: theirs.uses, with: theirs.with, env: theirs.env, run: theirs.run });
    },
  );

  // SonarCloud rule githubactions:S6505 failed the first push of this job (a vulnerability of new code, security rating C). The job
  // holds the checkout token and builds what every integration job loads, so no dependency lifecycle script runs in it. The
  // build (tsc, eslint src/) needs none: esbuild, protobufjs, ssh2, cpu-features and fsevents only prepare binaries.
  test('installs the dependencies without running their lifecycle scripts (npm ci --ignore-scripts), while build keeps its plain npm ci', () => {
    expect(stepNamed('images', 'Install dependencies').uses).toBeUndefined();
    expect(scriptOf(stepNamed('images', 'Install dependencies')).trim()).toBe('npm ci --ignore-scripts');
    expect(scriptOf(stepNamed('build', 'Install dependencies')).trim()).toBe('npm ci');
  });

  test('registers the LOG_MASK_VALUES words as its first step, so the public mirror log hides them', () => {
    const first = stepsOf('images')[0];
    expect(first.env?.LOG_MASK_VALUES).toBe('${{ secrets.LOG_MASK_VALUES }}');
    expect(scriptOf(first)).toContain('::add-mask::');
  });

  test('builds the two images, saves them as tar files and uploads exactly those, for the one day the run needs them', () => {
    const build = scriptOf(stepNamed('images', 'Build Docker images'));
    expect(build).toContain('npm pack');
    expect(build.match(/^\s*docker build /gm)).toHaveLength(2);
    expect(build).toContain('docker save nlp-ms-test:test -o ./tmp/nlp-ms-test.tar');
    expect(build).toContain('docker save nlp-ms-test-agentic-tools:test -o ./tmp/nlp-ms-agentic-tools-test.tar');
    const upload = stepNamed('images', 'Upload Docker images');
    expect(String(upload.with?.path).split('\n').map((line) => line.trim()).filter(Boolean)).toEqual(['./tmp/nlp-ms-test.tar', './tmp/nlp-ms-agentic-tools-test.tar']);
    expect(upload.with?.['retention-days']).toBe(1);
  });

  test('uploads what the integration jobs download and load: same artifact name, same tar files', () => {
    const upload = stepNamed('images', 'Upload Docker images');
    const download = stepNamed('integration-test', 'Download Docker images');
    expect(download.with?.name).toBe(upload.with?.name);
    expect(download.with?.path).toBe('./tmp');
    const loaded = [...scriptOf(stepNamed('integration-test', 'Load Docker images')).matchAll(/docker load -i (\S+)/g)].map((match) => match[1]);
    const uploaded = String(upload.with?.path).split('\n').map((line) => line.trim()).filter(Boolean);
    expect(loaded.sort()).toEqual([...uploaded].sort());
  });
});

describe('the build job', () => {
  test('keeps its name and its checks: lint, the build, the type-checks, the unit tests and the plugin steps', () => {
    // The commands may or may not run through `devbox run --`; the order and the failure rules are pinned by the tests of each step.
    for (const script of ['lint', 'build', 'typecheck:tests', 'test:unit']) {
      const command = new RegExp(`(^|\\s)npm run ${script.replace(/[:.]/g, '\\$&')}\\s*$`);
      expect(stepsOf('build').filter((step) => command.test(scriptOf(step).trim())).length, `a build step that runs npm run ${script}`).toBeGreaterThanOrEqual(1);
    }
    // The plugin's unit tests and its type-check of its tests (#363, #372) run in the plugin's own directory.
    expect(stepsOf('build').filter((step) => step['working-directory'] === 'packages/agentic-tools').length).toBeGreaterThanOrEqual(2);
  });

  test('has no outputs block: the integration jobs read nothing from it', () => {
    expect(jobNamed('build').outputs).toBeUndefined();
  });

  test('holds no Docker build, no upload, no secrets check and no fork notice: they moved to images', () => {
    const steps = stepsOf('build');
    expect(steps.filter((step) => /docker/i.test(scriptOf(step))).map((step) => step.name)).toEqual([]);
    expect(steps.filter((step) => step.uses?.startsWith('actions/upload-artifact@')).map((step) => step.name)).toEqual([]);
    expect(steps.filter((step) => step.id === 'secrets-check' || /secrets-check|AI_PROVIDER_KEY/.test(JSON.stringify(step))).map((step) => step.name)).toEqual([]);
    expect(steps.map((step) => step.name)).not.toContain('Skip integration tests (fork PR)');
    expect(steps.map((step) => step.name)).not.toContain('Build Docker images');
    expect(steps.map((step) => step.name)).not.toContain('Upload Docker images');
    expect(steps.map((step) => step.name)).not.toContain('Check if secrets are available');
  });
});

// ---------------------------------------------------------------------------------------------------
// Requirement: the disk cleanup does not delay the work that does not need the space
// ---------------------------------------------------------------------------------------------------

const CLEANUP_PATHS = [
  '/usr/local/lib/android',
  '/usr/share/dotnet',
  '/opt/ghc',
  '/usr/local/.ghcup',
  '/opt/hostedtoolcache/CodeQL',
  '/usr/local/share/powershell',
  '/usr/local/share/chromium',
  '/usr/local/lib/node_modules',
];
const LOG_NAME = 'disk-cleanup.log';
const MARKER_NAME = 'disk-cleanup.done';
const SAMPLES_NAME = 'disk-use.log';
const SAMPLER_PID_NAME = 'disk-use.pid';
const GIB = 1024 ** 3;

interface StubTree {
  dir: string;
  bin: string;
  runnerTemp: string;
  marker: string;
  log: string;
  started: boolean;
}

const trees: StubTree[] = [];
const plainTrees: string[] = [];

/** A plain temporary directory, removed after the test. */
function makeTree(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-job-deps-'));
  plainTrees.push(dir);
  return dir;
}

function writeExecutable(file: string, lines: string[]): void {
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o755 });
}

/**
 * A temporary directory with stubs first on PATH and a RUNNER_TEMP of its own. `sudo` records its arguments, prints one line
 * to stdout and one to stderr, blocks while STUB_BLOCK is set and the file `release` is missing, and exits with STUB_SUDO_EXIT
 * (default 0). `df` records its arguments; asked for `--output=avail` (or `used`) it prints a header and the number in
 * STUB_DF_AVAIL (STUB_DF_USED), 10 GiB free (20 GiB used) when unset, so a step that reads the free space sees a small runner and
 * cleans; any other call prints one line; STUB_DF_EXIT makes every call print nothing and fail, STUB_DF_OUTPUT_EXIT makes the calls
 * with `--output=` print what they print and then exit with that status (the plain `df -h /` still works). `docker` records its arguments, prints one
 * line (`docker info` prints STUB_DOCKER_ROOT, /var/lib/docker when unset) and exits with STUB_DOCKER_EXIT (default 0). `sleep` is real unless `fakeSleep` asks for the recording stub,
 * which creates the marker when it has been called STUB_MARKER_AFTER_SLEEPS times and stops the script after 1000 calls.
 */
function stubTree(fakeSleep = false): StubTree {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-job-deps-'));
  const tree: StubTree = {
    dir,
    bin: path.join(dir, 'bin'),
    runnerTemp: path.join(dir, 'runner-temp'),
    marker: path.join(dir, 'runner-temp', MARKER_NAME),
    log: path.join(dir, 'runner-temp', LOG_NAME),
    started: false,
  };
  fs.mkdirSync(tree.bin);
  fs.mkdirSync(tree.runnerTemp);
  writeExecutable(path.join(tree.bin, 'sudo'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$STUB_DIR/sudo-calls"',
    'echo "stub-sudo-stdout: $*"',
    'echo "stub-sudo-stderr: $*" >&2',
    'while [ -n "${STUB_BLOCK:-}" ] && [ ! -e "$STUB_DIR/release" ]; do sleep 0.1; done',
    'exit "${STUB_SUDO_EXIT:-0}"',
  ]);
  writeExecutable(path.join(tree.bin, 'df'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$STUB_DIR/df-calls"',
    'if [ -n "${STUB_DF_EXIT:-}" ]; then exit "$STUB_DF_EXIT"; fi',
    'status=0',
    'case "$*" in *--output=*) status="${STUB_DF_OUTPUT_EXIT:-0}" ;; esac',
    'case "$*" in',
    '  *--output=avail*) if [ "${STUB_DF_AVAIL+set}" = set ]; then printf "%s" "$STUB_DF_AVAIL"; else printf "Avail\\n10737418240\\n"; fi ;;',
    '  *--output=used*) if [ "${STUB_DF_USED+set}" = set ]; then printf "%s" "$STUB_DF_USED"; else printf "Used\\n21474836480\\n"; fi ;;',
    '  *) echo "stub-df-output: $*" ;;',
    'esac',
    'exit "$status"',
  ]);
  writeExecutable(path.join(tree.bin, 'docker'), [
    '#!/usr/bin/env bash',
    'printf "%s\\n" "$*" >> "$STUB_DIR/docker-calls"',
    'if [ "${1:-}" = info ]; then echo "${STUB_DOCKER_ROOT-/var/lib/docker}"; exit "${STUB_DOCKER_EXIT:-0}"; fi',
    'echo "stub-docker-output: $*"',
    'exit "${STUB_DOCKER_EXIT:-0}"',
  ]);
  if (fakeSleep) {
    writeExecutable(path.join(tree.bin, 'sleep'), [
      '#!/usr/bin/env bash',
      'printf "%s\\n" "$*" >> "$STUB_DIR/sleep-calls"',
      'count=$(wc -l < "$STUB_DIR/sleep-calls" | tr -d " ")',
      'if [ -n "${STUB_MARKER_AFTER_SLEEPS:-}" ] && [ "$count" -ge "$STUB_MARKER_AFTER_SLEEPS" ]; then : > "$RUNNER_TEMP/' + MARKER_NAME + '"; fi',
      'if [ "$count" -gt 1000 ]; then echo "stub sleep: more than 1000 polls, stopping the script" >&2; exit 1; fi',
      'exit 0',
    ]);
  }
  trees.push(tree);
  return tree;
}

const callsOf = (tree: StubTree, name: string): string[] => {
  const file = path.join(tree.dir, name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
};

let scriptCount = 0;

/** Runs a step's script the way the runner does (`bash -e <file>`), in the tree, with the stubs first on PATH. Never waits longer than `timeout`. */
function runStep(step: WorkflowStep, tree: StubTree, env: Record<string, string | undefined> = {}, timeout = 20_000) {
  const file = path.join(tree.dir, `step-${scriptCount++}.sh`);
  fs.writeFileSync(file, scriptOf(step));
  return spawnSync('bash', ['-e', file], {
    cwd: tree.dir,
    encoding: 'utf8',
    timeout,
    killSignal: 'SIGKILL',
    env: {
      PATH: `${tree.bin}:${process.env.PATH}`,
      HOME: tree.dir,
      RUNNER_TEMP: tree.runnerTemp,
      STUB_DIR: tree.dir,
      ...Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)),
    } as NodeJS.ProcessEnv,
  });
}

/** Polls every 25 ms until `done()` or `timeout` ms, then returns whether it was done. */
async function waitFor(done: () => boolean, timeout = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeout;
  while (!done()) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

afterEach(async () => {
  for (const tree of trees.splice(0)) {
    // Let any stub still blocked finish, and the background cleanup of a started tree reach its marker, before the directory goes.
    fs.writeFileSync(path.join(tree.dir, 'release'), '');
    // A disk-use sampler a test started loops until it is stopped.
    const pidFile = path.join(tree.runnerTemp, SAMPLER_PID_NAME);
    if (fs.existsSync(pidFile)) {
      try {
        process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim()), 'SIGKILL');
      } catch {
        // already stopped
      }
    }
    if (tree.started) await waitFor(() => fs.existsSync(tree.marker), 5_000);
    fs.rmSync(tree.dir, { recursive: true, force: true });
  }
  for (const dir of plainTrees.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const startStep = (): WorkflowStep => stepWithId('integration-test', 'disk_cleanup');
const waitStep = (): WorkflowStep => stepWithId('integration-test', 'disk_cleanup_wait');
/** The free space, in gigabytes, below which the start step removes the toolchains: the step's own env value, as the runner would pass it. */
const minFreeGb = (): string => String(startStep().env?.DISK_CLEANUP_MIN_FREE_GB);
/** Runs the start step with its own threshold, and with the stubbed `df` reporting a small runner unless `env` says otherwise. */
const runStart = (tree: StubTree, env: Record<string, string | undefined> = {}) =>
  runStep(startStep(), tree, { DISK_CLEANUP_MIN_FREE_GB: minFreeGb(), ...env });
const availOf = (bytes: number): string => `Avail\n${bytes}\n`;

describe('the disk cleanup does not delay the work that does not need the space', () => {
  describe('where the two steps are in the integration job', () => {
    // The labels are the step names, except the integration step, which is found by its id (its name has the matrix name in it).
    const labels = (): string[] =>
      stepsOf('integration-test').map((step) => (step.id === 'initial_run' ? 'initial_run' : step.id === 'disk_cleanup' ? 'start' : step.id === 'disk_cleanup_wait' ? 'wait' : (step.name ?? '')));

    test('the removal starts right after Setup Node.js and before Install dependencies, and the wait comes after the images are loaded and before the integration step', () => {
      expect(
        orderProblems(labels(), [
          "Hide the words in LOG_MASK_VALUES from this job's log",
          'Checkout code',
          'Setup Node.js',
          'start',
          'Install dependencies',
          'Install Devbox',
          'Download Docker images',
          'Load Docker images',
          'wait',
          'initial_run',
        ]),
      ).toEqual([]);
    });

    test('nothing sits between Setup Node.js and the start of the removal, so the whole setup overlaps it', () => {
      const all = labels();
      expect(all.indexOf('start') - all.indexOf('Setup Node.js')).toBe(1);
      expect(all.indexOf('Install dependencies') - all.indexOf('start')).toBe(1);
    });

    test('the old single "Free disk space" step is gone: the removal is not run twice', () => {
      expect(stepsOf('integration-test').map((step) => step.name)).not.toContain('Free disk space');
      expect(stepsOf('integration-test').filter((step) => scriptOf(step).includes('rm -rf')).map((step) => step.id)).toEqual(['disk_cleanup']);
    });

    test('neither step can be skipped or have its failure ignored', () => {
      for (const step of [startStep(), waitStep()]) {
        expect(step.if, step.name ?? '').toBeUndefined();
        expect(step['continue-on-error'], step.name ?? '').toBeUndefined();
        expect(step.shell, step.name ?? '').toBeUndefined();
      }
    });

    test('no step waits for the cleanup but the wait step: the others do not know its files', () => {
      const others = stepsOf('integration-test').filter((step) => step.id !== 'disk_cleanup' && step.id !== 'disk_cleanup_wait');
      expect(others.filter((step) => /disk-cleanup/.test(JSON.stringify(step))).map((step) => step.name)).toEqual([]);
    });

    test('the wait is 10 minutes at most', () => {
      expect(String(waitStep().env?.DISK_CLEANUP_WAIT_SECONDS)).toBe('600');
    });

    test('the removal is detached with nohup and puts its output in a log file under RUNNER_TEMP', () => {
      expect(scriptOf(startStep())).toMatch(/\bnohup\b/);
      expect(scriptOf(startStep())).toContain(`$RUNNER_TEMP/${LOG_NAME}`);
      expect(scriptOf(startStep())).toContain(`$RUNNER_TEMP/${MARKER_NAME}`);
    });
  });

  describe('the start step (run for real, with sudo and df stubbed)', () => {
    test('returns at once while the removal is still running, then the marker appears when the removal finishes', async () => {
      const tree = stubTree();
      tree.started = true;

      const result = runStart(tree, { STUB_BLOCK: '1' });

      expect(result.error, 'the step must return without waiting for the removal (a background job that keeps the pipes open would hang here)').toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('Disk usage before cleanup:');
      expect(result.stdout).toContain('stub-df-output: -h /');
      expect(fs.existsSync(tree.marker), 'the marker exists before the removal finished').toBe(false);

      fs.writeFileSync(path.join(tree.dir, 'release'), '');
      expect(await waitFor(() => fs.existsSync(tree.marker)), 'the marker appears once the removal is released').toBe(true);
      expect(callsOf(tree, 'sudo-calls')).toEqual(CLEANUP_PATHS.map((target) => `rm -rf ${target}`));
    });

    test('keeps the removal output out of the step and puts it in the log file', async () => {
      const tree = stubTree();
      tree.started = true;

      const result = runStart(tree);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain('stub-sudo');
      expect(await waitFor(() => fs.existsSync(tree.marker))).toBe(true);
      const log = fs.readFileSync(tree.log, 'utf8');
      for (const target of CLEANUP_PATHS) {
        expect(log).toContain(`stub-sudo-stdout: rm -rf ${target}`);
        expect(log).toContain(`stub-sudo-stderr: rm -rf ${target}`);
      }
    });

    test('is best effort: a removal that fails (a missing path, a path it may not remove) does not stop the others and still ends with the marker', async () => {
      const tree = stubTree();
      tree.started = true;

      const result = runStart(tree, { STUB_SUDO_EXIT: '1' });

      expect(result.status, result.stderr).toBe(0);
      expect(await waitFor(() => fs.existsSync(tree.marker)), 'the marker must exist although every removal failed').toBe(true);
      expect(callsOf(tree, 'sudo-calls')).toEqual(CLEANUP_PATHS.map((target) => `rm -rf ${target}`));
    });

    test('removes a marker and a log left by an earlier attempt, so the wait cannot return early on them', async () => {
      const tree = stubTree();
      tree.started = true;
      fs.writeFileSync(tree.marker, '');
      fs.writeFileSync(tree.log, 'stale-line-from-an-earlier-attempt\n');

      const result = runStart(tree, { STUB_BLOCK: '1' });

      expect(result.status, result.stderr).toBe(0);
      expect(fs.existsSync(tree.marker), 'the stale marker is still there').toBe(false);
      expect(fs.readFileSync(tree.log, 'utf8')).not.toContain('stale-line-from-an-earlier-attempt');
    });

    test('stops, saying why, when RUNNER_TEMP is not set, and starts no removal', () => {
      const tree = stubTree();
      const file = path.join(tree.dir, 'start-without-runner-temp.sh');
      fs.writeFileSync(file, scriptOf(startStep()));
      const result = spawnSync('bash', ['-e', file], {
        cwd: tree.dir,
        encoding: 'utf8',
        timeout: 20_000,
        env: { PATH: `${tree.bin}:${process.env.PATH}`, HOME: tree.dir, STUB_DIR: tree.dir } as NodeJS.ProcessEnv,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('RUNNER_TEMP');
      expect(callsOf(tree, 'sudo-calls')).toEqual([]);
    });
  });

  describe('the start step when the runner already has enough free space (run for real, with sudo and df stubbed)', () => {
    // Where the free space is relative to the threshold: [label, bytes free, whole gigabytes the log names].
    const threshold = (): number => Number(minFreeGb());
    const enough: Array<[string, () => number, () => number]> = [
      ['far above the threshold', () => (threshold() + 36) * GIB, () => threshold() + 36],
      ['exactly at the threshold', () => threshold() * GIB, () => threshold()],
      ['a byte short of the next whole gigabyte (it is rounded down)', () => (threshold() + 1) * GIB - 1, () => threshold()],
    ];
    const notEnough: Array<[string, () => number, () => number]> = [
      ['a byte below the threshold', () => threshold() * GIB - 1, () => threshold() - 1],
      ['far below the threshold', () => Math.floor(threshold() / 5) * GIB, () => Math.floor(threshold() / 5)],
      ['none', () => 0, () => 0],
    ];
    const allPathsRemoved = CLEANUP_PATHS.map((target) => `rm -rf ${target}`);

    test('the threshold is a whole number of gigabytes in an env value of the step, and the script reads that value (no number of its own)', () => {
      expect(minFreeGb()).toMatch(/^[1-9][0-9]*$/);
      expect(scriptOf(startStep())).toContain('$DISK_CLEANUP_MIN_FREE_GB');
    });

    test.each(enough)('free space %s: logs the skip, writes the marker at once and removes nothing', async (_label, bytes, gigabytes) => {
      const tree = stubTree();
      tree.started = true;

      const result = runStart(tree, { STUB_DF_AVAIL: availOf(bytes()), STUB_BLOCK: '1' });

      expect(result.status, result.stderr).toBe(0);
      const line = `skipped: ${gigabytes()} GB free, threshold ${threshold()} GB`;
      expect(result.stdout).toContain(line);
      expect(fs.existsSync(tree.marker), 'the marker exists although a removal started now would still be blocked').toBe(true);
      expect(fs.readFileSync(tree.log, 'utf8'), 'the wait step prints this log').toContain(line);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(callsOf(tree, 'sudo-calls'), 'no removal ran').toEqual([]);
    });

    test.each(notEnough)('free space %s: runs the removal of every path and says why it does not skip', async (_label, bytes, gigabytes) => {
      const tree = stubTree();
      tree.started = true;

      const result = runStart(tree, { STUB_DF_AVAIL: availOf(bytes()) });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`The disk cleanup runs: ${gigabytes()} GB free, threshold ${threshold()} GB`);
      expect(result.stdout).not.toContain('skipped:');
      expect(await waitFor(() => fs.existsSync(tree.marker))).toBe(true);
      expect(callsOf(tree, 'sudo-calls')).toEqual(allPathsRemoved);
    });

    test.each<[string, Record<string, string>]>([
      ['nothing', { STUB_DF_AVAIL: '' }],
      ['a header and no number', { STUB_DF_AVAIL: 'Avail\n' }],
      ['text instead of a number', { STUB_DF_AVAIL: 'df: /: Permission denied\n' }],
      ['a size with a unit', { STUB_DF_AVAIL: 'Avail\n86G\n' }],
      ['a negative number', { STUB_DF_AVAIL: 'Avail\n-5\n' }],
      ['an error exit and no output', { STUB_DF_OUTPUT_EXIT: '1', STUB_DF_AVAIL: '' }],
      ['a number above the threshold and then an error exit', { STUB_DF_OUTPUT_EXIT: '1', STUB_DF_AVAIL: availOf(86 * GIB) }],
      ['more digits than any disk has (they would wrap in shell arithmetic)', { STUB_DF_AVAIL: 'Avail\n99999999999999999999\n' }],
      ['an error exit in every call, the first one that shows the usage too', { STUB_DF_EXIT: '1' }],
    ])('df printing %s: the free space is unknown, so the removal runs as before', async (_label, env) => {
      const tree = stubTree();
      tree.started = true;

      const result = runStart(tree, env);

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/The disk cleanup runs: the free space on \/ could not be read/);
      expect(result.stdout).not.toContain('skipped:');
      expect(await waitFor(() => fs.existsSync(tree.marker))).toBe(true);
      expect(callsOf(tree, 'sudo-calls')).toEqual(allPathsRemoved);
    });

    test('a threshold written with a leading zero is read as a decimal number, not as octal', () => {
      const tree = stubTree();

      const result = runStart(tree, { DISK_CLEANUP_MIN_FREE_GB: '08', STUB_DF_AVAIL: availOf(86 * GIB) });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('skipped: 86 GB free, threshold 08 GB');
      expect(callsOf(tree, 'sudo-calls')).toEqual([]);
    });

    test.each<[string, string | undefined]>([
      ['not set', undefined],
      ['empty', ''],
      ['a word', 'fifty'],
      ['negative', '-5'],
      ['a fraction', '1.5'],
      ['too large to compare (digits that wrap in shell arithmetic)', '9223372036854775808'],
      ['seven digits', '1000000'],
    ])('a threshold that is %s is not trusted: the removal runs although the runner has plenty of space, with a warning naming the variable', async (_label, value) => {
      const tree = stubTree();
      tree.started = true;

      const result = runStart(tree, { DISK_CLEANUP_MIN_FREE_GB: value, STUB_DF_AVAIL: availOf(86 * GIB) });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^::warning::.*DISK_CLEANUP_MIN_FREE_GB/m);
      expect(result.stdout).not.toContain('skipped:');
      expect(await waitFor(() => fs.existsSync(tree.marker))).toBe(true);
      expect(callsOf(tree, 'sudo-calls')).toEqual(allPathsRemoved);
    });
  });

  describe('the wait step (run for real, with df stubbed)', () => {
    test('blocks until the marker exists, polling every 2 seconds, then prints the log and the disk usage after the cleanup', () => {
      const tree = stubTree(true);
      fs.writeFileSync(tree.log, 'line-from-the-cleanup-log\n');

      const result = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '600', STUB_MARKER_AFTER_SLEEPS: '3' });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(callsOf(tree, 'sleep-calls'), 'three polls of 2 seconds each, then the marker is found').toEqual(['2', '2', '2']);
      expect(result.stdout).toContain('line-from-the-cleanup-log');
      expect(result.stdout).toContain('Disk usage after the cleanup step:');
      expect(callsOf(tree, 'df-calls')).toEqual(['-h /']);
      expect(result.stdout.indexOf('line-from-the-cleanup-log')).toBeLessThan(result.stdout.indexOf('Disk usage after the cleanup step:'));
    });

    test('does not wait at all when the marker is already there', () => {
      const tree = stubTree(true);
      fs.writeFileSync(tree.marker, '');
      fs.writeFileSync(tree.log, 'line-from-the-cleanup-log\n');

      const result = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '600' });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(callsOf(tree, 'sleep-calls')).toEqual([]);
      expect(result.stdout).toContain('line-from-the-cleanup-log');
    });

    test.each([
      ['empty', ''],
      ['missing', undefined],
    ])('still passes when the cleanup printed nothing: a log that is %s is not an error', (_label, content) => {
      const tree = stubTree(true);
      fs.writeFileSync(tree.marker, '');
      if (content !== undefined) fs.writeFileSync(tree.log, content);

      const result = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '600' });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('Disk usage after the cleanup step:');
    });

    test('fails at the ceiling with a clear message and the tail of the log, after polling for exactly that long', () => {
      const tree = stubTree(true);
      fs.writeFileSync(tree.log, `${Array.from({ length: 60 }, (_, index) => `cleanup-log-line-${String(index + 1).padStart(3, '0')}`).join('\n')}\n`);

      const result = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '10' });

      expect(result.status, 'the job stops here').toBe(1);
      expect(callsOf(tree, 'sleep-calls'), '10 seconds of 2-second polls').toEqual(['2', '2', '2', '2', '2']);
      const output = result.stdout + result.stderr;
      expect(output).toMatch(/^::error::/m);
      expect(output).toMatch(/disk cleanup/i);
      expect(output).toMatch(/did not finish within 10 seconds/);
      expect(output, 'the tail of the log, to see what the cleanup was doing').toContain('cleanup-log-line-060');
      expect(output, 'the tail, not the whole log').not.toContain('cleanup-log-line-001');
      expect(output).not.toContain('Disk usage after the cleanup step:');
    });

    test('fails at the ceiling although there is no log at all, saying so instead of failing on the missing file', () => {
      const tree = stubTree(true);

      const result = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '4' });

      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toMatch(/did not finish within 4 seconds/);
    });

    test.each([
      ['not set', undefined],
      ['empty', ''],
      ['a word', 'ten'],
      ['negative', '-5'],
      ['a fraction', '1.5'],
    ])('stops at once, naming the variable, when the ceiling is %s (it never waits for ever)', (_label, value) => {
      const tree = stubTree(true);

      const result = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: value });

      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain('DISK_CLEANUP_WAIT_SECONDS');
      expect(callsOf(tree, 'sleep-calls')).toEqual([]);
    });

    test('with the real sleep and a ceiling of 2 seconds, it waits that long and then fails (no stub involved in the timing)', () => {
      const tree = stubTree();
      const started = Date.now();

      const result = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '2' });

      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);
      expect(result.stdout + result.stderr).toMatch(/did not finish within 2 seconds/);
    });

    test('with the real sleep, it blocks until the marker is created and then passes', async () => {
      const tree = stubTree();
      fs.writeFileSync(tree.log, 'line-from-the-cleanup-log\n');
      const file = path.join(tree.dir, 'wait-real.sh');
      fs.writeFileSync(file, scriptOf(waitStep()));
      const child = spawn('bash', ['-e', file], {
        cwd: tree.dir,
        env: { PATH: `${tree.bin}:${process.env.PATH}`, HOME: tree.dir, RUNNER_TEMP: tree.runnerTemp, STUB_DIR: tree.dir, DISK_CLEANUP_WAIT_SECONDS: '30' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      const closed = new Promise<{ code: number | null; at: number }>((resolve) => child.on('close', (code) => resolve({ code, at: Date.now() })));

      await new Promise((resolve) => setTimeout(resolve, 600));
      const createdAt = Date.now();
      fs.writeFileSync(tree.marker, '');
      const { code, at } = await closed;

      expect(code, output).toBe(0);
      expect(at, 'the step ended before the marker existed').toBeGreaterThanOrEqual(createdAt);
      expect(output).toContain('line-from-the-cleanup-log');
    });
  });

  describe('the two steps together', () => {
    test('the start step and the wait step agree on the files: what the first starts, the second waits for and prints', async () => {
      const tree = stubTree();
      tree.started = true;

      const started = runStart(tree);
      expect(started.status, started.stderr).toBe(0);
      expect(await waitFor(() => fs.existsSync(tree.marker))).toBe(true);
      const waited = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '600' });

      expect(waited.status, waited.stdout + waited.stderr).toBe(0);
      expect(waited.stdout).toContain('stub-sudo-stdout: rm -rf /usr/local/lib/node_modules');
      expect(waited.stdout).toContain('Disk usage after the cleanup step:');
      // the start step prints the usage and reads the free space; the wait step prints the usage again
      expect(callsOf(tree, 'df-calls')).toEqual(['-h /', '--output=avail -B1 /', '-h /']);
    });

    test('after a skip the wait step returns at once without polling, and prints the skip line and the disk usage', () => {
      const tree = stubTree(true);

      const started = runStart(tree, { STUB_DF_AVAIL: availOf(86 * GIB) });
      expect(started.status, started.stderr).toBe(0);
      const waited = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '600' });

      expect(waited.status, waited.stdout + waited.stderr).toBe(0);
      expect(callsOf(tree, 'sleep-calls')).toEqual([]);
      expect(waited.stdout).toContain(`skipped: 86 GB free, threshold ${minFreeGb()} GB`);
      expect(waited.stdout).toContain('Disk usage after the cleanup step:');
    });

    test('the wait step fails, rather than pass, when the removal of the first step is still blocked at the ceiling', () => {
      const tree = stubTree();
      tree.started = true;

      const started = runStart(tree, { STUB_BLOCK: '1' });
      expect(started.status, started.stderr).toBe(0);
      const waited = runStep(waitStep(), tree, { DISK_CLEANUP_WAIT_SECONDS: '2' });

      expect(waited.status).toBe(1);
      expect(waited.stdout + waited.stderr).toMatch(/did not finish within 2 seconds/);
    });
  });
});

// ---------------------------------------------------------------------------------------------------
// Requirement: every integration job records its disk use, also when a test failed (GitHub issue #766)
// ---------------------------------------------------------------------------------------------------

const samplerStep = (): WorkflowStep => stepWithId('integration-test', 'disk_use_sampler');
const reportStep = (): WorkflowStep => stepWithId('integration-test', 'disk_use_report');

describe('every integration job records its disk use, also when a test failed', () => {
  describe('where the two steps are in the integration job', () => {
    test('the sampler starts after the wait for the cleanup and before the integration step, and the report is the last step', () => {
      const ids = stepsOf('integration-test').map((step) => step.id ?? '');
      expect(orderProblems(ids, ['disk_cleanup_wait', 'disk_use_sampler', 'initial_run'])).toEqual([]);
      expect(ids[ids.length - 1]).toBe('disk_use_report');
    });

    test('the report runs also when a test failed or the job was cancelled, and can neither fail the job nor hold it for long', () => {
      expect(reportStep().if).toBe('always()');
      expect(reportStep()['continue-on-error']).toBe(true);
      expect(Number(reportStep()['timeout-minutes'])).toBeGreaterThan(0);
      expect(Number(reportStep()['timeout-minutes'])).toBeLessThanOrEqual(5);
    });

    test('neither step uses a secret or prints the environment', () => {
      for (const step of [samplerStep(), reportStep()]) {
        expect(JSON.stringify(step), step.name ?? '').not.toMatch(/secrets\./);
        expect(scriptOf(step), step.name ?? '').not.toMatch(/printenv|(^|[\s;|&])env\s*($|[|;&])/m);
      }
      expect(reportStep().env).toBeUndefined();
    });

    test('the sampling interval is a positive number of seconds in an env value of the sampler', () => {
      expect(String(samplerStep().env?.DISK_USE_SAMPLE_SECONDS)).toMatch(/^[1-9][0-9]*$/);
    });
  });

  describe('the sampler (run for real, with df stubbed)', () => {
    const pidOf = (tree: StubTree): number => Number(fs.readFileSync(path.join(tree.runnerTemp, SAMPLER_PID_NAME), 'utf8').trim());
    const samplesOf = (tree: StubTree): string[] => {
      const file = path.join(tree.runnerTemp, SAMPLES_NAME);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    };

    test('returns at once with its process id kept, and keeps sampling in the background', async () => {
      const tree = stubTree();

      const result = runStep(samplerStep(), tree, { DISK_USE_SAMPLE_SECONDS: '0.1', STUB_DF_USED: 'Used\n42949672960\n' });

      expect(result.error, 'the step must return without waiting for the sampler').toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      expect(() => process.kill(pidOf(tree), 0), 'the sampler is still running').not.toThrow();
      expect(await waitFor(() => samplesOf(tree).length >= 3), 'samples appear, one after the other').toBe(true);
      expect(new Set(samplesOf(tree))).toEqual(new Set(['42949672960']));
      expect(callsOf(tree, 'df-calls')[0]).toBe('--output=used -B1 /');
    });

    test.each<[string, Record<string, string>]>([
      ['text instead of a number', { STUB_DF_USED: 'df: /: Permission denied\n' }],
      ['a size with a unit', { STUB_DF_USED: 'Used\n59G\n' }],
      ['an error exit and no output', { STUB_DF_EXIT: '1' }],
    ])('df printing %s: no sample is written, and the step still passes', async (_label, env) => {
      const tree = stubTree();

      const result = runStep(samplerStep(), tree, { DISK_USE_SAMPLE_SECONDS: '0.1', ...env });

      expect(result.status, result.stderr).toBe(0);
      expect(await waitFor(() => callsOf(tree, 'df-calls').length >= 3), 'it kept trying').toBe(true);
      expect(samplesOf(tree)).toEqual([]);
    });

    test('stops, saying why, when RUNNER_TEMP is not set', () => {
      const tree = stubTree();
      const file = path.join(tree.dir, 'sampler-without-runner-temp.sh');
      fs.writeFileSync(file, scriptOf(samplerStep()));
      const result = spawnSync('bash', ['-e', file], {
        cwd: tree.dir,
        encoding: 'utf8',
        timeout: 20_000,
        env: { PATH: `${tree.bin}:${process.env.PATH}`, HOME: tree.dir, STUB_DIR: tree.dir } as NodeJS.ProcessEnv,
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('RUNNER_TEMP');
    });
  });

  describe('the report (run for real, with df and docker stubbed)', () => {
    test('prints df and docker system df, and the highest sample, and stops the sampler', async () => {
      const tree = stubTree();
      fs.writeFileSync(path.join(tree.runnerTemp, SAMPLES_NAME), `1000\n${5 * GIB}\n3000000000\n`);
      const sampler = spawn('sleep', ['60'], { stdio: 'ignore' });
      fs.writeFileSync(path.join(tree.runnerTemp, SAMPLER_PID_NAME), `${sampler.pid}\n`);
      const exited = new Promise((resolve) => sampler.on('exit', resolve));

      const result = runStep(reportStep(), tree);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('stub-df-output: -h /');
      expect(result.stdout).toContain('stub-docker-output: system df');
      expect(result.stdout).toContain('Docker data root: /var/lib/docker');
      expect(callsOf(tree, 'df-calls'), 'the filesystem of the Docker data root, to see whether it is the one the threshold reads').toEqual(['-h /', '-h /var/lib/docker']);
      expect(result.stdout).toMatch(new RegExp(`Highest disk use sampled: 5\\.0 GB used \\(${5 * GIB} bytes, 3 samples\\)`));
      await expect(Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 5_000))])).resolves.not.toBe('still running');
    });

    test('a Docker that prints no data root adds no df call for it, and the report still passes', () => {
      const tree = stubTree();

      const result = runStep(reportStep(), tree, { STUB_DOCKER_ROOT: '' });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).not.toContain('Docker data root:');
      expect(callsOf(tree, 'df-calls')).toEqual(['-h /']);
    });

    test('with no samples (the job stopped before the sampler started) it says so and passes', () => {
      const tree = stubTree();

      const result = runStep(reportStep(), tree);

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain('No disk use samples were recorded');
      expect(result.stdout).toContain('stub-df-output: -h /');
    });

    test('passes although df, docker and the stop of the sampler fail (the report never changes the job result)', () => {
      const tree = stubTree();
      fs.writeFileSync(path.join(tree.runnerTemp, SAMPLER_PID_NAME), '999999999\n');

      const result = runStep(reportStep(), tree, { STUB_DF_EXIT: '1', STUB_DOCKER_EXIT: '1' });

      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(callsOf(tree, 'df-calls')).toContain('-h /');
      expect(callsOf(tree, 'docker-calls')).toEqual(['info --format {{.DockerRootDir}}', 'system df']);
    });
  });
});

// ---------------------------------------------------------------------------------------------------
// Requirement: the final report waits for every job and carries one result per job
// ---------------------------------------------------------------------------------------------------

describe('the final report waits for every job and carries one result per job', () => {
  const reportStep = (): WorkflowStep => {
    const found = stepsOf('report-to-source').find((step) => scriptOf(step).includes('post-mirror-ci-status.sh final'));
    if (!found) throw new Error('report-to-source has no step that runs post-mirror-ci-status.sh final');
    return found;
  };

  test('report-to-source needs every other job of the workflow, images included', () => {
    const others = Object.keys(jobs).filter((name) => name !== 'report-to-source');
    expect(others).toContain('images');
    expect([...needsOf('report-to-source')].sort()).toEqual([...others].sort());
  });

  test('it gets the result of images next to the others, by name', () => {
    expect(reportStep().env).toMatchObject({
      RESULT_BUILD: '${{ needs.build.result }}',
      RESULT_IMAGES: '${{ needs.images.result }}',
      RESULT_AUDIT: '${{ needs.audit-test-coverage.result }}',
      RESULT_INTEGRATION: '${{ needs.integration-test.result }}',
      RESULT_SECURITY: '${{ needs.security.result }}',
    });
  });

  test('every job it waits for, except the pending report, has exactly one result variable', () => {
    const results = Object.entries(reportStep().env ?? {}).filter(([name]) => name.startsWith('RESULT_'));
    const jobsOfResults = results.map(([, value]) => jobOfResultValue(value));
    expect(jobsOfResults.filter((job) => job === undefined)).toEqual([]);
    expect(new Set(jobsOfResults).size, 'two variables for one job').toBe(jobsOfResults.length);
    expect([...jobsOfResults].sort()).toEqual(needsOf('report-to-source').filter((name) => name !== 'report-pending').sort());
  });

  test('the script reads every result variable the workflow sets, and no other, so no job hides from the status', () => {
    const set = Object.keys(reportStep().env ?? {}).filter((name) => name.startsWith('RESULT_'));
    expect(resultNamesReadByScript(STATUS_SCRIPT).sort()).toEqual([...set].sort());
  });

  test('the header comment of the script names every result variable it reads', () => {
    const lines = STATUS_SCRIPT.split('\n');
    const header = lines.slice(0, lines.findIndex((line) => line !== '' && !line.startsWith('#'))).join('\n');
    for (const name of resultNamesReadByScript(STATUS_SCRIPT)) {
      expect(header, name).toContain(name);
    }
  });

  test('the report still runs when a job failed, only in the mirror, for a push or a dispatch', () => {
    const condition = jobNamed('report-to-source').if;
    expect(String(condition)).toContain('always()');
    expect(evaluateCondition(condition, { repository: MIRROR_REPO, event_name: 'push', ref: 'refs/heads/agent/x' })).toBe(true);
    expect(evaluateCondition(condition, { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/agent/x' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------
// The helpers that decide the checks above catch what they exist for (self-test)
// ---------------------------------------------------------------------------------------------------

describe('the checks above catch what they exist for (self-test)', () => {
  describe('orderProblems', () => {
    const expected = ['a', 'b', 'c'];

    test('names in order, with others between, have no problem', () => {
      expect(orderProblems(['x', 'a', 'y', 'b', 'c', 'z'], expected)).toEqual([]);
    });

    test('a step that comes too early is reported by name', () => {
      expect(orderProblems(['b', 'a', 'c'], expected)).toEqual(['"b" runs before a step that must run before it']);
    });

    test('a missing step is reported by name', () => {
      expect(orderProblems(['a', 'c'], expected)).toEqual(['0 steps are named "b", not exactly one']);
    });

    test('a step that appears twice is reported by name', () => {
      expect(orderProblems(['a', 'b', 'b', 'c'], expected)).toEqual(['2 steps are named "b", not exactly one']);
    });
  });

  describe('the condition of the integration job', () => {
    test.each([
      ["needs.images.outputs.secrets-available == 'true'", { job: 'images', output: 'secrets-available', literal: 'true' }],
      ["${{ needs.images.outputs.secrets-available == 'true' }}", { job: 'images', output: 'secrets-available', literal: 'true' }],
      ["needs.build.outputs.secrets-available == 'true'", { job: 'build', output: 'secrets-available', literal: 'true' }],
    ])('%s is read as %j', (condition, expected) => {
      expect(parseOutputCondition(condition)).toEqual(expected);
    });

    test.each([
      "needs.images.outputs.secrets-available == 'true' || always()",
      "always() && needs.images.outputs.secrets-available == 'true'",
      "needs.images.result == 'success'",
      "github.event_name == 'push'",
      '',
    ])('%j is not a supported shape and throws instead of passing vacuously', (condition) => {
      expect(() => parseOutputCondition(condition)).toThrow(/Unsupported job condition/);
    });

    test('a condition on the wrong job does not run when only the right job reports the secrets', () => {
      expect(runsGiven("needs.build.outputs.secrets-available == 'true'", { images: { 'secrets-available': 'true' } })).toBe(false);
      expect(runsGiven("needs.images.outputs.secrets-available == 'true'", { images: { 'secrets-available': 'true' } })).toBe(true);
      expect(runsGiven("needs.images.outputs.secrets-available == 'true'", { images: { 'secrets-available': 'TRUE' } })).toBe(true);
    });
  });

  describe('the result wiring', () => {
    test('the names the script reads are taken from its loop', () => {
      expect(resultNamesReadByScript('for name in RESULT_A RESULT_B_C; do\n  echo x\ndone')).toEqual(['RESULT_A', 'RESULT_B_C']);
    });

    test('a script with no loop throws instead of reading no names', () => {
      expect(() => resultNamesReadByScript('echo nothing')).toThrow(/no `for name in RESULT_/);
    });

    test.each([
      ['${{ needs.images.result }}', 'images'],
      ['${{needs.audit-test-coverage.result}}', 'audit-test-coverage'],
      ['${{ needs.images.outputs.x }}', undefined],
      ['success', undefined],
    ])('%s names the job %s', (value, job) => {
      expect(jobOfResultValue(value)).toBe(job);
    });
  });
});
