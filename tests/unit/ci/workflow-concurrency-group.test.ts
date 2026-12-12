/**
 * Unit Test: a `pull_request_target` workflow that cancels runs in progress keys its
 * concurrency group on the pull request
 *
 * Regression guard for GitHub issue #330, item 1. For `pull_request_target`, `github.ref` is the
 * base branch (`refs/heads/main`), not the pull request. `.github/workflows/labeler.yml` grouped
 * on `${{ github.workflow }}-${{ github.ref }}` with `cancel-in-progress: true`, so every open
 * pull request shared one group and a parallel PR's run cancelled another's. GitHub shows a
 * cancelled run as a failed check (seen on #323 and #324).
 *
 * The group must name `github.event.pull_request.number`. For a trigger with no pull request
 * (none today, but a `workflow_dispatch` could be added), that value is empty, so the group must
 * also fall back to `github.ref` with `||`.
 *
 * `pull_request` workflows (ci.yml, validate-kb.yml) are not checked: there `github.ref` is
 * `refs/pull/<n>/merge`, which is already one group per pull request.
 */

import { describe, test, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';

const WORKFLOWS_DIR = join(__dirname, '../../../.github/workflows');
const PR_NUMBER_WITH_FALLBACK = /github\.event\.pull_request\.number\s*\|\|\s*github\.ref\b/;

interface WorkflowFile {
  on?: string | string[] | Record<string, unknown>;
  concurrency?: string | { group?: string; 'cancel-in-progress'?: boolean | string };
}

function triggersOf(workflow: WorkflowFile): string[] {
  const on = workflow.on;
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) return on;
  return Object.keys(on ?? {});
}

/** Why the workflow's concurrency group would let one pull request's run cancel another's, or null. */
function sharedGroupProblem(workflow: WorkflowFile): string | null {
  if (!triggersOf(workflow).includes('pull_request_target')) return null;
  const concurrency = workflow.concurrency;
  if (concurrency === undefined) return null;
  const group = typeof concurrency === 'string' ? concurrency : (concurrency.group ?? '');
  const cancels = typeof concurrency === 'object' && concurrency['cancel-in-progress'] !== undefined
    && concurrency['cancel-in-progress'] !== false;
  if (!cancels) return null;
  if (PR_NUMBER_WITH_FALLBACK.test(group)) return null;
  return `group "${group}" is not keyed on github.event.pull_request.number with a github.ref fallback`;
}

const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));

function loadWorkflow(file: string): WorkflowFile {
  return yaml.load(readFileSync(join(WORKFLOWS_DIR, file), 'utf8')) as WorkflowFile;
}

describe('GitHub Actions workflows: pull_request_target runs do not cancel each other', () => {
  describe('Positive Cases', () => {
    test.each(workflowFiles)('%s keys a cancelling pull_request_target group on the pull request', (file) => {
      expect(sharedGroupProblem(loadWorkflow(file))).toBeNull();
    });

    test('labeler.yml is a pull_request_target workflow that cancels in progress (the guard applies to it)', () => {
      const labeler = loadWorkflow('labeler.yml');
      expect(triggersOf(labeler)).toContain('pull_request_target');
      expect(labeler.concurrency).toMatchObject({ 'cancel-in-progress': true });
    });
  });

  describe('Negative Cases (self-test: the detector catches a shared group)', () => {
    test('flags a group keyed on github.ref alone (the base branch under pull_request_target)', () => {
      const problem = sharedGroupProblem({
        on: ['pull_request_target'],
        concurrency: { group: '${{ github.workflow }}-${{ github.ref }}', 'cancel-in-progress': true },
      });
      expect(problem).toMatch(/not keyed on github\.event\.pull_request\.number/);
    });

    test('flags a group keyed on the pull request number with no fallback for another trigger', () => {
      const problem = sharedGroupProblem({
        on: { pull_request_target: {}, workflow_dispatch: {} },
        concurrency: { group: '${{ github.workflow }}-${{ github.event.pull_request.number }}', 'cancel-in-progress': true },
      });
      expect(problem).not.toBeNull();
    });

    test('does not flag a pull_request workflow keyed on github.ref, or a group that does not cancel', () => {
      expect(sharedGroupProblem({
        on: { pull_request: {} },
        concurrency: { group: '${{ github.workflow }}-${{ github.ref }}', 'cancel-in-progress': true },
      })).toBeNull();
      expect(sharedGroupProblem({
        on: 'pull_request_target',
        concurrency: { group: '${{ github.workflow }}-${{ github.ref }}', 'cancel-in-progress': false },
      })).toBeNull();
    });
  });
});
