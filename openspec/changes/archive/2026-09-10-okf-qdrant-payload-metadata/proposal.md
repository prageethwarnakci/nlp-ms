## Why

PRD #108's Milestones 1-2 (merged) parse and validate OKF frontmatter at ingestion time, but the
validated fields still only ever land inside the opaque, caller-merged `metadata` object in each
Qdrant chunk's payload (`src/core/knowledge-ingestion.ts`'s `payload.metadata: { ...(frontmatter ||
{}), ...(metadata || {}) }`) — the same "validated-then-discarded" problem PRD #43 flagged and this
PRD exists to fix. `uri` is the only frontmatter-adjacent field currently stored as a first-class,
top-level payload key that `searchKnowledgeBase()` can filter on directly. Milestone 4 (metadata-
filtered search) needs domain/scope/service/trust-level/lifecycle-state/constraints to be queryable
the same way `uri` already is — this change makes that true.

## What Changes

- `ingestKnowledgeDocument()`'s Qdrant payload gains first-class top-level fields — `domain`, `scope`,
  `service`, `trustLevel`, `lifecycleState`, `constraints` — populated from the already-validated
  `Frontmatter` object (Milestone 2), present only when frontmatter was present (frontmatter-less
  generic content stays schema-agnostic, per the existing spec boundary from Milestone 2).
- The existing merged `metadata` object is unchanged (still gets all frontmatter fields merged in,
  caller metadata still wins on collision) — this change is additive, not a restructuring, so nothing
  currently reading `payload.metadata.*` breaks.
- Qdrant keyword payload indexes are created for `domain`/`scope`/`trustLevel`/`lifecycleState` (and
  `service`, an array-of-strings field) via `createPayloadIndex()`, mirroring the existing
  `ensureTextIndex()` pattern in `packages/agentic-tools/src/qdrant/operations.ts`.
- `constraints` is stored as a nested object but **not** individually indexed per sub-field in this
  change (sub-field names are open-ended/extensible; per-field indexing is deferred to whichever of
  Milestone 4/5 actually needs a specific constraint queryable — see design.md).

## Capabilities

### New Capabilities
- `okf-payload-metadata`: structured, first-class Qdrant payload fields for validated OKF frontmatter
  (domain/scope/service/trust-level/lifecycle-state/constraints), queryable independent of the
  existing opaque `metadata` blob.

### Modified Capabilities
(none — no existing `openspec/specs/` capability covers this)

## Impact

- `src/core/knowledge-ingestion.ts` — `ingestKnowledgeDocument()`'s payload construction gains the new
  top-level fields; `SearchKnowledgeBaseInput`/`searchKnowledgeBase()` are unchanged in this milestone
  (that's Milestone 4's job — this milestone only makes the data storable/queryable, not yet exposed
  through a filter API).
- `packages/agentic-tools/src/qdrant/operations.ts` — new payload-index-creation calls alongside the
  existing text index.
- No MCP tool schema or REST API shape changes — this is a storage-layer change only.
