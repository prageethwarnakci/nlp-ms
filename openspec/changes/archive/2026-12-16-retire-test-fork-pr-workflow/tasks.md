## 1. Test first (RED)

- [x] 1.1 `tests/unit/ci/static-check-baselines.test.ts`: drop the `test-fork-pr.yml` rows and the fork-only case; add a case that `.github/workflows/test-fork-pr.yml` does not exist; confirm RED with `npx vitest run --config vitest.unit.config.ts tests/unit/ci/static-check-baselines.test.ts`

## 2. Implementation

- [x] 2.1 Delete `.github/workflows/test-fork-pr.yml`
- [x] 2.2 `ci.yml` messages, `CONTRIBUTING.md`, the test header comments, `risk-based-ci-job-selection/design.md`
- [x] 2.3 Confirm GREEN with the same scoped command plus `tests/unit/ci/workflow-run-step-injection.test.ts`; `npm run lint`, `npm run typecheck:tests`

## 3. Specs, changelog

- [x] 3.1 Sync the delta to `openspec/specs/test-code-static-checks/spec.md`; `openspec validate retire-test-fork-pr-workflow --strict`
- [x] 3.2 Add `changelog.d/retire-test-fork-pr-workflow.misc.md`

## 4. Verification

- [x] 4.1 `grep -rn "test-fork-pr\|Test Fork PR"` leaves only historical records
- [x] 4.2 No document, message or spec scenario claims that a fork pull request gets the `build` job (its checkout needs `SUBMODULE_TOKEN`; not established; review CR-001)

## 5. Archive

- [x] 5.1 Archive this change with `/opsx:archive` once the pull request is merged (the delta is already synced to `openspec/specs/test-code-static-checks/spec.md`, so archive without re-syncing); verify with `openspec list` **Archive check 2026-12-16:** PR #536 is merged. The delta was already in `openspec/specs/test-code-static-checks/spec.md` (the added requirement is identical and the removed one is absent), so the change is archived without syncing.
