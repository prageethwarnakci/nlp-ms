## Why

PRD #108's knowledge base already supports structured metadata filtering combined with vector
similarity in one query (`searchKnowledgeBase()`, Milestone 4), but the combined candidate set is
returned in raw vector-similarity order — there is no step that re-scores candidates against the
actual query intent once both signals (filter match + embedding distance) are already narrowed
down. A candidate ranked #1 by cosine similarity may not be the most relevant once metadata
context is accounted for. This change adds that missing reranking step (PRD #108 Milestone 5),
completing the "hybrid retrieval with reranking" capability the PRD scoped from the start.

## What Changes

- Add a reranking pass over `searchKnowledgeBase()`'s existing combined metadata-filter +
  vector-similarity result set, using the already-configured `AIProvider` (`AIProvider.sendMessage()`)
  to score/reorder candidates against the original query — no new provider/dependency.
- Reranking is fail-open: if the AI call errors or times out, the original vector-similarity-ordered
  candidates are returned unchanged rather than failing the query.
- Both callers of `searchKnowledgeBase()` — the `askQueries` MCP/REST API and `resolveIntent`'s
  internal KB lookups — receive reranked results automatically (no caller-side opt-in required),
  consistent with how the metadata filter itself was threaded through in Milestone 4.
- Rerank scores are exposed in the response (e.g. `chunks[].rerankScore`) so the effect is
  observable, satisfying PRD #108's stated success criterion: "the reranking step is observable
  (scores before/after rerank differ meaningfully in a test case)."
- Settle, in the design doc, the exact set of "high-signal" OKF fields folded into embedding input
  (PRD's Goals section proposes `domain`/`scope`/`service` as the starting candidate set) versus
  fields that stay metadata-only.

## Capabilities

### New Capabilities
- `okf-hybrid-reranking`: defines the reranking step's behavior — when it runs, its fail-open
  failure mode, the rerank-score response shape, and which OKF fields are folded into embedding
  input.

### Modified Capabilities
- `okf-metadata-filtered-search`: `searchKnowledgeBase()`'s response shape gains a rerank-score
  field on each returned chunk; the requirement that results are returned "independent of vector
  similarity ranking" for a structured-filter-only query is unaffected (reranking only reorders
  within the already-filtered set, it doesn't change which documents match a filter).

## Impact

- `src/tools/manage-knowledge.ts` (`searchKnowledgeBase()`) — add the reranking pass after the
  existing Qdrant `vector_search` call, before results are returned.
- `src/core/ai-provider.interface.ts` / whichever concrete `AIProvider` is configured — reused
  as-is via `sendMessage()`, no interface changes needed.
- `src/tools/knowledge-ask.ts` (`askQueries`) and `src/tools/intent-resolution.ts` (internal KB
  lookups) — both receive reranked results transparently through the shared
  `searchKnowledgeBase()` call, no call-site changes required unless the design doc finds
  otherwise.
- No new external dependency, no new environment variable, no Qdrant schema change (rerank scores
  are computed post-retrieval, not stored).
