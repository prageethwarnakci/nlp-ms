## ADDED Requirements

### Requirement: The MCP knowledge-base ingest applies the same content-length rule as REST
The `manageKnowledge` tool's `ingest` operation SHALL apply the knowledge-base content-length rule that `POST`/`PUT /api/v1/knowledge` applies:
- **Bounds:** the same bounds, read from the same settings (`KNOWLEDGE_CONTENT_MIN_LENGTH`, `KNOWLEDGE_CONTENT_MAX_LENGTH`) with the same defaults and fallbacks. The minimum counts characters after trimming, and the maximum counts characters as received.
- **Refusal:** content outside the bounds SHALL be refused with error code `INVALID_CONTENT` and the same message REST gives. The refusal SHALL be the tool's existing error result, `success: false` with `error.code`, `error.message` and `error.operation: 'ingest'`.
- **Nothing else runs:** for a refused ingest, nothing SHALL be stored, embedded or queued as a job.
- **Order:** a missing `content` or `uri` SHALL keep its existing answer.
- **REST unchanged:** REST SHALL keep its 400 `INVALID_CONTENT` response with its `contentLength` and `minLength`/`maxLength` details, unchanged.

#### Scenario: Over-long content over MCP
- **WHEN** the MCP tool `manageKnowledge` is called with `operation: 'ingest'`, a valid `uri` and content one character over `KNOWLEDGE_CONTENT_MAX_LENGTH`
- **THEN** the result has `success: false`, `error.code: 'INVALID_CONTENT'` and the message `Content must not exceed <max> characters`, and nothing is ingested

#### Scenario: Content at the maximum over MCP
- **WHEN** the content is exactly `KNOWLEDGE_CONTENT_MAX_LENGTH` characters
- **THEN** no `INVALID_CONTENT` error is returned, and the ingest proceeds as today

#### Scenario: Too-short content over MCP
- **WHEN** the content, after trimming, is one character under `KNOWLEDGE_CONTENT_MIN_LENGTH`
- **THEN** the result has `success: false`, `error.code: 'INVALID_CONTENT'` and the message `Content must be at least <min> characters`

#### Scenario: Content at the minimum over MCP
- **WHEN** the content, after trimming, is exactly `KNOWLEDGE_CONTENT_MIN_LENGTH` characters
- **THEN** no `INVALID_CONTENT` error is returned

#### Scenario: Both transports give the same answer
- **WHEN** the same over-long content is sent to `POST /api/v1/knowledge` and to the MCP ingest
- **THEN** REST answers 400 `INVALID_CONTENT` and MCP returns `error.code: 'INVALID_CONTENT'`, with the same message

### Requirement: The chart's ingress body limit follows the server's body cap
The chart SHALL pass `knowledge.validation.minContentLength` and `maxContentLength` to the server so that the server receives the configured number. An integral value SHALL be rendered as a plain decimal integer, never in exponent form. Any other value SHALL be passed as its string form, and the server's own fallback SHALL then apply as today.

When the chart's ingress is enabled, the rendered Ingress SHALL carry `nginx.ingress.kubernetes.io/proxy-body-size` equal to the server's body cap, in bytes: `6 × M + 1,048,576`.
- **M** is the content maximum the server ends up using for those values, under the server's own rules:
  - a value that is not a positive integer takes its default (minimum 50, maximum 10,485,760);
  - a maximum that is not above the minimum takes the default maximum.
- **Bound:** an effective maximum above 1,000,000,000,000 SHALL fail rendering with a message naming the value. This holds whether the annotation is derived or overridden.
- **Override:** a value the operator sets explicitly for that annotation, in `ingress.annotations` or in the chart's global `annotations`, SHALL be rendered instead. A `null` or empty value counts as not set.
- **Documentation:** the chart's values SHALL state how the ingress limit relates to `knowledge.validation.maxContentLength`.

#### Scenario: Default values
- **WHEN** the chart is rendered with the ingress enabled and default values
- **THEN** the Ingress's `proxy-body-size` annotation is `63963136`, and `KNOWLEDGE_CONTENT_MAX_LENGTH` is `"10485760"`

