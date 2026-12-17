/**
 * Regression guard: --changed and --rerun-failed vitest invocations must
 * pin --maxWorkers=1.
 *
 * Both code paths have no batch context (unlike --batch intent, which
 * run_one_batch() already pins to maxForks: 1 -- Cross-Agent Review CR-001,
 * PR #135), so without an explicit override they fall back to
 * vitest.integration.config.ts's default maxWorkers: 30. Concurrent
 * intent-resolution-N.test.ts files sharing setupIntentResolutionKb()'s
 * unsynchronized delete-all-then-reingest against the live Qdrant
 * collection then race (live DUPLICATE_URI failure, PR #139; fixed here,
 * PR #143). This test parses the real script text (not a hand-copied
 * duplicate) so a future edit that drops or misplaces the flag in either
 * branch fails loudly instead of silently reintroducing the race.
 *
 * The flag is --maxWorkers: vitest 4 removed poolOptions (its migration
 * guide folds maxForks into maxWorkers), so the pre-4
 * --poolOptions.forks.maxForks shape must not remain in the runner. The
 * last test below fails if it returns.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const SCRIPT_PATH = path.join(__dirname, 'run-integration-tests.sh');
const SOURCE = fs.readFileSync(SCRIPT_PATH, 'utf-8');
const LINES = SOURCE.split('\n');

/**
 * The real vitest-invocation section starts after this line -- both
 * "if $CHANGED_MODE" and "elif RERUN_TARGET_FILES" also appear earlier in
 * the file (a dry-run log-preview block), so searching from the top of the
 * file for either marker finds the wrong occurrence. Caught live while
 * validating this test: the --rerun-failed test's extraction silently
 * landed on the --changed branch's vitest_args line instead, because
 * `elif [[ ${#RERUN_TARGET_FILES[@]} -gt 0 ]]` at line ~650 (log preview)
 * sorts before the real one at ~1473, and the "first npx vitest invocation
 * after startIdx" search from line 650 hits the --changed branch's own
 * invocation first.
 */
const INVOCATION_SECTION_START = LINES.findIndex((l) => l.startsWith('EXIT_CODE=0'));
if (INVOCATION_SECTION_START === -1) {
  throw new Error(`"EXIT_CODE=0" anchor not found in ${SCRIPT_PATH}`);
}

/**
 * Extracts the source lines from a line starting with `startMarker` up to
 * (and including) the next `npx vitest "$vitest_mode"` invocation line --
 * i.e. one full branch body, so an assertion against it can't accidentally
 * match a different branch's vitest_args line. Search starts after
 * INVOCATION_SECTION_START (see above) to avoid the earlier log-preview
 * block's lookalike markers. Comment lines (`#...`) are dropped: both
 * branches carry an explanatory comment directly above their vitest_args=
 * line that itself quotes the literal flag text, which would make a raw
 * substring check against the whole branch pass even if the flag were
 * removed from the actual vitest_args=(...) line -- also caught live while
 * validating this test (a sed edit that stripped the flag from code still
 * passed against the untrimmed branch text).
 */
function extractBranch(startMarker: string): string {
  const startIdx = LINES.findIndex(
    (l, i) => i >= INVOCATION_SECTION_START && l.trim().startsWith(startMarker)
  );
  if (startIdx === -1) {
    throw new Error(
      `Branch starting with "${startMarker}" not found after line ${INVOCATION_SECTION_START} in ${SCRIPT_PATH}`
    );
  }
  const endIdx = LINES.findIndex(
    (l, i) => i > startIdx && l.includes('npx vitest "$vitest_mode"')
  );
  if (endIdx === -1) {
    throw new Error(`No "npx vitest" invocation found after "${startMarker}" in ${SCRIPT_PATH}`);
  }
  return LINES.slice(startIdx, endIdx + 1)
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n');
}

function extractVitestArgsLine(branch: string): string {
  const line = branch.split('\n').find((l) => l.trim().startsWith('vitest_args=('));
  if (!line) {
    throw new Error('vitest_args=(...) line not found in extracted branch');
  }
  return line;
}

describe('run-integration-tests.sh vitest invocation flags (source guard)', () => {
  test('--changed branch pins --maxWorkers=1', () => {
    const branch = extractBranch('if [[ "$CHANGED_MODE" == "true" ]]');
    const argsLine = extractVitestArgsLine(branch);
    expect(argsLine).toContain('--maxWorkers=1');
  });

  test('--rerun-failed branch pins --maxWorkers=1', () => {
    const branch = extractBranch('elif [[ ${#RERUN_TARGET_FILES[@]} -gt 0 ]]');
    const argsLine = extractVitestArgsLine(branch);
    expect(argsLine).toContain('--maxWorkers=1');
  });

  test('--batch path (run_one_batch) still passes an explicit maxWorkers value', () => {
    // Negative/compatibility check: confirms this guard's extraction logic
    // actually distinguishes branches, rather than passing vacuously
    // because every vitest invocation in the file happens to contain the
    // literal substring. run_one_batch() uses a variable, not the literal
    // "=1" -- the batch path's own per-batch max_forks value (e.g.
    // BATCH_INTENT's maxForks: 1) is asserted separately by
    // resource-check-bash.test.ts's sibling coverage of run_one_batch().
    const runOneBatchIdx = LINES.findIndex((l) => l.startsWith('run_one_batch() {'));
    expect(runOneBatchIdx).toBeGreaterThan(-1);
    const closingIdx = LINES.findIndex((l, i) => i > runOneBatchIdx && l === '}');
    const body = LINES.slice(runOneBatchIdx, closingIdx + 1).join('\n');
    expect(body).toContain('--maxWorkers="$max_forks"');
  });

  test('runner no longer mentions poolOptions (removed in vitest 4)', () => {
    // Whole-file check, comments included, so no stale mention of the old
    // flag shape survives in the runner. Reported as line-numbered matches
    // so a failure names the offending lines.
    const offendingLines = LINES.map((l, i) => `${i + 1}: ${l.trim()}`).filter((l) =>
      l.includes('poolOptions')
    );
    expect({ offendingLines }).toMatchObject({ offendingLines: [] });
  });
});
