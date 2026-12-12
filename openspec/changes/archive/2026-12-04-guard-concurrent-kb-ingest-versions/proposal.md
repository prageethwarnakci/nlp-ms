## Why

Two concurrent ingests (`PUT` or `POST /api/v1/knowledge`) of the same `uri` both derive the same version number, write the same Qdrant point IDs, and both report success (GitHub issue #246, found while working on #242). One document is silently lost, or, when the two documents have different chunk counts, the stored version is a blend of both with `totalChunks` disagreeing inside one version. A deterministic unit test (`tests/unit/core/knowledge-ingestion-concurrent-version.test.ts`) pins this behavior on `main`. In `job` ingestion mode each PUT is its own Kubernetes Job, so two PUTs really do overlap, and the window is the whole embedding phase of the Job, not a few milliseconds.

## What Changes

- An ingest no longer derives its version from a read and then writes. It **claims** the version by storing its first chunk with a new insert-if-absent write. Exactly one of two writers that pick the same version number wins that write; the other one re-reads, picks the next number and tries again (at most 5 attempts). Chunk IDs contain the version, so once a version is claimed nobody else writes its points: two ingests never share a version and never mix chunks.
- The plugin tool `vector_store` gains an optional boolean `ifAbsent`. With it the point is written only if no point with that ID exists, and the result says whether it was written (`created`). The plugin makes the check-and-write atomic with a per-point in-process lock. Without `ifAbsent` the tool behaves exactly as before.
- The cutover is ordered by version. After a writer has stored all its chunks it reads the uri again: it retires every active version **lower** than its own, never a higher one. If a complete, active **higher** version already exists (a concurrent ingest that claimed a later number finished first), the writer is superseded: it retires its own chunks and returns a controlled conflict.
- What the caller of a writer that does not win gets: a lost claim is retried at the next version, so two overlapping ingests normally both succeed, serialized by version number. If the claim is lost 5 times in a row the call fails with the controlled error code `INGEST_VERSION_CONFLICT` and nothing was written. If the writer is superseded at cutover the call fails with `INGEST_SUPERSEDED`; its document is kept as a retired version (restorable by rollback). Both are returned as HTTP 409 on the REST API, like the existing `DUPLICATE_URI`, and carry the same `code` in the MCP tool's error payload.
- In `job` mode the worker exits 0 after printing a result line whose error carries one of those two codes, because they are final outcomes, not crashes: exit 1 would make the Job controller run the same ingest a second time and the runner would report only "the Job reported the Failed condition". The runner rethrows the result as a typed error and `manageKnowledge` returns it with its code.
- A `vector_store` that fails inside the plugin (the invoke succeeds, the tool result says `success: false`) is now treated as a failed write by the claim, the chunk writes and the retire step; before, only an invoke-level failure was (design D7).
- If the plugin does not honor `ifAbsent` (a plugin older than the server) the ingest fails closed with a controlled error instead of silently running unguarded.
- Version numbers stay unique and increasing but are no longer guaranteed consecutive: a claimed version whose writer then fails or is stopped leaves a gap.
- No REST path, request shape or success response shape changes, and no MCP tool schema changes. The only visible additions are the two error codes and the HTTP 409 status for them, which design D4 states explicitly.

Out of scope (non-goals): retention or garbage collection of retired versions and a reconciler for a cutover that stopped with two versions active (the rest of item 2 of #242; both need owner decisions), and any change to the Qdrant version the chart deploys. The pull request says `Closes #246` and `Refs #242`.

## Capabilities

### New Capabilities

- `knowledge-ingest-concurrency`: the insert-if-absent write, the version claim, the controlled conflict outcomes and their transport (error codes, HTTP 409, fail-closed behavior).

### Modified Capabilities

- `okf-document-lifecycle-versioning`: the version number is unique per uri even under concurrent ingests (and no longer promised to be consecutive); the cutover retires only lower versions and a superseded writer retires itself.
- `knowledge-ingestion-job-wait`: the worker's controlled conflict result completes the Job (exit 0) and reaches the caller with its code instead of the Job's `Failed` condition.

## Impact

- Code: `src/core/knowledge-ingestion.ts` (claim loop, ordered cutover), `src/core/knowledge-ingest-conflict.ts` (new: the two codes, the typed error, the 409 classifier), `src/core/knowledge-ingestion-job.ts` (typed rethrow), `src/jobs/knowledge-ingest-worker.ts` (exit code for the two codes), `src/tools/manage-knowledge.ts` (map the typed error), `src/interfaces/rest-api.ts` (409 for the two codes), `packages/agentic-tools/src/qdrant/operations.ts` and `packages/agentic-tools/src/tools/vector.ts` (insert-if-absent).
- Tests: the flipped `knowledge-ingestion-concurrent-version.test.ts`, `knowledge-ingestion.test.ts` (mock fixtures return `created`), new cases in `knowledge-ingestion-job.test.ts`, `knowledge-ingest-worker.test.ts`, `manage-knowledge.test.ts` and `knowledge-rest-api.test.ts`, the plugin's `qdrant-operations.test.ts` and `vector-tools.test.ts`, and one integration file, `kb-concurrent-ingest`.
- Docs: `docs/knowledge-ingestion-architecture.md` and `docs/troubleshooting.md` (the known-limitation entries for #246 are replaced by the guard and its residual limits).
- Interfaces: `vector_store` gets one optional input and one extra result field when it is used (additive). The error envelope of the ingest endpoints gains two codes. Nothing else changes.
- Operations: the plugin and the server must be deployed at the same version (the chart does this). A server newer than its plugin fails ingests closed with a message naming the cause. Correctness of the guard relies on the plugin being the single process through which all ingests write (the chart pins it to one replica); see design D5.
