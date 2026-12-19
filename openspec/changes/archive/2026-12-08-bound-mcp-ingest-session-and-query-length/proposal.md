## Why

GitHub issue #345. Change `cap-request-body-and-intent-length` (#318, PR #325) capped every POST/PUT body and the `resolveIntent` intent, and listed three input-size gaps as non-goals (archive `design.md:55-60`). They are still open on `main` at `034d16cc`:

1. **The MCP `manageKnowledge` ingest has no content-length check.** REST refuses content under 50 or over 10,485,760 characters with 400 `INVALID_CONTENT` (`src/interfaces/rest-api.ts:1368-1391`). The MCP `handleIngestOperation` checks only that `content` is present (`src/tools/manage-knowledge.ts:168-173`). Over MCP, content is bounded only by the body cap: 63,963,136 bytes, about 61 MiB.
2. **The ingress refuses ingests the server accepts.** `charts/values.yaml:73` sets `nginx.ingress.kubernetes.io/proxy-body-size: "10m"` and says it "matches" `maxContentLength`. But content alone may be 10,485,760 characters, and the body also carries the uri, the metadata, the JSON framing and any escaping. So nginx answers its own 413 to a maximum-size ingest before it reaches the server. The server's body cap is 6 × the content maximum + 1 MiB (`src/interfaces/request-limits.ts:42-44`).
3. **`sessionId` and the knowledge `query` have no length limit.**
   - `sessionId` is unbounded on `resolveIntent` (`src/tools/intent-resolution.ts:91-94`) and `dispatchIntent` (`src/tools/dispatch-intent.ts`). resolveIntent logs it in full, echoes it and stores it in the audit `session_id` column, which has a btree index (`migrations/001_create_resolutions_table.sql:5,28`).
   - The `query` of `askQueries` (`src/tools/knowledge-ask.ts:44`) and of `manageKnowledge` `search` is unbounded too. It is embedded, and for `askQueries` sent to the AI.
   - Only the body cap bounds either field. Compare `MAX_INTENT_LENGTH` (2,000) for the intent.

## What Changes

- **One knowledge-base content-length rule on both transports.** The MCP `manageKnowledge` ingest applies the rule REST applies, with the same bounds, messages and error code `INVALID_CONTENT`:
  - at least `KNOWLEDGE_CONTENT_MIN_LENGTH` characters after trimming (default 50);
  - at most `KNOWLEDGE_CONTENT_MAX_LENGTH` characters (default 10,485,760).
  
  Both transports call one shared check beside `knowledgeContentLimits()`. Over MCP the refusal is the tool's existing error shape, `{ success: false, error: { code: 'INVALID_CONTENT', message, operation: 'ingest', … } }`. Over REST the 400 is unchanged. **Behavior change for MCP callers:** content of fewer than 50 characters after trimming, which MCP ingested before, is now refused, as REST already refuses it.
- **The chart derives the ingress body limit from the content limit.**
  - **The derived value:** when the ingress is enabled, the chart sets `nginx.ingress.kubernetes.io/proxy-body-size` to the server's own body cap, `6 × max + 1,048,576` bytes. That is 63,963,136 bytes (exactly 61 MiB) with the defaults.
  - **Which maximum:** the maximum the server actually uses, with the server's fallbacks applied.
  - **Override:** an annotation the operator sets explicitly still wins.
  - **values.yaml:** the `"10m"` default is removed, and its comment states how the two values relate.
- **Fixes a found defect: the chart now passes the content limits as plain integers.** Today it renders `maxContentLength` in exponent form: `"1.048576e+07"` for the default, `"2e+07"` for 20,000,000. The server rejects that form and falls back to its default, so a values-file change to either limit has had no effect. This is needed for the ingress limit to match the server.
- No other chart setting changes.
- **`sessionId` has a maximum of 256 characters.**
  - `resolveIntent` refuses a longer one with its existing "rephrase" result: `resolved: false`, `refinementNeeded: true`, `dispatch.ready: false`, and an error `{ code: 'VALIDATION_FAILED', reason: 'SESSION_ID_TOO_LONG', httpStatus: 422 }`.
  - `dispatchIntent` refuses a longer one with `status: 'error'` and `error.code: 'SESSION_ID_TOO_LONG'`.
  - Neither echoes or logs the over-long value.
