/**
 * Unit Test: CI runs the agentic-tools plugin's own unit tests, and a failure fails the build job
 *
 * Regression guard for GitHub issue #363. The plugin (`packages/agentic-tools/`) is its own npm
 * package: its own `package.json`, `package-lock.json`, `vitest.config.ts` and vitest major (3 then, where
 * the root was on 4; #370 moved it to 4). The root `npm run test:unit` uses `vitest.unit.config.ts`, whose
 * `include: ['tests/unit/**']` never reaches `packages/agentic-tools/tests/unit/`, and `ci.yml` only
 * built the plugin. Nothing ran its 8 unit test files, and one of them (`server.test.ts`) had been
 * failing on `main` since #282 added a 17th tool.
 *
 * This parses ci.yml with js-yaml, as workflow-run-step-injection.test.ts does, and pins:
 * - the `build` job has a step, in `packages/agentic-tools`, that installs the plugin's dependencies
 *   from its lockfile without running their lifecycle scripts (`npm ci --ignore-scripts`, SonarCloud's
 *   install-scripts rule) and then runs `npm run test:unit`;
 * - nothing lets a failure of that step pass: no step `if:`, no `continue-on-error`, no `shell:`
 *   override on the step and no `defaults.run.shell` on the workflow or the job, and a script of
 *   exactly `npm ci --ignore-scripts` then `npm run test:unit`, one per line, so the default `bash -e`
 *   stops at the first failing command (no `&&`, `||`, `;`, `|`, `if` or `set +e` that could hide a
 *   failure from `-e`);
 * - it runs after the root unit tests and, if this job builds the Docker images at all, before that build, so
 *   a failing plugin test fails the job early. It does not any more: the image build moved to the `images`
 *   job (GitHub issue #746, OpenSpec change cut-ci-wall-clock-without-skipping-tests) so the integration
 *   jobs no longer wait for the unit tests, and ci-job-dependencies.test.ts pins that `build` holds no
 *   Docker step;
 * - `build` runs for every pull request, so a pull request whose secrets are unavailable (a fork) still
 *   runs it. Its only job-level `if:` is the CI mirror guard (#570), which skips just a push to a branch
 *   other than main outside the mirror. OpenSpec change risk-based-ci-job-selection keeps `build` among the jobs that always run
 *   (design.md, "`build`, `audit-test-coverage`, `security` always run"), so a narrowed selection does
 *   not skip it either;
 * - the `paths-ignore` list (only `pull_request` has one since #570) ignores no plugin source, test or
 *   manifest file, so a change to the plugin starts the workflow at all.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, matchesGlob, relative, sep } from 'path';
import * as yaml from 'js-yaml';
import { SOURCE_REPO, jobRuns } from './_helpers/workflow-conditions';
import {
  type RunDefaults,
  type WorkflowJob,
  type WorkflowStep,
  inheritedShellEscape,
  linesOf,
  stepFailureEscape,
} from './_helpers/workflow-steps';

const REPO_ROOT = join(__dirname, '../../..');
const PLUGIN_DIR = 'packages/agentic-tools';
const CI_YML = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');

interface WorkflowFile extends RunDefaults {
  on: Record<string, { 'paths-ignore'?: string[] } | null>;
  jobs: Record<string, WorkflowJob>;
}

const workflow = yaml.load(CI_YML) as WorkflowFile;
const buildSteps = workflow.jobs.build.steps ?? [];

const INSTALL = 'npm ci --ignore-scripts';
const TESTS = 'npm run test:unit';

/** A step that runs the plugin's unit tests: in the plugin's directory, mentioning `npm run test:unit`. */
function isPluginUnitTestStep(step: WorkflowStep): boolean {
  return step['working-directory'] === PLUGIN_DIR && (step.run ?? '').includes(TESTS);
}

/**
 * Why a failure of this step could pass the job, or why its install could run dependency lifecycle scripts,
 * or null. The script must be exactly `npm ci --ignore-scripts` then
 * `npm run test:unit`, one per line, under the default `bash -e`: any other shape is rejected rather than
 * reasoned about, because shell constructs that hide a failure from `-e` are easy to add by accident.
 */
function failureEscape(step: WorkflowStep): string | null {
  const common = stepFailureEscape(step);
  if (common !== null) return common;
  const lines = linesOf(step);
  const install = lines.indexOf(INSTALL);
  const tests = lines.indexOf(TESTS);
  if (install < 0) return `the step does not run \`${INSTALL}\` in the plugin, so it does not install from the plugin lockfile`;
  if (tests < 0) return 'the step does not run `npm run test:unit` as a command of its own';
  if (install > tests) return `\`${INSTALL}\` runs after \`${TESTS}\``;
  if (lines.join('\n') !== [INSTALL, TESTS].join('\n')) {
    return `the script is not exactly \`${INSTALL}\` then \`${TESTS}\`: ${JSON.stringify(lines)}`;
  }
  return null;
}

