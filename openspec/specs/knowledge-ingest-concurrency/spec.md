# knowledge-ingest-concurrency Specification

## Purpose
Defines how concurrent ingests of the same knowledge-base `uri` are kept apart: the plugin's
insert-if-absent write, the version an ingest claims with it, a write that fails inside the plugin,
the controlled conflict outcomes, and how they reach a caller (error codes, HTTP 409, failing
closed). Created by change `guard-concurrent-kb-ingest-versions`.

## Requirements

### Requirement: A point can be stored only if it does not exist yet
The plugin tool `vector_store` SHALL accept an optional boolean input `ifAbsent`. When `ifAbsent` is `true` the tool SHALL store the point only if no point with the given `id` exists in the collection, and its result SHALL carry `created: true` when it stored the point and `created: false` when a point with that `id` already existed and nothing was written. The check and the write SHALL be atomic with respect to every other `ifAbsent` call for the same collection and `id` handled by the same plugin process: of any number of such calls that overlap in time, exactly one SHALL report `created: true`. Calls for different ids SHALL NOT wait for each other. When `ifAbsent` is absent or not `true` the tool SHALL behave exactly as before, an upsert that returns `{ id }` with no `created` field. A failure of the check or of the write SHALL be returned as a tool error and SHALL release any wait on the same id.

#### Scenario: The point does not exist
- **WHEN** `vector_store` is called with `ifAbsent: true` for an id that has no point
- **THEN** the point is stored and the result is `{ id, created: true }`

#### Scenario: The point exists
- **WHEN** `vector_store` is called with `ifAbsent: true` for an id that already has a point
- **THEN** the existing point is left unchanged, nothing is upserted, and the result is `{ id, created: false }`

#### Scenario: Overlapping calls for one id create exactly once
- **WHEN** several `vector_store` calls with `ifAbsent: true` for the same collection and id are in flight at once and no point exists
- **THEN** exactly one reports `created: true`, the rest report `created: false`, and the stored payload is the one of the call that created it

#### Scenario: Different ids do not block each other
- **WHEN** an `ifAbsent` call for one id is waiting on its check and another `ifAbsent` call arrives for a different id
- **THEN** the second call proceeds without waiting for the first

#### Scenario: Without ifAbsent the tool is unchanged
- **WHEN** `vector_store` is called without `ifAbsent`, or with `ifAbsent: false`
- **THEN** the point is upserted whether or not it existed, and the result is `{ id }` with no `created` field

#### Scenario: A failing check does not wedge later calls
- **WHEN** the existence check or the write of an `ifAbsent` call fails
- **THEN** the call returns a tool error, and a later `ifAbsent` call for the same id runs normally

### Requirement: An ingest claims its version by storing its first chunk only if absent
Before it stores any chunk other than the first, an ingest of a uri SHALL claim its version number by storing its first chunk (chunk index 0) with `ifAbsent: true` at the version it derived (one above the highest version of any existing point of that uri, active or retired). A claim that reports `created: true` makes that version the ingest's own, and the ingest SHALL then store the remaining chunks of that version. A claim that reports `created: false` means a concurrent ingest claimed that version: the ingest SHALL re-read the existing points of the uri, derive a new version number, ask the plugin to chunk the document at that version (chunk IDs contain the version), and claim again, up to 5 attempts in all. The ingest SHALL NOT store any point of a version it has not claimed. If the claim reports neither `created: true` nor `created: false` (the plugin does not honor `ifAbsent`), the ingest SHALL fail with a controlled error that says the plugin does not support insert-if-absent, and SHALL NOT continue unguarded.

#### Scenario: Two overlapping ingests of one uri claim different versions
- **WHEN** two ingests of one uri both derive version `n` before either stores anything
- **THEN** exactly one claims `n`, the other re-reads, derives `n + 1` and claims it, and no point ID is written by both

#### Scenario: A lost claim is retried and succeeds
- **WHEN** an ingest loses its claim once and wins the next one
- **THEN** it stores its document at the later version and its caller receives a success response

