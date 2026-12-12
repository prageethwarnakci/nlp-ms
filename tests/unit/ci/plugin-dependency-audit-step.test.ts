/**
 * Unit Test: CI audits the agentic-tools plugin's lockfile, and a finding fails the security job
 *
 * Regression guard for GitHub issue #370. The plugin (`packages/agentic-tools/`) is its own npm package with
 * its own `package-lock.json`, shipped as its own image. The `security` job ran
 * `npx --no-install better-npm-audit audit --level moderate` at the repository root only, which reads only the
 * root `package-lock.json`. Two high runtime findings in the plugin image (`undici` via
 * `@qdrant/js-client-rest`, `zod` via `@langchain/core`) and a dev-only vitest 3 chain never failed CI.
 *
 * This parses ci.yml with js-yaml, as plugin-unit-tests-step.test.ts does, and pins:
 * - the `security` job has exactly one step, in `packages/agentic-tools`, that installs the plugin's
 *   dependencies from its lockfile without running their lifecycle scripts (`npm ci --ignore-scripts`) and then
 *   runs `npx --no-install better-npm-audit audit` there;
 * - it audits at the same `--level` as the root audit step, so the plugin is held to the root's bar;
 * - it runs after the root `npm ci`, which installs the `better-npm-audit` binary that `npx --no-install` finds;
 * - nothing lets a failure of that step pass: no step `if:`, no `continue-on-error`, no `shell:` override, no
 *   `defaults.run.shell` on the workflow or the job, and a script of exactly the two commands, one per line,
 *   so the default `bash -e` stops at the first failing command;
 * - `security` runs for every pull request, push to main and manual dispatch (OpenSpec change
 *   risk-based-ci-job-selection keeps it among the jobs that always run). Its only job-level `if:` is the
 *   CI mirror guard (#570), which skips just a push to a branch other than main outside the mirror.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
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
  jobs: Record<string, WorkflowJob>;
}

const workflow = yaml.load(CI_YML) as WorkflowFile;
const securitySteps = workflow.jobs.security?.steps ?? [];

const INSTALL = 'npm ci --ignore-scripts';
const AUDIT_COMMAND = 'npx --no-install better-npm-audit audit';

/** The `--level` a better-npm-audit command line asks for, or undefined. */
function auditLevel(line: string): string | undefined {
  return /\bbetter-npm-audit\s+audit\b.*\s--level[ =](\S+)/.exec(line)?.[1];
}

function runsAudit(step: WorkflowStep): boolean {
  return /\bbetter-npm-audit\s+audit\b/.test(step.run ?? '');
}

/** A step that audits the plugin's dependencies: in the plugin's directory, running better-npm-audit. */
function isPluginAuditStep(step: WorkflowStep): boolean {
  return step['working-directory'] === PLUGIN_DIR && runsAudit(step);
}

/** The root audit step: better-npm-audit with no working directory (the repository root). */
function isRootAuditStep(step: WorkflowStep): boolean {
  return step['working-directory'] === undefined && runsAudit(step);
}

/**
 * Why a finding could pass this step, or why its install could run dependency lifecycle scripts, or null. The
 * script must be exactly `npm ci --ignore-scripts` then `npx --no-install better-npm-audit audit --level <level>`,
 * one per line, under the default `bash -e`: any other shape is rejected rather than reasoned about.
 */
function failureEscape(step: WorkflowStep, level: string): string | null {
  const common = stepFailureEscape(step);
  if (common !== null) return common;
  const lines = linesOf(step);
  const install = lines.indexOf(INSTALL);
  if (install < 0) return `the step does not run \`${INSTALL}\` in the plugin, so it does not install from the plugin lockfile`;
  const audit = lines.findIndex((line) => line.startsWith(AUDIT_COMMAND));
  if (audit < 0) return `the step does not run \`${AUDIT_COMMAND}\` as a command of its own`;
  if (install > audit) return `\`${INSTALL}\` runs after the audit`;
  const expected = [INSTALL, `${AUDIT_COMMAND} --level ${level}`];
  if (lines.join('\n') !== expected.join('\n')) {
    return `the script is not exactly ${JSON.stringify(expected)}: ${JSON.stringify(lines)}`;
  }
  return null;
}

const rootAudit = securitySteps.find(isRootAuditStep);
const rootLevel = linesOf(rootAudit ?? {}).map(auditLevel).find((level) => level !== undefined);

