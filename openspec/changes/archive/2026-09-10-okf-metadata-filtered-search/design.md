## Context

See `proposal.md` - Why for motivation. Relevant current state:

- `searchKnowledgeBase()` (`src/tools/manage-knowledge.ts:261-389`) accepts `{ query, limit?,
  uriFilter? }` and builds `filter = { must: [{ key: 'uri', match: { value: uriFilter } }] }` only
  when `uriFilter` is set (`manage-knowledge.ts:293-306`), passed to
  `invokePluginTool(PLUGIN_NAME, 'vector_search', { collection, embedding, limit, filter,
  scoreThreshold: 0 })`.
- The Qdrant client (`@qdrant/js-client-rest`, locked at `1.16.2` per `package-lock.json:1966-1968`
  — corrected from an earlier, unverified `1.18.0` citation caught in design review, CR-003) is
  expected to type `FieldCondition` with both `match` and `range` (`{ lt?, gt?, gte?, lte? }`) based
  on the untyped `Record<string, unknown>` filter parameter on `operations.ts`'s wrapper functions
  (`packages/agentic-tools/src/qdrant/types.ts:24`) placing no compile-time restriction on the shape.
  **Not yet independently verified against the actually-installed `1.16.2` client** (per CR-003's
  review, `node_modules` wasn't present to inspect at design time) — Task 2.3 now includes installing
  and inspecting the locked client's generated types (or a live Qdrant call in the targeted
  integration test, Task 3.1) as a concrete compatibility check before this assumption is relied on
  further.
- Milestone 3 already created keyword indexes on `domain`/`scope`/`service`/`trustLevel`/
  `lifecycleState` (`ensureOkfFieldIndexes`, `operations.ts:395-436`), but deliberately left
  `constraints` unindexed (`operations.ts:374-376`, `design.md` Decision 3 of the archived
  `okf-qdrant-payload-metadata` change) — range filters on `constraints.*` work, just without
  index-accelerated performance.
- Milestone 2's `FrontmatterParseError extends Error` (`src/core/frontmatter.ts:50`) is this
  codebase's existing precedent for a controlled, typed validation error distinct from a raw
  `Error`/library exception.