#### Scenario: Five lost claims end in a controlled conflict
- **WHEN** an ingest loses its claim on all 5 attempts
- **THEN** it stores nothing, and returns the error `INGEST_VERSION_CONFLICT` with a message that tells the caller to retry

#### Scenario: The embedding of the first chunk is not recomputed for a retry
- **WHEN** an ingest retries its claim at a new version
- **THEN** the content of every chunk is unchanged and the first chunk's embedding computed for the first attempt is reused

#### Scenario: A plugin that ignores ifAbsent fails the ingest closed
- **WHEN** the claim answers without a `created` field
- **THEN** the ingest returns a controlled error naming the missing insert-if-absent support, stores no further chunk, and does not report success

#### Scenario: A failed write after the claim rolls back only the ingest's own points
- **WHEN** a chunk write after a successful claim fails
- **THEN** the points this ingest stored, including the claimed first chunk, are deleted, no point of another version is touched, and the caller receives the existing controlled "Failed to store chunk" error

### Requirement: A write that fails inside the plugin is a failed write
The ingest SHALL treat a `vector_store` call as failed when the invoke fails and also when the invoke succeeds but the tool result reports `success: false`, for the claim, for the remaining chunks and for the retire of a chunk's lifecycle state. A tool-level failure SHALL NOT be read as a lost claim, as an unguarded plugin, or as a stored chunk.

#### Scenario: A tool-level failure of the claim is a store failure
- **WHEN** the claim's `vector_store` answers at the invoke level with a tool result `{ success: false, error }`
- **THEN** the ingest returns the "Failed to store chunk" error with that error text, and does not retry the claim or report an unguarded plugin

#### Scenario: A tool-level failure of a later chunk rolls back
- **WHEN** a chunk after the claim answers with a tool result `{ success: false }`
- **THEN** the ingest deletes the points it stored and returns the "Failed to store chunk" error

#### Scenario: A tool-level failure of a retire is not reported as retired
- **WHEN** a superseded ingest's retire of its own chunks answers with a tool result `{ success: false }`
- **THEN** the error it returns says `retired: false`

### Requirement: The outcome of a concurrent ingest is a success or a controlled conflict, never a silent loss
Of two overlapping ingests of one uri, or of an ingest and a rollback of that uri, each caller SHALL receive either a success or a controlled error that says what happened. An ingest that finishes storing its chunks and then finds that a higher version of the uri is complete and active (a concurrent ingest that claimed a later version finished first) SHALL set its own chunks to `retired` and SHALL return the error `INGEST_SUPERSEDED` whose details carry `uri`, `version` (its own), `currentVersion` (the higher one) and `retired` (whether its own chunks were retired). An ingest that finishes storing its chunks and then finds that a chunk it stored as `active` was set to `retired` while another version of the uri has an active chunk (a rollback ran while it was storing) SHALL set its own remaining active chunks to `retired`, SHALL NOT retire any chunk of another version, and SHALL return the same error `INGEST_SUPERSEDED`, whose `currentVersion` is the highest complete version that has an active chunk, or, when none is complete, the highest version that has one. In both cases its document SHALL remain stored as a retired version that a rollback can restore. `INGEST_SUPERSEDED` and `INGEST_VERSION_CONFLICT` SHALL be returned in the error payload as `code`, by the ingest core, by the `manageKnowledge` tool in both ingestion modes, and by the REST API.

#### Scenario: The ingest that claimed the later version finishes first
- **WHEN** ingest A claimed version 2 and ingest B claimed version 3, B has stored all its chunks and retired version 1, and then A finishes storing
- **THEN** A returns `INGEST_SUPERSEDED` with `version: 2` and `currentVersion: 3`, A's chunks are retired, version 3 is the only active version, and both versions hold one whole document each

#### Scenario: The ingest that claimed the earlier version finishes first
- **WHEN** ingest A claimed version 2 and ingest B claimed version 3, A finishes and retires version 1, and then B finishes
- **THEN** both callers receive a success, B retires version 2, and version 3 is the only active version

#### Scenario: A version that is not complete does not supersede
- **WHEN** an ingest finishes storing and the only higher version of the uri has fewer stored chunks than its `totalChunks`
- **THEN** the ingest is not superseded, retires the lower active versions and returns a success

