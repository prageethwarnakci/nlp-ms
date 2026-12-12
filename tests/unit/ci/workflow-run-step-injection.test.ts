/**
 * Unit Test: no direct github/inputs context interpolation inside `run:` steps
 *
 * Regression guard for the shell-injection fixes across
 * .github/workflows/{build-qdrant-test-image,release,ci}.yml
 * (semgrep yaml.github-actions.security.run-shell-injection): a `run:` step
 * that interpolates `${{ github.* }}` / `${{ inputs.* }}` directly lets
 * PR-title/branch-name-style attacker-controllable text reach a shell
 * unquoted. The fix routes those values through `env:` first and references
 * them as quoted shell variables instead.
 *
 * Scoped to `github.*`/`inputs.*` only — matching exactly what was flagged
 * and fixed. `secrets.*` inside `run:` is a materially different risk (the
 * value isn't attacker-chosen) and one pre-existing instance
 * (ci.yml "Check if secrets are available") predates this fix and is out of
 * scope here.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';

const WORKFLOWS_DIR = join(__dirname, '../../../.github/workflows');
const UNSAFE_CONTEXT_PATTERN = /\$\{\{\s*(github|inputs)\./;

interface WorkflowStep {
  name?: string;
  run?: string;
}
interface WorkflowJob {
  steps?: WorkflowStep[];
}
interface WorkflowFile {
  jobs?: Record<string, WorkflowJob>;
}

function findUnsafeRunSteps(workflow: WorkflowFile): Array<{ job: string; step: string; run: string }> {
  const offenders: Array<{ job: string; step: string; run: string }> = [];
  for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
    for (const step of job.steps ?? []) {
      if (step.run && UNSAFE_CONTEXT_PATTERN.test(step.run)) {
        offenders.push({ job: jobName, step: step.name ?? '(unnamed)', run: step.run });
      }
    }
  }
  return offenders;
}

const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));

describe('GitHub Actions workflows: no unquoted github/inputs context in run: steps', () => {
  describe('Positive Cases', () => {
    test.each(workflowFiles)('%s has no run: step interpolating github.*/inputs.* directly', (file) => {
      const content = readFileSync(join(WORKFLOWS_DIR, file), 'utf8');
      const workflow = yaml.load(content) as WorkflowFile;

      const offenders = findUnsafeRunSteps(workflow);

      expect(offenders, JSON.stringify(offenders, null, 2)).toHaveLength(0);
    });
  });

  describe('Negative Case (self-test: the detector actually catches the pattern)', () => {
    test('findUnsafeRunSteps flags a synthetic run: step using ${{ github.actor }}', () => {
      const offenders = findUnsafeRunSteps({
        jobs: {
          example: {
            steps: [{ name: 'unsafe', run: 'echo "${{ github.actor }}"' }],
          },
        },
      });

      expect(offenders).toHaveLength(1);
      expect(offenders[0]).toMatchObject({ job: 'example', step: 'unsafe' });
    });

    test('findUnsafeRunSteps does not flag the same value referenced via env:', () => {
      const offenders = findUnsafeRunSteps({
        jobs: {
          example: {
            steps: [{ name: 'safe', run: 'echo "$ACTOR"' }],
          },
        },
      });

      expect(offenders).toHaveLength(0);
    });

    test('findUnsafeRunSteps does not flag secrets.* (different risk category, out of scope)', () => {
      const offenders = findUnsafeRunSteps({
        jobs: {
          example: {
            steps: [{ name: 'secret-check', run: 'if [ -n "${{ secrets.X }}" ]; then echo yes; fi' }],
          },
        },
      });

      expect(offenders).toHaveLength(0);
    });
  });
});
