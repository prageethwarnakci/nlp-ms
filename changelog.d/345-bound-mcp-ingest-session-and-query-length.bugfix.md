## The MCP Ingest Applies REST's Content Limits, the Ingress Follows the Server's Body Cap, and `sessionId` and Knowledge Queries Have a Maximum Length

**The MCP `manageKnowledge` ingest now applies the content-length rule REST applies.** Both ingests call one shared check, so they give the same answer.
- **The rule:** at least `knowledge.validation.minContentLength` characters after trimming (default 50), and at most `maxContentLength` characters as received (default 10,485,760).
- **Over MCP:** content outside the bounds gets the tool's error result with `error.code: 'INVALID_CONTENT'`, REST's message (`Content must be at least 50 characters`, `Content must not exceed 10485760 characters`) and the content's length and the bound. Nothing is embedded, stored or submitted as an ingestion job.
- **Behavior change for MCP callers:** content of fewer than 50 characters after trimming, which the MCP ingest stored before, is now refused, as REST has always refused it. Whitespace-only content gets the same error. The minimum stays configurable.
- **Unchanged:** REST's 400 `INVALID_CONTENT` response, and the git-sync and ingestion-job workers, which do not go through the tool.

**The chart's ingress lets through every body the server accepts.** The default `nginx.ingress.kubernetes.io/proxy-body-size: "10m"` refused a maximum-size ingest at the edge with nginx's own 413, before the server saw it.
- **The derived limit:** with the ingress enabled, the chart sets `proxy-body-size` to the server's body cap in bytes, `6 × maxContentLength + 1,048,576`. That is 63963136 (61 MiB) with the defaults, and it rises with `maxContentLength`. The maximum used is the one the server ends up with, after its own fallbacks for an invalid value.
- **Your own value wins:** a `proxy-body-size` set in `ingress.annotations` or in the global `annotations` is kept. It must be at least the server's cap, or the edge refuses ingests the server accepts. A `null` or empty value counts as not set, so the derived limit applies.
- **A bound:** a content maximum above 1,000,000,000,000 characters now fails `helm template` with the ingress enabled, naming the value.

**Fixed: a values-file content limit now takes effect.** The chart passed `minContentLength` and `maxContentLength` to the server in exponent form, `"1.048576e+07"` for the default and `"2e+07"` for 20,000,000. The server rejected that form and kept its default, so a content limit set in a values file had no effect. The chart now passes them as plain integers. The defaults are the same numbers as before, so a default install is unchanged. An operator who set either value in a values file gets that value now.

**A `sessionId` may be at most 256 characters,** on `resolveIntent` and `dispatchIntent`, over MCP and REST alike.
- **resolveIntent:** a longer one gets `resolved: false`, `refinementNeeded: true`, `dispatch.ready: false` and the error `{ code: 'VALIDATION_FAILED', reason: 'SESSION_ID_TOO_LONG', httpStatus: 422 }`, with the `requestId`. No AI call, knowledge-base search or audit row follows. When the intent is too long as well, both errors are returned.
- **dispatchIntent:** a longer one gets `status: 'error'` with `error.code: 'SESSION_ID_TOO_LONG'`, before any other input check, and nothing is sent to IC-MS or ID-MS.
- **Never echoed or logged:** neither result carries the over-long value, and only its length is logged.
- **A `sessionId` that is neither a string nor `null` is refused:** over REST, where the body is not checked against the schema, an array, object, number or boolean now gets `SESSION_ID_INVALID` on `resolveIntent` and `INVALID_INPUT` (`sessionId must be a string.`) on `dispatchIntent`, and is not echoed, logged or stored; `null` and an absent `sessionId` behave as before.

**A knowledge query may be at most 2,000 characters,** the intent's limit, on `askQueries` and the `manageKnowledge` `search`.
- **The error:** a longer query gets `QUERY_TOO_LONG` with its length and the limit, before any embedding, search or AI call. Over REST, `POST /api/v1/nlp/queries` and `GET /api/v1/knowledge?q=` (or `query=`) answer 400 `QUERY_TOO_LONG`; the search answered 500 `SEARCH_ERROR` for a tool failure before.
- **Only caller input:** the searches the service runs itself, such as `askQueries`' own sub-queries and the REST ingest's duplicate check, are not limited.

**Only reads of the OpenAPI document skip authentication.** With auth enabled, only a `GET` or `HEAD` of the document's exact route, `/api/v1/openapi` (with any query string), stays public.
- **Matched on the normalized path:** the path the router matches, with `..` and percent-encoded dot segments resolved. Before, any read whose raw path merely started with `/api/v1/openapi` skipped authentication, including one that resolved to another route. Such a read now needs the bearer token, as does a path that only starts with the route (`/api/v1/openapiX`, `/api/v1/openapi/`). The same normalized path decides whether a request goes to the REST API.
- **Other methods:** any other method on the route, such as a `POST`, now needs the bearer token and without it gets 401 `UNAUTHORIZED` before its body is read.

**Tool traces no longer record refused values, and every tool's traced input is bounded.** With tracing on, each tool span records the tool's input in `gen_ai.tool.input`.
- **Refused values:** a `sessionId`, intent or query that the tool refuses under these limits is recorded only as a marker carrying its length or JSON type, such as `[refused: 257 characters]` or `[refused: array]`. No part of the value is recorded. Values within the limits are recorded as before.
- **A cap for every tool:** the recorded input is at most 65,536 characters. A longer one is cut there and ends with `…[truncated: N characters]`, where N is its full length. So a large ingest's content is cut in the trace.
- **The chart's content-maximum bound applies with an explicit `proxy-body-size` too:** a maximum above 1,000,000,000,000 now fails `helm template` with the ingress enabled, whether the annotation is derived or set in `ingress.annotations` or the global `annotations`.

No MCP tool input schema changes: the limits are checked in the tool handlers. The OpenAPI document states them as `maxLength`. Requests within the limits behave as before. (GitHub issue #345, OpenSpec change `bound-mcp-ingest-session-and-query-length`.)
