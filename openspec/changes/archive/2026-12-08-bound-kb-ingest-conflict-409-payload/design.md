## Context

See proposal.md for why. The current state, by symbol (line numbers drift, see docs/dev conventions):

- The core builds the two conflicts with `createErrorResponse(message, { operation: 'ingest', code, uri, ... })` (`ingestKnowledgeDocument`, `src/core/knowledge-ingestion.ts`): `INGEST_VERSION_CONFLICT` carries `uri` and `attempts`, `INGEST_SUPERSEDED` carries `uri`, `version`, `currentVersion` and `retired`. Every value is a number, a boolean, the caller's own `uri` or text the core wrote. The message of `INGEST_SUPERSEDED` holds the two version numbers.
- In job mode the worker prints that result as its last line; `runKnowledgeIngestionJob` parses it and throws `KnowledgeIngestionConflictError(workerMessage ?? WORKER_FAILED_MESSAGE, code, parsed.error)`, where `parsed.error` is the worker's whole error object and `workerMessage` is bounded to 500 characters and redacted (#401).
- `handleIngestOperation` (`src/tools/manage-knowledge.ts`) answers that error with `createErrorResponse(error.message, { ...error.details, operation: 'ingest', error: error.message })`, and `createErrorResponse` builds `{ message, ...details }`, so `details.message` (the worker's raw one) replaces the bounded `message`. In direct mode it returns the core's result unchanged.
- `RestApiRouter` (`src/interfaces/rest-api.ts`, the `POST`/`PUT /api/v1/knowledge` handler) parses the tool's text, runs `classifyIngestFailure(result)` and answers 409 with `failure.message` and `failure.details`, where `details` is `result.error`, the whole object.

What a client can rely on, checked: `docs/knowledge-ingestion-architecture.md` says `INGEST_SUPERSEDED` comes "with `version`, `currentVersion` and `retired` in the error details"; the main spec says `error.details` "carries the version and current version"; `docs/troubleshooting.md` tells a caller to resubmit on `INGEST_SUPERSEDED` and retry on `INGEST_VERSION_CONFLICT`; the integration helper `tests/integration/tools/helpers/kb-fixture-ensure.ts` reads `error.code` and `error.details.version` and `error.details.currentVersion` (numbers, for a log line); `kb-concurrent-ingest.test.ts` reads `error.code`. Nothing reads `details.uri`, `details.attempts` or the message text.

## Goals / Non-Goals

**Goals:**
- No text and no field the worker (or any layer below the runner) wrote reaches the caller of a conflict, except the typed values the allow-list names.
- Direct mode and job mode answer the same body, and the REST 409 and the MCP error carry the same payload.
- Status, codes and the keys clients use stay.

**Non-Goals:**
- The non-conflict failure paths (#400 failed Job, #401 worker's own failure): unchanged.
- The core's own result and its log lines: the core still returns `uri` and its detailed message; the narrowing is where the result leaves toward a caller.
- A change to the worker, its result line, the chart or the Job manifest.
- Changing which results are conflicts.

## Decisions

### D1. One function builds the payload from the code and an allow-list

`narrowIngestConflict(code, error)` in `src/core/knowledge-ingest-conflict.ts` (the dependency-free module both the worker side and the REST layer already import) returns `{ message, details }`. `message` is `INGEST_CONFLICT_MESSAGES[code]`. `details` is `{ message, operation: 'ingest', code }` plus, from the result's error object only when the value has the right type: `version`, `currentVersion` and `attempts` (`Number.isSafeInteger(v) && v >= 0`), `retired` (`typeof v === 'boolean'`), and `error` (a copy of `message`, only when the result's `error` is a string). It is called at four points: the runner when it throws the conflict error (the earliest point below the runner's trust boundary, so the error, its log line and its details are safe for any consumer), `classifyIngestFailure` (the REST layer, which reads whatever the tool returned, direct mode included), `handleIngestOperation`'s direct return (so MCP in direct mode carries the same payload), and its job-mode conflict branch (so a `KnowledgeIngestionConflictError` built with raw details, as a future caller might, is safe too). It is idempotent: its output is its own valid input.

Why an allow-list and not a deny-list or a bounded copy of the whole object: the issue's own failure is "nothing narrows what is in it". A deny-list is a list of known-bad names and a worker can add any other; a bounded copy of each value still hands over every field. The conflict outcomes are two codes with a closed set of fields the core writes (above), so the allow-list is the core's own field list minus what no one needs.

### D2. Which fields: the ones clients and docs name; `uri` goes

Kept: `message`, `operation`, `code`, `version`, `currentVersion`, `retired`, `attempts`, `error`.
- `version`, `currentVersion`, `retired`: named by the architecture doc and the main spec, and read by the fixture helper.
- `message`, `operation`, `code`: the keys every error payload of the tool has, and the 409 had them in `details` too (the details were the whole error object).
- `attempts`: the core writes it for `INGEST_VERSION_CONFLICT` (always 5); typed, a small integer, nothing to redact, and removing a field nobody asked to remove only to save four lines would be a change with no safety gain.
- `error`: job mode puts a copy of `message` there (`handleIngestOperation`); kept as a copy of the fixed message when the result had it, so each mode keeps the keys it had.

Dropped: `uri`. The issue suggested keeping it bounded and redacted ("the same helper pattern"). It is not named by any doc or spec as a promise to the caller, no consumer reads it, and the caller sent it. Keeping it has a cost: `safeErrorText` rewrites a query (`?a=b` becomes `?***`) and a URL user-info, so the redaction would change a legitimate URI that has a query string, and a copy without the redaction would pass a worker's value through as written. Dropping it removes the question. Everything else the worker's object carries is dropped by the allow-list.

### D3. The message is a fixed text per code, not the bounded worker message

Two ways to give the caller a message: the worker's message bounded to 500 characters and redacted (what #401 does for the thrown error), or a fixed text per code. The fixed text is smaller (no helper call, no length, no leftover credential shape the best-effort redaction does not know) and closes the gap completely, where a bounded copy still passes any text a plugin put in. What it costs: the core's `INGEST_SUPERSEDED` message names the two version numbers and whether a rollback ran; the fixed text says "a concurrent ingest or a rollback" and points to `details`, where the numbers are. No test and no doc pins the old wording (checked by searching `src/`, `tests/` and `docs/` for it), and the fixture helper reads the numbers from `details`.

The texts: `INGEST_VERSION_CONFLICT`: `Could not claim a version for this document: other ingests of the same uri claimed the version it derived on every attempt. Nothing was stored; retry the ingest.` (the core's text with "on all 5 attempts" made "on every attempt", so the number is not in two places). `INGEST_SUPERSEDED`: `This document was stored, but a concurrent ingest or a rollback of the same uri made another version current. Submit the document again if it should replace the current version; the details give its version and the current one.` It does not say "as a retired version", because with `retired: false` its own chunks may still be active.

### D4. The server log keeps the worker's text out too

The conflict error's message was the bounded worker message (#401); it is now the fixed text. The worker's own message stays in the Job's pod log (the Job keeps for its TTL, and the core logs the decision with its numbers). `handleIngestOperation`'s existing error log line gains the code and the narrowed details as data, so an operator sees the code and the versions in the server log without the worker's text.

### D5. Changelog type `breaking`

The 409 body is a published REST body. Its keys other than `details.uri` stay, but the `message` text and the removal of `details.uri` and of any worker field change what a parsing client sees. The repo's precedent for a changed `message` text of a published response is `breaking` (`clarify-location-gate-warning-messages`, `rename-regex-path-failed-warning`), where #400 and #401 were `bugfix` because they changed no field a client could read. This one does.

### D6. The human design gate

The owner made the decision (2026-12-08, comment on #480): narrow it, a fixed or bounded message and only the safe fields. The payload change is a breaking contract change in the gate's list, taken by the owner's decision, not by this change; no other gate item applies (no security-model change, no ownership boundary, no dependency, no migration, no superseded Engram decision: it applies the #1057 rule that text a route did not write itself never reaches a caller). The PR says which choices it made within that decision (D2 `uri` dropped, D3 fixed text) so the owner can reverse either.

## Risks / Trade-offs

- [A client parsed the 409's message for version numbers] → They are in `details.version` and `details.currentVersion`, which the docs name; the changelog says so and the type is `breaking`.
- [A client read `details.uri`] → The caller sent it; documented as removed.
- [A future core change adds a field a caller needs] → The allow-list is one object in one file with a unit test per field, so adding one is a visible, reviewed change; the unit test that sends an unknown field fails for a quietly added copy.
- [The narrowing runs up to four times on one result] → It is idempotent and a few property reads; a unit case pins that its output narrowed again is equal.
- [The worker's message is not in the server log] → It is in the pod log for the Job's TTL, the core logs the same decision from the pod, and the error log line now carries code and versions.
- [Direct mode MCP changes its message text too] → Intended: "direct and job mode answer the same body" is the issue's own expectation; the core's result and its logs are unchanged.

## Failure modes

- A conflict result whose error object is not an object, has no fields, or has fields of the wrong type: the payload is the fixed message, `operation` and `code` only.
- A result with a conflict code but a worker message that is huge, multi-line or credential-shaped: never read.
- A getter that throws on the result's error object (cannot come from `JSON.parse`; a direct result is the core's own object): not handled, as for every other result of the tool.

## Migration Plan

No migration needed. Deploy as any server change; the worker, the Job manifest and the chart do not change, and a worker of the old or new image prints the same result line. Rollback is a revert of the PR: the body returns to carrying the worker's object, and nothing is stored that the revert would have to undo.
