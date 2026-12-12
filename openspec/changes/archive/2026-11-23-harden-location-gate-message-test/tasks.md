Execution order (owners are the repo's agents; the main session stages and commits; no two agents edit the same file):

- Group 2 (coder, unit RED) first. Group 3 (tester, helper and refactor) starts when 2.3 confirms RED.
- Group 4 verification and group 5 closeout follow.

## 1. Setup (main session)

- [x] 1.1 Worktree off `origin/main` with `node_modules` symlinked and excluded from git (`git status --short` shows no `node_modules`); verify `npx vitest --version`
- [x] 1.2 Establish who owns the shared `nlp-ms-test` cluster before any cluster-bound step: there is ONE cluster name and one set of host ports (8180, 8443) across every worktree and every session, and the integration files wipe and re-ingest its knowledge base, so check `docker ps`, the freshest `kubeconfig-test.yaml` across worktrees and any running `run-integration-tests.sh`; run only when it is idle, say so before rebuilding it (a rebuild replaces whatever code it serves), and record the decision in 4.2 (Done 2026-11-23: no `nlp-ms-test` cluster existed and no runner was active, so the tester created it from this worktree; the other session's cluster, owned earlier by the `nlp-ms-speedup-stage1` worktree, had been deleted by its own runner.)

## 2. Unit test first (RED) - owner: coder

File owned: `tests/unit/tools/integration-ai-path-guard.test.ts` (new). Do not create the helper.

- [x] 2.1 Write the unit test for `expectAiPathRan` (imported from `../../integration/tools/helpers/ai-path-guard.js`) with the four cases in design D5: an `AI_PATH_FAILED` warning whose message includes `AI resolution failed (Error during investigation: This operation was aborted)` throws, and the thrown message matches `/Error during investigation|API error:|sampling error/`, contains the input text and the warning's message; an `AI_PATH_FAILED` warning with a message that carries none of the three phrases still throws and names the input (documents that it will not be rerun); a result with other warnings (`LOCATION_NOT_GROUNDED`) does not throw; `warnings` undefined does not throw
- [x] 2.2 Run the file alone (`npx vitest run --config=vitest.unit.config.ts tests/unit/tools/integration-ai-path-guard.test.ts`) and verify it fails because the helper module does not exist
- [x] 2.3 Report RED so group 3 can start (Done: RED because `ai-path-guard` did not exist, `Cannot find module '../../integration/tools/helpers/ai-path-guard.js'`.)

## 3. Helper and refactor - owner: tester

Files owned: `tests/integration/tools/helpers/ai-path-guard.ts` (new, pure, imports nothing heavy) and `tests/integration/tools/intent-resolution-location-gate-messages.test.ts`.

- [x] 3.1 Create the helper so the unit test passes (run it alone and verify all four cases pass); it throws a plain `Error` whose message is `AI path failed for "<intent>": <each AI_PATH_FAILED warning's message joined by " | ">` (Done: the unit file passes 5 of 5.)
- [x] 3.2 Refactor the integration file: add a per-describe `Map<string, Promise<any>>` memo behind `resolve(intent)` so each distinct input is resolved once; call `expectAiPathRan(result, intent)` first in every test; keep every expected value, input and the exact-message assertions unchanged; remove the now-duplicate `AI_PATH_FAILED` check from test 3 only if the helper covers it identically; verify with `git diff` that no expected string changed
- [x] 3.3 Update the file header: the memoization, the `AI_PATH_FAILED` guard and why there is no skip or retry (design D3 and D4), and what stays exposed (design D6)

## 4. Verification

- [x] 4.1 Run the unit test file and `intent-resolution-merge` is not touched, so run only the new unit file again and verify it passes; run `npx tsc --noEmit` and `npm run lint` and verify both pass (Done 2026-11-23: the new unit file passes 5 of 5; `npx tsc --noEmit` and `npm run lint` pass but cover `src/` only (`eslint src/`, and `tsconfig.json` includes `src/**/*`), and this change touches none of it, so they do not cover the new test files; the code review (CR-001, Low) pointed this out and the claim was corrected. Tests and test helpers are outside lint and type-check repo-wide; bringing them under both is a possible follow-up, not part of this change.)
- [x] 4.2 Owner: tester. With the cluster owner established in 1.2, run the integration file five times in a row, one run per invocation, with `--file intent-resolution-location-gate-messages.test.ts --skip-cluster` (WITHOUT `--skip-build`, so the cluster serves this worktree's code, which equals main, and not a peer session's branch); verify 4 of 4 tests pass in each of the five runs; if a run fails, reproduce it alone with `--test` and save the server pod log and the thrown text before any label, and verify that a provider failure shows the `Error during investigation` signature in the log (Done 2026-11-23: five runs on a cluster built from this worktree's code (main 9b3482ff), 4 of 4 tests in each, 78.1, 76.0, 77.7, 80.2 and 77.0 s of test time, and no `Error during investigation`, `API error:`, `sampling error` or `AI_PATH_FAILED` line in any of the five server-log windows.)
- [x] 4.3 Verify the call-count saving: the test cluster's server log for one run shows three `POST /api/v1/nlp/resolutions` calls for the file, not four (the misspelled input is resolved once) (Done: the server log shows exactly three `resolveIntent` calls per run, one each for `spin up LB in Sydni DC`, `spin up LB in Sydney DC` and `create load balancer in Nowhereville`; the ingress access log shows three `POST /api/v1/nlp/resolutions` per run, 15 in all, all 200.)
- [x] 4.4 Add `changelog.d/harden-location-gate-message-test.misc.md` (one paragraph: test-only, the integration test shares one resolution per input and reports a provider failure in a form CI's rerun recognises; no product change); verify the filename matches `<desc>.<type>.md` with type `misc`
- [x] 4.5 Run `openspec validate harden-location-gate-message-test --strict` and confirm it passes

## 5. Closeout

- [x] 5.1 Commit with explicit paths, push, open the PR and its Cross-Agent Review request (`type: code`; `codex exec` first, the `reviewer` subagent only if `codex` fails); check the PR description and signature line after each push (Kody overwrites the body); merge only on the owner's explicit instruction (Done 2026-11-23: PR #181, Cross-Agent Review `type: code` by codex, approved with one Low finding (CR-001: the new helper is outside lint and type-check) that was answered and closed, 18 of 18 CI checks passed, merged as `0e2ba5e5`.)
- [x] 5.2 After merge, archive the change in a separate docs PR (`openspec archive harden-location-gate-message-test --yes`, which needs no spec sync because `skip_specs` is set) and verify the archive directory holds the complete change and the active directory is gone (Done 2026-11-23 in this PR: `openspec archive harden-location-gate-message-test --yes`; no spec sync was needed because the change sets `skip_specs`.)
