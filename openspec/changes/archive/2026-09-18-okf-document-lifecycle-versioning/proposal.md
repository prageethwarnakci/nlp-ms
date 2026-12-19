## Why

PRD #108's Qdrant payload already carries a `lifecycleState` field (`active`/`retired`, defaulted
from frontmatter — Milestone 3) and metadata-filtered search already excludes `retired` chunks from
default retrieval (Milestone 4). But nothing in production ever transitions that field: there is no
version concept, and re-ingesting an updated document (`src/core/knowledge-ingestion.ts:157-171,
235-283`) deletes the old chunks and writes new ones in two separate, non-atomic steps — a window
exists where a document has no complete active version, and there is no way to revert to a prior
version without a full re-ingest. This change closes that gap: it makes lifecycle state something
the system manages through an explicit version-supersession flow, not something a test-only helper
pokes directly into Qdrant (`tests/integration/tools/manage-knowledge.test.ts`'s
`setLifecycleStateByUri`, today the *only* thing that sets it outside of initial ingestion).

## What Changes

- Add a `version` (monotonically increasing integer per `uri`) and a `supersedesVersion` pointer to
  the existing Qdrant payload shape — no new storage backend; extends the same payload fields
  Milestone 3/4 already introduced (per PRD #108's non-goal: no vector-DB-portability abstraction
  layer).
- Re-ingesting an existing `uri` writes the new version's chunks first (`lifecycleState: "active"`,
  `version: N+1`), then flips the previous version's chunks to `lifecycleState: "retired"` only
  after the new version's write is confirmed complete — an ordered two-phase cutover, not the
  current delete-then-write sequence, so there is no window with zero active chunks for a `uri`
  that already has content.
- Existing points ingested before this change (no `version` field at all) are treated as version 1,
  `active` — a stated default, not an accidental gap left by "field absent."
- A rollback operation restores a specific prior version of a `uri` as the current active version
  (flips its chunks back to `active`, flips the currently-active version to `retired`) without
  requiring the caller to re-supply document content — addressing PRD #108's stated "how to revert
  to a prior version without a full re-ingest" open item.
- `manageKnowledge`'s tool surface gains lifecycle/version operations (list versions for a `uri`,
  rollback to a version) — exact shape defined in design.md.

## Capabilities

### New Capabilities
- `okf-document-lifecycle-versioning`: defines version numbering, the two-phase active/retired
  cutover on re-ingestion, the default treatment of pre-existing unversioned points, and the
  rollback-to-prior-version operation.

### Modified Capabilities
- None. `okf-metadata-filtered-search`'s existing "retired documents excluded from default
  retrieval" requirement is unaffected in behavior — `lifecycleState` is now set by the versioning
  flow described above rather than only by initial-ingestion frontmatter, but the filtering
  contract itself (what a search returns given a chunk's `lifecycleState`) does not change. The
  new cutover-window behavior (a `uri` briefly having more than one `active` version's chunks
  during re-ingestion) is a requirement of the new `okf-document-lifecycle-versioning` capability
  below, not a change to the search-filtering contract.

## Impact

- `src/core/knowledge-ingestion.ts` (`ingestKnowledgeDocument()`'s update path, lines ~157-283) —
  replace the delete-then-write sequence with the two-phase version-cutover write.
- `src/tools/manage-knowledge.ts` — new operation(s) for listing versions / rolling back, alongside
  the existing `ingest`/`search`/`deleteByUri`/`deleteAll` operations.
- Qdrant payload shape — two new fields (`version`, `supersedesVersion`) on every chunk; no schema
  migration mechanism exists in Qdrant itself, so this is additive (absent-field default applies to
  every point written before this change, per the default above).
- `docs/knowledge-ingestion-architecture.md` and the `im` submodule's `nlp-kb-README.md` — updated
  per PRD #108's Milestone 7 documentation requirement (this change's own doc updates cover its
  own slice; the milestone-spanning `nlp-kb-README.md` pass may still be tracked separately).
