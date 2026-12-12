## ADDED Requirements

### Requirement: Both checks run on every code change in CI
The `build` job of the CI workflow SHALL run the lint check (now covering `tests/`) and the type-check, and a failure of either SHALL fail the job. Both SHALL run on a PR that changes only files under `tests/`. The build step's own lint (`prebuild`) SHALL stay on `src/`, so that the tests are linted once and a build does not depend on the lint state of `tests/`. No manual workflow runs these checks (or the integration tests) for a pull request from a fork.

#### Scenario: A PR that changes only a test file
- **WHEN** a PR changes only a file under `tests/` and adds a lint error
- **THEN** the CI `build` job fails at the lint step

#### Scenario: The build does not lint the tests a second time
- **WHEN** `npm run build` runs
- **THEN** its `prebuild` lint covers `src/` only

## REMOVED Requirements

### Requirement: Both checks run on every code change in CI and in the manual fork-PR workflow
**Reason**: The manual fork-PR workflow (`test-fork-pr.yml`) is retired (issue #475): it never passed, and repairing it would expose `SUBMODULE_TOKEN` to fork code.
**Migration**: The requirement "Both checks run on every code change in CI" keeps the CI `build` job clauses and scenarios; the manual-workflow clause and its scenario are dropped.
