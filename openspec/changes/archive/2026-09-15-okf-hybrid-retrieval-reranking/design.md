## Context

`searchKnowledgeBase()` (`src/tools/manage-knowledge.ts:271-397`) already combines a structured
OKF metadata filter with vector similarity in one Qdrant `vector_search` call (PRD #108
Milestone 4) and returns `KnowledgeSearchResultItem[]`, each with a `score` field populated
directly from Qdrant's cosine-similarity `score` (`manage-knowledge.ts:380-390`). There is no
reranking step today — results are returned in raw vector-similarity order.

Chunk embeddings are generated from `chunk.content` alone (`knowledge-ingestion.ts:290`,
`embeddingService.generateEmbedding(chunk.content)`) — body content after frontmatter has already
been split off (Milestone 1). No OKF field is folded into embedding input today.

The existing `AIProvider` abstraction (`src/core/ai-provider.interface.ts`) exposes
`sendMessage(message, operation?, evaluationContext?): Promise<AIResponse>` — free-text in,
free-text out. This repo already has a reusable pattern for getting structured data back from
free-text AI responses: `extractJsonArrayFromAIResponse()` (`src/core/platform-utils.ts:94`),
already used elsewhere for exactly this "ask the AI for a JSON array, parse it defensively"
shape. Reranking reuses that helper rather than inventing a new one.

See `proposal.md` for why this change is needed and its resolved reranking-approach/failure-mode
decisions (LLM-based via `AIProvider`, fail-open).

## Goals / Non-Goals

**Goals:**
- Rerank `searchKnowledgeBase()`'s existing candidate set against the original query, using the
  already-configured AI provider, with observable before/after scores.
- Fold a small, explicitly declared set of high-signal OKF fields into embedding input so vector
  similarity itself improves, independent of and prior to reranking.
- Fail open: any reranking failure returns the original vector-similarity-ordered results.

**Non-Goals:**
- Integrating a dedicated reranking model/API (Cohere Rerank, cross-encoder, etc.) — ruled out in
  the proposal's resolved decision; revisit only if LLM-based reranking proves inadequate in
  production.
- Retroactively re-embedding the existing KB corpus as part of this change (see Migration Plan —
  explicitly deferred, matching PRD #108's own precedent of not requiring full re-ingestion for
  a payload/embedding shape change).
- Streaming/incremental reranking, or reranking across paginated result sets beyond the existing
  `limit` parameter.
- BM25/keyword hybrid scoring — out of scope, unrelated to this change (`matchType: 'semantic'`
  stays as-is per the existing "Dense vector search only (BM25 deferred)" comment,
  `manage-knowledge.ts:383`).

## Decisions

