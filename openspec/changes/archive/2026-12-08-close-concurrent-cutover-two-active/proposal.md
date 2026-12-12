## Why

Two overlapping PUTs of one `uri` left two versions active once in CI (GitHub issue #283): `tests/integration/tools/kb-concurrent-ingest.test.ts:131-134` ("exactly one active version") failed in run 47096293510, job 144221040406, on PR #280's head `954f2e2c`, at 2026-12-03 11:40 UTC. The end state was version 1 retired and versions 2 and 3 active, with one PUT answered 409 `INGEST_SUPERSEDED` and the other a success. It has not recurred: the same job passed in the four complete runs since, including `main` at `6739867b`. Nothing in that run said why. Every ingest runs as a Kubernetes Job, the Job's pod log was not kept, and the worker logged at ERROR level only, so its cutover decisions were never written. The nlp-ms pod log was kept, but it starts after a redeploy at 11:43 and holds nothing from the test.

A deterministic reproduction on the stateful plugin fake finds an interleaving inside #274's one-plugin-process limit that ends in exactly that state with exactly those two answers. Two overlapping cutovers only retire, and each guarded write replaces the token the other read with, so they refuse each other's writes. Each refusal costs the loser one of its 5 attempts, even when the refusal came from the other cutover retiring a chunk, which is progress toward one active version. The cutover of the superseded ingest also re-retires its own chunks that the winner already retired. Those writes change nothing, but each one replaces the token and refuses the winner. A loser that runs out of attempts leaves its flips unmade: version 2 is active beside version 3, or version 1 beside version 3.

## What Changes

- **The cutover converges (`src/core/knowledge-ingestion.ts`).**
  - A superseded ingest retires only those of its own chunks that its fresh read does not already show retired. A write that changes nothing no longer refuses the winner's next write.
  - A refused cutover attempt does not count toward the bound of 5 when the read that follows shows the `uri` moved toward one active version: fewer chunks active, and none active that was not active before. Only another operation's retirement (or a delete) produces such a read. An activation or a newly stored chunk still counts, and so does a read that shows nothing changed.
  - Each free read strictly shrinks the set of active chunks, so the cutover still ends.
  - Everything else is unchanged:
    - every write is still guarded and planned from a fresh read;
    - the bound of 5 still holds against rollbacks and new versions;
    - older-plugin paths, #274's guard semantics and its one-process limit;
    - #282's payload-only update;
    - every response shape, REST path, MCP schema and the chart.
- **The ingest Job's log says what it decided (`src/jobs/knowledge-ingest-worker.ts`, `src/core/error-handling.ts`).**
  - The worker logs at INFO, the server's own level, instead of ERROR.
  - It writes every line to stdout, before its result line and never after it. The runner takes the last line of the pod log as the result, and a line on stderr could otherwise land after it.
  - `ConsoleLogger` gains an optional line writer. Without one it is unchanged.
- **CI keeps the ingest Jobs' logs when a test run fails.**
  - `tests/integration/infrastructure/run-integration-tests.sh` gets `capture_kb_ingest_job_logs`, called right after `capture_nlp_ms_pod_log` in the same failure block.
  - `.github/workflows/ci.yml` gets an upload step and a warning step that mirror the pod-log ones.
  - The capture takes the pods by the label `component=knowledge-ingestion` in namespace `nlp-ms` (`src/core/knowledge-ingestion-job.ts:185,196`), with each line's pod name and timestamp.
  - It screens every file with the same credential check as the nlp-ms capture; a unit test pins the two awk programs equal.
  - It prints one fixed status line and never changes the verdict.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `okf-document-lifecycle-versioning`: modifies "Re-ingestion cutover retires only lower versions and never a higher one", as last modified by the unarchived change `stop-lifecycle-flips-recreating-deleted-chunks`. It changes which of the superseded ingest's chunks are retired and which refused attempts count toward the bound of 5.
- `ci-failure-diagnostics`: adds "A failed integration run also leaves the logs of the knowledge-ingest Job pods as a CI artifact".
- `knowledge-ingestion-job-wait`: adds "The ingest Job's log carries its decisions and ends with its result".

The unarchived changes (#255, #262, #268, #274, #278) are merged and must be archived before this one.

## Impact

- **Code:**
  - `src/core/knowledge-ingestion.ts` (`decideCutover`, `runCutover`)
  - `src/jobs/knowledge-ingest-worker.ts`
  - `src/core/error-handling.ts` (`ConsoleLogger`, additive)
  - `tests/integration/infrastructure/run-integration-tests.sh` (new function and call)
  - `.github/workflows/ci.yml` (two steps)
- **Tests:**
  - `tests/unit/core/knowledge-lifecycle-interleavings.test.ts`: 7 cases. It runs on the stateful fake `tests/unit/core/_helpers/knowledge-store-fake.ts`, which is extended with `interleave`, a scripted scheduler of concurrent operations.
  - `tests/unit/jobs/knowledge-ingest-worker.test.ts`
  - `tests/unit/core/error-handling.test.ts`
  - `tests/unit/ci/kb-ingest-job-log-capture.test.ts` (new)
  - `tests/unit/ci/pod-log-artifact-step.test.ts`
  - `tests/unit/ci/pod-log-capture.test.ts`: now uses the shared `tests/unit/ci/_helpers/bash-function.ts`, with no change to its assertions.
  - No integration test change: `kb-concurrent-ingest.test.ts` already asserts the outcome.
- **Docs:** `docs/knowledge-ingestion-architecture.md`, `docs/troubleshooting.md`, and the changelog fragment `changelog.d/283-close-concurrent-cutover-two-active.bugfix.md`.
- **Interfaces:** none changed. No REST, request body, response, MCP schema, plugin tool or chart change.
- **Operations:**
  - An ingest Job's pod log now has INFO and WARN lines.
  - A failed CI integration job uploads one more artifact, `kb-ingest-job-logs-<matrix>-attempt-<n>`, kept 7 days.
