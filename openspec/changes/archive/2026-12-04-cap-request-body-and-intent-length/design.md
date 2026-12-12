## Context

See proposal.md for the motivation (GitHub issue #318). Line numbers are from `main` at `dc360944` (#309 changed only `docs/**` and one test after the issue's `b2f5d3c0`, so every `src/` line the issue cites is the same). Each line number was read in the code. A measurement is marked as one and says what ran.

**The request path.** The handler in `startHttpTransport` (`src/interfaces/mcp.ts`) answers `OPTIONS` (`:532-537`) and `GET /healthz` (`:540-545`). It then checks the bearer token (`:547-573`), except on `/api/v1/openapi*` (`:549`) and when auth is off. Only after that does it read a POST or PUT body, with `parseRequestBody(req)` and no `maxBytes` (`:579-581`). A `RequestBodyTooLargeError` becomes a 413 `PAYLOAD_TOO_LARGE` (`:583-595`) and a `SyntaxError` becomes a 400 (`:597-609`). The parsed body then goes to the REST router (`:615-626`) or to the MCP transport (`:680` for an initialize, `:713` for a session). `parseRequestBody` (`:774-818`) rejects a declared `Content-Length` over `maxBytes` before reading (`:781-790`). Otherwise it counts bytes as they arrive: over the cap it calls `req.destroy()` and rejects (`:799-806`); under it, it appends `chunk.toString()` (`:808`). The comment at `:769-772` says no caller passes `maxBytes`. `RequestBodyTooLargeError` is at `:114-121`. GET, DELETE and OPTIONS bodies are never read by this handler.

**The MCP transport reads nothing itself here.** `@modelcontextprotocol/sdk` 1.32.2's `WebStandardStreamableHTTPServerTransport` uses the `parsedBody` it is given whenever that is not `undefined` (`node_modules/@modelcontextprotocol/sdk/dist/cjs/server/webStandardStreamableHttp.js:489-491`). It reads the stream itself, under its own 4 MiB default (`requestBody.js`, `DEFAULT_MAX_REQUEST_BODY_SIZE`), only when `parsedBody` is `undefined` (`:492-505`). The handler above has always consumed the stream by then. So the SDK's own limit never applies to a POST here, and the cap in `parseRequestBody` is the only one `/mcp` has.

**The routes and their largest legitimate bodies** (`src/interfaces/routes/index.ts`, `src/interfaces/rest-api.ts`):

| Route | Body | Largest legitimate body |
|---|---|---|
| `POST`/`PUT /api/v1/knowledge` | `{ content, uri, metadata? }` | `content` up to `KNOWLEDGE_CONTENT_MAX_LENGTH` characters (below) plus the `uri` and metadata: the largest body any route accepts |
| `/mcp` (POST) | JSON-RPC | `manageKnowledge` `ingest` carries `content` (`src/tools/manage-knowledge.ts:73-76`), with no length check on the MCP path, so the same order as the REST ingest |
| `POST /api/v1/nlp/resolutions` | `{ intent, submit?, sessionId? }` | a short sentence (measured below) |
| `POST /api/v1/nlp/queries` | `{ question, ... }` | a question |
| `POST /api/v1/nlp/dispatches` | a `resolveIntent` result | a few KB |
| `POST /api/v1/knowledge/rollback` | `{ uri, version }` | bytes |
| `POST /api/v1/knowledge/source/:id/reingest` | none | none |
| `PUT`/`POST /intentManagement/v5/intent/:id`, `POST /intentManagement/v5/intentSpecification`, `PUT`/`POST .../draft/:id` | IC-MS / ID-MS bodies, proxied | owned by those services; nlp-ms does not bound them |

**The knowledge-base content limit.** The ingest handler reads `KNOWLEDGE_CONTENT_MIN_LENGTH` (default 50) and `KNOWLEDGE_CONTENT_MAX_LENGTH` (default 10,485,760). A maximum that is not above the minimum falls back to 10,485,760 (`src/interfaces/rest-api.ts:1361-1367`). The handler refuses longer content with 400 `INVALID_CONTENT` (`:1381-1391`), but only after the whole body has been buffered and parsed. The values count characters (JavaScript string length), not bytes (`:1363`). The chart sets both from `knowledge.validation` (`charts/values.yaml:204-209`, `charts/templates/deployment.yaml:55-58`). The chart comment says "tune higher for large docs", so operators are expected to raise the maximum.

**Bytes per character in a JSON body.** One UTF-16 code unit of `content` takes 1 to 3 bytes as raw UTF-8. Some characters are escaped: `\n` and `"` take 2 bytes, and a character written as `\uXXXX` takes 6. Encoders write `\uXXXX` for ordinary text: Python's `json.dumps` by default (`ensure_ascii=True`) for every non-ASCII character, and Go's `encoding/json` for `<`, `>` and `&`. Six bytes per character is the upper bound for any valid encoding.

**What sits in front of the server.**
- **Ingress** (off by default, `charts/values.yaml:58`): `nginx.ingress.kubernetes.io/proxy-body-size: "10m"` (`:73`), so nginx answers 413 to a body over 10,485,760 bytes. A maximum-length ASCII ingest (10,485,760 characters plus its envelope) is already over that, so the edge refuses it today. `tests/integration/interfaces/knowledge-rest-api.test.ts:168-180` asserts the edge 413 for content one character over 10 MiB.
- **Gateway API:** the chart's `HTTPRoute` (`charts/templates/httproute.yaml`) and `Gateway` (`charts/templates/gateway.yaml`) set no body limit. Whatever the Gateway implementation applies is all there is.
- **In-cluster callers** reach the Service on port 3456 directly and pass through neither.
- **Pod memory:** the pod's memory limit is 2 GiB (`charts/values.yaml:20`).

**How long a real intent is (measured, 2026-12-04).** A script extracted every literal `intent: "..."` under `tests/`, `docs/`, `prompts/`, `shared-prompts/`, `examples/` and `eval/` (210 literals). It found median 33, p95 74, p99 96 and maximum 159 characters (`docs/nlp-dev-cluster-commands.md`). The longest intents built in code:
- `tests/integration/tools/intent-edge-cases-1.test.ts`, "handles very long intent gracefully": 852 characters.
- `tests/unit/tools/intent-resolution-interpreted-guidance.test.ts`: up to 229 characters.
- `tests/unit/tools/intent-resolution-output-schema.test.ts`: an `originalQuery` of 1,000 characters, but that is an output field, not an intent sent in.

**Where the intent goes.** `handleResolveIntentTool` logs it in full (`src/tools/intent-resolution.ts:4587`). `doIntentResolution` trims it (`:2828`) and refuses fewer than 5 characters with refinement guidance (`:2829-2841`). It sends the trimmed intent to the AI in the user message (`:2871`) and puts it in three knowledge-base search queries (`:4031-4033`). Those queries are embedded, so their size also meets the embedding model's input limit. The raw intent is then echoed as `humanExpression` (`:4608`) and stored in the audit row (`:4855`, `:4862`). The REST route passes the body to the handler without validating it against any schema (`src/interfaces/rest-api.ts:387`, `:698-707`). The MCP SDK validates `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` (`src/tools/intent-resolution.ts:68-83`), which has `min(1)` and no maximum.

**How a resolveIntent input error looks today.** Every outcome, failures included, is a result in a 200: MCP `structuredContent`, or REST `data.result` (`src/interfaces/rest-api.ts:739-786`). An input the caller can fix by rephrasing returns `resolved: false`, `refinementNeeded: true` and an `errors` entry `{ code: 'VALIDATION_FAILED', reason, message, httpStatus: 422 }`. An example is `LOCATION_NOT_PROVIDED` (`src/tools/intent-resolution.ts:4147`). `docs/CHANGELOG.md` records that contract: a `VALIDATION_FAILED` that asks the caller to rephrase carries `refinementNeeded: true`.

**Measured: the dormant cap could not answer 413 without `Content-Length` (2026-12-04).** `tmp/destroy-experiment.mjs` (not committed) copies `parseRequestBody`'s logic with a 1,000-byte cap. A Node `http.request` sends a chunked body over the cap.
- With `req.destroy()`, as at `:803`, the client gets `ECONNRESET` and never sees a status.
- With `req.pause()` and a 413 sent with `Connection: close`, the client gets `413 {"code":"PAYLOAD_TOO_LARGE"}`.

**Measured, not fixed here: multi-byte characters split across chunks.** `tmp/utf8-split.mjs` (not committed) posts 200,000 `é` through the same `body += chunk.toString()` pattern. The parsed content had 4 U+FFFD replacement characters. A multi-byte UTF-8 character split across two chunks is decoded as garbage. This is a pre-existing defect in the function this change edits. It is not about size, so it is left as a follow-up (Non-Goals).

## Goals / Non-Goals

**Goals:**
- Every POST and PUT body is capped before it is buffered, on every REST route and on `/mcp`, with the existing 413 `PAYLOAD_TOO_LARGE`, whether the request declares `Content-Length` or not.
- The cap is above the largest legitimate body, a maximum-length knowledge-base ingest, with stated headroom. It stays above it when an operator raises the content limit.
- An over-long `intent` gets a controlled result on the MCP tool and on the REST route, before any AI call, search, log of its text or audit row.
- Every request under both limits gets the same result as today.

**Non-Goals:**
- The chart. The ingress `proxy-body-size`, the Gateway, the content limits and their defaults are unchanged.
- Per-route caps (D1).
- `sessionId`'s length, the `question` of `POST /api/v1/nlp/queries`, `manageKnowledge`'s missing content check on the MCP path, and the UTF-8 chunk-split defect. All are recorded as follow-ups.
- Listing 413 in the OpenAPI document (Open Questions).
- `RESOLVE_INTENT_TOOL_INPUT_SCHEMA` and every other MCP schema.

## Decisions

### D1: One cap for every POST and PUT, derived from the knowledge-base content limit: `6 × KNOWLEDGE_CONTENT_MAX_LENGTH + 1 MiB`

`requestBodyLimitBytes()` (new, `src/interfaces/request-limits.ts`) returns `6 × max + 1,048,576`. Here `max` is the knowledge-base maximum content length, read by the same function the ingest handler now uses (`knowledgeContentLimits()`, the code moved from `rest-api.ts:1361-1367` with the same defaults and the same fallback). The HTTP handler passes this value to `parseRequestBody` for every POST and PUT. With the default `max` the cap is 63,963,136 bytes (61 MiB).

Why this value:
- **6** is the most bytes any valid JSON encoder writes for one character of `content` (Context). So no ingest whose content passes the ingest's own length check is refused by the cap, whichever client wrote it.
- **1 MiB** is for the rest of the body: the `uri`, the metadata, the keys and any whitespace. This share is a bound, not a measurement. Neither route bounds `uri` or `metadata` today: the REST ingest reads them as given (`src/interfaces/rest-api.ts:1306-1310`), and `manageKnowledge` takes `metadata` as `z.record(z.string(), z.unknown())` (`src/tools/manage-knowledge.ts:88-91`). So a body whose `uri` and metadata take more than this share, beside content at the limit, is now refused with 413 (CR-001). That is deliberate, for two reasons:
  - Metadata is copied into the stored payload of every chunk of the document (`buildChunkPayload`, `src/core/knowledge-ingestion.ts:445`). A megabyte of metadata would therefore be stored once per chunk.
  - The repository's one metadata writer, the git sync worker, sends `{ sourceIdentifier }` (`src/jobs/knowledge-git-sync-worker.ts:156`).
  
  Two unit cases pin the bound exactly: escaped content with metadata filling the body to the cap reaches the ingest check, and one byte more gets the 413.
- **Derived, not set.** The cap follows the one setting operators already tune (`knowledge.validation.maxContentLength`). Raising that setting raises the cap. There is no second value to keep above the first. `docs/analysis/deployment-configuration.md` already records that exact drift between the ingress annotation and the content limit.

Every other route's largest legitimate body is far below the cap (Context table), so one value fits all of them.

Alternatives considered:
- **Per-route caps** (a small cap on every route except the ingest): rejected.
  - `/mcp` carries `manageKnowledge` ingests, so it needs the large cap anyway.
  - The proxy routes carry IC-MS and ID-MS bodies whose maximum belongs to those services. A guessed nlp-ms cap could refuse a body they accept.
  - What would be left is a handful of REST routes. On the costly one, `resolveIntent`, D3 bounds the input that costs.
  - The brief allows per-route caps only when one value cannot fit every route; one value does.
- **A fixed cap**, for example the ingress's 10 MiB or the MCP SDK's 4 MiB: rejected. It is below a maximum-length ingest written with escapes. It would also refuse ingests that an operator who raised the content limit expects to pass, with no setting to fix it.
- **A new environment variable**: rejected. Nothing needs the cap to differ from what the content limit implies, and a second setting can drift from the first.
- **3 bytes per character** (raw UTF-8): rejected. A valid ingest written by Python's default encoder or with Go's HTML escaping can exceed it.

### D2: Over the cap, stop reading and answer 413 with `Connection: close`

When the counted bytes pass the cap, `parseRequestBody` stops reading (`req.pause()`) and drops what it buffered, instead of `req.destroy()`. Every 413 carries `Connection: close`. Node closes the connection once the response is written and never reads the rest of the body. A declared `Content-Length` over the cap is refused before any byte is read, as before, and now also with `Connection: close`. Without that header, Node drains the unread body after the response to keep the connection alive.

Why: `req.destroy()` closes the socket before the handler writes its 413. The client then sees a reset and never the status the issue requires (measured, Context).

Alternatives considered:
- **Read and discard the rest, then answer:** rejected. The server would still read a body of any size.
- **Keep the connection alive after a 413:** rejected for the same reason. Node would drain the unread body.

### D3: An intent over 2,000 characters is refused at the top of `handleResolveIntentTool`

`MAX_INTENT_LENGTH = 2000` is exported beside `RESOLVE_INTENT_TOOL_INPUT_SCHEMA`, which is unchanged. The first statement of `handleResolveIntentTool` compares the intent's length with it. It runs before the "Resolving intent" log line and before `doIntentResolution`. The length is the intent as received (JavaScript string length, the unit `KNOWLEDGE_CONTENT_MAX_LENGTH` uses), not trimmed: the raw text is what is logged, echoed and audited. A non-string intent is left to the existing missing-intent path.

Why 2,000:
- It is 12 times the longest real intent found (159) and more than twice the longest intent any test sends (852, the deliberate "very long intent" edge case), so no intent in use is refused.
- At that length, the AI's user message and each knowledge-base search query stay small (about 500 tokens of English), far below the embedding model's input limit.

Why in the handler, not in the schema:
- The REST route does not validate against the schema (Context), so a `.max()` would cover MCP only.
- Over MCP, a `.max()` makes the SDK answer its own input-validation error, not a resolveIntent result. The two interfaces would then disagree.
- One check in the handler covers both, and the schema stays as it is.

Why at the top of `handleResolveIntentTool` and not beside the too-brief check in `doIntentResolution`: the handler logs the intent (`:4587`) before `doIntentResolution` runs. The handler also reads the raw intent again after it (`applyLocationGate`, `humanExpression`, the audit row). A check inside `doIntentResolution` would still log a megabyte of text and write it to the audit row.

Alternatives considered:
- **2,000 is not the only reasonable limit.** 4,000 or 4,096 would also leave every intent in use alone. 2,000 was taken because it stays inside the embedding model's input limit even for text that tokenizes badly, and it is still far above any intent seen.
- **`.max(2000)` in `RESOLVE_INTENT_TOOL_INPUT_SCHEMA`:** rejected for the reasons above. The brief also prefers the schema unchanged.

### D4: The result is the API's existing "rephrase" error: `VALIDATION_FAILED` / `INTENT_TOO_LONG` / 422, with `refinementNeeded: true`

The result is:

```ts
{
  resolved: false,
  refinementNeeded: true,
  dispatch: { ready: false },
  errors: [{
    code: 'VALIDATION_FAILED',
    reason: 'INTENT_TOO_LONG',
    message: 'The intent is <n> characters long; at most 2000 are accepted. Please shorten it.',
    httpStatus: 422,
  }],
  requestId,
  sessionId, // when the caller sent one
}
```

It returns through `wrapMcpResponse`, as every result does. MCP gets it as `structuredContent` and REST as `data.result` in a 200.

Why: this is the shape the API already uses for input the caller fixes by rephrasing (Context). Clients that read `errors[].reason`, `refinementNeeded` or `dispatch.ready` need nothing new. `dispatch: { ready: false }` matches every result the pipeline returns. `requestId` and `sessionId` keep the call correlatable. The result passes `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` (a unit test parses it).

Alternatives considered:
- **A REST HTTP 400:** rejected. Every other resolveIntent failure is a 200 with the result. A 400 for this one would be a new response shape on this route, and MCP would still answer a result.
- **Refinement guidance only** (like the too-brief check, no `errors`): rejected. The limit is a rule the caller broke, not an ambiguity. `errors` names it with a reason code that a client can test.

### D5: No audit row and no intent text in the log for a refused intent

The refusal writes one log line, `Intent rejected: too long`, with `requestId`, `intentLength` and `maxLength`. It writes no audit row.

Why: the audit row stores `human_expression` in full, and keeping the oversized text out of the log, the audit table and the AI is the point of the limit. Other input refused before the tool runs is not audited either: a 401, a 413, a body that is not JSON.

Alternatives considered:
- **An audit row with the intent truncated:** rejected. It would put a resolution row in the trail for a call that resolved nothing, and add a truncation rule to `human_expression`, which today is always the text as received.

## Risks / Trade-offs

- [Risk] An ingest whose `uri` and metadata together take more than about 1 MiB, beside content at the limit, now gets 413 instead of being stored (CR-001). → Mitigation: such metadata would be copied onto every chunk, and the repository's only writer sends one short field (D1). The bound is stated in the changelog and in `docs/analysis/deployment-configuration.md`. A controlled per-field limit is an Open Question.
- [Risk] The cap is large (61 MiB by default), so several concurrent maximum-size bodies can still use a lot of the 2 GiB pod. → Mitigation: the cap removes the unbounded case the issue names (one body of any size). The ingress limits external callers to 10 MiB. In-cluster callers are authenticated. The per-route alternative stays open if the owner wants it (Open Questions).
- [Risk] A caller that sends an intent over 2,000 characters today gets `INTENT_TOO_LONG` instead of a resolution. → Mitigation: the longest intent found in use is 159 characters. The limit and its reason code are in the user guide and the changelog.
- [Risk] A client that is still uploading when the 413 arrives may report a broken pipe or reset instead of the 413, depending on whether it reads the response before it finishes writing. → Mitigation: the server sends the full 413 first and closes only after it is written. `tests/integration/helpers/http-client.ts` already accepts a reset after a full 413. A client that sends `Content-Length` gets the 413 before it sends any of the body.
- [Risk] A misconfigured `KNOWLEDGE_CONTENT_MAX_LENGTH` (for example `10m`, or a value not above the minimum) changes the cap. → Mitigation: the cap uses exactly the content limit the ingest enforces, with its existing fallback to the default. The two can never disagree, and a bad value gives the default cap.
- [Trade-off] A POST or PUT to the unauthenticated `/api/v1/openapi` path still has its body read before the router answers (`src/interfaces/mcp.ts:549`, `:579-581`). The read is now capped; skipping it is a follow-up.

## Migration Plan

No migration needed: no data, schema or setting changes. Rollback is a revert. Bodies are then read in full again and long intents resolve as before.

## Open Questions

- **Should the OpenAPI document list 413 on every POST and PUT route?** `PayloadTooLargeErrorSchema` exists (`src/interfaces/schemas/common.ts:102-109`) but no route's `errorResponses` uses it, so the published document does not mention the cap. Adding it changes the published REST contract document, so it is left to the owner.
- **Should the ingest bound `uri` and `metadata` itself, with its own controlled error?** Neither has a size limit today. The cap now bounds them together with the JSON around them at about 1 MiB, answered with the 413 (D1, CR-001). Adding a per-field limit adds a validation rule to the ingest route and to the `manageKnowledge` tool, so it is left to the owner. It would only matter for bodies under the cap: one over the cap is refused before it is parsed.
- **Should the cap be tighter on routes other than the knowledge-base ingest and `/mcp`?** D1 explains why one value was taken. The owner may prefer a small cap on the REST routes whose bodies nlp-ms defines (`resolutions`, `queries`, `dispatches`, `rollback`).