#### Scenario: A raised content limit raises the ingress limit
- **WHEN** a values file sets `knowledge.validation.maxContentLength: 20000000`
- **THEN** the annotation is `121048576`, and `KNOWLEDGE_CONTENT_MAX_LENGTH` is `"20000000"`

#### Scenario: A maximum the server ignores gives the default ingress limit
- **WHEN** `maxContentLength` is not above `minContentLength`, or is `"10m"`, `0`, negative or fractional
- **THEN** the annotation is `63963136`, the cap the server uses with its default maximum

#### Scenario: An absurd maximum fails rendering
- **WHEN** `maxContentLength` is `2000000000000`
- **THEN** rendering fails with a message naming the value

#### Scenario: An explicit annotation wins
- **WHEN** `ingress.annotations` sets `nginx.ingress.kubernetes.io/proxy-body-size: "100m"`
- **THEN** the rendered annotation is `100m`

#### Scenario: A null override gives the derived value
- **WHEN** `ingress.annotations` sets `nginx.ingress.kubernetes.io/proxy-body-size: null`
- **THEN** the annotation is the derived value, not `null`

#### Scenario: A maximum-size ingest reaches the server through the ingress
- **WHEN** a REST ingest with content of exactly the maximum length is sent through the chart's nginx ingress
- **THEN** the server, not nginx, answers it

#### Scenario: One character over the maximum through the ingress
- **WHEN** a REST ingest with content one character over the maximum is sent through the chart's nginx ingress
- **THEN** the server answers 400 `INVALID_CONTENT`, not nginx's 413

#### Scenario: A body of exactly the server's cap passes the ingress
- **WHEN** a REST ingest body of exactly the server's cap in bytes, with content written as `\uXXXX` escapes, is sent through the chart's nginx ingress
- **THEN** the server, not nginx, answers it; the same body one byte longer is answered 413

### Requirement: sessionId has a maximum length
`resolveIntent` and `dispatchIntent` SHALL accept a string `sessionId` of at most 256 characters, counted as its JavaScript length as received. The limit SHALL apply in the same way on each MCP tool and on its REST route (`POST /api/v1/nlp/resolutions`, `POST /api/v1/nlp/dispatches`). `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` and `DISPATCH_INTENT_TOOL_INPUT_SCHEMA` SHALL stay unchanged.

For a longer `sessionId`:
- **resolveIntent result:** `resolved: false`, `refinementNeeded: true`, `dispatch: { ready: false }`, and an error `{ code: 'VALIDATION_FAILED', reason: 'SESSION_ID_TOO_LONG', httpStatus: 422 }` whose message states the length and the limit. It SHALL carry the call's `requestId` and SHALL NOT carry the `sessionId`. It SHALL pass the tool's output schema. No AI call, knowledge-base search or audit row SHALL follow.
- **dispatchIntent result:** `status: 'error'` with `error: { code: 'SESSION_ID_TOO_LONG', message }`, without the `sessionId`. It SHALL pass the tool's output schema, and nothing SHALL be sent to IC-MS or ID-MS. The `sessionId` check SHALL take precedence over every other dispatchIntent input error, so no other error echoes an over-long `sessionId`.
- **Logs:** no log line SHALL contain the over-long `sessionId`'s text.

A `sessionId` of 256 characters or fewer SHALL be handled as today. An absent or `null` `sessionId` SHALL be handled as today.

A `sessionId` that is present and is neither a string nor `null` SHALL be refused. This is possible over REST, which does not validate the body against the schema.
- **resolveIntent:** the same result shape as above, with reason `SESSION_ID_INVALID`.
- **dispatchIntent:** `status: 'error'` with `error.code: 'INVALID_INPUT'` and the message `sessionId must be a string.`. This check also takes precedence over the other input errors.
- **Both:** the value SHALL NOT be echoed, logged or stored.

#### Scenario: An over-long sessionId on resolveIntent through MCP
- **WHEN** the MCP tool `resolveIntent` is called with a valid intent and a `sessionId` of 257 characters
- **THEN** `structuredContent` has `resolved: false`, `refinementNeeded: true`, `dispatch.ready: false`, an error with reason `SESSION_ID_TOO_LONG`, code `VALIDATION_FAILED` and `httpStatus` 422, the `requestId` and no `sessionId`, and it passes the output schema

