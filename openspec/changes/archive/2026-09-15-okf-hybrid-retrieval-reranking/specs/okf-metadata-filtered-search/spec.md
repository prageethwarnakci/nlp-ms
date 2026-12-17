## ADDED Requirements

### Requirement: Filtered results carry a rerank score alongside vector-similarity score, subject to the reranking cap
A search response's chunks SHALL include both their vector-similarity score and their rerank
score (see `okf-hybrid-reranking`) as distinct fields, whenever the request's `limit` is within
the reranking cap. The addition of a rerank score SHALL NOT change which documents a structured
filter matches — filtering and reranking are independent concerns applied in sequence, not
coupled behaviors.

#### Scenario: A filtered response includes both scores
- **WHEN** a search request includes a structured filter, matches multiple chunks, and requests a
  `limit` within the reranking cap
- **THEN** each returned chunk includes both its vector-similarity score and its rerank score

#### Scenario: A filtered response exceeding the reranking cap keeps its existing score-only shape
- **WHEN** a search request includes a structured filter and requests a `limit` exceeding the
  reranking cap
- **THEN** each returned chunk includes its vector-similarity score only, exactly as before this
  capability existed
