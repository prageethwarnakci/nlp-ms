## Why

A conflict result of the knowledge-ingestion worker (`INGEST_SUPERSEDED`, `INGEST_VERSION_CONFLICT`) reaches the caller with the worker's whole `error` object, unbounded and unredacted (GitHub issue #480, found while working on #401). In job mode the runner throws `KnowledgeIngestionConflictError(message, code, parsed.error)` (`runKnowledgeIngestionJob`, `src/core/knowledge-ingestion-job.ts`), `manageKnowledge` spreads `error.details` after `message` (`createErrorResponse`, `src/tools/manage-knowledge.ts`), so the worker's raw `message` replaces the bounded one and every other field of the worker's error object comes along, and the REST layer answers HTTP 409 with `result.error` as `error.details` (`classifyIngestFailure`, `src/core/knowledge-ingest-conflict.ts`). #400 and #401 closed the same gap for a failed Job and for a worker's non-conflict failure and left this path on purpose, because narrowing it changes a published REST body. The owner decided on 2026-12-08 to narrow it.

## What Changes

- A conflict reaches the caller (REST 409 body, MCP error payload) as a payload built from the failure's code and an allow-list of fields, by one function, in direct mode and in job mode. `message` is a fixed text for the code. `operation` is `ingest`, `code` is the conflict code, and `version`, `currentVersion`, `retired` and `attempts` are copied only when they have their expected type (non-negative safe integer, boolean). `error` (a copy of `message`) stays when the result had one. Nothing else of the worker's error object is copied.
- For a caller, what changes: `error.message` of the 409 is a fixed text per code (it was the core's text with the version numbers in it, or the worker's message as written); `error.details.message` is the same fixed text; `error.details.uri` is gone (the caller sent it), and so is any field a worker adds that the allow-list does not name. The status 409, the codes, and the keys `code`, `message`, `details`, `details.message`, `details.operation`, `details.code`, `details.version`, `details.currentVersion`, `details.retired`, `details.attempts` and, in job mode, `details.error` stay.
- The runner builds `KnowledgeIngestionConflictError` from that payload, so the error, its log line and its details carry nothing from the worker's message.
- The requirement "Conflict outcomes are reported as HTTP 409 by the REST API" says what the payload is. The #401 requirement in `knowledge-ingestion-job-wait` loses its "not yet bounded in the 409 body" scenario and its note that the matter waits for #480.
- Changelog fragment type is `breaking`: a caller that parsed the 409's message text or read `details.uri` or an extra worker field no longer gets it (same type the repo chose for `message` text changes of a published response, for example `clarify-location-gate-warning-messages`).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `knowledge-ingest-concurrency`: the requirement "Conflict outcomes are reported as HTTP 409 by the REST API" defines the conflict payload (fixed message, allow-listed typed fields).
- `knowledge-ingestion-job-wait`: the requirement "A controlled conflict result completes the Job and reaches the caller with its code" (last edited by the merged #401 change) points to that payload and replaces the sentence that left the worker's message in the 409 body until #480.

## Impact

- Code: `src/core/knowledge-ingest-conflict.ts` (the payload function, `classifyIngestFailure`, the conflict-result narrowing for direct mode), `src/core/knowledge-ingestion-job.ts` (the conflict branch of `runKnowledgeIngestionJob`), `src/tools/manage-knowledge.ts` (`handleIngestOperation`: the direct-mode return and the job-mode conflict branch both narrow, the latter a second time and idempotently, so an error built with raw details is safe too).
- Tests: `tests/unit/core/knowledge-ingest-conflict.test.ts`, `tests/unit/core/knowledge-ingestion-job.test.ts`, `tests/unit/tools/manage-knowledge.test.ts`, a new REST-level unit file. No integration test is edited here; the ones that read the conflict payload are listed in the PR for a tester.
- Docs: `docs/knowledge-restful-api.md`, `docs/troubleshooting.md`, `docs/knowledge-ingestion-architecture.md`; main specs synced in the same PR.
- MCP tool schemas (`manageKnowledge`'s input and output schema), REST paths, status codes, the worker, the chart and dependencies: unchanged. No migration; reverting the PR restores the old payload.
- Known limitation: the version numbers are no longer in the message text, only in `details`; the worker's own message stays in the Job's pod log (the Job's TTL) and is not copied to the server log.
