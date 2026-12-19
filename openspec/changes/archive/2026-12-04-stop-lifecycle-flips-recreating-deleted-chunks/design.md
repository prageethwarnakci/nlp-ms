## Context

See proposal.md for the motivation (GitHub issue #278). Line numbers are from `main` at `f6da3ba2` and were read, not run, except where a run or a measurement is stated.

**The flip.** The ingest cutover (`src/core/knowledge-ingestion.ts:1013` `runCutover`), `rollback` (`src/tools/manage-knowledge.ts:958`, flips at `:1021` and `:1023`) and the cutover reconciler (`src/core/knowledge-cutover-reconciler.ts:222` `retirePlannedChunks`) flip chunks through one function, `setChunksLifecycleState` (`src/core/knowledge-ingestion.ts:249`). For each chunk it calls `vector_get` (`:260`) only to obtain the vector, then `vector_store` (`:273`) with that vector and `{ ...chunk.payload, lifecycleState }`: an upsert, which Qdrant applies by creating the point when it does not exist. Since #274 the write carries the per-uri guard (`vector_store { guard: { key, token } }`), which refuses a write once another *guarded* write of the uri happened since the read.

**The deletes.** None of them goes through the guard, and none is a lifecycle operation:
- `deleteByUri` of the `manageKnowledge` tool: `deleteChunksByUri` (`src/tools/manage-knowledge.ts:702`) reads the uri with a plain `vector_query` (`:708`) and deletes each point with `vector_delete` (`:765`);
- `deleteChunksByUri` of the ingest core (`src/core/knowledge-ingestion.ts:193`, `vector_delete` at `:207`), used by `deleteKnowledgeByUri` and by the git-sync worker to delete a document no longer in its repository (`src/jobs/knowledge-git-sync-worker.ts:179`);
- the REST delete and re-ingest of a source (`src/interfaces/rest-api.ts:858` `deleteChunksBySourceIdentifier`, `:918` `handleDeleteKnowledgeSource`): by a `metadata.sourceIdentifier` filter, so many uris at once;
- `deleteAll` (`src/tools/manage-knowledge.ts:1133`, `vector_delete_all`): a filter delete of the whole collection, with no uri at all;
- an ingest's removal of its own partly written version (`src/core/knowledge-ingestion.ts:835`).

So the guard of #274 does not order a delete against a flip (checked: no delete path reads with `guard` or writes with it, and `vector_delete` has no guard input), which is why #274 left this gap (its design, Non-Goals and Open Question 3).

**What goes wrong, reproduced.** `tests/unit/core/knowledge-lifecycle-delete-interleavings.test.ts` drives the real ingest, the real `rollback`, `deleteByUri` and `deleteAll` operations of the `manageKnowledge` tool, the real `deleteKnowledgeByUri`, the real reconciler and the real `setChunksLifecycleState` against the stateful plugin fake (`tests/unit/core/_helpers/knowledge-store-fake.ts`, extended). Each case holds the plugin call that writes the flipped chunk, whichever tool that is, runs the delete to completion, then releases the write. On `main` (`f6da3ba2`) all 8 cases fail; the end states observed:

| # | Interleaving | End state on `main` |
|---|---|---|
| C1 | Ingest of version 2; its cutover has read version 1's chunk and is about to retire it; `deleteByUri` runs | Ingest: success. **Version 1's chunk recreated, retired**: the deleted document reappears in `listVersions` and a rollback can reactivate a partial version 1 |
| R1 | `rollback` to 1 (two chunks) is about to activate chunk 0 of version 1; `deleteByUri` runs | **Chunk 0 of version 1 recreated, active**: deleted content searchable again. Rollback: `Rollback operation failed` ("Failed to fetch existing embedding", from chunk 1) |
| R2 | `rollback` to 1 has activated version 1 and is about to retire version 2; `deleteByUri` runs | Rollback: success. **Version 2's chunk recreated, retired** |
| X1 | The reconciler is about to retire version 1 of a stuck uri; `deleteByUri` runs | **Version 1's chunk recreated, retired**, and the run reports `failed`, `no-active-version` (the CronJob fails) |
| G1 | C1 with the git-sync worker's delete (`deleteKnowledgeByUri`), the cutover between its two retires | **Chunk 1 of version 1 recreated, retired** |
| A1 | R1 with `deleteAll` | **Chunk 0 of version 1 recreated, active**; rollback fails |
| C2 | C1 with two lower chunks, one deleted under the cutover by another writer | The deleted chunk recreated, retired |
| X2 | X1 with two chunks, the second deleted under the reconciler | The deleted chunk recreated; reported as retired (`chunksRetired: 2`), run `converged` |

**What Qdrant v1.15.5 does (measured, 2026-12-03).** A throwaway `qdrant/qdrant:v1.15.5` container (version `1.15.5`, commit `48203e41`), driven with its REST API and through the plugin's locked client `@qdrant/js-client-rest` 1.18.0 on Node 22.23.3; the container was removed afterwards. #274 measured set payload (`POST /points/payload`) by a missing id (M3c, HTTP 404, nothing created); these measure overwrite payload (`PUT /points/payload`), which replaces the whole payload:

| | Request | Result |
|---|---|---|
| N1 | Overwrite payload by id of an existing point | HTTP 200; the payload is replaced whole (a key not sent is gone); the vector is unchanged |
| N2 | The same for an id that never existed | HTTP 404 `Not found: No point with id 2 found`; nothing created |
| N3 | The same for a point that was deleted | HTTP 404, same text; nothing recreated |
| N4 | N2 through the js-client | Throws an error with `status: 404`, `statusText: "Not Found"`, `message: "Not Found"`, `data.status.error` the text above; an existing point answers `{ operation_id, status: "completed" }` |
| N5 | Overwrite payload in a collection that does not exist | HTTP 404 `Not found: Collection \`nope\` doesn't exist!` (the js-client: `status: 404`) |
| N6 | 300 rounds: a fresh point, then a delete and a write of it sent at the same moment (alternating which is sent first) | **Upsert: the point is present after both in 147 of 300 rounds** (recreated whenever the delete applied first). **Overwrite payload: present in 0 of 300**; 176 writes answered 404 |
| N7 | Two overwrites of a missing id, then an upsert | The overwrites answer 404 and the upsert gets `operation_id: 3` after an upsert with `0`: a 404'd update consumes an operation id, so Qdrant checks that the point exists when it applies the update, in the order of its write log, the same order its deletes are applied in |

So Qdrant itself offers the precondition this needs: "update the point only if it exists", decided per point when the write is applied, ordered against every delete whoever sends it, and holding across any number of plugin processes.

## Goals / Non-Goals

**Goals:**
- A lifecycle flip never creates a point. A chunk deleted after a flip read it stays deleted, whoever deleted it (any of the five paths above, another client, an older server) and whichever plugin process served either call.
- Each flip caller reports the outcome a serial order of the flip and the delete would give: a deleted chunk is neither "retired" nor "could not be retired"; a rollback whose target was deleted says the version does not exist; the reconciler does not fail its run over a deleted uri.
- The plugin change is additive and ships plugin-first. A caller that does not use it is byte-for-byte unchanged. A newer server against an older plugin never makes a write that can create a point (it fails safe), and says why.
- #274's guard keeps its semantics on every flip.

**Non-Goals:**
- Changing any delete path, or ordering deletes against flips beyond "a flip never recreates" (a flip that writes a chunk the delete has not reached yet is fine: the delete removes it afterwards).
- An ingest that stores a new version while the uri is being deleted (its new chunks are not in the delete's read, so they survive: the serial order "delete, then ingest"). Unchanged.
- What the flips retire or activate, `rollback`'s completeness rules, the reconciler's retire-only contract, the per-uri read cap (`URI_QUERY_LIMIT`), retention (#264).
- Any REST path, request body, success response, MCP tool schema, chart value or Qdrant version change.

## Decisions

### D1: The flip writes with "update only if it exists", not an upsert

The alternatives, against the reproduced cases and the five delete paths:

| | Closes C1 to X2 | Covers every delete path (incl. `deleteAll`, by-source, other clients) | Holds across plugin processes | New server + old plugin never recreates | Change |
|---|---|---|---|---|---|
| **A. Payload-only update by id (chosen)**: Qdrant's overwrite payload, which answers 404 for a missing point and creates nothing (N2, N3, N6) | **Yes** | **Yes**: the check is Qdrant's, at apply time (N7) | **Yes** | **Yes**, with a new tool (D2) | One plugin tool; the flip makes one call per chunk instead of two |
| B. Deletes through #274's guard: every delete reads with `guard` and deletes with a new guarded `vector_delete` that replaces the uri's token, so a flip planned before it is refused | Only for deletes that use it | **No**: five call sites to change; by-source deletes span many uris; `deleteAll` has no uri (it would have to replace every key's token); an older server's or another client's delete is not covered | **No** (#274 D6: the tokens are in one plugin process) | **No**: an older plugin cannot replace a token on delete, and its flip is an upsert | A new guarded input on `vector_delete`, five call sites |
| C. A and B together | Yes | Yes (by A) | Yes (by A) | Yes (by A) | Both |
| D. An `ifExists` option on `vector_store`, as a check then an upsert under a per-point lock in the plugin | Only against deletes that take the same lock | **No**: `vector_delete_all` and by-source deletes are filter deletes, and other processes do not take the lock | No | **No**: an older plugin ignores the option and upserts (D2) | An option and a lock |
| E. Upsert with Qdrant's `update_filter` (`has_id`) | **No**: for a missing id the point is inserted (#274, M1c) | n/a | n/a | n/a | n/a |
| F. Tombstones: a delete marks points deleted instead of removing them | Yes | Only for deletes changed to mark | Yes | No | Every delete path, every read filter, storage, a sweeper |
| G. Re-read after the flip and delete a point the flip recreated | **No**: the recreated chunk is searchable until then, and the check cannot tell a recreated point from a re-ingested one | n/a | n/a | n/a | n/a |

- **B** is the option issue #278 suggested checking ("it may be the smaller change if the guard already covers the uri"). It does not: no delete path goes through the guard (Context), and making them do so is five call sites, two of which have no single uri, and still leaves every delete outside this server, the overlap of two plugin processes and an older plugin uncovered.
- **C** adds nothing to A's end state. Once a flip never creates, a flip racing a delete can only write a point that still exists, and the delete then removes every point it read, so the end state is the delete's either way; B would only make the flip learn of the delete one write earlier.
- **A** is the smallest change that closes every case, and it is the one guarantee in this area that does not stop at one plugin process.

**Why overwrite payload, not set payload.** The flip writes the payload it read with `lifecycleState` changed. Overwrite (N1) stores exactly what the upsert stored (the same payload, the same vector, which an upsert rewrote with the value `vector_get` had just read), so a flip's stored result is unchanged. Set payload merges keys; nothing else writes other keys of a stored chunk (chunk ids carry the claimed version, #255 D1), so it would store the same today, but overwrite does not depend on that. The vector is no longer read: `vector_get` is dropped from the flip, which halves its plugin calls and stops sending every chunk's vector to the server.

### D2: A new plugin tool, not an option on `vector_store`

An option on `vector_store` (`ifExists`) is ignored by every released plugin: its handler reads only the inputs it knows (`packages/agentic-tools/src/tools/vector.ts`, `vectorStore`), so an older plugin upserts, which is exactly the recreation a newer server must never cause through an older plugin. The one option-shaped way around that (send no `embedding`, so an older plugin's required-`embedding` check refuses the call) depends on an incidental validation and answers with an `embedding` error the server cannot tell from a real failure. A new tool name is refused by every plugin ever released before any handler runs: `handleInvoke` answers `{ success: false, error: { code: 'UNKNOWN_TOOL' } }` when the name is not in `TOOL_HANDLERS` (`packages/agentic-tools/src/hooks/invoke.ts:23-36`, unchanged since PRD #343). Nothing executes, and the code names the cause. Plugin tools are internal to the server, not MCP tools (`src/interfaces/mcp.ts:385-390` logs them as available internally), so no MCP schema changes; the plugin's exact tool-set test (`packages/agentic-tools/tests/unit/tools.test.ts:22`, "the tools with real callers in nlp-ms, no more") gains the one entry deliberately, since the tool has a caller.

**`vector_update_payload`:**
- **Input.** `collection`, `id`, `payload` (an object, the whole new payload), and optional `guard: { key, token }`. `collection`, `id` and `payload` are required; `payload` that is not a plain object, and a `guard` of the wrong shape, are tool errors that call nothing (never ignored: ignoring a `guard` would turn a guarded write into an unconditional one, #274 D2).
- **Write.** Qdrant overwrite payload of `points: [id]`, `wait: true`. The vector is not touched.
- **Answer.** `{ id, updated: true }` when the point existed and its payload was replaced; `{ id, updated: false }` when Qdrant answers 404 (no point with the id, or no collection: either way no such point, and nothing was created, N2, N3, N5). Any other failure is a tool error carrying Qdrant's message (with a timeout the update may have been applied, to an existing point only).
- **Guard.** The same per-key lock and tokens as `vector_store`'s guard (`getWriteGuard()`, keys scoped by collection), so a guarded `vector_store` and a guarded update of one key are ordered against each other and invalidate each other's tokens. A token that is not current: `{ id, updated: false, refused: true }`, Qdrant is not called. A current token: the update is made and the key gets a new token whatever Qdrant answers (updated, 404, or a failure, as `storeGuarded` replaces it in a `finally`, `packages/agentic-tools/src/qdrant/operations.ts:240-262`), and the answer carries it as `guardToken`. A 404 replaces the token too: the uri was changed under every holder of the old token (a delete), and "a call that passed the check replaces the token" is one rule.
- **Where.** `updatePayload` and `updatePayloadGuarded` in `operations.ts` beside `store` / `storeGuarded` (both unchanged); validation in `vector.ts`; the 404 is recognised by the js-client's `status` (N4), not by message text.

### D3: How the server flips

`setChunksLifecycleState` calls `vector_update_payload` once per chunk, with the guard as before, and reads the answer:
- `updated: true`: flipped; with a guard, `guard.token` becomes the answer's `guardToken` (as with #274's `stored: true`).
- `refused: true`: `LifecycleWriteConflictError`, as for #274's `stored: false`.
- `updated: false` (not refused): **the chunk no longer exists; nothing is written.** For `retired` that is the flip's goal (a deleted chunk is not active): the chunk is listed in the result's `missing`, is not counted as not updated, and is logged at info with the `requestId` and chunk id. For `active` (only `rollback` activates) the version being activated is no longer whole: `LifecycleChunkMissingError` is thrown before any later chunk is written.
- `UNKNOWN_TOOL`: `LifecyclePayloadUpdateUnsupportedError`; nothing was written.
- A guarded answer with neither `refused: true` nor a `guardToken`: `LifecycleGuardUnsupportedError` (the update was made without the guard; #274's meaning, unchanged). No released plugin answers this way; the handling stays as a defence.
- Any other failure: as before (thrown with `throwOnFailure`, otherwise counted and logged).

The three new outcomes always propagate, in both modes, like #274's two errors. The function now returns `{ notUpdated, missing }` (it returned the count; its three callers are all in this change).

The callers:
- **`rollback`**: `LifecycleChunkMissingError` is handled like a refusal: read the uri again and restore again, within the existing 5 attempts. After the re-read, the existing validation answers `Version N does not exist for this URI` when the target is gone (R1, A1: the serial order "delete, then rollback"); a retire of a deleted chunk is skipped (R2: "rollback, then delete"). When the re-read finds the target only partly gone (a delete still running deletes one point at a time), the rollback does not activate the rest and report success: once a target chunk was found deleted, a target that is not complete (`isVersionComplete`) answers `Version N does not exist whole for this URI any more`, saying whether anything was written (review CR-002; REST maps "does not exist" to HTTP 404 `VERSION_NOT_FOUND`). Rollback's completeness rules are otherwise unchanged: a rollback that found no chunk deleted does not check completeness, as before. `LifecyclePayloadUpdateUnsupportedError`: a controlled error that names the plugin as older than the server; it says nothing was written when no write of the rollback was made (the guard token is still the one its first read returned), and that it may be partly applied otherwise (the plugin was replaced during the rollback).
- **Ingest cutover**: deleted chunks are skipped and not counted in `chunksNotRetired` (C1, G1, C2). A fresh read without a guard token means a plugin older than the guard, so older than this tool: the cutover writes no flip, logs one warning naming the cause, and its decision stands with every flip not made (`chunksNotRetired`, or `retired: false` when superseded). The same happens on `LifecyclePayloadUpdateUnsupportedError` (a plugin with the guard but not the tool, or the overlap of a rolling update). #274's unguarded fallback for a read without a token is removed: the only write an older plugin has is the upsert this change exists to stop. Kept: a failed fresh read falls back to the start-of-ingest read, unguarded (the update cannot create a point, guarded or not), and a write the plugin made without the guard continues unguarded.
- **Reconciler**: a chunk found deleted stops the run, `changed-concurrently` (the uri changed under it; the next run decides), and is counted neither as retired nor as not retired (X1, X2). `LifecyclePayloadUpdateUnsupportedError` stops it as `unguarded-plugin`, nothing counted. The `no-active-version` post-check stays (`:338`); a uri left with no point at all is not that failure (`after.length > 0`), and neither is one whose winner has no chunk left: a flip never removes a point, so a delete removed it (a delete still running, which deleted the winner before the lower chunk the reconciler retired), and the run reports `changed-concurrently` with a warning (review CR-001).

### D4: Deploy skew, in both directions

- **Newer plugin, older server.** The older server never calls `vector_update_payload`; its flips use `vector_get` and `vector_store`, whose answers do not change. For the length of the skew its flips can still recreate a chunk deleted under them (today's behavior for that pair).
- **Newer server, older plugin.** Every flip is a call to a tool the plugin does not have: `UNKNOWN_TOOL`, nothing runs, so nothing is recreated. `rollback` returns a controlled error naming the cause, with nothing written (against a plugin older than the guard it already fails at the read, as since #274); the reconciler skips the uri (`unguarded-plugin`, exit 0, nothing written); the ingest cutover stores its version, retires nothing, warns once and returns its usual success: two versions stay active (search returns both) until the plugin is updated and the reconciler, or the next ingest of the uri, retires the lower one. This is a change from #274, whose cutover fell back to unguarded upserts against an older plugin; it is the cost of "never recreate" (the dispatch's requirement for this direction): an older plugin has no write that cannot create a point. Two active versions are transient, logged and repaired by an existing component; a recreated chunk is permanent and silent (the delete has already reported success, and the reconciler only retires).
- **The plugin replaced by an older one during an operation** (a rolling update): the next flip gets `UNKNOWN_TOOL`: the rollback stops with an error that says it may be partly applied, the reconciler stops (`unguarded-plugin`), the cutover stops flipping. Nothing is recreated.
- **Order.** Plugin first, as #255 D6, #268 D4 and #274 D5; the chart deploys both at one version. Rollback of this change: reverting the server restores the `vector_get` + `vector_store` flip of #274; reverting the plugin makes a newer server behave as with an older plugin, above. Nothing is stored differently: nothing to migrate.

### D5: What the guarantee rests on

The existence check is Qdrant's, made when it applies the update in its write-log order (N7), so it holds against every delete, from any process, through any plugin pod, and needs no state in the plugin. #274's guard is unchanged and keeps its one-process limit (#274 D6) for ordering lifecycle operations against each other.

### D6: Rejected detail: keeping `vector_get`

The flip could keep calling `vector_get` first, which would keep the call sequence older tests gate on. It is not kept: its only use was the vector for the upsert; with a payload-only write it is a second plugin call and a vector transfer per chunk for nothing, and a "does it exist" pre-check would be a read-then-write window of its own, while the update answers that question atomically.

### D7: Tests

- **Delete interleavings** (`tests/unit/core/knowledge-lifecycle-delete-interleavings.test.ts`, new, the stateful fake): the eight cases of Context, RED on `main` as recorded, GREEN after; plus the older plugin for each caller (`payloadUpdates('unknown-tool')`: a plugin with the guard but without the tool, and `guards('none')`), a plugin replaced during a rollback, the guard still refusing a stale update, a flip that writes only the payload (the vector kept, no `vector_get`, no `vector_store`), and a cutover whose fresh read has no guard token while its writes would reach a newer pod (it writes no flip: an unguarded flip would be #263's race).
- **The fake** learns the tool as the plugin implements it: an update of an existing point replaces its payload and is recorded as a write (`via: 'vector_update_payload'`); a missing point answers `updated: false` and is recorded in `missingUpdates`; the guard as `vector_store`'s, refusal `{ updated: false, refused: true }`, a new token whenever the token was current; `UNKNOWN_TOOL` under `guards('none')`, for the writes of `guards('reads-only')` and under `payloadUpdates('unknown-tool')`; `payloadUpdates('ignores-guard')` for the defence path; `vector_delete_all` and `collection_stats` for `deleteAll`; a gate over several tools.
- **Existing tests.** Every KB unit file that gates on, fails or asserts the flip's old calls (`vector_get`, `vector_store` for a flip) moves to `vector_update_payload` with the same assertion; the plugin fakes of `knowledge-ingestion.test.ts`, `knowledge-ingestion-concurrent-version.test.ts` and `knowledge-ingestion-version-claim.test.ts` learn to answer it (and a guarded read with a token) as a current plugin does. #274's older-plugin cases in `knowledge-lifecycle-interleavings.test.ts` and the reconciler's `no-active-version` case change on purpose: against an older plugin the cutover now retires nothing and the rollback and reconciler write nothing (D4); the `no-active-version` failure is reached through `payloadUpdates('ignores-guard')`. Each such edit is listed in tasks.md.
- **Plugin** (`packages/agentic-tools/tests/unit/`): `vector-tools.test.ts` (operations mocked): the tool calls `updatePayload` / `updatePayloadGuarded` and answers `{ id, updated }`, `{ id, updated, guardToken }`, `{ id, updated: false, refused: true }`; each wrong input is a tool error that calls nothing; the schema declares the inputs; no other tool's definition changes. `qdrant-operations.test.ts` (client mocked): overwrite payload of `points: [id]` with `wait: true`; a 404 (point or collection) answers `false`; another failure throws; guarded: a current token updates and replaces it, a stale one calls nothing, a 404 and a failure replace it too, and a guarded update and a guarded `vector_store` of one key share the lock and tokens. `tools.test.ts`: the tool set gains `vector_update_payload`. Each rule mutation-checked.
- **No integration test.** The interleavings need a gate between two plugin calls of two operations, which a cluster test cannot place (#274 D7). The CI integration tests that run `rollback` and the cutover (`tests/integration/tools/manage-knowledge.test.ts`, `kb-concurrent-ingest.test.ts`) run every flip through the real plugin and Qdrant with the new tool, and the 404 behavior it relies on is measured above against the pinned Qdrant.

## Risks / Trade-offs

- [Risk] With the server deployed before the plugin, every ingest leaves its lower version active (D4). → Mitigation: plugin-first order (unchanged), the chart deploys both together; one warning per ingest names the cause; the reconciler retires the lower versions once the plugin is current; the ingest still succeeds and nothing is lost or recreated.
- [Risk] A rollback concurrent with a delete may now return `Version N does not exist` where it returned `Rollback operation failed`. → Mitigation: both are controlled errors (REST answers the first with HTTP 404 `VERSION_NOT_FOUND`, `src/interfaces/rest-api.ts:1986-1994`); the new one is accurate: the delete removed the version.
- [Risk] A rollback beside a delete that is still running may have activated part of its target before it finds a chunk deleted. → Mitigation: it then stops with an error that the version does not exist whole and may be partly applied, instead of reporting success (D3); the running delete removes the rest of what it read, and a failed delete is reported to its caller, who repeats it.
- [Risk] A 404 for a reason other than a missing point is read as "no such point". → Mitigation: Qdrant answers 404 on this endpoint only for a missing point or collection (N2, N3, N5); either way nothing was written or created, which is what the answer says.
- [Risk] The tool replaces the whole payload, so a caller that sends a partial payload loses keys. → Mitigation: the only caller sends the payload it read with one field changed (as the upsert did); the tool's description says the payload is replaced whole.
- [Risk] Changing requirements defined in unarchived changes (`make-kb-lifecycle-flips-conditional`, `reconcile-stuck-kb-cutover`). → Mitigation: both are merged and must be archived before this one; the deltas restate each modified requirement whole.
- [Risk] Existing tests edited to the new call could hide a regression. → Mitigation: each edit changes only the tool a gate, a failure injection or a fake answers, never an asserted end state, except the older-plugin cases that change on purpose (D4), listed in tasks.md.

## Migration Plan

No data migration, no new payload field, no chart change. Deploy the plugin first, then the server (the chart does both in one release). Rollback is a revert of either side (D4).

## Open Questions

None blocking. The owner may prefer, for the cutover against an older plugin, #274's fallback to unguarded upserts (keeping today's recreation window during the skew) over retiring nothing (D4); it is one branch in `runCutover`.
