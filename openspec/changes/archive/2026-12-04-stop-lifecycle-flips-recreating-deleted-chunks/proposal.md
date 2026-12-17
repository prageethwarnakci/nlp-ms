## Why

A knowledge-base lifecycle flip (the ingest cutover, `rollback`, the cutover reconciler) reads each chunk's vector with `vector_get` and writes the chunk back with an upsert (`vector_store`). An upsert creates the point when it does not exist, so a delete of the uri that lands between the flip's read and its write brings the deleted chunk back (GitHub issue #278; left out of scope by #263, PR #274, design Open Question 3, and the #262 Risks). Reproduced deterministically for this change: a `deleteByUri` beside a `rollback` leaves a deleted chunk **active** and searchable; beside the ingest cutover or the reconciler it leaves a deleted chunk stored as retired (it reappears in `listVersions`, and a rollback can reactivate it), and the reconciler then fails its run with `no-active-version`. Measured on Qdrant v1.15.5: 300 deletes sent at the same moment as an upsert of the same point left it present 147 times. #274's write guard does not close it because no delete goes through the guard (five delete paths, none guarded).

## What Changes

- **Plugin (additive):** a new tool `vector_update_payload` of the `agentic-tools` plugin replaces the payload of a point that exists, keeps its vector, and never creates a point: for a point (or collection) that does not exist, Qdrant answers 404 and the tool answers `updated: false` with nothing written. It takes #274's optional `guard: { key, token }` with the same lock and tokens as `vector_store`'s guard; a refused call answers `{ updated: false, refused: true }`. No existing tool changes.
- **All three lifecycle writers flip with it**, through `setChunksLifecycleState`, instead of `vector_get` plus `vector_store` (the vector is no longer read: one plugin call per chunk instead of two). A chunk that no longer exists is never written: a retire of it is "deleted, nothing to flip" (not a failure, not counted as retired); an activation of it (rollback) means the target version is no longer whole, so the rollback reads the uri again within its existing 5 attempts and, when the version is gone, returns the existing "Version N does not exist" error. The reconciler stops its run (`changed-concurrently`) when a chunk it was retiring is gone.
- **Deploy skew, fail safe:** every plugin released before this change answers the new tool with `UNKNOWN_TOOL` and runs nothing, so a newer server never recreates a point through an older plugin. Against such a plugin `rollback` fails closed (an error naming the cause, nothing written), the reconciler skips the uri (`unguarded-plugin`, nothing written), and the ingest cutover stores its version but retires nothing, with one warning: two versions stay active until the plugin is updated and the reconciler (or the next ingest) retires the lower one. This replaces #274's unguarded-cutover fallback, which an older plugin can only perform with an upsert that may recreate. An older server never calls the new tool, so a newer plugin changes nothing for it. Deploy order stays plugin-first.
- Measured and recorded: Qdrant v1.15.5's overwrite-payload by id answers 404 for a missing or deleted point and for a missing collection and creates nothing, keeps the vector, replaces the whole payload, and is applied in the order of Qdrant's write log (a 404'd update consumes an operation id); 300 concurrent delete-and-update rounds left the point present 0 times.
- Unchanged: every delete path, every existing plugin tool and its answers, what the flips retire or activate, the per-uri read cap, every REST path and body, every MCP tool schema, the chart, #274's guard semantics and its one-process limit.

## Capabilities

### New Capabilities

- `vector-payload-update`: the plugin's `vector_update_payload` tool: it updates only a point that exists, its answer, its optional guard, and how a wrong input is answered.

### Modified Capabilities

- `okf-document-lifecycle-versioning`: adds "A lifecycle flip never brings back a deleted chunk"; modifies "Re-ingestion cutover retires only lower versions and never a higher one" (as modified by the unarchived change `make-kb-lifecycle-flips-conditional`): against a plugin older than the server the cutover retires nothing instead of running unguarded, and a chunk deleted under it is not a chunk it could not retire.
- `knowledge-cutover-reconciliation` (from the unarchived change `reconcile-stuck-kb-cutover`, as modified by `make-kb-lifecycle-flips-conditional`): "A rollback or another cutover beside a reconciliation is not undone by it" gains the deleted-chunk stop and the older plugin that cannot make the update.

The unarchived changes (#255, #262, #268, #274) are merged and must be archived before this one.

## Impact

- Code: `packages/agentic-tools/src/tools/vector.ts` (`vector_update_payload`), `packages/agentic-tools/src/qdrant/operations.ts` (`updatePayload`, `updatePayloadGuarded`; nothing existing changed), `packages/agentic-tools/src/qdrant/types.ts`; `src/core/knowledge-lifecycle-guard.ts` (two typed errors and a message), `src/core/knowledge-ingestion.ts` (`setChunksLifecycleState`, the cutover), `src/tools/manage-knowledge.ts` (`rollback`), `src/core/knowledge-cutover-reconciler.ts`.
- Tests: `tests/unit/core/knowledge-lifecycle-delete-interleavings.test.ts` (new) on the stateful fake `tests/unit/core/_helpers/knowledge-store-fake.ts` (extended); existing KB unit tests whose plugin fakes or gates name the flip's old calls (`vector_get`, `vector_store`) move to the new call with the same assertions, and #274's older-plugin cases assert the new fail-safe outcome (design D7); the plugin's `vector-tools`, `qdrant-operations` and `tools` unit tests. No integration test (design D7).
- Docs: `docs/knowledge-ingestion-architecture.md`, `docs/troubleshooting.md`; changelog fragment `changelog.d/278-lifecycle-flips-never-recreate-deleted-chunks.bugfix.md`.
- Interfaces: one new internal plugin tool (plugin tools are not MCP tools). No REST, request body, success response or MCP schema change.
- Operations: deploy the plugin first, as before. With the server first, the cutover leaves two versions active until the plugin is updated, rollback answers an error naming the cause, and the reconciler skips; nothing is recreated and nothing is lost.
