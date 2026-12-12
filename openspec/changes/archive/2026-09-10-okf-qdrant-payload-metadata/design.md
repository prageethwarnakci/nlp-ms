## Context

`src/core/knowledge-ingestion.ts`'s `ingestKnowledgeDocument()` (post Milestone 2) already has a
validated `Frontmatter | null` object in hand by the time it builds each chunk's Qdrant payload
(lines ~264-270 as of commit `6b7ae19c`):
```ts
const payload: Record<string, unknown> = {
  content: chunk.content,
  uri,
  metadata: { ...(frontmatter || {}), ...(metadata || {}) },
  checksum: chunk.checksum,
  ingestedAt,
  chunkIndex: chunk.chunkIndex,
  totalChunks: chunk.totalChunks,
  extractedPolicyIds: [],
};
```
Only `uri` is a first-class, indexed, directly-filterable top-level field today —
`deleteChunksByUri()`/`searchKnowledgeBase()`'s existing filter both construct `{ key: 'uri', match:
{ value: uri } }` against it. `packages/agentic-tools/src/qdrant/operations.ts`'s `ensureTextIndex()`
is the existing precedent for creating a Qdrant payload index (`client.createPayloadIndex(collection,
{ field_name, field_schema })`) alongside collection initialization.

## Goals / Non-Goals

**Goals:**
- Make domain/scope/service/trust-level/lifecycle-state/constraints real, indexed, top-level Qdrant
  payload fields — the exact field list PRD #108's own Milestone 3 bullet names — queryable the same
  way `uri` already is.
- Keep this purely additive: the existing `metadata` blob, and everything reading it today, is
  untouched.

**Non-Goals:**
- Exposing these fields through `searchKnowledgeBase()`/`askQueries`/`resolveIntent` as an actual
  filter API — that's Milestone 4, which also needs to resolve the "Filter contract" open question
  (predicate composition, mandatory-vs-overridable restrictions) this milestone doesn't touch.
- Per-sub-field indexing of `constraints` (e.g. a dedicated range index on `constraints.availability`)
  — deferred until a concrete filter need names a specific sub-field (Milestone 4/5's job).
- `okf-version` and `version` are deliberately **not** promoted to top-level fields here.
  `okf-version` is a schema-revision marker with no stated filtering need. `version` (per PRD #108's
  Schema Extension note: "not a new frontmatter field... this PRD's job is to make it a structured,
  ingestion-derived payload field") only gets real semantic content — an actual version counter tied
  to supersession — as part of Milestone 6's lifecycle/versioning machinery; adding a placeholder
  `version` field here with no versioning logic behind it would be worse than not having one.

## Decisions

### 1. New fields are top-level payload keys, camelCase, not nested under `metadata`

`domain`, `scope`, `service`, `trustLevel`, `lifecycleState`, `constraints` are added as siblings of
`uri`/`checksum`/`chunkIndex` — not as `metadata.domain` etc. Rationale: Qdrant's `must: [{ key, match
}]` filter shape (already used for `uri`) addresses top-level keys directly; nesting would force every
future filter-construction call (Milestone 4) to use dot-path key strings (`metadata.domain`) for no
benefit, since nothing needs these fields to also live inside the free-form `metadata` bag — they
already do, via the unchanged `metadata: { ...(frontmatter || {}), ... }` merge, so the data isn't
duplicated in meaning, just also promoted to where it's directly filterable.

camelCase (`trustLevel`, `lifecycleState`) rather than the frontmatter's own kebab-case
(`trust-level`, `lifecycle-state`) matches this payload's existing key convention
(`ingestedAt`, `chunkIndex`, `totalChunks`) — the frontmatter's OKF-convention kebab-case field names
stay exactly as authored inside `metadata`; only the new top-level payload keys get renamed to fit
this codebase's own naming convention. Alternative considered: keep kebab-case at the top level too,
matching the frontmatter verbatim — rejected for consistency with every other top-level payload key
already using camelCase.

### 2. Fields are only present when frontmatter was present

Matches the Milestone-2-established boundary (`openspec/specs/okf-frontmatter-schema/spec.md`'s
"Content with no frontmatter block is out of this schema's scope"
requirement): generic, non-OKF ingested content gets no `domain`/`scope`/etc. keys at all (not
`null`, simply absent), consistent with "this schema doesn't apply to it." A `Frontmatter` object
missing an individual field (e.g. no `constraints` declared) also just omits that key, matching
`Frontmatter`'s own optional-field shape.

### 3. Keyword indexes for the closed-set string fields; no index yet for `constraints`

`domain`, `scope`, `trustLevel`, `lifecycleState` get a Qdrant `keyword` payload index each (exact-
match filtering, matching their validated enum/string nature). `service` (a `string[]`) also gets a
`keyword` index — Qdrant's keyword index type supports array values natively (matches any element).
`constraints` stores its object value but gets no index in this change: Qdrant can still filter on
unindexed nested paths (e.g. `constraints.availability >= 0.99999`), just without the performance
benefit an index gives at scale — acceptable for this milestone's stated bar ("verified against real
ingested documents"), and premature to index specific sub-field names before Milestone 4/5 decides
which ones actually need to be queryable. Alternative considered: index every currently-known
constraint key (`availability`, `latencyMs`) preemptively — rejected as guessing at a decision that
belongs to the Filter Contract open question, not this milestone.

### 4. Index creation follows the existing `ensureTextIndex()` pattern, not a new mechanism

A new `ensureOkfFieldIndexes(collection)` function in `packages/agentic-tools/src/qdrant/
operations.ts`, called from `initializeCollection()` alongside the existing `ensureTextIndex()` call,
using the same `client.createPayloadIndex()` primitive and the same "check `payload_schema` first,
skip if already present" idempotency check. Alternative considered: a single combined index-creation
function — rejected to keep `ensureTextIndex()`'s existing, already-tested behavior untouched and the
new logic independently testable.

## Risks / Trade-offs

- **[Risk]** Adding 5-6 new indexed fields to every payload increases Qdrant storage/index overhead
  per point. **Mitigation**: this is the same class of overhead the existing `uri`/`searchText`
  fields already accept, and the KB corpus is small (17 documents as of Milestone 2); revisit if
  corpus size grows by orders of magnitude.
- **[Risk]** A caller-supplied `metadata` argument could theoretically collide with one of the new
  top-level key names (e.g. pass `metadata: { domain: 'something-else' }` to `ingestKnowledgeDocument()`
  directly). **Mitigation**: the new top-level fields are populated from `frontmatter` only, never
  from caller-supplied `metadata` — caller metadata continues to only affect the nested `metadata`
  object (where it already wins on collision, unchanged), not the new top-level fields. Document this
  explicitly in the field population code.

## Migration Plan

No backfill needed: existing chunks (ingested before this change) simply lack the new top-level keys
until re-ingested — Qdrant tolerates payload schema evolution across points in the same collection.
A `must`-filter query on a new field naturally excludes pre-change points that lack it, which is
correct default behavior (they were never validated against this schema either, consistent with
Milestone 2's KB backfill precedent). No rollback concern: reverting this change leaves the extra
payload keys as inert, unindexed data on any points ingested while it was active — harmless.

## Open Questions

None — this milestone has no genuinely deferred question; the two things that might look open
(exact filter API shape, per-constraint-key indexing) are explicitly Non-Goals scoped to Milestone 4,
not unresolved parts of this milestone's own scope.