#### Scenario: An over-long sessionId on resolveIntent through REST
- **WHEN** `POST /api/v1/nlp/resolutions` carries a valid intent and a `sessionId` of 257 characters
- **THEN** the response is 200 with `data.result` holding the same result, and no audit row is written

#### Scenario: Both the intent and the sessionId are too long
- **WHEN** `resolveIntent` is called with an intent of 2,001 characters and a `sessionId` of 257 characters
- **THEN** the result carries both the `INTENT_TOO_LONG` and the `SESSION_ID_TOO_LONG` errors and no `sessionId`

#### Scenario: A sessionId at the limit on resolveIntent
- **WHEN** the `sessionId` is exactly 256 characters
- **THEN** no `SESSION_ID_TOO_LONG` error is present, and the `sessionId` is echoed as today

#### Scenario: An over-long sessionId on dispatchIntent
- **WHEN** `dispatchIntent` (MCP or `POST /api/v1/nlp/dispatches`) is called with a `sessionId` of 257 characters
- **THEN** the result has `status: 'error'`, `error.code: 'SESSION_ID_TOO_LONG'` and no `sessionId`, and nothing is dispatched

#### Scenario: An over-long sessionId with another invalid dispatch input
- **WHEN** `dispatchIntent` is called with a `sessionId` of 257 characters and a non-boolean `dryRun` (or `override`)
- **THEN** the result has `error.code: 'SESSION_ID_TOO_LONG'` and no `sessionId`, not `INVALID_INPUT`

#### Scenario: A non-string sessionId over REST
- **WHEN** `POST /api/v1/nlp/resolutions` or `POST /api/v1/nlp/dispatches` carries a `sessionId` that is an array or an object
- **THEN** resolveIntent returns the error with reason `SESSION_ID_INVALID`, and dispatchIntent returns `INVALID_INPUT`. Neither echoes, logs or stores the value, and no audit row of the resolution is written

#### Scenario: A sessionId at the limit on dispatchIntent
- **WHEN** `dispatchIntent` is called with a `sessionId` of exactly 256 characters
- **THEN** no `SESSION_ID_TOO_LONG` error is returned, and the call is handled as today

### Requirement: A knowledge query has a maximum length
The `query` of `askQueries` and of the `manageKnowledge` `search` operation SHALL be at most 2,000 characters, counted as its JavaScript length as received. The limit SHALL apply in the same way on each MCP tool and on its REST route (`POST /api/v1/nlp/queries`, `GET /api/v1/knowledge?q=`). The MCP input schemas SHALL stay unchanged.

For a longer `query`:
- **Refusal:** the call SHALL be refused with error code `QUERY_TOO_LONG` and a message stating the length and the limit, before any embedding, search or AI call.
- **Over MCP:** each tool SHALL use its existing error result. For `askQueries` that is `success: false` with `error.code` and `error.details` `{ queryLength, maxLength }`. For `manageKnowledge` it is `success: false` with `error.code`, `error.operation: 'search'`, `queryLength` and `maxLength`.
- **Over REST:** both routes SHALL answer 400 with error code `QUERY_TOO_LONG`.
- **Logs:** no log line SHALL contain the over-long query's text.
- **Internal searches:** searches the service runs itself, from inside other operations, SHALL NOT be subject to this limit.
- A missing or empty query SHALL keep its existing answer.

#### Scenario: An over-long query on askQueries
- **WHEN** `askQueries` is called with a `query` of 2,001 characters
- **THEN** the MCP result has `success: false` and `error.code: 'QUERY_TOO_LONG'`, and `POST /api/v1/nlp/queries` answers 400 with `QUERY_TOO_LONG`; no AI call or search runs

#### Scenario: An over-long knowledge search
- **WHEN** `manageKnowledge` is called with `operation: 'search'` and a `query` of 2,001 characters
- **THEN** the MCP result has `success: false` and `error.code: 'QUERY_TOO_LONG'`, and `GET /api/v1/knowledge?q=` with the same query answers 400 with `QUERY_TOO_LONG`, not 500

#### Scenario: A query at the limit
- **WHEN** either tool is called with a `query` of exactly 2,000 characters
- **THEN** no `QUERY_TOO_LONG` error is returned, and the query is handled as today

