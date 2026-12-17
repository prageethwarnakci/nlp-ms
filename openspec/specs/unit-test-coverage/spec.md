# unit-test-coverage Specification

## Purpose
Closes the unit-test-coverage gaps found by cross-agent review CR-009: 22
`src/` modules with zero unit test coverage, 4 existing unit test files
(`visualization.test.ts`, `operation-catalogue.test.ts`,
`audit-retention-worker.test.ts`, `ai-provider-factory.test.ts`) that were
happy-path only, and 3 stale integration-test documentation references.
Every module under `src/` now has a corresponding unit test file under
`tests/unit/` that imports and exercises its real exported functions or
classes, with both positive and negative/error-path cases, per this repo's
TDD mandate.
## Requirements
### Requirement: Every `src/` module has a unit test file
Every module under `src/` SHALL have a corresponding unit test file under
`tests/unit/` that imports and exercises its real exported functions or
classes — not a standalone inline reimplementation of the module's logic.

#### Scenario: Previously untested module gets a test file
- **WHEN** a module from CR-009's zero-coverage list (e.g.
  `src/core/plugin-registry.ts`) is covered by this change
- **THEN** a file exists at the corresponding `tests/unit/` path that
  imports the module's real exports and asserts on their behavior

#### Scenario: Test file imports real code, not a copy
- **WHEN** a new or updated unit test file is reviewed
- **THEN** it contains no standalone function/class definition that
  duplicates logic already implemented and exported by the module under test

### Requirement: Unit tests cover positive and negative paths
Each covered module's unit test file SHALL include at least one
positive-path (valid input, expected success) case and at least one
negative-path (invalid input, error condition, or edge case) case, scoped
to the module's actual branches rather than an arbitrary minimum count.

#### Scenario: Module with error-handling logic has a failure-path test
- **WHEN** a covered module can throw, reject, or return an error/invalid
  result for some input (e.g. a malformed config value, a missing required
  field, an unavailable dependency)
- **THEN** the unit test file includes at least one case that triggers that
  path and asserts on the resulting error/failure behavior

#### Scenario: Previously happy-path-only test file gains negative cases
- **WHEN** one of the 4 CR-009-flagged existing test files
  (`visualization.test.ts`, `operation-catalogue.test.ts`,
  `audit-retention-worker.test.ts`, `ai-provider-factory.test.ts`) is
  updated by this change
- **THEN** it contains at least one new test exercising an error or
  invalid-input case that did not exist before

### Requirement: Integration-test documentation matches the real CI/batch configuration
`docs/integration-test-coverage.md`, `tests/integration/README.md`, and
inline comments in `tests/integration/` SHALL accurately describe the
current set of local batches and CI matrix jobs, with no references to
removed or renamed test files.

#### Scenario: Integration-test coverage doc lists every batch's tests
- **WHEN** `docs/integration-test-coverage.md` is checked against the
  actual `BATCH_*` definitions in
  `tests/integration/infrastructure/run-integration-tests.sh`
- **THEN** every test file assigned to a batch in the script appears in
  that batch's row in the doc

#### Scenario: No stale references to deleted test files
- **WHEN** `tests/integration/README.md` or any comment under
  `tests/integration/` names a specific test file
- **THEN** that file currently exists in the repository

