Execution order: one session, one worktree. Run only the targeted test files, each on its own; never the full unit or integration suites. Tests are written and seen RED before any implementation file is edited. No local Kind cluster: the CI capture is validated by its unit tests and by CI.

## 1. Evidence and reproduction

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-283-two-active` on branch `agent/dispatch-issue-283-two-active`, based on `main` at `6739867b`.
- [x] 1.2 Check whether the failure recurred. With `gh run list` / `gh api`: none in the four complete runs since. Read the failed job and its nlp-ms pod-log artifact: no ingest Job logs, and the nlp-ms log starts after a redeploy (design Context).
- [x] 1.3 Extend `tests/unit/core/_helpers/knowledge-store-fake.ts` with `interleave`, a scripted one-call-at-a-time scheduler of named operations, with turns attributed by `AsyncLocalStorage`.
- [x] 1.4 Add the overlapping-cutover cases T1, T2a, T2b, T3 and T4 to `tests/unit/core/knowledge-lifecycle-interleavings.test.ts`, run alone on `main`: T1, T3 and T4 RED on assertions, T2a and T2b GREEN. Record every end state (design Context table).
- [x] 1.5 Explore on `main` in a throwaway test file, not committed: depth-first sweeps, random and alternation-biased sampling. Record the numbers in design Context.

## 2. Tests first (RED)

- [x] 2.1 Add the counting cases (a) and (b) to `knowledge-lifecycle-interleavings.test.ts`: (a) RED on `main` (`[1,2]`), (b) GREEN on `main`.
- [x] 2.2 `tests/unit/jobs/knowledge-ingest-worker.test.ts`: the worker writes info, warn and error lines to stdout before the result line, nothing to stderr and no debug lines; nothing after the result. RED: 1 failed, 32 passed.
- [x] 2.3 `tests/unit/core/error-handling.test.ts`: `ConsoleLogger` with a line writer hands every emitted line to it and writes nothing to the console. RED: 1 failed, 74 passed.
- [x] 2.4 `tests/unit/ci/kb-ingest-job-log-capture.test.ts` (new): the capture's files, kubectl calls, no-pod, failure and incomplete cases, the credential screen for each of the four variables, no log text on the runner's output, awk program equal to the nlp-ms capture's, and the call site. RED: 12 failed, all on the missing function.
- [x] 2.5 `tests/unit/ci/pod-log-artifact-step.test.ts`: the new upload and warning steps. RED: 3 failed, 14 passed.
- [x] 2.6 Move `extractBashFunction` and `writeExecutable` into `tests/unit/ci/_helpers/bash-function.ts`, shared by both capture tests. `pod-log-capture.test.ts` still passes 71 of 71, assertions unchanged.

## 3. Implementation

- [x] 3.1 `decideCutover`: a superseded ingest retires only those of its own chunks that the fresh read does not show retired (design D1).
- [x] 3.2 `runCutover`: a read after a refusal that shows the uri moved toward one active version does not count toward `MAX_LIFECYCLE_ATTEMPTS`, and is logged at info (design D2).
- [x] 3.3 `ConsoleLogger` gets an optional line writer. The worker logs at INFO through it, to stdout, and drops lines once the result is out (design D3).
- [x] 3.4 `capture_kb_ingest_job_logs` in `run-integration-tests.sh`, called right after `capture_nlp_ms_pod_log`. Add the upload and warning steps to `ci.yml` (design D4).
- [x] 3.5 Verify GREEN, each file alone:
  - `knowledge-lifecycle-interleavings` 35/35
  - `knowledge-ingest-worker` 33/33
  - `error-handling` 75/75
  - `kb-ingest-job-log-capture` 12/12
  - `pod-log-artifact-step` 17/17
- [x] 3.6 Mutation checks; each mutant turned a test RED, then was restored:
  - D1 reverted: 3 failed.
  - Every read counts: 2 failed.
  - Size-only progress check: 1 failed.
  - Worker gate removed: 1 failed.
  - Worker back to plain `ConsoleLogger`: 1 failed.
  - Writer ignored: 1 failed.
  - Credential screen disabled: 4 failed.
  - Runner call removed: 1 failed.
- [x] 3.7 Sweep the fixed code with the exploration file: every schedule of every sweep ends `[3]`. Delete the exploration file.
- [x] 3.8 Run each existing file alone; all pass:
  - `knowledge-ingestion`
  - `knowledge-ingestion-concurrent-version`
  - `knowledge-ingestion-version-claim`
  - `knowledge-lifecycle-delete-interleavings`
  - `knowledge-cutover-reconciler`
  - `knowledge-ingestion-job`
  - `kb-reingest`
  - `knowledge-ingest-conflict`
  - `tools/manage-knowledge`
  - `pod-log-capture`
  - `workflow-run-step-injection`
  - `ai-stub-runner-wiring`
  - `static-check-baselines`
  - `audit-integration-test-coverage`
  - `ai-integration-shards`
  - `integration-ai-path-guard`
  - `intent-resolution-ai-text-bounds`

## 4. Documentation and changelog

- [x] 4.1 `docs/knowledge-ingestion-architecture.md`: which refused cutover attempts count, the superseded ingest's retire, and the Job's log.
- [x] 4.2 `docs/troubleshooting.md`: the ingest Job log artifact (files, status lines, the 300 s limit) and what to look for.
- [x] 4.3 `changelog.d/283-close-concurrent-cutover-two-active.bugfix.md`.

## 5. Verification

- [x] 5.1 `npm run build` and `npm run lint` clean; `npm run typecheck:tests` at its baseline of 78.
- [x] 5.2 `openspec validate close-concurrent-cutover-two-active --strict` passes.

## 6. Review and pull request

- [x] 6.1 Commit, push, and open PR #293 with "Refs #283" (design D5), together with the Cross-Agent Review request (`docs/cross-agent-reviews.md`, `type: code`).
- [x] 6.2 Review by codex (`gpt-5.6-terra`, medium) through `codex exec`: no actionable findings. SonarCloud's gate failed once, on `typescript:S2612` (`chmod 0o755` in the moved test helper); the helper now uses `0o700`.
- [x] 6.3 CI: record the result in the PR body. Do not merge. (PR #293: all 20 checks passed; merged as 63c23907. The "do not merge" was the author's hold at the time; the merge is on main, so the change is archived.)
- [ ] 6.4 (NOT DONE, left open on purpose: it can only happen in a future CI run that fails a test, so it is not work of this change's PR; no such run is on record yet. Tracked as #514. The change is archived without it.) The first CI run that uploads a `kb-ingest-job-logs-*` artifact: check every file of it once for the four credential values (requirement "Every file of the artifact is checked for CI credentials before it is published").