### 1. Reranking runs inside `searchKnowledgeBase()`, after the existing Qdrant call, before mapping to `KnowledgeSearchResultItem[]`
Keeps both callers (`askQueries`, `resolveIntent`'s internal KB lookups) automatically covered
with zero call-site changes, matching how the Milestone 4 metadata filter was threaded through.
**Alternative considered**: reranking as a separate exported function callers opt into — rejected
because it would require both call sites to be updated and creates a real risk one path stays
un-reranked by omission, undermining the proposal's "applies uniformly" requirement.

**Superseded in part (2026-09-27, issue #145 / PR #146, owner decision):** `resolveIntent`'s AI
tool-loop lookup (`kbSearchExecutor`, `limit: 5`) now passes `rerank: false` and is deliberately
NOT reranked; `askQueries` and `manageKnowledge` search keep the reranked default. Why: on Copilot
gpt-5-mini reranking never once succeeded until #145 fixed the prompt (the model omitted
non-relevant candidates, so validation rejected every response), which means every
intent-resolution test that has ever passed in CI ran the tool loop on plain vector order. Once
reranking worked, each call cost 7-30s and the loop makes 3-4 per resolution, doubling resolve
latency (audit-trail-e2e's "resolve writes an audit row": 49s on run 35430880420 -> 124s on run
36286389531, past its 120s timeout). The opt-out preserves the ordering the resolve path has
always effectively had on this model; the relevance benefit of reranking 5 chunks that all go to
the model as one tool result was never demonstrated. Codex review CR-002 on PR #146 recorded the
objection (the model does consume order); the accepted trade-off is latency over an unproven
ordering benefit. The "applies uniformly" property now holds for the two user-facing KB callers
only. Revisit if a resolve-quality regression is ever traced to chunk order.

**`rerankScore` stays out of `askQueries`'s output — confirmed, permanent (2026-09-13).**
`askQueries` benefits from reranking internally (its `searchKnowledgeBase()` call is reranked
like any other, within the cap), but its `KnowledgeAskChunk` response type only ever forwards
`{content, uri, score}` and will continue to. Product decision, not a milestone-scoping
deferral: extending that output contract to add `rerankScore` was considered and explicitly
declined when Task 2.5 hit this gap during implementation. Consequence: reranking's effect on
`askQueries` responses is real but not independently observable/testable through that endpoint —
only `manageKnowledge`'s `search` operation / `GET /api/v1/knowledge` exposes `rerankScore`.

### 2. Reranking prompt asks for a JSON array of `{id, score}`, loaded via `loadPrompt()`, with an explicit, owned timeout
The prompt template lives at `prompts/knowledge-rerank.md` (Handlebars, `{{query}}` +
`{{#each candidates}}`), loaded through the existing `loadPrompt()` helper
(`src/core/shared-prompt-loader.ts`) — per this repo's "Never Hardcode AI Prompts" rule — rather
than building the prompt string inline in `manage-knowledge.ts`. It includes the original query
text and each candidate's `id` + `content` (truncated to a bounded length — see Risks), and asks
the model to return `[{id, score}]` with `score` in `[0, 1]` reflecting relevance to the query.
The response is parsed via the existing `extractJsonArrayFromAIResponse()` helper
(`src/core/platform-utils.ts:94`), already used elsewhere for exactly this "ask the AI for a JSON
array, parse it defensively" shape.

**Timeout (CR-002 fix)**: `AIProvider.sendMessage()` has no timeout/abort parameter of its own, so
the rerank helper wraps its call in `Promise.race([sendMessage(...), timeoutPromise])` against a
new `RERANK_TIMEOUT_MS` constant (default `5000`, a plain module-level constant next to
`RERANK_CANDIDATE_CAP` — not an environment variable, since this is an internal latency budget,
not a deployment-time tunable). If the timeout wins the race, the helper returns `null`
immediately (fail-open, per Decision 3) — the underlying `sendMessage()` call is not aborted (the
interface has no cancellation mechanism), it's simply no longer awaited by the caller, and its
eventual result (if any) is discarded. This is a real, acknowledged limitation (the AI provider
call itself keeps running server-side) but requires no interface change to `AIProvider` — see
Risks.

**Alternative considered**: asking the AI to return a reordered list of IDs only (no scores) —
rejected because it can't satisfy the "rerank score is observable and differs meaningfully from
vector-similarity score" success criterion.

### 3. `KnowledgeSearchResultItem` gains an optional `rerankScore: number` field; results are sorted by it when present; the parsed response is validated exactly, not just checked for ID presence
When reranking succeeds, chunks are sorted descending by `rerankScore`. When reranking fails
(fail-open), `rerankScore` is omitted entirely (not `null`, not a copy of `score`) and chunks stay
in their original vector-similarity order — so a caller can always tell, from the field's
presence, whether reranking actually ran for a given response.

**Exact validation (CR-003 fix)**: a parsed response is accepted only if it is a JSON array whose
entries' `id` values are exactly the candidate set passed into the prompt (Decision 5's capped
set) — no missing ID, no duplicate ID, no unknown ID — and every entry's `score` is a finite
JavaScript number (rejecting strings, `NaN`, `Infinity`) within `[0, 1]`. Any violation of this
(missing/duplicate/unknown ID, non-numeric or out-of-range score, unparseable response at all, AI
provider error, or timeout per Decision 2) is treated identically: the whole rerank call returns
`null`, and `searchKnowledgeBase()` falls back to the original vector-similarity-ordered
candidates with no `rerankScore` field set on any chunk. There is deliberately no partial-credit
path — a response covering 19 of 20 candidates correctly is still a full failure, not a
19-candidate reorder, because a caller has no way to distinguish "these 19 were deliberately
top-ranked" from "the 20th just got lost," and mixing ranked and unranked chunks in one response
without a way to tell them apart would be worse than clearly falling back to unranked.

