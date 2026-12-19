## Context

`ingestKnowledgeDocument()` (`src/core/knowledge-ingestion.ts:132-360`) currently handles
re-ingestion of an existing `uri` by calling `deleteChunksByUri()` first
(`knowledge-ingestion.ts:206`, which queries Qdrant by `uri` and deletes every matching point),
then chunking the new content and writing each new chunk via `vector_store`
(`knowledge-ingestion.ts:283-336`). This is delete-then-write, not atomic: a failure between the
delete and the last successful write leaves `uri` with zero active chunks.

Critically, chunk point IDs are **deterministic and version-oblivious** today:
`generateChunkId(uri, chunkIndex)` (`packages/agentic-tools/src/tools/knowledge.ts:68-70`) is
`uuidv5(`${uri}#${chunkIndex}`, ...)` — the same `uri` and `chunkIndex` always produce the same
Qdrant point ID, regardless of how many times the document has been re-ingested. `vector_store`
(`packages/agentic-tools/src/tools/vector.ts:108-160`) is a plain upsert-by-ID ("Upserts if
document with same ID exists"). This means writing a new version's chunks under the *current*
ID scheme would silently overwrite the previous version's points in place — there would be no
"previous version" left to either observe during a cutover window or roll back to. This is the
central fact this design has to work around, and the PRD's own text (which assumes "old chunks"
and "new chunks" can coexist momentarily) implicitly requires point IDs to become
version-aware.

`lifecycleState` already exists as a Qdrant payload field (`buildOkfPayloadFields()`,
`knowledge-ingestion.ts:122`, defaulted to `'active'`) and metadata-filtered search already
excludes `lifecycleState: "retired"` from default results (`okf-metadata-filtered-search` spec,
Milestone 4) — this design only needs to make the field's *transitions* real; the read-side
filtering behavior is unchanged (see proposal.md's Modified Capabilities: none).

No production code path sets `lifecycleState` today outside of initial-ingestion frontmatter —
the only thing that transitions it is a test-only helper
(`tests/integration/tools/manage-knowledge.test.ts:135`, `setLifecycleStateByUri`) that pokes
Qdrant's payload API directly via `kubectl exec`.

Per the user's confirmed decision, lifecycle/version state lives in Qdrant payload fields only —
no new Postgres table, consistent with PRD #108's stated non-goal of not building a vector-DB
portability/abstraction layer.

## Goals / Non-Goals

**Goals:**
- Make chunk point IDs version-aware so a re-ingestion's new points do not collide with (and
  silently destroy) the previous version's points before the cutover completes.
- Implement the two-phase write-then-retire cutover so a `uri` is never left with zero active
  chunks.
- Support listing a `uri`'s version history and rolling back to a specific prior version, both
  using only data already stored in Qdrant payloads (no external re-supply of content).
- Define the explicit default for pre-existing points with no `version`/`lifecycleState` field.

**Non-Goals:**
- Concurrent-writer safety (two simultaneous re-ingestions of the same `uri` racing each other) —
  this repo's existing ingestion path has no such guard today (a single git-sync worker or a
  single `manageKnowledge` caller drives ingestion; see `src/jobs/knowledge-git-sync-worker.ts`),
  and introducing one is out of scope for this change.
- Garbage-collecting old retired versions — every version's chunks persist indefinitely once
  written; a retention/pruning policy is a separate follow-up, not blocking this milestone's
  success criteria.
- Changing `deleteByUri`/`deleteAll` semantics (`src/tools/manage-knowledge.ts`) — those remain
  hard deletes, unrelated to the active/retired lifecycle this design adds for re-ingestion.

## Decisions

### 1. Chunk point IDs incorporate the version number
`generateChunkId(uri, chunkIndex)` becomes `generateChunkId(uri, chunkIndex, version)`, changing
the UUIDv5 seed from `${uri}#${chunkIndex}` to `${uri}#v${version}#${chunkIndex}`. This is the
change that makes everything else in this design possible: without it, a new version's
`vector_store` calls upsert onto the exact same point IDs as the previous version, destroying it
before any cutover logic can run.
**Alternative considered**: keep IDs version-oblivious and instead read the previous version's
full payloads into memory before overwriting, so a rollback could reconstruct them from an
in-memory/logged copy. Rejected — this reintroduces a second, ad hoc "source of truth" for prior
content outside Qdrant, exactly what the user's Qdrant-only decision was meant to avoid, and a
crash between "read old" and "write new" loses the rollback data with no recovery path.

### 2. Ingestion becomes version-aware: read current version, write `version+1`, then retire the old one
`ingestKnowledgeDocument()`'s update path (`knowledge-ingestion.ts:206` today) changes from
"delete all chunks for `uri`" to:
1. Query existing chunks for `uri` via the same `vector_query` call `deleteChunksByUri()` already
   uses (`knowledge-ingestion.ts:38-44`), to find the current active version number (default `1`
   if no chunk carries a `version` field — see Decision 4) and the set of point IDs currently
   `active`.
2. Chunk and embed the new content as today, but call `vector_store` with each point's ID
   generated at `version = currentActiveVersion + 1` and payload `lifecycleState: "active"`,
   `version: currentActiveVersion + 1`, `supersedesVersion: currentActiveVersion`.
