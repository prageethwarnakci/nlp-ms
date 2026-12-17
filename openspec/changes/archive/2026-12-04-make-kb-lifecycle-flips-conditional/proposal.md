## Why

Every flip of a knowledge-base chunk between `active` and `retired` is an unconditional upsert of a payload read earlier, so the ingest cutover, `rollback` and the cutover reconciler can undo each other (GitHub issue #263; the reconciler's design D6 and Open Question 5, `openspec/changes/reconcile-stuck-kb-cutover/design.md`; review finding CR-001 on #262, left open). Reproduced deterministically for this change: a rollback beside the reconciler, beside the ingest cutover, or beside another rollback ends with **no active version**, a **partly visible** version, or **two** active versions, while every operation reports success (design, Context). The issue left the mechanism open; the #262 unit's claim that a per-point precondition is not enough was checked and holds: the chunk written wrongly is active and unchanged since it was read, and what changed is another version's chunks.

## What Changes

- **Plugin (additive):** the `agentic-tools` plugin gains a per-key optimistic write guard. `vector_query` takes an optional `guard` (a key; the server passes the uri) and then answers with a `guardToken` beside `data`. `vector_store` takes an optional `guard: { key, token }` and then stores the point only while that token is the key's current one: the answer is `stored: true` with the next `guardToken`, or `stored: false` and nothing written. The check and the write are one step under a per-key lock in the plugin process. Without `guard` both tools behave and answer exactly as today. A `guard` of the wrong shape, or combined with `offset` or `ifAbsent`, is a tool error.
- **All three lifecycle writers use it:** `rollback`, the ingest cutover and the reconciler read the uri with the guard and write each flip with its token, so a write is refused when another lifecycle operation has written the uri since the read. `rollback` and the cutover then read again and re-plan (at most 5 attempts); the reconciler stops (`changed-concurrently`) as today.
- **The ingest cutover stands down** when its own version was retired after it was stored (a rollback ran meanwhile) and another version is active: it retires the rest of its own chunks, touches no other version and returns the existing `INGEST_SUPERSEDED`. Today it retires the rollback's target and leaves no active version or a third of its own document.
- **Deploy skew is designed for:** against a plugin older than the server, `rollback` fails closed (an error naming the cause, nothing written), the reconciler skips the uri (`unguarded-plugin`), and the ingest cutover runs as today with a warning. An older server never sends `guard`, so a newer plugin changes nothing for it. Deploy order stays plugin-first.
- **The limit is stated:** the guard is atomic within one plugin process (the chart runs one replica), the same limit as #255's version claim; during a plugin rolling update a write that reaches the other pod is refused, not applied.
- Measured and recorded: what Qdrant v1.15.5 offers. It has a per-point conditional upsert (`update_filter`) and set-payload-by-filter, whose responses do not say whether the condition held, no multi-point transaction and no cross-point condition, and it silently ignores fields it does not know. No Qdrant change.
- Unchanged: every REST path, request body and success response, every MCP tool schema, the chart, what the reconciler retires and its retire-only contract, `rollback`'s meaning and response.

## Capabilities

### New Capabilities

- `vector-write-guard`: the optional `guard` of the plugin's `vector_query` and `vector_store`, its tokens, its refusal, what a caller that does not use it gets, and its one-process limit.

### Modified Capabilities

- `okf-document-lifecycle-versioning`: "A prior version can be restored without re-supplying document content" (rollback is guarded, repeats itself after losing a race, fails closed against an older plugin) and "Re-ingestion cutover retires only lower versions and never a higher one" (as modified by the unarchived change `guard-concurrent-kb-ingest-versions`: guarded, and the stand-down rule).
- `knowledge-ingest-concurrency` (from the unarchived change `guard-concurrent-kb-ingest-versions`): "The outcome of a concurrent ingest is a success or a controlled conflict, never a silent loss" gains the stand-down case of `INGEST_SUPERSEDED`.
- `knowledge-cutover-reconciliation` (from the unarchived change `reconcile-stuck-kb-cutover`): "A rollback or another cutover beside a reconciliation is not undone by it" loses its "not an atomic guarantee" residual and gains the `unguarded-plugin` skip.

Both unarchived changes are merged (#255, #262) and must be archived before this one.

## Impact

- Code: `packages/agentic-tools/src/qdrant/write-guard.ts` (new: per-key lock and tokens), `packages/agentic-tools/src/qdrant/operations.ts` (`queryGuarded`, `storeGuarded`; `query`, `store` unchanged), `packages/agentic-tools/src/tools/vector.ts` (`guard` on `vector_query` and `vector_store`), `packages/agentic-tools/src/tools/qdrant-base.ts` (optional `guardToken` on the result type); `src/core/knowledge-lifecycle-guard.ts` (new: the guard type and two typed errors), `src/core/knowledge-ingestion.ts` (`queryChunksByUriGuarded`, the guard in `setChunksLifecycleState`, the guarded cutover with the stand-down rule), `src/tools/manage-knowledge.ts` (guarded `rollback`), `src/core/knowledge-cutover-reconciler.ts` (guarded per-chunk re-check and write).
- Tests: `tests/unit/core/knowledge-lifecycle-interleavings.test.ts` (new) on `tests/unit/core/_helpers/knowledge-store-fake.ts` (learns the guard); `tests/unit/core/knowledge-cutover-reconciler.test.ts` (the two cases that pinned the residual); the plugin's `tests/unit/vector-tools.test.ts` and `tests/unit/qdrant-operations.test.ts`. No integration test (design D7).
- Docs: `docs/knowledge-ingestion-architecture.md`, `docs/troubleshooting.md`; changelog fragment `changelog.d/263-kb-lifecycle-flips-conditional.bugfix.md`.
- Interfaces: one optional input and one or two result fields on two plugin tools, opt-in. No REST, MCP schema or chart change. One more situation returns the existing `INGEST_SUPERSEDED` (HTTP 409).
- Operations: deploy the plugin first; either order is safe (design D5).