**Alternative considered**: always populate `rerankScore` (falling back to the vector `score`
value on failure) — rejected because it would silently misrepresent an unranked result as ranked,
which the `okf-hybrid-reranking` spec's "Reranker times out" scenario explicitly rules out.
**Alternative considered** (raised in review): accept a response missing one or two IDs and treat
those as "no score, keep vector order" while scoring the rest — rejected in favor of the stricter
all-or-nothing rule above; kept once the response schema itself is exactly validated (this
decision), rather than loosened, because a mixed response is strictly harder for a caller to
reason about than a clean binary "was this reranked or not."

### 4. High-signal fields folded into embedding input: `domain`, `scope`, `service` — exactly the set the PRD's Goals section proposed
Prepended as a short plain-text prefix to `chunk.content` before calling
`embeddingService.generateEmbedding()`, e.g. `"domain: load-balancer; scope: internal; service:
load-balancing\n\n<body content>"`. Applied uniformly to every chunk of a document (all chunks of
one document share the same top-level OKF fields), not just chunk 0.
**Alternative considered**: also folding in `trust-level` and `lifecycle-state` — rejected because
neither is a *topical* signal (they describe governance/freshness state, not what the content is
about), so folding them into the embedding would bias similarity search toward documents that
merely share a trust/lifecycle state rather than actual subject matter. Both stay metadata-only,
consistent with the `okf-hybrid-reranking` spec's "field outside the declared set" scenario.

### 5. When `limit` exceeds `RERANK_CANDIDATE_CAP` (20), reranking is skipped entirely for that call — never a response that mixes reranked and un-reranked chunks, and never a caller-visible result-count reduction (revised after CR-001)
Verified every current caller's actual `limit` before settling this (an earlier draft of this
decision wrongly asserted no caller exceeds 20 — false: `intent-resolution.ts:3173-3177` calls
`searchKnowledgeBase()` with `limit: 40` for its internal entityAliases/spec-identity/serviceTypes
lookups). Those three 40-limit calls use synthetic, constructed keyword-soup query strings (not a
real user intent) and treat all 40 results as an equally-weighted candidate pool for downstream
pattern matching — not a "top result matters most" relevance-ranking consumer. Silently
truncating them to 20 (the original, review-rejected version of this decision) would have reduced
their recall for no benefit, since reranking against a synthetic query has no clear meaning for
that use case anyway.

So: when `limit <= RERANK_CANDIDATE_CAP` (covers `askQueries`' default of 20, `resolveIntent`'s
own direct KB lookup at `intent-resolution.ts:353` with `limit: 5`, and any caller not explicitly
requesting more), the full candidate set is reranked and every returned chunk gets a
`rerankScore` on success (or none do, on failure — Decision 3). When `limit >
RERANK_CANDIDATE_CAP`, reranking is skipped for that call entirely — `searchKnowledgeBase()`
returns exactly what it does today (up to `limit` results, vector-similarity order, no
`rerankScore` field on any chunk, no AI provider call made at all). This guarantees a single
coherent contract per response (every chunk has `rerankScore` or none do) **and** never reduces a
caller's requested result count versus current behavior.