#### Scenario: The REST ingest's duplicate check is unaffected
- **WHEN** a REST ingest runs its duplicate-content search
- **THEN** that search is not refused by the query limit

### Requirement: Only reads of the OpenAPI document are exempt from authentication
The authentication exemption for the OpenAPI document SHALL apply only to `GET` and `HEAD` requests.
- **Path:** it SHALL apply only when the request's normalized path is exactly the OpenAPI document's route. The normalized path is the path the router matches, after dot segments and percent-encoded dot segments are resolved and the query string is removed.
- **Other requests:** every other request, whatever its method or raw form, SHALL require authentication like any other route. This includes a path that only starts with the OpenAPI route, or that resolves to another route through `..` or `%2e%2e`.
- **Body:** when authentication is enabled, an unauthenticated `POST` or `PUT` to the OpenAPI route SHALL be answered 401 `UNAUTHORIZED` before any of its body is read.

#### Scenario: The OpenAPI document stays public
- **WHEN** authentication is enabled and `GET /api/v1/openapi` is sent without a token
- **THEN** the document is returned as today

#### Scenario: An unauthenticated POST to the OpenAPI path is refused before its body is read
- **WHEN** authentication is enabled and a `POST /api/v1/openapi` without a token declares a `Content-Length` near the body cap
- **THEN** the response is 401 `UNAUTHORIZED`, and the server reads none of the body

#### Scenario: A path that resolves elsewhere through dot segments is not exempt
- **WHEN** authentication is enabled and a `GET` without a token is sent to a path that starts with the OpenAPI route but resolves, through `..` or `%2e%2e`, to another route (for example the dispatch audit)
- **THEN** the response is 401 `UNAUTHORIZED`, and that route's handler does not run

#### Scenario: A path that only starts with the OpenAPI route is not exempt
- **WHEN** authentication is enabled and a `GET` without a token is sent to `/api/v1/openapiX`
- **THEN** the response is 401 `UNAUTHORIZED`

#### Scenario: The bound applies with an explicit annotation
- **WHEN** the chart is rendered with the ingress enabled, `knowledge.validation.maxContentLength: 2000000000000`, and `proxy-body-size` set explicitly in `ingress.annotations`, or in the global `annotations`
- **THEN** rendering fails with a message naming the value

### Requirement: Tool traces do not record refused values, and the traced input is bounded
When tracing is enabled, the tool span's `gen_ai.tool.input` attribute SHALL NOT contain any part of a value its tool refuses under these limits. Such a value SHALL be recorded as a marker carrying only its length or JSON type. This applies on both transports, to:
- a `sessionId` on `resolveIntent` or `dispatchIntent` that is longer than 256 characters, or present and neither a string nor `null`;
- an `intent` on `resolveIntent` that is longer than its maximum;
- a `query` on `askQueries` or the `manageKnowledge` search that is longer than 2,000 characters.

Values within the limits SHALL be recorded as before. The tool handler SHALL receive the input unchanged.

For every tool, the recorded input SHALL be at most 65,536 characters. A longer serialization SHALL be cut and end with a marker giving its full length.

#### Scenario: A refused sessionId is not traced
- **WHEN** tracing is enabled and `resolveIntent` or `dispatchIntent` is called, over MCP or REST, with a 257-character `sessionId`, or over REST with an array or object `sessionId`
- **THEN** the call is refused as specified above, and the tool span's `gen_ai.tool.input` contains a marker in place of the `sessionId` and no part of its value

#### Scenario: A refused query is not traced
- **WHEN** tracing is enabled and `askQueries` or the `manageKnowledge` search is called with a 2,001-character `query`
- **THEN** the tool span's `gen_ai.tool.input` contains a marker in place of the query, and no exported span holds any part of its text. Over REST, `POST /api/v1/nlp/queries` calls the `askQueries` handler directly and creates no tool span, so there only the second part applies.

#### Scenario: A large input is cut in the trace
- **WHEN** tracing is enabled and a tool is called with an input whose serialization is longer than 65,536 characters
- **THEN** the recorded `gen_ai.tool.input` is at most 65,536 characters plus a marker giving the full length, and the tool runs on the full input