#### Scenario: A superseded ingest whose own retire fails says so
- **WHEN** an ingest is superseded and setting its own chunks to retired fails
- **THEN** it still returns `INGEST_SUPERSEDED`, with `retired: false`, and the failure is logged

#### Scenario: A rollback that ran while the ingest was storing
- **WHEN** an ingest of version 3 finishes storing after a rollback to version 1 retired some of its chunks and activated version 1
- **THEN** the ingest returns `INGEST_SUPERSEDED` with `version: 3` and `currentVersion: 1`, all of version 3's chunks are retired, and version 1 is the only active version

### Requirement: Conflict outcomes are reported as HTTP 409 by the REST API
When an ingest through `POST` or `PUT /api/v1/knowledge` ends with the error code `INGEST_VERSION_CONFLICT` or `INGEST_SUPERSEDED`, the REST API SHALL respond with HTTP status 409 and the error envelope's `code` set to that code, with the conflict payload below as the envelope's `message` and `details`. Every other failed ingest SHALL still respond with HTTP 500 and `INGEST_ERROR`. The success response, the request body and the paths SHALL NOT change.

The conflict payload SHALL be built from the failed result's code and an allow-list of its fields, in direct mode and in job mode alike, by one function; nothing else of the result SHALL be copied into it. Its keys are:
- `message`: a fixed text for the code, never the result's own message. For `INGEST_VERSION_CONFLICT`: `Could not claim a version for this document: other ingests of the same uri claimed the version it derived on every attempt. Nothing was stored; retry the ingest.` For `INGEST_SUPERSEDED`: `This document was stored, but a concurrent ingest or a rollback of the same uri made another version current. Submit the document again if it should replace the current version; the details give its version and the current one.`
- `operation`: `ingest`.
- `code`: the conflict code.
- `version` and `currentVersion`: copied only when the result's value is a non-negative safe integer.
- `retired`: copied only when the result's value is a boolean.
- `attempts`: copied only when the result's value is a non-negative safe integer.
- `error`: a copy of `message`, present only when the result has a string `error` (job mode adds it), so that both modes keep the keys they had.

The result's own `message`, its `uri` and every other field it carries SHALL NOT be in the payload. The `message` does not contain the version numbers, which are in the details.

#### Scenario: A superseded write is a 409
- **WHEN** an ingest through `PUT /api/v1/knowledge` returns the error code `INGEST_SUPERSEDED`
- **THEN** the response status is 409, `error.code` is `INGEST_SUPERSEDED`, `error.message` is the fixed text of that code, and `error.details` carries the version and current version

#### Scenario: A lost claim is a 409
- **WHEN** an ingest returns the error code `INGEST_VERSION_CONFLICT`
- **THEN** the response status is 409, `error.code` is `INGEST_VERSION_CONFLICT` and `error.message` is the fixed text of that code

#### Scenario: A conflict's own message and extra fields do not reach the caller
- **WHEN** the failed result carries one of the two codes and also a `message` of over 500 characters that spans lines and holds a credential-shaped value, a `uri`, and a field the allow-list does not name
- **THEN** the response is still 409 with that code, and neither `error.message` nor `error.details` holds the result's message, the credential-shaped value, the `uri` or the extra field

#### Scenario: Direct mode and job mode answer the same body
- **WHEN** the same conflict is returned by the in-process ingest and by the Job worker
- **THEN** `error.code`, `error.message` and the keys of `error.details` are the same (job mode alone has the `error` copy of the message), and the values of `version`, `currentVersion`, `retired` and `attempts` are the ones the result carried

#### Scenario: A listed field of the wrong type is left out
- **WHEN** the failed result carries `version: "2"`, `retired: "yes"` or `attempts: -1`
- **THEN** the payload has no `version`, no `retired` and no `attempts`

#### Scenario: An ordinary ingest failure is still a 500
- **WHEN** an ingest fails for any other reason (for example the embedding service is down)
- **THEN** the response status is 500 and `error.code` is `INGEST_ERROR`, as before
