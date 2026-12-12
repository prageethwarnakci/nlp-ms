Execution order: one session, one worktree. Run only the targeted test files, each on its own; never the full unit or integration suites. Tests are written and seen RED before any implementation file is edited. No local Kind cluster: the CI capture is validated by its unit tests and by CI.

## 1. Evidence

- [x] 1.1 Work in `/home/prageeth/workspaces/nlp-ms-dispatch-issue-305-kb-ci-evidence` on branch `agent/dispatch-issue-305-kb-ci-evidence`, based on `main` at `f79cf061`.
- [x] 1.2 Confirm who replaces the nlp-ms pod mid-run, who reads finished ingest Jobs, how the server and its pod stop, and the CI step limits. Record them in design Context with file:line.

## 2. Tests first (RED)

- [x] 2.1 `tests/unit/core/knowledge-ingestion-job.test.ts`: the manifest's `ttlSecondsAfterFinished` is 300 when `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` is unset or empty, is the value when it is a valid positive whole number (`10800`, `1`, `2147483647`), and is 300 for every unusable value. RED: 3 failed, 89 passed (the three explicit values; the default and every unusable value already gave 300).
- [x] 2.2 `tests/unit/ci/kb-ingest-job-log-capture.test.ts`:
  - the runner's `extraEnv` sets `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` once, to a value at or above the largest initial-run `timeout-minutes` in `ci.yml`;
  - the chart's default `extraEnv` stays `[]`, and no chart template names the variable;
  - the capture's retention line names 300 and the runner's value.
  - RED: 5 failed, 11 passed. The chart test passed: it is a guard.
- [x] 2.3 `tests/unit/ci/pod-log-capture.test.ts`, using the existing harness:
  - saved logs are copied, in save order, into `nlp-ms-replaced-pods.log`;
  - they are counted in the metadata and in a status suffix;
  - they are withheld when they hold a credential value;
  - an empty directory, or an empty-but-set variable, gives a metadata line and no file;
  - an unset variable changes nothing;
  - the saved files are not moved or changed;
  - the runner creates and exports the directory before Step 3 and removes it after Step 3b, outside the failure branch.
  - Adds a `cat` stub to the harness.
  - RED: 12 failed, 74 passed. The unset-variable guard and the two runs of the `mktemp` line itself passed.
- [x] 2.4 `tests/unit/ci/pod-log-artifact-step.test.ts`: `upload_pod_log` uploads exactly the four published file names. RED: 1 failed, 16 passed.
- [x] 2.5 `tests/unit/ci/outgoing-pod-log.test.ts` (new), with a stub `kubectl`, using `_helpers/bash-function.ts`:
  - nothing without a directory;
  - a replaced pod's log is followed to its end with header and footer;
  - a pod still serving is stopped at once and leaves no file;
  - a terminating pod counts as replaced;
  - the bound stops a follower that does not end;
  - a failed first listing writes a note;
  - a failed second listing keeps every file;
  - an unstartable kubectl never throws;
  - the exact `kubectl` arguments;
  - `kb-deduplication.test.ts`'s `redeployWithDedupEnv` wraps `set env` and `rollout status` with it and calls `finish()` in a `finally`.
  - RED: the file failed to load (the module did not exist), so none of its 14 tests ran.

## 3. Implementation

- [x] 3.1 `buildKnowledgeIngestionJobManifest` reads `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` (design D1).
- [x] 3.2 The runner's `extraEnv` gets `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS=10800`; `capture_kb_ingest_job_logs`'s retention line names both values (design D1, D4).
- [x] 3.3 `tests/integration/tools/helpers/outgoing-pod-log.ts` and its use in `redeployWithDedupEnv` (design D2).
- [x] 3.4 The runner creates, exports and removes `NLP_MS_REPLACED_POD_LOG_DIR`; `capture_nlp_ms_pod_log` publishes `nlp-ms-replaced-pods.log`; `ci.yml`'s `upload_pod_log` uploads it (design D2, D3).
- [x] 3.5 Verify GREEN, each file alone. Mutation-check each fix: revert it, see its test fail, restore it.
  - GREEN, each file alone:
    - `knowledge-ingestion-job` 92/92
    - `kb-ingest-job-log-capture` 16/16
    - `pod-log-artifact-step` 17/17
    - `pod-log-capture` 86/86
    - `outgoing-pod-log` 14/14 (5 repeated runs, all green)
  - Existing files for the touched code, each alone, all green:
    - `ai-integration-shards` 49
    - `ai-stub-runner-wiring` 63
    - `audit-integration-test-coverage` 13
    - `static-check-baselines` 34
    - `workflow-run-step-injection` 11
    - `knowledge-ingest-worker` 33
    - `integration-ai-path-guard` 5
    - `manage-knowledge` 10
    - `intent-resolution-ai-text-bounds` 132
  - 13 mutants, each caught:
    - TTL always 300: 3 failed
    - int32 bound dropped: 2
    - loose integer parse: 5
    - runner TTL entry removed: 3
    - runner TTL 3600: 2
    - replaced log not screened: 6
    - saved files removed by the capture: 1
    - directory removed only on failure: 1
    - upload path removed: 1
    - not-replaced pod's file kept: 1
    - no wait for a replaced pod: 1
    - stuck follower left running: 1
    - redeploy without the helper: 1
  - The no-wait mutant first survived: the stub pod stopped before `finish()` was called. The test now stops the pod 300 ms after `finish()` starts.

## 4. Docs, checks and review

- [x] 4.1 `docs/troubleshooting.md`: the new file in the pod-log artifact, and the test cluster's ingest Job retention.
- [x] 4.2 Changelog fragment `changelog.d/keep-kb-failure-evidence-across-ttl-and-redeploy.misc.md`.
- [x] 4.3 `npm run build`, `npm run lint`, `npm run typecheck:tests` (at or below its baseline of 78), `openspec validate keep-kb-failure-evidence-across-ttl-and-redeploy --strict`. Build and lint exit 0, typecheck 78 (the baseline), the change is valid.
- [x] 4.4 Open the PR (`Closes #305`) and the Cross-Agent Review request together. Resolve every finding. (PR #310 opened and merged as e131ed46; the merge rule requires a terminal review, the findings themselves were not re-read at archive time.)
- [x] 4.5 CI: record the result in the PR body. If no test fails, the new artifacts do not appear, and the PR says so. (PR #310: all 20 checks passed, 1 neutral.)
- [ ] 4.6 (NOT DONE, left open on purpose: a check of a future failing CI run, not work of the merged PR. Tracked as #514. The change is archived without it.) The first CI run that fails a test after this lands: run the credential check once against the real `nlp-ms-replaced-pods.log` (the rule of "Every file of the artifact is checked for CI credentials before it is published").