/** Every file under the plugin, repository-relative with forward slashes, without installs, builds and docs. */
function pluginFiles(dir = join(REPO_ROOT, PLUGIN_DIR)): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'dist' ? [] : pluginFiles(path);
    // Markdown is not a test input; `**/*.md` in paths-ignore is meant to skip it.
    if (!entry.isFile() || entry.name.endsWith('.md')) return [];
    return [relative(REPO_ROOT, path).split(sep).join('/')];
  });
}

function ignoredBy(patterns: string[], file: string): string | undefined {
  return patterns.find((pattern) => matchesGlob(file, pattern));
}

const IGNORE_LISTS = Object.entries(workflow.on)
  .filter(([, trigger]) => trigger?.['paths-ignore'] !== undefined)
  .map(([event, trigger]) => [event, trigger?.['paths-ignore'] ?? []] as const);

describe('ci.yml build job runs the agentic-tools plugin unit tests (#363)', () => {
  describe('Positive Cases', () => {
    test('the build job has exactly one step that runs the plugin unit tests in packages/agentic-tools', () => {
      expect(buildSteps.filter(isPluginUnitTestStep).map((step) => step.name)).toHaveLength(1);
    });

    test('a failure of that step fails the build job', () => {
      const step = buildSteps.find(isPluginUnitTestStep);
      expect(step, 'a build step that runs `npm run test:unit` in packages/agentic-tools').toBeDefined();
      expect(failureEscape(step as WorkflowStep)).toBeNull();
    });

    test('it runs after the root unit tests and, if this job builds Docker images (it does not since #746), before that build', () => {
      const plugin = buildSteps.findIndex(isPluginUnitTestStep);
      const rootUnit = buildSteps.findIndex((step) => step.name === 'Run unit tests');
      const images = buildSteps.findIndex((step) => step.name === 'Build Docker images');
      expect(rootUnit, 'the root "Run unit tests" step').toBeGreaterThanOrEqual(0);
      expect(plugin).toBeGreaterThan(rootUnit);
      if (images >= 0) expect(plugin).toBeLessThan(images);
    });

    test('neither the workflow nor the build job sets a default shell the step would inherit (Cross-Agent Review CR-003)', () => {
      expect(inheritedShellEscape(workflow, workflow.jobs.build, 'build')).toBeNull();
    });

    test('the build job runs for every pull request (fork pull requests included), push to main and manual dispatch: its only `if` is the CI mirror guard (#570)', () => {
      for (const event_name of ['pull_request', 'workflow_dispatch']) {
        expect(jobRuns(workflow.jobs.build.if, { repository: SOURCE_REPO, event_name, ref: 'refs/heads/agent/x' }), event_name).toBe(true);
      }
      expect(jobRuns(workflow.jobs.build.if, { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/main' })).toBe(true);
    });

    test('only the pull_request trigger has a paths-ignore list; the push trigger has none (the next test checks each list)', () => {
      // A push of a branch must always run: a path filter on a push looks only at that push, so a docs-only
      // commit pushed after a code commit started no run and left the pull request head without a CI result
      // in the CI mirror (#570, Cross-Agent Review CR-002). The pull_request filter looks at the whole pull request.
      expect(IGNORE_LISTS.map(([event]) => event)).toEqual(['pull_request']);
    });

    test.each(IGNORE_LISTS)('%s paths-ignore ignores no plugin source, test or manifest file', (_event, patterns) => {
      const files = pluginFiles();
      expect(files).toEqual(expect.arrayContaining([
        `${PLUGIN_DIR}/package.json`,
        `${PLUGIN_DIR}/package-lock.json`,
        `${PLUGIN_DIR}/vitest.config.ts`,
        `${PLUGIN_DIR}/tests/unit/server.test.ts`,
      ]));
      const ignored = files
        .map((file) => ({ file, pattern: ignoredBy(patterns, file) }))
        .filter(({ pattern }) => pattern !== undefined);
      expect(ignored).toEqual([]);
    });
  });

  describe('Negative Cases (self-test: the detectors catch what they claim to)', () => {
    const good: WorkflowStep = {
      name: 'Run agentic-tools plugin unit tests',
      'working-directory': PLUGIN_DIR,
      run: 'npm ci --ignore-scripts\nnpm run test:unit\n',
    };

    test('the step as CI should have it passes both detectors', () => {
      expect(isPluginUnitTestStep(good)).toBe(true);
      expect(failureEscape(good)).toBeNull();
    });

    test('a step outside the plugin directory is not the plugin unit test step (it would run the root suite)', () => {
      expect(isPluginUnitTestStep({ ...good, 'working-directory': undefined })).toBe(false);
    });

    test('a step that only builds the plugin is not the plugin unit test step', () => {
      expect(isPluginUnitTestStep({ ...good, run: 'npm ci && npm run build' })).toBe(false);
    });

    test.each<[string, WorkflowStep, RegExp]>([
      ['a step `if`', { ...good, if: "${{ github.event_name == 'push' }}" }, /can be skipped/],
      ['continue-on-error', { ...good, 'continue-on-error': true }, /continue-on-error/],
      ['a shell override', { ...good, shell: 'bash {0}' }, /overrides `shell/],
      ['`|| true`', { ...good, run: 'npm ci --ignore-scripts\nnpm run test:unit || true\n' }, /shell control operator/],
      ['`set +e`', { ...good, run: 'set +e\nnpm ci --ignore-scripts\nnpm run test:unit\n' }, /set \+e/],
      ['no install', { ...good, run: 'npm run test:unit\n' }, /does not run `npm ci --ignore-scripts`/],
      ['install after the tests', { ...good, run: 'npm run test:unit\nnpm ci --ignore-scripts\n' }, /runs after/],
      // Under `bash -e`, a command that fails in a non-final position of an `&&` list does not stop the
      // script, so a later successful command makes the step pass (Cross-Agent Review CR-002).
      ['an `&&`-guarded test followed by a successful command', { ...good, run: 'npm ci --ignore-scripts\nnpm run test:unit && echo continued\necho success\n' }, /shell control operator/],
      ['the test as an `if` condition', { ...good, run: 'npm ci --ignore-scripts\nif npm run test:unit; then echo ok; fi\n' }, /shell control operator/],
      ['the test in a pipeline', { ...good, run: 'npm ci --ignore-scripts\nnpm run test:unit | tee tests.log\n' }, /shell control operator/],
      // SonarCloud (PR #366): `npm ci` without `--ignore-scripts` lets dependency lifecycle scripts run on the runner.
      ['an install that runs lifecycle scripts', { ...good, run: 'npm ci\nnpm run test:unit\n' }, /`npm ci` runs without `--ignore-scripts`/],
      ['an `npm install` that runs lifecycle scripts', { ...good, run: 'npm install\nnpm run test:unit\n' }, /`npm install` runs without `--ignore-scripts`/],
      ['a command after the tests', { ...good, run: 'npm ci --ignore-scripts\nnpm run test:unit\necho done\n' }, /not exactly/],
    ])('flags %s', (_label, step, reason) => {
      expect(failureEscape(step)).toMatch(reason);
    });

    // `bash {0}` runs without `-e`: a failing `npm ci` is followed by `npm run test:unit`, whose exit status
    // alone decides the step (Cross-Agent Review CR-003).
    test('flags a workflow-level default shell the step inherits', () => {
      expect(inheritedShellEscape({ defaults: { run: { shell: 'bash {0}' } } }, {}, 'build')).toMatch(/the workflow sets `defaults\.run\.shell: bash \{0\}`/);
    });

    test('flags a job-level default shell the step inherits', () => {
      expect(inheritedShellEscape({}, { defaults: { run: { shell: 'bash {0}' } } }, 'build')).toMatch(/the build job sets `defaults\.run\.shell: bash \{0\}`/);
    });

    test('a default working directory alone is not a shell default', () => {
      expect(inheritedShellEscape({ defaults: { run: { 'working-directory': 'src' } } }, {}, 'build')).toBeNull();
    });

    test('the paths-ignore matcher flags plugin markdown and docs, so a clean result above means something', () => {
      const patterns = ['**/*.md', 'docs/**'];
      expect(ignoredBy(patterns, `${PLUGIN_DIR}/README.md`)).toBe('**/*.md');
      expect(ignoredBy(patterns, 'docs/troubleshooting.md')).toBe('**/*.md');
      expect(ignoredBy(['packages/**'], `${PLUGIN_DIR}/src/server.ts`)).toBe('packages/**');
      expect(ignoredBy(patterns, `${PLUGIN_DIR}/src/server.ts`)).toBeUndefined();
    });
  });
});
