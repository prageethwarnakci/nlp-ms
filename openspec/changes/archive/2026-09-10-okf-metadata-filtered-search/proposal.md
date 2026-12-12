## Why

PRD #108 Milestones 1-3 (merged) parse, validate, and store OKF frontmatter as first-class,
independently-queryable Qdrant payload fields (`domain`, `scope`, `service`, `trustLevel`,
`lifecycleState`, `constraints`) — but nothing can actually query on them yet.
`searchKnowledgeBase()` (`src/tools/manage-knowledge.ts:261-389`) still supports exactly one filter,
exact-URI match, so a query like "authoritative RAN knowledge for URLLC" can only ever be answered by
vector similarity across chunk text, never by an actual `trustLevel: authoritative` structured
constraint. `intent-resolution.ts`'s own comment (`intent-resolution.ts:3154-3171`) already names
domain-scoped filtered retrieval as the durable fix for a known cross-domain KB pollution workaround
(a `limit` raised from 12 to 40) — this change is what makes that fix possible.

## What Changes

- `searchKnowledgeBase()` (`src/tools/manage-knowledge.ts:261-389` — the live implementation; the
  near-identical copy in `src/core/knowledge-ingestion.ts:377-435` is dead code with zero importers
  and is out of scope) gains a structured filter parameter alongside the existing `uriFilter`:
  exact/set-match on `domain`/`scope`/`service`/`trustLevel`/`lifecycleState` (all already
  keyword-indexed per Milestone 3's `ensureOkfFieldIndexes`), plus range operators
  (`gte`/`lte`/`gt`/`lt`) on `constraints.*` numeric fields (e.g. `constraints.availability >=
  0.99999`) — supported natively by Qdrant's `range` filter on unindexed nested payload paths, per
  Milestone 3's `design.md` Decision 3.
- Multiple predicates compose as an implicit AND (a single Qdrant `must` array) — no OR/NOT support
  in this milestone.
- An unknown or malformed filter field returns a controlled validation error before any Qdrant call,
  never a raw Qdrant error surfaced to the caller.
- `intent-resolution.ts`'s two internal KB lookup call sites (`~353`, `~3172-3178`) are **unchanged**
  by this milestone. **Revised after design review (CR-002), then further during implementation:**
  neither call site has a domain signal available before it searches, and neither has an actual
  caller that could populate an added filter parameter today (the AI tool loop's schema exposes only
  `query`; the four-way search's enclosing function is a heavily-used exported function that would
  gain an unused parameter for no behavioral benefit) — so no filter plumbing is added here, only a
  regression test confirming these call sites are unaffected by `searchKnowledgeBase()`'s change. The
  `limit: 40` workaround is untouched; a pre-classification-driven domain filter (and whether the
  AI-facing tool should ever expose filter control) is a follow-up with its own design, not built
  here.
- The public `askQueries` tool/REST contract gains an additive, optional structured filter field,
  threaded consistently through all three *live* schema copies:
  `KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA` (`src/tools/knowledge-ask.ts:36-40`),
  `MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA` (`src/tools/manage-knowledge.ts:40-78`), and
  `KnowledgeAskBodySchema` (`src/interfaces/routes/index.ts:83-96`, bound to the
  `POST /api/v1/nlp/queries` route at `routes/index.ts:159-169` — **corrected after design review,
  CR-001:** the originally-cited `KnowledgeAskRequestSchema`
  (`src/interfaces/schemas/knowledge.ts:131-135`) is not actually wired to the route; it has zero
  importers and is dead code, scheduled for removal alongside the dead `searchKnowledgeBase()` copy).
  Existing callers that omit the new field are unaffected.
- **Explicitly out of scope, deferred to a follow-up (not silently dropped):** trust-level/
  classification-based *authorization* enforcement. This repo's entire auth model today is one
  shared, fixed bearer token (`src/interfaces/bearer-auth.ts`) with no per-consumer identity or role
  concept — there is nothing to authorize against yet. The PRD's original "a consumer without
  authorization for a given trust-level cannot retrieve that document" success criterion needs a real
  identity/authz design first; this milestone ships the filter *mechanism* only. A `retired`
  `lifecycleState` is excluded from default retrieval results in this milestone (that part doesn't
  need authorization — it's a default filter, not access control), but no trust-level-based access
  restriction is enforced.
- Also out of scope: reranking (Milestone 5), lifecycle/versioning atomic cutover (Milestone 6).

## Capabilities

### New Capabilities
- `okf-metadata-filtered-search`: Defines the structured filter contract for `searchKnowledgeBase()`
  and its callers — accepted fields/operators, composition rules, validation/error behavior, and the
  default `lifecycleState` exclusion for retired documents.

### Modified Capabilities
(none — `okf-payload-metadata` from Milestone 3 defines the payload shape being filtered on; this
change only adds a query-side capability on top of it, it doesn't change that payload contract)

## Impact

- `src/tools/manage-knowledge.ts` — `searchKnowledgeBase()`, its options type, and
  `MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA`.
- `src/tools/intent-resolution.ts` — no production code change; a regression test only confirms its
  two internal KB lookup call sites are unaffected (see design.md Decision 5).
- `src/tools/knowledge-ask.ts` — `askQueries` MCP tool input schema, additive optional field.
- `src/interfaces/routes/index.ts` — `KnowledgeAskBodySchema` (the REST route's actual request
  contract), additive optional field; `/api/v1/nlp/queries` behavior unchanged for existing callers.
- `src/interfaces/schemas/knowledge.ts` — remove the dead, unwired `KnowledgeAskRequestSchema` copy
  (cleanup, alongside the dead `searchKnowledgeBase()` removal).
- `packages/agentic-tools/src/qdrant/operations.ts` — no index changes needed (Milestone 3 already
  indexed the exact-match fields; `constraints.*` range filters work unindexed).
- No changes to `src/interfaces/bearer-auth.ts` or any authorization path.