describe('ci.yml security job audits the agentic-tools plugin lockfile (#370)', () => {
  describe('Positive Cases', () => {
    test('the root audit step still exists and names its level (the plugin step is held to it)', () => {
      expect(rootAudit, 'a security step that runs better-npm-audit at the repository root').toBeDefined();
      expect(rootLevel).toBe('moderate');
    });

    test('the security job has exactly one step that audits the plugin in packages/agentic-tools', () => {
      expect(securitySteps.filter(isPluginAuditStep).map((step) => step.name)).toHaveLength(1);
    });

    test('a finding fails the security job: install from the plugin lockfile, then audit at the root level', () => {
      const step = securitySteps.find(isPluginAuditStep);
      expect(step, 'a security step that runs better-npm-audit in packages/agentic-tools').toBeDefined();
      expect(failureEscape(step as WorkflowStep, rootLevel ?? 'moderate')).toBeNull();
    });

    test('it runs after the root `npm ci`, which installs the better-npm-audit binary npx finds', () => {
      const plugin = securitySteps.findIndex(isPluginAuditStep);
      const rootInstall = securitySteps.findIndex(
        (step) => step['working-directory'] === undefined && linesOf(step).includes('npm ci'),
      );
      expect(rootInstall, 'the root `npm ci` step of the security job').toBeGreaterThanOrEqual(0);
      expect(plugin).toBeGreaterThan(rootInstall);
    });

    test('neither the workflow nor the security job sets a default shell the step would inherit', () => {
      expect(inheritedShellEscape(workflow, workflow.jobs.security ?? {}, 'security')).toBeNull();
    });

    test('the security job runs for every pull request, push to main and manual dispatch: its only `if` is the CI mirror guard (#570)', () => {
      for (const event_name of ['pull_request', 'workflow_dispatch']) {
        expect(jobRuns(workflow.jobs.security?.if, { repository: SOURCE_REPO, event_name, ref: 'refs/heads/agent/x' }), event_name).toBe(true);
      }
      expect(jobRuns(workflow.jobs.security?.if, { repository: SOURCE_REPO, event_name: 'push', ref: 'refs/heads/main' })).toBe(true);
    });
  });

  describe('Negative Cases (self-test: the detectors catch what they claim to)', () => {
    const good: WorkflowStep = {
      name: 'Run agentic-tools plugin dependency security audit',
      'working-directory': PLUGIN_DIR,
      run: 'npm ci --ignore-scripts\nnpx --no-install better-npm-audit audit --level moderate\n',
    };

    test('the step as CI should have it passes both detectors', () => {
      expect(isPluginAuditStep(good)).toBe(true);
      expect(failureEscape(good, 'moderate')).toBeNull();
    });

    test('the root audit is not the plugin audit step (it reads only the root lockfile)', () => {
      const root = { ...good, 'working-directory': undefined };
      expect(isPluginAuditStep(root)).toBe(false);
      expect(isRootAuditStep(root)).toBe(true);
    });

    test('a step that only installs the plugin is not the plugin audit step', () => {
      expect(isPluginAuditStep({ ...good, run: 'npm ci --ignore-scripts\n' })).toBe(false);
    });

    test('auditLevel reads the level in either spelling', () => {
      expect(auditLevel('npx --no-install better-npm-audit audit --level moderate')).toBe('moderate');
      expect(auditLevel('npx --no-install better-npm-audit audit --level=high')).toBe('high');
      expect(auditLevel('npx --no-install better-npm-audit audit')).toBeUndefined();
    });

    test.each<[string, WorkflowStep, RegExp]>([
      ['a step `if`', { ...good, if: "${{ github.event_name == 'push' }}" }, /can be skipped/],
      ['continue-on-error', { ...good, 'continue-on-error': true }, /continue-on-error/],
      ['a shell override', { ...good, shell: 'bash {0}' }, /overrides `shell/],
      ['`|| true`', { ...good, run: 'npm ci --ignore-scripts\nnpx --no-install better-npm-audit audit --level moderate || true\n' }, /shell control operator/],
      ['`set +e`', { ...good, run: 'set +e\nnpm ci --ignore-scripts\nnpx --no-install better-npm-audit audit --level moderate\n' }, /set \+e/],
      ['the audit in a pipeline', { ...good, run: 'npm ci --ignore-scripts\nnpx --no-install better-npm-audit audit --level moderate | tee audit.log\n' }, /shell control operator/],
      ['no install', { ...good, run: 'npx --no-install better-npm-audit audit --level moderate\n' }, /does not run `npm ci --ignore-scripts`/],
      ['an install that runs lifecycle scripts', { ...good, run: 'npm ci\nnpx --no-install better-npm-audit audit --level moderate\n' }, /`npm ci` runs without `--ignore-scripts`/],
      ['install after the audit', { ...good, run: 'npx --no-install better-npm-audit audit --level moderate\nnpm ci --ignore-scripts\n' }, /runs after the audit/],
      ['a weaker level than the root', { ...good, run: 'npm ci --ignore-scripts\nnpx --no-install better-npm-audit audit --level critical\n' }, /not exactly/],
      ['no level (better-npm-audit then defaults to info, but the plugin must match the root explicitly)', { ...good, run: 'npm ci --ignore-scripts\nnpx --no-install better-npm-audit audit\n' }, /not exactly/],
      ['production dependencies only', { ...good, run: 'npm ci --ignore-scripts\nnpx --no-install better-npm-audit audit --level moderate --production\n' }, /not exactly/],
      ['a command after the audit', { ...good, run: 'npm ci --ignore-scripts\nnpx --no-install better-npm-audit audit --level moderate\necho done\n' }, /not exactly/],
    ])('flags %s', (_label, step, reason) => {
      expect(failureEscape(step, 'moderate')).toMatch(reason);
    });

    test('flags a workflow-level default shell the step inherits', () => {
      expect(inheritedShellEscape({ defaults: { run: { shell: 'bash {0}' } } }, {}, 'security')).toMatch(/the workflow sets `defaults\.run\.shell: bash \{0\}`/);
    });

    test('flags a job-level default shell the step inherits', () => {
      expect(inheritedShellEscape({}, { defaults: { run: { shell: 'bash {0}' } } }, 'security')).toMatch(/the security job sets `defaults\.run\.shell: bash \{0\}`/);
    });
  });
});
