## Why

#283 (PR #293) made CI keep the knowledge-ingest Job pods' logs when a test run fails. Its unit found two gaps that would still hide the evidence of the next failure like #283's (GitHub issue #305, #283's design Open Questions 2 and 3):

1. **Ingest Jobs that finished more than 5 minutes before the failure are gone.** Every ingest Job is created with `ttlSecondsAfterFinished: 300` (`src/core/knowledge-ingestion-job.ts:191`). Kubernetes deletes the Job and its pod 5 minutes after it finishes. `capture_kb_ingest_job_logs` (`tests/integration/infrastructure/run-integration-tests.sh:554`) runs after the whole test run (`:2138`), so it misses every such Job. In #283's failure the gap was about 248 s, just inside the window.
2. **A mid-batch redeploy discards the earlier nlp-ms pod log.** `tests/integration/tools/kb-deduplication.test.ts:278-284` (`redeployWithDedupEnv`) replaces the nlp-ms pod (`kubectl set env` plus a rollout wait) three times during the batch. `capture_nlp_ms_pod_log` (`run-integration-tests.sh:324`) reads only the pods that exist at capture time, so the log of every replaced pod is lost. In run 47096293510 the captured log started after the failing test had finished.

## What Changes

- **A finished ingest Job's retention becomes configurable, and only the test runner changes it.**
  - `buildKnowledgeIngestionJobManifest` (`src/core/knowledge-ingestion-job.ts`) reads `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS`. Only a positive whole number of seconds (at most 2147483647) replaces 300. Unset, empty or anything else keeps 300.
  - The chart is not changed: its default `extraEnv` is still `[]`, and nothing in it sets the variable. Production keeps 300.
  - The test runner adds `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS=10800` to the `extraEnv` it already passes to its `helm upgrade --install` (`run-integration-tests.sh:1828`). Three hours is longer than any CI step that runs the runner before its capture (150 minutes at most). So every ingest Job of the run still exists when the capture runs.
  - The capture's metadata line about retention states both values. A unit test pins that line to the value the runner deploys.
- **A test that replaces the nlp-ms pod keeps the outgoing pod's log, and the pod-log artifact carries it.**
  - New helper `saveOutgoingPodLogs` (`tests/integration/tools/helpers/outgoing-pod-log.ts`). Before a redeploy it lists the nlp-ms pods and follows each one's log (`kubectl logs -f`) into a file. After the rollout it waits, bounded at 60 s, until every replaced pod has stopped. A pod that was not replaced has its follower stopped and its file removed, because its log is still in the cluster.
  - It writes only into the directory the runner exports as `NLP_MS_REPLACED_POD_LOG_DIR`. Without that variable it does nothing. It never throws and prints nothing.
  - `redeployWithDedupEnv` in `kb-deduplication.test.ts` wraps its `set env` and rollout wait in this helper. No assertion changes.
  - The runner creates that directory before the tests and removes it after Step 3b, whatever the outcome.
  - `capture_nlp_ms_pod_log` copies the saved files, in the order they were saved, into one more artifact file, `nlp-ms-replaced-pods.log`. It screens that file with its existing credential check, the same awk program, and says in its metadata what was kept. Its status line gets a suffix only when such logs exist.
  - The `upload_pod_log` step in `ci.yml` uploads that file name too. It keeps the same artifact name, condition, non-fatal rule and 7-day retention.
- `docs/troubleshooting.md` describes the new file and the test cluster's retention.

Nothing else changes:
- every KB test assertion, including `kb-concurrent-ingest.test.ts`;
- the chart and its defaults;
- production's Job manifest (still 300 s);
- the job-log dump, the rerun decision and the fixed status lines in the cases that existed before.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `ci-failure-diagnostics`:
  - modifies "A failed integration run leaves the retained nlp-ms pod log as a CI artifact" (the artifact also holds the logs of replaced pods);
  - modifies "A failed integration run also leaves the logs of the knowledge-ingest Job pods as a CI artifact", added by the unarchived change `close-concurrent-cutover-two-active` (the metadata's retention sentence);
  - adds "A test that replaces the nlp-ms pod keeps the outgoing pod's log for the capture";
  - adds "Finished knowledge-ingest Jobs stay in the test cluster for the whole run".
- `knowledge-ingestion-job-wait`: adds "A finished ingest Job is kept 300 seconds unless explicitly configured".

## Impact

- Code: `src/core/knowledge-ingestion-job.ts` (one setting read at manifest build time; default unchanged).
- Test infrastructure:
  - `tests/integration/infrastructure/run-integration-tests.sh`
  - `.github/workflows/ci.yml` (one more upload path)
  - `tests/integration/tools/helpers/outgoing-pod-log.ts` (new)
  - `tests/integration/tools/kb-deduplication.test.ts` (its redeploy helper only)
- Tests:
  - `tests/unit/core/knowledge-ingestion-job.test.ts`
  - `tests/unit/ci/pod-log-capture.test.ts`, `kb-ingest-job-log-capture.test.ts`, `pod-log-artifact-step.test.ts`
  - `tests/unit/ci/outgoing-pod-log.test.ts` (new)
- No REST path, MCP schema, response shape, chart value or production default changes. No data migration.
- The new artifact content appears only when a CI test run fails. If no test fails in this PR's CI, the PR's run shows only the wiring (the unit tests and a green run), not the artifacts.
