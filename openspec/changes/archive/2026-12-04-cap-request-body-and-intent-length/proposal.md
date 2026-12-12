## Why

GitHub issue #318 (found by #307, PR #309). Two inputs reach the server with no size limit:

1. **Every POST and PUT body is read in full.** The HTTP handler calls `parseRequestBody(req)` with no `maxBytes` (`src/interfaces/mcp.ts:581`), so it buffers and JSON-parses a body of any size. The cap logic and the 413 `PAYLOAD_TOO_LARGE` mapping exist (`:774-818`, `:583-595`) but no caller passes a cap (the comment at `:769-772` says so). One authenticated caller can make the shared process buffer a body until it runs out of memory. The 2 GiB pod limit (`charts/values.yaml:20`) is the only bound. The ingress caps external callers at 10 MiB, but callers inside the cluster reach the Service directly.
2. **`resolveIntent`'s `intent` has no maximum length.** `RESOLVE_INTENT_TOOL_INPUT_SCHEMA.intent` is `z.string().min(1)` (`src/tools/intent-resolution.ts:68-74`) and the REST route does not validate the body against it. The text is logged in full (`:4587`), sent to the AI in its user message (`:2871`), used in three knowledge-base searches (`:4031-4033`), echoed as `humanExpression` (`:4608`) and stored in the audit row (`:4855`).

A third finding was checked: the dormant cap path could not have answered 413 to a body sent without `Content-Length`. On the byte-counting path it calls `req.destroy()` (`src/interfaces/mcp.ts:803`), which closes the socket before the handler writes the 413. The client gets `ECONNRESET`. This was measured (design, Context).

## What Changes

- **A body cap on every POST and PUT, before buffering.** The cap goes through the existing `maxBytes` path and the existing 413 `PAYLOAD_TOO_LARGE` response. It covers every REST route and `/mcp`, because the MCP transport receives the body this handler already parsed. The cap is `6 × KNOWLEDGE_CONTENT_MAX_LENGTH + 1 MiB`. With the chart default (10,485,760 characters) that is 63,963,136 bytes (61 MiB). The cap therefore sits above the largest legitimate body: a knowledge-base ingest at its maximum content length, even when a JSON encoder writes every character as a 6-byte `\uXXXX` escape. The 1 MiB covers the `uri`, the metadata and the JSON around them, and it is a bound on them. Neither field has a size limit of its own, so an ingest whose `uri` and metadata take more than about 1 MiB beside content at the limit now gets the 413 too. Metadata is copied onto every stored chunk, and the repository's only writer sends one short field (design D1). There is no new setting: the cap follows the existing content limit, so an operator who raises that limit also raises the cap. The ingest's own content check and the body cap read that limit through one shared function.
- **A 413 that reaches the client without `Content-Length`.** When the byte count passes the cap, the server stops reading (`pause`) instead of destroying the socket. Every 413 is sent with `Connection: close`, so the connection closes once the response has been written, and the rest of the body is never read.
- **An intent length limit of 2,000 characters.** It is checked at the top of `handleResolveIntentTool`, before anything else reads the intent, so it covers the MCP tool and `POST /api/v1/nlp/resolutions` alike. An intent longer than 2,000 characters (its JavaScript length, as received) returns the controlled result the API already uses for input the caller can fix: `resolved: false`, `refinementNeeded: true` and one error `{ code: 'VALIDATION_FAILED', reason: 'INTENT_TOO_LONG', httpStatus: 422 }`. The `requestId` and the caller's `sessionId` are echoed. No AI call, knowledge-base search or audit row follows. The log line carries the intent's length, not its text. `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` is unchanged.
- Unchanged: every request under both limits, with the same result as today. Also unchanged: every REST path and response shape, every MCP tool schema, the chart (including the ingress `proxy-body-size: 10m`), the knowledge-base content limits and their messages, and DELETE and GET requests, whose bodies are not read.

## Capabilities

### New Capabilities

- `request-input-limits`: the request body cap (its value, where it applies, its 413 with and without `Content-Length`), and the `resolveIntent` intent length limit and its controlled result.

### Modified Capabilities

None.

## Impact

- Code:
  - `src/interfaces/request-limits.ts` (new): the knowledge-base content limits, moved from the ingest handler, and the body cap derived from them.
  - `src/interfaces/mcp.ts`: `parseRequestBody`'s caller passes the cap; the byte-count path pauses instead of destroying the socket; the 413 carries `Connection: close`.
  - `src/interfaces/rest-api.ts`: the ingest handler reads the content limits from the shared function, with the same values.
  - `src/tools/intent-resolution.ts`: `MAX_INTENT_LENGTH` beside the input schema, and the check at the top of `handleResolveIntentTool`.
  - `src/interfaces/schemas/common.ts`: the 413 schema's comment.
- Tests:
  - `tests/unit/interfaces/request-input-limits-http.test.ts` (new): a real server on a free port; the cap on REST and `/mcp`, with and without `Content-Length`, and the intent limit through the REST route and the MCP tool. Its server and raw-client helper is `tests/unit/interfaces/_helpers/http-test-server.ts` (new).
  - `tests/unit/interfaces/request-limits.test.ts` (new): the derivation.
  - `tests/unit/tools/intent-resolution-intent-length.test.ts` (new): the handler, on the shared resolveIntent harness.
  - One case added to `tests/integration/tools/intent-edge-cases-1.test.ts`. It runs in CI only.
- Docs:
  - `docs/nlp-natural-language-guide.md`: the limit and its error.
  - `docs/analysis/deployment-configuration.md`: the body cap beside the ingress and Gateway limits.
  - Changelog fragment `changelog.d/318-cap-request-body-and-intent-length.bugfix.md`.
- Interfaces:
  - A POST or PUT body over the cap now gets the existing 413 `PAYLOAD_TOO_LARGE` response; before this change, any size was read.
  - An intent over 2,000 characters now gets the `INTENT_TOO_LONG` result; before, it was resolved.
  - No MCP schema change, no REST path or shape change, no new setting.
