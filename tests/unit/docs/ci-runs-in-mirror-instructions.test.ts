/**
 * Guard for the agent instructions about CI (GitHub issue #586, follow-up to #570).
 *
 * `ci.yml` is disabled in this repository for good: CI runs in the public CI mirror, `prageethwarnakci/nlp-ms`, for pushes to
 * `main` and to `agent/**` branches, and posts a `mirror-ci` commit status to the source commit (docs/dev/ci-mirror.md). An agent
 * that reads "CI runs automatically on PRs" or "use `workflow_dispatch` in GitHub Actions" in CLAUDE.md or AGENTS.md waits for a run
 * that never starts here, or tries to dispatch one where it is disabled. This test pins the instructions to the truth: both files
 * say CI runs in the mirror and name the status to read, and neither says the opposite.
 */

import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '../../..');
const FILES = ['CLAUDE.md', 'AGENTS.md'];

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8');

/** Wordings that said CI runs here; each is the opposite of the decision. */
const STALE: Array<[string, RegExp]> = [
  ['"CI runs automatically on PRs"', /CI runs automatically on PRs/i],
  ['"CI auto-runs on PRs"', /CI auto-runs on PRs/i],
  ['an instruction to trigger CI with workflow_dispatch "in GitHub Actions" or "on any branch"', /workflow_dispatch[^.\n]*(GitHub Actions|any branch)|(GitHub Actions|any branch)[^.\n]*workflow_dispatch/i],
];

describe('CLAUDE.md and AGENTS.md: CI runs in the mirror', () => {
  describe.each(FILES)('%s', (file) => {
    const text = read(file);

    describe('Positive Cases', () => {
      test('says CI runs in the CI mirror repository', () => {
        expect(text).toContain('prageethwarnakci/nlp-ms');
      });

      test('names the commit status to read', () => {
        expect(text).toContain('mirror-ci');
      });

      test('points to docs/dev/ci-mirror.md', () => {
        expect(text).toContain('docs/dev/ci-mirror.md');
      });
    });

    describe('Negative Cases', () => {
      test.each(STALE)('does not contain %s', (_label, pattern) => {
        expect(pattern.exec(text)?.[0]).toBeUndefined();
      });
    });
  });

  // The runbook must agree with the instructions: CI is off in this repository for good (Cross-Agent Review CR-001, #586).
  describe('docs/dev/ci-mirror.md: CI is off here for good', () => {
    const runbook = read('docs/dev/ci-mirror.md');

    test('says CI is off here for good', () => {
      expect(runbook).toContain('CI is off here for good');
    });

    test.each([
      ['a reversible pause with a resume procedure', /## Pause CI here, and resume it/],
      ['"until someone switches it on here again"', /until someone switches it on here again/],
      ['"while it is paused in" the source repository', /while it is paused in `prageethwarnak\/nlp-ms`/],
      ['"how to pause and resume CI"', /how to pause and resume CI/],
      ['"While `ci.yml` is paused here"', /While `ci\.yml` is paused here/],
      ['"once CI is switched on again"', /switched on again/],
    ])('does not describe %s', (_label, pattern) => {
      expect(pattern.exec(runbook)?.[0]).toBeUndefined();
    });
  });

  // The workflow comments say the same thing (Cross-Agent Review CR-002, #586): a comment that calls the source CI "paused" or
  // talks of it being "switched on again" tells the next reader the state is temporary.
  // The same goes for the comments of the scripts and tests that implement the mirror (CR-003, #592).
  describe.each([
    '.github/workflows/ci.yml',
    '.github/workflows/mirror.yml',
    'scripts/post-mirror-ci-status.sh',
    'tests/unit/ci/_helpers/workflow-conditions.ts',
    'tests/unit/ci/mirror-ci-status-script.test.ts',
    'tests/unit/ci/mirror-workflows.test.ts',
  ])('%s comments', (file) => {
    const text = read(file);

    test.each([
      ['"switched on again"', /switched on again/],
      ['"while it is paused"', /while it is paused/i],
      ['"paused here" or "paused in the source"', /paused (here|in the source)/i],
    ])('do not describe the source CI as temporary: %s', (_label, pattern) => {
      expect(pattern.exec(text)?.[0]).toBeUndefined();
    });
  });

  describe('Negative Cases (the patterns themselves)', () => {
    test.each([
      ['CI runs automatically on PRs targeting `main`', 0],
      ['CI auto-runs on PRs to `main`', 1],
      ['Use `workflow_dispatch` in GitHub Actions to manually trigger CI on any branch.', 2],
      ['Use `workflow_dispatch` to manually trigger on any branch', 2],
    ])('flags the old wording "%s"', (wording, index) => {
      expect(STALE[index][1].test(wording)).toBe(true);
    });

    test('does not flag the new wording', () => {
      const wording = 'CI runs in the public mirror `prageethwarnakci/nlp-ms` for pushes to `main` and `agent/**` and posts a `mirror-ci` status.';
      expect(STALE.some(([, pattern]) => pattern.test(wording))).toBe(false);
    });
  });
});