**Alternative considered** (CR-001's flagged version): rerank only the first 20 candidates but
still return up to `limit` total, appending un-reranked candidates after the reranked ones —
rejected: "every chunk has a rerankScore" was true only sometimes, contradicting the capability's
own requirement.
**Alternative considered**: truncate the effective result count to the cap regardless of caller —
rejected once the `limit: 40` callers were found; would have silently reduced their recall.
**Alternative considered**: rerank exactly `limit` candidates with no cap at all — rejected
because a caller-supplied `limit` of, say, 200 would make the reranking prompt's size (and cost)
directly attacker/caller-controlled.

## Risks / Trade-offs

- **[Risk]** Every `searchKnowledgeBase()` call now makes an additional AI provider call, adding
  latency and cost to every query, including ones where reranking changes nothing (e.g. a single
  matching candidate). → **Mitigation**: skip the reranking call entirely when the candidate set
  has 0 or 1 chunks — there is nothing to reorder, so no rerank field is populated and no AI call
  is made in that case either.
- **[Risk]** A malicious or malformed query/document content could attempt prompt injection against
  the reranking prompt (candidate content is untrusted, ingested knowledge-base text). →
  **Mitigation**: the reranking prompt only ever asks for a `{id, score}` JSON array back — even a
  successful injection can, at worst, manipulate its own or another candidate's score within the
  existing candidate set; it cannot execute tools, access other data, or change which documents
  are returned (the candidate set itself is fixed before reranking runs, per Decision 1).
- **[Risk]** `extractJsonArrayFromAIResponse()` could return a malformed/partial array (e.g.
  missing an `id`, a duplicate `id`, an `id` not in the candidate set, or a non-numeric/
  out-of-range `score`). → **Mitigation**: Decision 3's exact validation rejects all of these,
  falling back to unranked — never a partial-credit reorder.
- **[Risk]** `Promise.race`-based timeout (Decision 2) discards the reranking helper's interest in
  `sendMessage()`'s result but does not cancel the underlying AI provider call — it keeps running
  and consuming provider-side quota/cost until it naturally resolves or errors, even though the
  search request has already moved on. → **Mitigation**: accepted as a known limitation rather
  than solved here — `AIProvider` has no cancellation primitive today, and adding one is a
  larger, separate interface change affecting every `AIProvider` implementation, out of scope for
  this milestone. `RERANK_TIMEOUT_MS` is kept short (15000ms — raised from an initial 5000ms
  2026-09-13 after CI evidence, see below) specifically to bound how long this orphaned call can
  run relative to a normal request.
- **[Risk, materialized 2026-09-13]** The original `RERANK_TIMEOUT_MS` (5000ms) was too tight for
  a real deployed pod under CI resource constraints: Task 2.1's live-LLM integration test failed
  reproducibly (twice in a row, not a one-off flake) with `rerankScore` missing — i.e.
  `rerankCandidates()` hit the timeout and fell back — even though the identical rerank call
  invoked directly against the same AI provider outside the cluster completed in ~2s. → **Fix**:
  raised to 15000ms. This is still a fixed internal constant, not an environment variable — the
  original "not a deployment-time tunable" decision (Decision 2) is unchanged, only the specific
  value.
- **[Risk]** A caller passing `limit > RERANK_CANDIDATE_CAP` gets zero reranking benefit — not a
  worse result count (Decision 5 explicitly avoids that), but also not the improved relevance
  ordering this whole change is for. → **Mitigation**: accepted for this milestone; the known
  `limit: 40` callers (`intent-resolution.ts:3173-3177`) don't need relevance reranking against a
  synthetic query anyway (see Decision 5), and any future caller that both needs reranking and
  needs more than 20 candidates is a signal to revisit the cap value, not a correctness bug.
- **[Trade-off]** Task 2.1's integration test cannot use a deterministic AI-provider seam to assert
  an exact predicted reranked order — none exists in this codebase (confirmed 2026-09-13: every
  AI-touched test in `tests/integration/` hits a live LLM against a real deployed pod; the only
  stub infrastructure, `stub-ic-ms`/`stub-id-ms`, mocks IC-MS/ID-MS, not the AI provider;
  `AIProviderFactory` has exactly three branches — `HostProvider`, `VercelProvider`,
  `NoOpAIProvider` — no mock/test branch). → **Mitigation**: the integration test asserts
  deterministic *invariants* instead of a predicted exact order — chunks sorted descending by
  their own returned `rerankScore` field, and both `score`/`rerankScore` present on every chunk —
  which hold regardless of which specific scores the live LLM assigns. This matches every other
  AI-touched test in `tests/integration/tools/manage-knowledge.test.ts`, which already asserts
  structure/presence rather than exact AI-generated content for the same reason. A genuine
  reranking-quality regression (scores assigned without real regard to relevance) is out of this
  test's reach either way — Task 1.2's unit tests already fully exercise `rerankCandidates()`'s
  response parsing/validation logic against a mocked `AIProvider`, so response-shape correctness
  is covered there, not at the integration layer. **Alternative considered**: add a stub AI
  provider service (à la `stub-ic-ms`/`stub-id-ms`) or a test-only mock branch in
  `AIProviderFactory` — rejected for this milestone as new infrastructure/production-code risk
  disproportionate to what the invariant-based assertion already verifies; revisit if a future
  AI-touched capability needs genuine exact-response determinism this approach can't provide.
- **[Trade-off]** Task 2.3 (the "reranker times out"/"reranker errors"/"partial-valid response
  treated as full failure" scenarios) has the same constraint as Task 2.1 above, plus one more:
  `searchKnowledgeBase()` constructs its own `AIProvider` internally via `createAIProvider()`
  (`manage-knowledge.ts`, inside the `if (limit <= RERANK_CANDIDATE_CAP...)` block) rather than
  accepting one as a parameter, so there is no injection point for a test to force a live deployed
  pod's AI call to fail from an out-of-process integration test either. → **Resolution**: revised
  Task 2.3 to a unit test that mocks `rerankCandidates()` itself to resolve `null` and asserts
  `searchKnowledgeBase()`'s wiring (rerankScore left unset, original order preserved) — this is the
  one piece of behavior Task 1.2's exhaustive `rerankCandidates()` unit tests don't already cover,
  since Task 1.2 tests `rerankCandidates()` in isolation, not its caller's fallback wiring. No
  production-code change needed (unlike the rejected "add a mock/test branch to
  `AIProviderFactory`" alternative above) — `vi.mock()` on the `knowledge-rerank.js` module import
  is exactly the same technique `manage-knowledge-search-filter.test.ts` already uses for
  `plugin-registry.js`/`embedding-service.js`.
- **[Trade-off]** Task 2.4's "no AI provider call was made" assertion for a large-`limit` request
  has the same out-of-process-spy constraint as Task 2.3 above. → **Resolution**: split into a
  unit test (mocks `rerankCandidates()` and asserts it's never called when `limit >
  RERANK_CANDIDATE_CAP`) plus an integration test asserting the purely observable HTTP-level
  behavior (full result count, vector-similarity order, no `rerankScore` field) — the field's
  absence is itself sufficient proof reranking didn't run, per Decision 3's "fully reranked or not
  at all" contract, so the integration test doesn't need internal spy access to be meaningful.
- **[Trade-off]** Folding `domain`/`scope`/`service` into embedding input (Decision 4) means the
  *existing* corpus's already-stored embeddings do not reflect this change until re-ingested —
  see Migration Plan.

## Migration Plan

- **No re-ingestion of the existing KB corpus is performed as part of this change.** Existing
  embeddings (generated from body content alone) continue to work exactly as before — vector
  similarity search on them is unaffected, just not improved by the new high-signal-field folding
  until a document is next ingested/re-ingested through the updated pipeline. This mirrors PRD
  #108's own precedent (Milestones 2-4 also didn't force a full re-ingestion) and is consistent
  with the PRD's explicit Non-Goal: "Retroactively re-ingesting the entire existing KB... may be a
  follow-up task once the pipeline supports it, not a blocking requirement to ship the capability."
- **Rollback**: reranking is additive and stateless (no new Qdrant payload field, no schema
  migration) — reverting this change is a plain code revert with no data cleanup required. The
  only persistent-state change is future embeddings including the folded fields; a rollback does
  not need to "unfold" anything from already-stored vectors, since the fold only affects the input
  text fed to the embedding model at ingestion time, not any stored metadata field.
- **Deployment**: no feature flag needed — reranking and the embedding-input change both ship
  active by default, consistent with how Milestone 4's metadata filtering shipped (opt-out via
  caller not providing a filter, not a global toggle). If production experience shows the added
  per-query AI latency/cost is unacceptable, that's a follow-up decision, not something this
  change needs to pre-build a toggle for.