- **A knowledge `query` has a maximum of 2,000 characters.** `askQueries` and `manageKnowledge` `search` refuse a longer one with error code `QUERY_TOO_LONG`, in each tool's existing error shape. Over REST, `POST /api/v1/nlp/queries` and `GET /api/v1/knowledge?q=` answer 400 `QUERY_TOO_LONG`.
- Every limit counts the JavaScript length of the value as received (before trimming, except the content minimum, which keeps REST's trimmed count). Each is checked in the tool's handler, so the MCP tool and its REST route behave alike.
- **No MCP tool input schema changes.** `MANAGE_KNOWLEDGE_TOOL_INPUT_SCHEMA`, `KNOWLEDGE_ASK_TOOL_INPUT_SCHEMA`, `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` and `DISPATCH_INTENT_TOOL_INPUT_SCHEMA` stay as they are. No zod `.max()` is added (design D3). The OpenAPI document's request schemas gain `maxLength` for `sessionId` and `query`, as documentation.
- Unchanged: every request within the limits; REST paths and success shapes; the server's body cap; the content limits and their env vars; the ingest workers that call the ingest service directly (git sync, ingest jobs).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `request-input-limits`: adds the content-length rule on the MCP ingest, the ingress body limit derived from the content limit, the `sessionId` limit on `resolveIntent` and `dispatchIntent`, and the knowledge `query` limit on `askQueries` and `manageKnowledge` search. The existing requirements are unchanged.

## Impact

- **Code:**
  - `src/interfaces/request-limits.ts`: the shared content-length check, `MAX_SESSION_ID_LENGTH` and `MAX_KNOWLEDGE_QUERY_LENGTH`.
  - `src/interfaces/rest-api.ts`: the ingest uses the shared check. The search maps `QUERY_TOO_LONG` to 400.
  - `src/tools/manage-knowledge.ts`: the ingest's content check and the search's query check.
  - `src/tools/knowledge-ask.ts`: the query check.
  - `src/tools/intent-resolution.ts`, `src/tools/dispatch-intent.ts`: the `sessionId` check.
  - `src/interfaces/routes/index.ts`: OpenAPI `maxLength`, documentation only.
- **Chart:**
  - `charts/templates/_input-limits.tpl` (new): the env rendering and the effective maximum.
  - `charts/templates/ingress.yaml`: the derived annotation.
  - `charts/templates/deployment.yaml`: the two content-limit env lines only.
  - `charts/values.yaml`: the ingress annotation block and the `knowledge.validation` comment only.
- **Tests:**
  - Unit: the shared check and the limits; each handler at the limit and one above; MCP and REST through the real HTTP server; the helm render of the annotation.
  - Integration (run by CI): the REST ingest, search, ask, resolution and dispatch at each limit and one above. The existing edge-413 ingest test becomes the server's 400.
- **Docs:** `docs/nlp-natural-language-guide.md`, `docs/analysis/deployment-configuration.md`, the knowledge REST docs, and a changelog fragment.
- **Interfaces (stated in the PR):**
  - MCP `manageKnowledge` ingest: short or over-long content now gets `INVALID_CONTENT`.
  - MCP and REST `resolveIntent`/`dispatchIntent`: a `sessionId` over 256 characters now gets `SESSION_ID_TOO_LONG`.
  - MCP and REST `askQueries` and knowledge search: a `query` over 2,000 characters now gets `QUERY_TOO_LONG`, which is 400 over REST.
  - Through the chart's nginx ingress, a body up to the server's cap now reaches the server.
  - No MCP schema change. No REST path or success-shape change. No new setting.
