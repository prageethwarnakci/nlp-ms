## Hybrid Retrieval Reranking and High-Signal Embedding Fields (PRD #108 Milestone 5)

`searchKnowledgeBase()` (used by both `askQueries` and `manageKnowledge`'s `search`
operation) now reranks its vector-similarity candidate set against the original query
using the already-configured AI provider, when the caller's `limit` is 20 or fewer
(`RERANK_CANDIDATE_CAP`). On success, every returned chunk gains a `rerankScore` field
and results are sorted descending by it; any failure — timeout, provider error, or a
malformed/partial response — fails open to the original vector-similarity order with no
`rerankScore` field on any chunk, never a partial reorder. A `limit` above the cap skips
reranking entirely, so `resolveIntent`'s internal `limit: 40` lookups are unaffected and
never see a reduced result count. `rerankScore` is not currently forwarded through
`askQueries`'s response shape — only through `manageKnowledge`'s `search` operation /
`GET /api/v1/knowledge`.

Separately, document ingestion now folds a document's `domain`/`scope`/`service`
frontmatter fields into the text used to generate each chunk's embedding (a short
plain-text prefix ahead of the chunk body) — these topical signals now also influence
vector similarity directly, not just structured filtering. `trust-level` and
`lifecycle-state` are deliberately excluded (governance/freshness state, not subject
matter). This only affects documents ingested or re-ingested going forward; no
retroactive re-ingestion of the existing knowledge base is performed.
