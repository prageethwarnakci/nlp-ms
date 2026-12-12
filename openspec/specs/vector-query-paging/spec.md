# vector-query-paging Specification

## Purpose
Defines the optional continuation of the agentic-tools plugin's `vector_query`: the `offset` input,
the `nextOffset` result field, what a caller that does not use it gets, and how a wrong `offset` is
answered. Created by change `page-the-cutover-reconciler-scan`.

## Requirements

### Requirement: vector_query continues a paged read with Qdrant's scroll cursor
The `agentic-tools` plugin's `vector_query` SHALL accept an optional input `offset`: `null` for the first page, or a point id (a non-empty string or a non-negative safe integer) to start the page at. When a request carries `offset`, the tool SHALL read at most `limit` matching points starting at that point id (inclusive), in Qdrant's scroll order, and its result SHALL carry, beside `data`, a field `nextOffset`: the point id to pass as `offset` for the next page, or `null` when there is no next page. `data` SHALL be the same array of `{ id, payload }` as a request without `offset` returns.

#### Scenario: The first page carries the cursor of the second
- **WHEN** `vector_query` is called with a filter, `limit: 10`, `offset: null`, and more than 10 points match
- **THEN** `data` holds the first 10 matching points and `nextOffset` is the id of the 11th

#### Scenario: A page continues where the cursor says
- **WHEN** `vector_query` is called with `offset` set to a `nextOffset` it returned
- **THEN** `data` starts at that point and shares no point with the page before it

#### Scenario: The last page says there is no next one
- **WHEN** the page read with `offset` holds the last matching points
- **THEN** `nextOffset` is `null`

### Requirement: A caller that does not send offset gets the result it always got
A `vector_query` request without an `offset` input SHALL be answered exactly as before this capability: the same scroll, the same `data` array, the same `message`, and no `nextOffset` field. No other plugin tool SHALL change.

#### Scenario: No offset, no change
- **WHEN** `vector_query` is called with `collection`, `filter` and `limit` only
- **THEN** the result is `{ success: true, data, message }` with no `nextOffset`, read by the same query as before

### Requirement: A wrong offset is an error, never ignored
A present `offset` that is not `null`, a non-empty string or a non-negative safe integer SHALL be answered with a tool error and SHALL NOT read anything. An `offset` of the right type that Qdrant rejects SHALL be answered with a tool error carrying Qdrant's message. A Qdrant `next_page_offset` that is neither absent, `null` nor a point id by the same rule as `offset` (a non-empty string or a non-negative safe integer) SHALL be a tool error, neither the end of the read nor a `nextOffset`.

#### Scenario: An offset of the wrong type
- **WHEN** `vector_query` is called with `offset` set to `true`, an object, `-1`, `1.5` or `""`
- **THEN** the result is `success: false` with an error that names `offset`, and Qdrant is not called

#### Scenario: A next_page_offset that is not a point id
- **WHEN** Qdrant answers a paged read with a `next_page_offset` of `""`, `-1`, `1.5` or an object
- **THEN** the result is `success: false`, with no `nextOffset` to follow
