# okf-metadata-filtered-search Specification

## Purpose

Defines the structured metadata filter contract for knowledge-base search: which OKF fields and
operators callers can filter on, how multiple predicates compose, how invalid filters fail, and the
default handling of retired documents — independent of, and in addition to, existing vector
similarity ranking.

## Requirements

### Requirement: Structured filters restrict search results independently of vector similarity
A knowledge-base search request MAY include a structured filter alongside its query text. When
present, only chunks whose stored OKF payload fields satisfy every predicate in the filter SHALL be
eligible for return, regardless of their vector similarity score.

#### Scenario: A domain filter excludes non-matching documents
- **WHEN** a search is issued with query text and a filter of `domain: "network"`
- **THEN** only chunks with `domain: "network"` are returned, even if a higher-scoring chunk with a
  different `domain` value exists

### Requirement: Exact/set-match filtering on keyword OKF fields
A filter MAY constrain `domain`, `scope`, `service`, `trustLevel`, and/or `lifecycleState` to a
specific value or a set of acceptable values. The system SHALL return only chunks whose stored value
is one of the set (or, for `service`, an array field, SHALL return only chunks where at least one of
its values intersects the set).

#### Scenario: Single-value match
- **WHEN** a filter specifies `trustLevel: "authoritative"`
- **THEN** only chunks with `trustLevel: "authoritative"` are returned

#### Scenario: Set-valued match
- **WHEN** a filter specifies `domain: ["network", "connectivity"]`
- **THEN** chunks with `domain` equal to either value are returned

### Requirement: Range filtering on declared numeric constraints
A filter MAY constrain any key under `constraints` (e.g. `availability`, `latencyMs`) using one or
more of the operators `gte`, `lte`, `gt`, `lt`. The system SHALL return only chunks whose
`constraints.<key>` value satisfies every operator given for that key, and SHALL NOT match a chunk
that has no value at that `constraints` key against a range predicate on it.

#### Scenario: Minimum-availability filter
- **WHEN** a filter specifies `constraints.availability: { gte: 0.99999 }`
- **THEN** only chunks whose `constraints.availability` is present and >= 0.99999 are returned

#### Scenario: A document missing the constrained field is excluded
- **WHEN** a filter specifies `constraints.availability: { gte: 0.99999 }`
- **THEN** a chunk with no `constraints.availability` key is not returned by that predicate

### Requirement: Multiple predicates compose as logical AND
When a filter specifies more than one field or constraint, a chunk SHALL match only if it satisfies
every predicate. No OR/NOT composition is supported in this capability.

#### Scenario: Combined domain and availability filter
- **WHEN** a filter specifies `domain: "network"` and `constraints.availability: { gte: 0.99999 }`
- **THEN** only chunks satisfying both conditions are returned

### Requirement: Unknown or malformed filter fields are rejected before query execution
A filter referencing a field outside the supported set (`domain`, `scope`, `service`, `trustLevel`,
`lifecycleState`, `constraints.*`), or using a malformed value (e.g. a non-numeric range bound, an
unrecognized operator), SHALL be rejected with a controlled validation error before any search is
executed against the vector store. The underlying vector store SHALL NOT be queried with an invalid
filter, and no partial/best-effort match SHALL be attempted.

#### Scenario: Unknown field name rejected
- **WHEN** a filter specifies a field not in the supported set, e.g. `owner: "team-a"`
- **THEN** the search request is rejected with a validation error identifying the unsupported field,
  and no vector-store query is made

#### Scenario: Malformed range value rejected
- **WHEN** a filter specifies `constraints.availability: { gte: "high" }` (non-numeric)
- **THEN** the search request is rejected with a validation error, and no vector-store query is made

### Requirement: Retired documents are excluded from default retrieval
A search request that does not explicitly filter on `lifecycleState` SHALL exclude chunks with
`lifecycleState: "retired"` from its results by default.

#### Scenario: Default search omits retired chunks
- **WHEN** a search is issued with no `lifecycleState` filter, and matching chunks exist with both
  `lifecycleState: "active"` and `lifecycleState: "retired"`
- **THEN** only the `active` chunks are returned

#### Scenario: An explicit lifecycleState filter overrides the default
- **WHEN** a search is issued with an explicit filter of `lifecycleState: "retired"`
- **THEN** retired chunks matching the rest of the filter are returned

### Requirement: Structured filtering carries no trust-level authorization guarantee
Accepting and applying a `trustLevel` filter value SHALL NOT be interpreted as enforcing any access
restriction based on the caller's authorization. This capability provides filtering only; whether a
caller is permitted to see a given `trustLevel`'s content is out of scope and unenforced by this
capability.

#### Scenario: Any caller can filter on any trustLevel value
- **WHEN** any caller (regardless of identity) issues a search with `trustLevel: "authoritative"`
- **THEN** matching authoritative-trust-level chunks are returned to that caller, with no
  authorization check performed

### Requirement: Filtered results carry a rerank score alongside vector-similarity score, subject to the reranking cap
A search response's chunks SHALL include both their vector-similarity score and their rerank
score (see `okf-hybrid-reranking`) as distinct fields, whenever the request's `limit` is within
the reranking cap and the filtered candidate set contains more than one chunk. A filtered
response of zero or one chunk SHALL be served with its vector-similarity score only, with no
rerank score field, regardless of the requested `limit` — there is nothing to reorder. The
addition of a rerank score SHALL NOT change which documents a structured filter matches —
filtering and reranking are independent concerns applied in sequence, not coupled behaviors.

#### Scenario: A filtered response includes both scores
- **WHEN** a search request includes a structured filter, matches multiple chunks, and requests a
  `limit` within the reranking cap
- **THEN** each returned chunk includes both its vector-similarity score and its rerank score

#### Scenario: A filtered response exceeding the reranking cap keeps its existing score-only shape
- **WHEN** a search request includes a structured filter and requests a `limit` exceeding the
  reranking cap
- **THEN** each returned chunk includes its vector-similarity score only, exactly as before this
  capability existed

#### Scenario: A single-chunk filtered response is served unreranked
- **WHEN** a search request includes a structured filter that matches exactly one chunk, and
  requests a `limit` within the reranking cap
- **THEN** the returned chunk includes its vector-similarity score only, with no rerank score
  field and no AI provider call made
