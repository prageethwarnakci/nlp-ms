## Why

Cross-agent review CR-009 (`.agent-reviews/active/main-2026-07-28-repo-health-check.md`,
codex reviewing main on 2026-07-28) found 22 `src/` modules with zero unit
test coverage, 4 existing unit test files that only cover the happy path,
and 3 stale integration-test-documentation references. This repo's own
`CLAUDE.md` TDD mandate requires positive+negative unit tests for every
feature, so these gaps are a standing violation of the repo's own testing
policy, not just a nice-to-have. The finding was accepted but deliberately
not fixed inline (too large for a findings-triage response); this change
scopes it properly per the OpenSpec + Task Master hybrid workflow. The two
highest-value items from the same finding (`kb-reingest.test.ts` and
`knowledge-deduplication.test.ts` testing fictional inline copies instead
of real code) were already fixed separately and are out of scope here.

## What Changes

- Add unit test files (positive + negative cases) for the 22 currently
  untested `src/` modules listed in CR-009, grouped by directory so related
  modules can be covered together.
- Add missing negative/error-case tests to 4 existing unit test files that
  are currently happy-path only: `tests/unit/core/visualization.test.ts`,
  `tests/unit/tools/operation-catalogue.test.ts`,
  `tests/unit/jobs/audit-retention-worker.test.ts`,
  `tests/unit/core/ai-provider-factory.test.ts`.
- Fix 3 stale integration-test documentation references:
  `docs/integration-test-coverage.md` (missing
  `intent-resolution-location-type.test.ts` row),
  `tests/integration/README.md` (CI-matrix doc claims 10 jobs with obsolete
  filenames; CI actually runs 12), and
  `tests/integration/tools/kb-deduplication.test.ts:53` (stale comment
  referencing a deleted test file).
- No production behavior changes — this is test and test-documentation
  coverage only.

## Capabilities

### New Capabilities
- `unit-test-coverage`: every `src/` module has a corresponding unit test
  file under `tests/unit/` with both positive and negative/error-path
  cases, per this repo's TDD mandate.

### Modified Capabilities
(none — no existing spec-level behavior changes; production code is
untouched by this change)

## Impact

- Adds ~26 new/modified test files under `tests/unit/`.
- Updates `docs/integration-test-coverage.md`, `tests/integration/README.md`,
  and one stale comment in `tests/integration/tools/kb-deduplication.test.ts`.
- No changes to `src/` production code, no schema/API/behavior changes.
- Run scope: `npm run test:unit -- <pattern>` per this repo's mandatory
  "run only new tests" rule — never the full batch during implementation.
