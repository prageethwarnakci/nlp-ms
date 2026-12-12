# okf-hybrid-reranking Specification

## Purpose

Defines the reranking step applied to `searchKnowledgeBase()`'s combined metadata-filter +
vector-similarity candidate set: when it runs, how it scores candidates, its fail-open failure
mode, and which OKF fields are folded into embedding input to make vector similarity itself more
relevant before reranking ever runs.

## Requirements

### Requirement: Retrieved candidates are reranked against the original query, when the requested result count is within the reranking cap
After `searchKnowledgeBase()` retrieves its combined metadata-filter + vector-similarity candidate
set, the system SHALL rerank those candidates against the original query text before returning
results, using the already-configured AI provider — provided the request's `limit` is within the
reranking candidate cap (see "A request exceeding the reranking cap is served unreranked, not
truncated," below) and the candidate set contains more than one chunk. A candidate set of zero or
one chunk is returned unreranked (with no rerank score and no AI provider call), regardless of the
requested `limit` — there is nothing to reorder. Reranking SHALL NOT change which documents are
present in the candidate set (it only reorders and scores them) and SHALL NOT alter which
documents a structured filter matches.

#### Scenario: A hybrid query returns a reranked result set
- **WHEN** a query combines a structured metadata filter with semantic similarity, matches
  multiple candidates, and requests a `limit` within the reranking cap
- **THEN** the returned chunks are ordered by rerank score, not raw vector-similarity score, and
  each chunk's rerank score is present in the response

#### Scenario: Reranking does not change the matched document set
- **WHEN** a structured filter matches a specific set of documents
- **THEN** reranking reorders that same set — it does not add documents that don't match the
  filter or drop documents that do

#### Scenario: A candidate set of zero or one chunk is served unreranked
- **WHEN** a query's candidate set (after any structured filter) contains zero or one chunk, and
  the requested `limit` is within the reranking cap
- **THEN** the response is returned with no rerank score field and no AI provider call made for
  reranking

### Requirement: A response is either fully reranked or not reranked at all — never a mix
Every chunk in a search response SHALL include a rerank score, or no chunk in that response SHALL
include one. A response SHALL NEVER contain some chunks with a rerank score and others without.

#### Scenario: Rerank score differs meaningfully from vector similarity score
- **WHEN** a query's candidate set is reranked
- **THEN** every returned chunk includes both its vector-similarity score and its rerank score,
  and at least one chunk's rerank score differs from its vector-similarity score by more than a
  negligible margin

#### Scenario: A partially-valid rerank response is treated as a full failure
- **WHEN** the AI provider's response for a reranking call is missing a candidate's score,
  contains a duplicate or unrecognized candidate identifier, or contains a non-numeric or
  out-of-range score for any candidate
- **THEN** the entire reranking attempt is treated as failed and no chunk in the response
  includes a rerank score — never a response scoring only the successfully-parsed candidates

### Requirement: Reranking failure degrades gracefully, never fails the query
If the reranking call errors, times out, or the AI provider is otherwise unavailable, the system
SHALL return the original vector-similarity-ordered candidate set unchanged rather than failing
the query. A reranking failure SHALL be logged but SHALL NOT be surfaced as a query error to the
caller.

#### Scenario: Reranker times out
- **WHEN** the AI provider does not respond within the reranking step's timeout
- **THEN** the query still returns successfully, with results in their original
  vector-similarity order and no rerank score field misrepresenting an unranked result as ranked

#### Scenario: Reranker errors
- **WHEN** the AI provider call for reranking returns an error
- **THEN** the query still returns successfully with the original vector-similarity-ordered
  results, and the failure is logged

### Requirement: A request exceeding the reranking cap is served unreranked, not truncated
A request whose `limit` exceeds the reranking candidate cap SHALL be served exactly as it would
be without this capability — up to the full requested `limit` of results, in vector-similarity
order, with no rerank score on any chunk, and no AI provider call made for reranking. Exceeding
the cap SHALL NEVER reduce the number of results returned relative to pre-reranking behavior.

#### Scenario: A large-limit request is unaffected by reranking
- **WHEN** a search request's `limit` exceeds the reranking candidate cap
- **THEN** the response contains up to the full requested `limit` of results in
  vector-similarity order, with no rerank score field on any chunk

### Requirement: Reranking applies uniformly to every caller of searchKnowledgeBase, subject to the cap
Reranking SHALL apply automatically to every caller of `searchKnowledgeBase()` — including the
public `askQueries` API and `resolveIntent`'s internal KB lookups — without requiring each caller
to opt in separately, whenever that caller's request falls within the reranking cap. A caller is
not exempted from reranking by identity, only by its own requested `limit` exceeding the cap.

#### Scenario: askQueries results are reranked
- **WHEN** a caller queries the `askQueries` API with a query that matches multiple candidates and
  a `limit` within the reranking cap
- **THEN** the results reflect the same reranking behavior as a direct `searchKnowledgeBase()`
  call

### Requirement: A declared set of high-signal OKF fields is folded into embedding input
A small, explicitly declared set of high-signal OKF fields (`domain`, `scope`, `service`) SHALL be
prepended to a document's body content before generating its embedding, so vector similarity
itself already reflects that structured context — independent of and prior to any reranking step.
Fields not in this declared set SHALL remain metadata-only (available for structured filtering,
never folded into embedding input).

#### Scenario: A document's embedding reflects its declared high-signal fields
- **WHEN** a document with `domain: load-balancer`, `scope: internal`, and
  `service: [load-balancing]` is ingested
- **THEN** its embedding is generated from those field values plus its body content, not body
  content alone

#### Scenario: A field outside the declared set stays metadata-only
- **WHEN** a document declares `trust-level: authoritative`
- **THEN** `trust-level` is available as a structured filter field but is not folded into the
  embedding input

### Requirement: A reranking call that times out is cancelled, not left running
When the reranking step's timeout elapses before the AI provider has answered, the system SHALL signal the provider call to stop (abort it), in addition to returning the vector-similarity-ordered candidate set, so that a request that has already moved on does not keep consuming provider time and cost. The signal SHALL be offered to every provider through the provider interface as an optional input, so a caller that does not pass it and a provider that ignores it behave as they do today. Whether or not a provider honors the signal, the timeout SHALL still end the wait at the same moment and the failure SHALL still be handled as the requirement "Reranking failure degrades gracefully, never fails the query" describes. A reranking call that finishes in time, errors, or returns an invalid response SHALL NOT be aborted by the timeout, and the timeout SHALL NOT stay armed after the call has finished.

#### Scenario: The provider call is aborted when the timeout elapses
- **WHEN** the AI provider has not answered when the reranking timeout elapses
- **THEN** the abort signal passed to the provider call becomes aborted, the query still returns successfully in vector-similarity order, no rerank score is set on any result, and the failure is logged

#### Scenario: A call that finishes in time is not aborted
- **WHEN** the AI provider answers with a valid score list before the reranking timeout
- **THEN** the abort signal is never aborted, the results are reranked as before, and no timeout is left pending

#### Scenario: A provider that ignores the signal still cannot hold the query
- **WHEN** the AI provider ignores the abort signal and never answers
- **THEN** the query still returns successfully in vector-similarity order when the timeout elapses

#### Scenario: A provider error or an invalid response is not an abort
- **WHEN** the AI provider rejects, or answers with an invalid score list, before the timeout
- **THEN** the abort signal is not aborted by the timeout, and the query returns in vector-similarity order as the existing requirement describes
