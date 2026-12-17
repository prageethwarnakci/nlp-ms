/**
 * Helpers for unit tests that pin a `run:` step of a GitHub Actions workflow parsed with js-yaml, and check that
 * nothing lets a failure of that step pass the job: plugin-unit-tests-step.test.ts (#363) and
 * plugin-dependency-audit-step.test.ts (#370). Each test then checks its own step's exact commands.
 */

export interface WorkflowStep {
  name?: string;
  if?: string;
  run?: string;
  shell?: string;
  'working-directory'?: string;
  'continue-on-error'?: boolean | string;
}

export interface RunDefaults {
  defaults?: { run?: { shell?: string; 'working-directory'?: string } };
}

export interface WorkflowJob extends RunDefaults {
  if?: string;
  steps?: WorkflowStep[];
}

// `;`, `&` (so `&&`), `|` (so `||`), backticks and `$(`: each can put a command where `bash -e` does not stop on
// its failure (a non-final `&&` member, an `if` condition, a pipeline's non-last stage, a `||` left side).
export const SHELL_CONTROL = /[;&|`]|\$\(/;

/** The step's script, one trimmed command per line; blank lines and comments dropped. */
export function linesOf(step: WorkflowStep): string[] {
  return (step.run ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/**
 * Why a failure of this step could pass the job, or why an install in it could run dependency lifecycle scripts,
 * or null: a step `if`, `continue-on-error`, a `shell:` override, `set +e`, a shell control operator, or an
 * `npm ci`/`npm install` without `--ignore-scripts` (SonarCloud's install-scripts rule). Any shell construct that
 * could hide a failure from the default `bash -e` is rejected rather than reasoned about, because such constructs
 * are easy to add by accident.
 */
export function stepFailureEscape(step: WorkflowStep): string | null {
  if (step.if !== undefined) return `the step has \`if: ${step.if}\`, so it can be skipped`;
  if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
    return 'the step has `continue-on-error`, so its failure does not fail the job';
  }
  if (step.shell !== undefined) return `the step overrides \`shell: ${step.shell}\`, which may not stop on a failing command`;
  const lines = linesOf(step);
  if (lines.some((line) => /\bset\s+\+e\b/.test(line))) return '`set +e` lets the script continue past a failing command';
  const controlled = lines.find((line) => SHELL_CONTROL.test(line));
  if (controlled !== undefined) {
    return `\`${controlled}\` uses a shell control operator, which can hide a failing command from \`bash -e\``;
  }
  const scriptedInstall = lines.find((line) => /^npm (ci|install|i)\b/.test(line) && !/\s--ignore-scripts\b/.test(line));
  if (scriptedInstall !== undefined) {
    return `\`${scriptedInstall}\` runs without \`--ignore-scripts\`, so dependency lifecycle scripts run during the install`;
  }
  return null;
}

/**
 * Why a shell default the step would inherit (workflow or job `defaults.run.shell`) could stop it failing fast, or
 * null. Like a step-level `shell:`, any such default is rejected: only GitHub's own default (`bash -e {0}` on Linux)
 * is trusted.
 */
export function inheritedShellEscape(workflowFile: RunDefaults, job: RunDefaults, jobName: string): string | null {
  const workflowShell = workflowFile.defaults?.run?.shell;
  if (workflowShell !== undefined) {
    return `the workflow sets \`defaults.run.shell: ${workflowShell}\`, which the step inherits and which may not stop on a failing command`;
  }
  const jobShell = job.defaults?.run?.shell;
  if (jobShell !== undefined) {
    return `the ${jobName} job sets \`defaults.run.shell: ${jobShell}\`, which the step inherits and which may not stop on a failing command`;
  }
  return null;
}
