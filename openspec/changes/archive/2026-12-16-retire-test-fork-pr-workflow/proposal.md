## Why

`.github/workflows/test-fork-pr.yml` (the manual "Test Fork PR" workflow) does not work and has no recorded passing run (issue #475). A dispatch on 2026-12-08 (run 47946174658) failed at checkout: `submodules: true` cannot clone the private submodule `examples/knowledgebase/im` because the workflow has no `SUBMODULE_TOKEN`. Behind that, the integration runner would also refuse the workflow's environment: `validate_environment` needs an embeddings key (the workflow sets only `ANTHROPIC_API_KEY` and `USE_LOCAL_EMBEDDINGS`, which the runner never reads), and the cluster-deploy step needs `AI_PROVIDER` and `AI_MODEL`. Repairing the checkout means passing `SUBMODULE_TOKEN` to a job that checks out and runs fork code (`refs/pull/N/head`, then `npm ci`, `npm run build` and the test suite), which exposes the token to untrusted code.

Owner decision (2026-12-08): retire the workflow rather than repair it.

## What Changes

- Delete `.github/workflows/test-fork-pr.yml`. Nothing replaces it: pull requests from forks are not tested by CI. A maintainer who wants a fork change tested pushes the branch to the main repository (so the normal `ci.yml` run applies, with secrets) or runs the integration runner locally.
- `ci.yml`: the two messages that tell a maintainer to use the "Test Fork PR" workflow (the secrets-check warning and the skip notice) now say what is true. Both are steps of the `build` job after its checkout, so they are shown only if a run gets that far; no step or condition changes.
- `CONTRIBUTING.md`: the sentence that says the fork-PR workflow runs lint, build and type-check no longer names it, and a short note states the current state for fork PRs.
- `tests/unit/ci/static-check-baselines.test.ts`: the workflow-shape cases cover `ci.yml` only; the case that is specific to the fork workflow is removed. `tests/unit/ci/workflow-run-step-injection.test.ts` enumerates the workflow directory, so only a comment naming the deleted file changes.
- The `test-code-static-checks` requirement "Both checks run on every code change in CI and in the manual fork-PR workflow" is replaced by "Both checks run on every code change in CI", without the manual-workflow clause and its scenario. The replacement keeps the CI `build` job clauses and scenarios as they were and adds one sentence: no manual workflow runs the checks or the integration tests for a pull request from a fork.
- The still-open change `risk-based-ci-job-selection` says maintainers use `test-fork-pr.yml` for fork PRs (design, three sentences); those are updated.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `test-code-static-checks`: the requirement named above now covers the CI `build` job only.

## Impact

- Pull requests from forks lose the (never working) manual path to integration tests. This is the state today, since the workflow never passed. Whether the CI `build` job gets past its checkout for a fork pull request is not established and this change does not alter it: the checkout clones the private submodule with `SUBMODULE_TOKEN`, which a fork pull request does not receive, and no fork pull request has run CI. If fork pull requests are meant to get lint, type-check and unit tests, that needs its own decision (submodule access without a secret).
- No code under `src/`, no MCP tool schema, no REST path, no migration. Reverting the PR restores the broken workflow file.
- Historical records (`prds/done/`, archived OpenSpec changes, `risk-based-ci-job-selection/refresh-staleness.md`) still name the file; they describe the past and are not edited.
- Integration tests: none affected (no test depends on the workflow).
