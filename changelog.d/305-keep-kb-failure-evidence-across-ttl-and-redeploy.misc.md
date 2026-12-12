## A failed CI run keeps every ingest Job's log and the log of an nlp-ms pod a test replaced (#305)

Two gaps that #283's failure capture left open (OpenSpec change `keep-kb-failure-evidence-across-ttl-and-redeploy`):

- **Ingest Jobs that finished more than 5 minutes before the failure were gone.**
  - A finished ingest Job is deleted `ttlSecondsAfterFinished` after it finishes. That stays 300 s by default.
  - The server now honours `KNOWLEDGE_INGESTION_JOB_TTL_SECONDS` when it is a whole number of seconds from 1 to 2147483647. Any other value is ignored.
  - The chart does not set it, so production is unchanged.
  - The integration test runner sets it to 10800 (3 hours) through the chart's existing `extraEnv`. That is longer than any CI step whose failure capture runs, so `capture_kb_ingest_job_logs` now finds every ingest Job of a failed run.
- **A mid-batch redeploy discarded the earlier nlp-ms pod log.**
  - The `kb-deduplication` env-var tests redeploy nlp-ms three times. Before each redeploy, their helper now follows the outgoing pod's log until the pod stops (`tests/integration/tools/helpers/outgoing-pod-log.ts`).
  - It saves into a directory the runner creates for the run and removes after the capture.
  - `capture_nlp_ms_pod_log` screens those logs with its existing credential check. It publishes them as `nlp-ms-replaced-pods.log` in the same `nlp-ms-pod-log-<matrix entry>-attempt-<n>` artifact, kept 7 days.

Nothing a test asserts changes. The capture still never changes a verdict and still prints one fixed status line. It adds ` ; <n> replaced-pod log file(s)` only when such logs exist. The new artifact content appears only when a CI test run fails.