3. Only after every new-version point has been stored successfully, flip every point found in
   step 1 to `lifecycleState: "retired"` via a payload-only update (no re-embedding needed — the
   vector is unchanged, only `lifecycleState` flips), reusing the same plugin-tool style as
   `vector_store` (a new, minimal `vector_update_payload`-style call, or `vector_store` re-invoked
   with the existing embedding + updated payload — implementer's call in tasks.md, no behavior
   difference).
4. If step 2 fails partway through, delete whatever new-version points were already written
   (their IDs are known — they were just generated) and leave step 1's points untouched. The
   document's first ingestion (no prior version) skips steps 1/3 entirely and behaves as today.
**Alternative considered**: write new-version points and retire old ones in a single Qdrant batch
call. Rejected — Qdrant's payload-update and point-upsert are already separate plugin tool calls
in this codebase (`vector_store` vs. no existing bulk-payload-update tool), and PRD #108's own
non-goal rules out adding vector-DB-specific batch/transaction abstractions beyond what's already
used. The two-step order (write success confirmed, then retire) is what actually satisfies the
"never a gap" requirement — a single call wouldn't strengthen the atomicity, since Qdrant itself
has no cross-point transaction guarantee this repo currently relies on elsewhere.

### 3. Rollback reuses the same version-flip mechanism as cutover, just in reverse
Rolling back `uri` to version `N-1` finds the target version's stored points (by `uri` + version
filter, via `vector_query`), flips them to `active`, and flips whatever version is currently
`active` to `retired` — no content re-supply, no re-embedding (the target version's vectors are
already stored). This is the same payload-flip operation Decision 2 step 3 introduces, just
applied to an existing older version rather than a freshly-ingested one.
**Alternative considered**: implement rollback as "re-ingest the old version's content," requiring
the caller to fetch and resubmit it. Rejected — this is exactly the "full re-ingest" PRD #108
explicitly says rollback must avoid, and the old version's content is already sitting in Qdrant
unchanged; re-embedding it would be wasted work and would also mint a *new* version number
instead of truly restoring the old one.

### 4. Explicit default for points with no `version`/`lifecycleState` field
A point with no `version` field is treated as `version: 1`; if it also lacks `lifecycleState`, as
`active`. This is evaluated at read time (version-listing, rollback-target lookup) wherever a
point's version/state is inspected — no backfill migration writes these defaults onto existing
points, since PRD #108 already established (Migration & Rollback, and this PRD's general
precedent) that a full re-ingestion of the existing corpus is out of scope.
**Alternative considered**: run a one-time backfill job that writes `version: 1, lifecycleState:
"active"` onto every existing point lacking them. Rejected as unnecessary — the read-time default
produces identical observable behavior with no migration step to design, run, or verify, and
PRD #108's Migration & Rollback section only requires a *documented* default, not a backfill.

## Risks / Trade-offs

- **[Risk] A crash between Decision 2's step 2 (new version written) and step 3 (old version
  retired) leaves two `active` versions of the same `uri` momentarily visible to search** →
  **Mitigation**: this is the explicitly accepted "brief window" scenario in the spec (see
  `okf-document-lifecycle-versioning` spec's "A brief window may have two active versions"
  scenario) rather than a data-loss risk — no chunks are lost or orphaned, worst case is transient
  duplicate/overlapping search results for that `uri` until step 3 completes or is retried. A
  future improvement could add a background reconciler that detects and finishes stuck cutovers,
  but that is not required for this milestone's stated success criteria.
- **[Risk] Version-encoding the chunk ID (Decision 1) means chunk count changes between versions
  don't leave orphaned old-index points from the new version's own write attempt** → **Mitigation**:
  since IDs are now scoped per-version, a new version's chunk 0..totalChunks-1 IDs never collide
  with a differently-chunked old version's IDs in the first place — there is no orphan risk on the
  new-version side. The old version's points (as many chunks as it originally had) are fully
  captured by the version-scoped `vector_query` filter in Decision 2 step 1/3, regardless of
  whether the new version has a different chunk count.
- **[Risk] Unbounded version growth for frequently re-ingested `uri`s (e.g. a `nlp-kb` file that
  changes on every commit) inflates Qdrant storage** → **Mitigation**: explicitly accepted per this
  design's Non-Goals (no pruning in this milestone); flagged here for a future retention-policy
  follow-up rather than silently ignored.

## Migration Plan

No migration step runs against existing data — see Decision 4. Deploying this change is additive
(new payload fields, a changed ID-generation seed for *newly written* points only); no existing
Qdrant point is modified, deleted, or reformatted by the deploy itself.
**Rollback of this change itself** (reverting the deploy, not the document-rollback feature): safe
at any point — pre-existing points are untouched, and any points written under the new
version-aware ID scheme remain valid, version-oblivious-looking points to code that predates this
change (it simply never queries or sets `version`/`supersedesVersion`, and continues to see
whatever `lifecycleState` those points carry).

## Open Questions

None — the two items PRD #108 flagged as blocking this milestone (default treatment of
pre-existing unversioned points; rollback-without-re-ingest) are resolved above (Decisions 3, 4).