- No `lifecycleState: "retired"` documents exist in the KB today (lifecycle transitions are
  Milestone 6's job) — the default-exclusion behavior below has no observable effect until that
  milestone ships, but the contract needs to exist now so Milestone 6 doesn't have to revisit this
  capability's callers.

## Goals / Non-Goals

**Goals:**
- A single, typed filter shape usable identically from `searchKnowledgeBase()`'s internal callers and
  its external (`askQueries`) surface.
- Fail closed on anything unrecognized: no filter field or operator reaches Qdrant that wasn't
  explicitly validated first.

**Non-Goals:**
- OR/NOT composition, or any filter DSL beyond flat AND-of-predicates (see spec).
- Trust-level authorization (see proposal.md - explicitly deferred).
- Changing `constraints` indexing strategy (Milestone 3's decision stands).

## Decisions

### Decision 1: A typed `KnowledgeFilter` object, not a generic query-string DSL
Represent the filter as a plain TypeScript/Zod-validated object:
```ts
interface KnowledgeFilter {
  domain?: string | string[];
  scope?: string | string[];
  service?: string | string[];
  trustLevel?: string | string[];
  lifecycleState?: string | string[];
  constraints?: Record<string, { gte?: number; lte?: number; gt?: number; lt?: number }>;
}
```
**Why:** matches this repo's existing convention of typed, Zod-validated tool inputs (every schema
surveyed — `RESOLVE_INTENT_TOOL_INPUT_SCHEMA`, `KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA`,
`MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA` — is a flat Zod object, not a string DSL). It's also directly
enumerable for the "unknown field rejected" requirement (`.strict()` on the Zod object rejects any
key outside the five known fields, and a nested schema does the same for `constraints`' operator
keys).
**Alternative considered:** a Qdrant-shaped filter passed straight through from the caller (skip the
translation layer). Rejected — the PRD's own Non-Goals section rules out exposing Qdrant-native shape
as the public contract ("this PRD's structured-metadata work extends that same Qdrant-native approach
[internally]... only the embedding-provider layer needs to stay swappable" is about internals, not
about handing Qdrant's wire format to external callers); it would also make "reject unknown field"
impossible to enforce declaratively.

### Decision 2: A pure `buildOkfFilterClauses()` function translates `KnowledgeFilter` to Qdrant clauses
New function in `src/tools/manage-knowledge.ts` (co-located with the existing `uriFilter` → Qdrant
`must` clause logic it extends):
```ts
function buildOkfFilterClauses(filter: KnowledgeFilter): Record<string, unknown>[]
```
Returns an array of `FieldCondition`-shaped objects to append to the existing `must` array — for each
of `domain`/`scope`/`service`/`trustLevel`/`lifecycleState`: `{ key, match: { value } }` for a single
string, `{ key, match: { any: [...] } }` for an array; for each `constraints.<key>` entry: `{ key:
'constraints.<key>', range: { ...operators } }`.
**Why:** keeps the translation isolated and directly unit-testable (given a `KnowledgeFilter`, assert
the exact Qdrant clause array), without needing a live Qdrant instance.
**Alternative considered:** building the whole Qdrant filter object in one function including the
existing `uriFilter` logic. Rejected — `uriFilter` and the new structured filter are independent,
additive concerns; merging them risks an unrelated regression in `uriFilter` handling for a change
that shouldn't touch it.

### Decision 3: Validation happens before any clause-building, via a dedicated Zod schema
`KnowledgeFilterSchema` (Zod, `.strict()`) validates the raw caller input first; only a value that
already parsed successfully reaches `buildOkfFilterClauses()`. On failure, throw a new
`KnowledgeFilterValidationError extends Error` (mirroring `FrontmatterParseError`'s existing pattern)
before `searchKnowledgeBase()` makes any plugin-tool call.
**Why:** matches the PRD's requirement (and this capability's spec) that an invalid filter never
reaches the vector store — validating structurally with Zod before translation is the same shape as
Milestone 2's frontmatter validation gate.

### Decision 4: Default retired-exclusion is an implicit `must_not`, only when the caller didn't ask for `lifecycleState` explicitly
When `filter.lifecycleState` is undefined, `buildOkfFilterClauses()` (or its caller in
`searchKnowledgeBase()`) adds `{ key: 'lifecycleState', match: { value: 'retired' } }` to a `must_not`
array instead of `must`. When the caller explicitly sets `lifecycleState` (to anything, including
`"retired"`), no default is added — the explicit value is authoritative.
**Why:** satisfies the PRD's "a retired document does not appear in normal retrieval" success
criterion as a default-safe behavior, without requiring every caller to remember to exclude retired
documents themselves. Explicit opt-in (asking for `retired` directly) is a legitimate, deliberate use
case (e.g. an audit tool) and must not be silently overridden.
**Alternative considered:** always excluding retired regardless of an explicit filter. Rejected — it
would make `lifecycleState: "retired"` an impossible filter to express, contradicting the spec's own
"explicit filter overrides the default" scenario.

### Decision 5: `intent-resolution.ts`'s internal call sites gain filter *plumbing* only — no automatic domain-filter derivation in this milestone
**Revised after design review (CR-002).** The original draft of this decision assumed a
domain-filtered first pass at `intent-resolution.ts`'s two internal KB lookup call sites, with a
fallback to unfiltered search. Design review verified that assumption is false for both call sites:
- `kbSearchExecutor` (`intent-resolution.ts:~347-353`) receives only `{ query }` from an AI-driven
  tool call — no domain context is available to it at all.
- The four-way parallel search (`intent-resolution.ts:3172-3178`) is what *produces* the chunks that
  `buildDomainContexts`/`selectDomainContext` (`intent-resolution.ts:3186-3188`) derive `domainMatch`
  from — domain candidates don't exist until *after* this search already ran, so there is no
  pre-search domain signal to filter by.
Deriving a domain candidate ahead of these searches would require a new pre-classification step (e.g.
a lightweight first-pass classifier query, or a heuristic over the raw intent text) — a distinct
design problem in its own right, not something to invent as a side effect of this milestone's filter
mechanism.

**Further revised during implementation:** the plan above was to add an unused, unpopulated
`metadataFilter` pass-through parameter to both call sites as "plumbing." Implementation found that
premature: `kbSearchExecutor`'s only caller is the AI tool loop, whose `SEARCH_KB_TOOL.inputSchema`
exposes only `query` — there is no path for anything to populate a new parameter until the tool
schema itself is extended (a separate, larger decision: should the AI be allowed to choose
`lifecycleState`/`trustLevel` filter values unvalidated by anything but its own judgment? — not
answered here). And the four-way parallel search's enclosing function, `intentRegexResolution()`
(`intent-resolution.ts:3048`), is a heavily-used, already many-parametered exported function with
call sites across dozens of test files; adding an optional parameter nothing populates is
unnecessary surface area for zero behavioral benefit in this milestone.

**Conclusion: no production code change at either call site in this milestone.** Both remain exactly
as they are today; the filter capability lives at the `searchKnowledgeBase()` layer (Task 3), ready
for a real caller once one exists. Task 4 is a regression test only, confirming both call sites are
unaffected by Task 3's change (in particular, the default retired-exclusion `must_not` that Task 3
now applies to every search, including these two, per Decision 4). The `limit: 40` workaround
(`intent-resolution.ts:3154-3171`) is untouched.
**Follow-up (not part of this change):** a pre-classification-driven domain filter for these two call
sites — and, separately, whether/how the AI-facing `search_knowledge_base` tool should ever expose
filter control to the model — are legitimate future improvements, but need their own design doc
covering the classification mechanism, confidence/ambiguity handling, a fallback strategy, and (for
the AI-facing case) validation/authorization of AI-chosen filter values. Tracked as an explicit gap,
not silently dropped.

## Risks / Trade-offs

- **[Risk] A caller passes a well-formed but semantically-empty filter (e.g. `constraints: {}`) →
  [Mitigation]** Zod schema treats an empty `constraints` object as valid but a no-op (no clauses
  added) — not an error, since it's not malformed, just vacuous.
- **[Risk] `constraints.*` range queries are unindexed and could get slow as KB size grows →
  [Mitigation]** Accepted per Milestone 3's existing decision; current KB size doesn't warrant the
  indexing complexity yet. Revisit if `askQueries` latency SLOs are missed after this ships (no such
  SLO regression tooling exists yet — call out as a follow-up if it becomes a real problem, not
  something to build speculatively now).
- **[Risk] Multiple schema copies (MCP `askQueries` tool, `manage-knowledge` tool, the REST route's
  `KnowledgeAskBodySchema`, plus a now-removed, already-dead `KnowledgeAskRequestSchema` in
  `src/interfaces/schemas/knowledge.ts` — corrected in design review, CR-001: the REST route
  actually binds `KnowledgeAskBodySchema` at `src/interfaces/routes/index.ts:83-96`/`159-169`, not
  `KnowledgeAskRequestSchema`, which had zero importers and was dead, same pattern as the duplicate
  `searchKnowledgeBase()` removed in Task 3.3) drift out of sync over time → [Mitigation]** Not
  solved by this change (pre-existing structural duplication, out of scope to refactor beyond this
  capability) — implementation uses a single shared `KnowledgeFilterSchema` Zod object imported by
  `KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA`, `MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA`, and `KnowledgeAskBodySchema`
  alike, and the dead `KnowledgeAskRequestSchema` copy was removed alongside the dead
  `searchKnowledgeBase()` cleanup, so it doesn't linger as a never-validated copy. **Found during
  implementation:** `KnowledgeAskBodySchema` itself is documentation-only — it's never
  `.parse()`'d/`.safeParse()`'d against a live request (`rest-api.ts`'s `handleKnowledgeAsk`
  destructures the raw body directly); the actual shared REST+MCP runtime validation boundary for
  `metadataFilter` (and for `limit`/`query`, matching the pre-existing pattern) is
  `handleKnowledgeAskTool()` in `knowledge-ask.ts`. Updating `KnowledgeAskBodySchema` keeps the
  auto-generated OpenAPI spec accurate; it does not, and never did, enforce anything at request time.

## Migration Plan

No data migration — this is a query-side-only capability; no existing Qdrant payload or document
changes. Additive, optional schema fields on the three live tool/REST contracts — omitting the new
field preserves today's exact behavior for every existing caller. Rollback is a plain revert (no
data to unwind).

## Open Questions

None — the PRD's "Filter contract" open question is resolved by this design (Decisions 1-4); the
governance/authorization open question is formally deferred (see proposal.md), not left ambiguous.
