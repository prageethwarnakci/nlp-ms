## 1. Setup

- [x] 1.1 Install dependencies in this worktree (`npm ci`) and verify `npx vitest --version` runs (the worktree has no `node_modules` yet)

## 2. Tests first (RED)

- [x] 2.1 In `tests/unit/tools/intent-resolution-merge.test.ts` (lines ~223, ~813, ~821) change the expected reason to `DETERMINISTIC_PATH_FAILED`, add an exact-message assertion (`Deterministic resolution failed (<reason>); this result is from the AI path only.`) and a negative assertion that no `REGEX_PATH_FAILED` entry is present; verify RED by running only that file (`npx vitest run --config=vitest.unit.config.ts tests/unit/tools/intent-resolution-merge.test.ts`) and seeing exactly those assertions fail
- [x] 2.2 Add a unit negative case in the same file: when AI and the deterministic path both resolve, `warnings` contains no `DETERMINISTIC_PATH_FAILED` entry (spec scenario "Both paths resolve"); this one is expected to pass before the code change — note that in the test run output rather than treating it as RED
- [x] 2.3 In `tests/integration/tools/intent-resolution-1.test.ts` (lines ~115-136) update the test title, comment and `not.toContainEqual` assertion from `REGEX_PATH_FAILED` to `DETERMINISTIC_PATH_FAILED`; note this negative assertion cannot go RED (it passes vacuously on the old code), so the unit tests in 2.1 are the RED gate

## 3. Implementation (GREEN)

- [x] 3.1 In `src/tools/intent-resolution.ts` (~line 1746-1747) change `reason: 'REGEX_PATH_FAILED'` to `'DETERMINISTIC_PATH_FAILED'` and the message prefix `Regex resolution failed` to `Deterministic resolution failed`; verify the tests from 2.1 now pass
- [x] 3.2 Update the comment at `src/tools/intent-resolution.ts` ~line 188 to list `DETERMINISTIC_PATH_FAILED`; verify with `grep -n REGEX_PATH_FAILED src/` returning nothing
- [x] 3.3 Verify the change compiles (`npx tsc --noEmit`) and that `AI_PATH_FAILED` handling is untouched (`git diff --stat` shows only the expected files)

## 4. Docs and release notes

- [x] 4.1 Update `examples/knowledgebase/im/baseline/intent/nlp-ms/api-reference/01-endpoints.md` (~line 308) and `examples/knowledgebase/im/baseline/intent/nlp-ms/architecture/nlp_ms_solution_brief.md` (~line 205) to the new reason (and "Deterministic resolution failed" wording where the message is quoted); this is a separate git repo (submodule) — commit inside it and bump the submodule pointer in this PR; verify `grep -rn REGEX_PATH_FAILED examples/knowledgebase/im` returns nothing (done: submodule PR prageethwarnak/im#820 merged as 772ffb9e, a merge commit whose second parent is 99eb3126; this change bumps the parent pointer 19e3649b -> 99eb3126, so only the two KB doc rows differ and both KB pages now say DETERMINISTIC_PATH_FAILED)
- [x] 4.2 Add `changelog.d/rename-regex-path-failed-warning.breaking.md` stating the reason rename, that no alias is kept, and that historical audit rows keep the old value; verify the filename matches `<desc>.<type>.md` with type `breaking`

## 5. Verification and closeout

- [x] 5.1 Run only the targeted unit file (`tests/unit/tools/intent-resolution-merge.test.ts`) and confirm all tests pass, including 2.1 and 2.2
- [x] 5.2 Run only the targeted integration test (`npm run test:integration -- intent-resolution-1`) and confirm the "provision broadband in Sydney" case passes
- [x] 5.3 Run `grep -rIn REGEX_PATH_FAILED . --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=.git` and confirm every remaining hit is a historical record (archived OpenSpec changes, `prds/done/`), this change's own artifacts, the changelog fragment, the main specs under `openspec/specs/` (they take the new name when the deltas are synced at archive, task 5.5), or one of the deliberate negative assertions that guard the hard rename (`.toBe(false)` on `reason === 'REGEX_PATH_FAILED'` in `tests/unit/tools/intent-resolution-merge.test.ts` — none in `src/`, `tests/integration/`, `docs/`, or the KB submodule)
- [x] 5.4 Run `openspec validate rename-regex-path-failed-warning` and confirm it passes
- [x] 5.5 After merge, archive the change (`/opsx:archive`) and directly edit the Purpose paragraph in `openspec/specs/fixed-connectivity-domain-test-coverage/spec.md` to say `DETERMINISTIC_PATH_FAILED` (a delta spec cannot change a Purpose); verify the main spec no longer mentions `REGEX_PATH_FAILED` (done: archived in this PR via `openspec archive`, which synced the deltas into the main specs; the Purpose paragraph was edited directly and the fixed-connectivity main spec no longer mentions REGEX_PATH_FAILED; the only remaining mentions under openspec/specs are the intentional "SHALL NOT be emitted" requirement and scenario in ai-only-resolution-defaults-backfill)
