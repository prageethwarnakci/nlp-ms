## Context

CR-009 found 22 `src/` modules with zero unit test files and 4 files that
only exercise the happy path. This is a breadth problem (26 files touched)
rather than a depth or architecture problem — no production behavior
changes, no new dependencies. The main design questions are how to slice
the work into reviewable batches and what "adequate coverage" means per
module so the work doesn't balloon into exhaustive, low-value tests for
thin wrapper modules.

## Goals / Non-Goals

**Goals:**
- Every listed module has a unit test file with at least one positive and
  one negative/error-path case, satisfying this repo's TDD mandate.
- Tests exercise real exported functions/classes — no inline copies of
  logic under test (the mistake CR-009 also flagged, and that the
  `kb-reingest.test.ts`/`knowledge-deduplication.test.ts` fix already
  addressed separately).
- Stale integration-test documentation is corrected to match the current
  CI matrix and local batch scripts.

**Non-Goals:**
- No production code changes or refactors beyond what's strictly needed to
  make a module testable (e.g. exporting an existing private helper). If a
  module resists testing without a real refactor, that module is called out
  as a follow-up rather than forcing an unrelated refactor into this change.
- No coverage-percentage tooling/thresholds — this is about closing named
  gaps from CR-009, not introducing a new coverage gate.
- Full integration-test-suite runs are out of scope; per `CLAUDE.md`, only
  the specific new/edited unit test files are run during implementation.

## Decisions

- **Batch by directory, not by file count.** `core/providers/`,
  `core/*-vector-service.ts`, `interfaces/*.ts`, and the remaining
  standalone modules (`tools/version.ts`, `tools/prompts.ts`,
  `jobs/knowledge-ingest-worker.ts`, `mcp/server.ts`, `db/pool.ts`,
  `db/migrate-cli.ts`) each become one or two `tasks.md` groups, so related
  modules (e.g. the four vector-service subclasses sharing
  `base-vector-service.ts`) are covered together and reviewed as a unit
  instead of 22 unrelated one-off diffs.
- **"Positive + negative" is scoped to the module's actual branches**, not
  an arbitrary minimum test count. A 26-line module like
  `core/agent-display.ts` needs proportionally fewer cases than
  `core/mcp-client-manager.ts` (685 lines). Reviewers should reject a test
  file that hits every line trivially but skips a real error branch (e.g. a
  thrown exception, an invalid config value), not reject one for having
  "too few" tests.
- **`tools/version.ts` is "partially mitigated by integration test"** per
  CR-009's own note — add unit coverage for its pure logic (version
  string building, capability flags) without duplicating what the existing
  `version` integration batch already covers end-to-end.
- **Stale integration-test-doc fixes ship as their own task**, separate from
  the unit-test tasks, since they touch `docs/` and `tests/integration/`
  rather than `tests/unit/` and have no TDD red/green cycle.

## Risks / Trade-offs

- [26 files is a large surface for one change] → Mitigation: `tasks.md`
  groups by directory so `/opsx:apply` (or a seeded Task Master tag, if
  this change ends up needing dependency-ordered multi-session tracking per
  `CLAUDE.md`'s OpenSpec+Task Master hybrid) can be worked and reviewed
  incrementally rather than as one massive diff.
- [Some modules may be hard to unit-test without a refactor, e.g. modules
  that only make sense inside the MCP server lifecycle] → Mitigation: if a
  module needs more than exporting an existing helper to become testable,
  stop and record it as a follow-up in that task's notes rather than
  expanding scope into an unplanned refactor.
- [Risk of writing shallow, box-checking negative tests just to satisfy the
  letter of "positive + negative"] → Mitigation: the design decision above
  ties negative-case selection to the module's real branches, not a count.

## Migration Plan

Not applicable — additive test files and doc corrections only; no runtime
migration, no rollback beyond reverting the commit(s).
