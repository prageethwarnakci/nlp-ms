## Context

See proposal.md for the motivation (GitHub issue #345). Line numbers are from `main` at `034d16cc`.

**The content-length rule today.** `knowledgeContentLimits()` (`src/interfaces/request-limits.ts:30-34`) reads `KNOWLEDGE_CONTENT_MIN_LENGTH` (default 50) and `KNOWLEDGE_CONTENT_MAX_LENGTH` (default 10,485,760). The body cap reads the same function (`:42-44`).

REST's ingest handler (`src/interfaces/rest-api.ts:1288`) checks, in order:
1. the `uri` (`:1318-1347`);
2. that `content` is not empty or whitespace only, else 400 `INVALID_REQUEST` (`:1350-1360`);
3. `content.trim().length < min`, else 400 `INVALID_CONTENT` "Content must be at least N characters", details `{ contentLength, minLength }` (`:1370-1379`);
4. `content.length > max`, else 400 `INVALID_CONTENT` "Content must not exceed N characters", details `{ contentLength, maxLength }` (`:1381-1391`).

Only then does it run its duplicate-content search (`:1418-1424`, a search with `content.substring(0, 500)`) and call the `manageKnowledge` handler (`:1513-1519`). The MCP `handleIngestOperation` (`src/tools/manage-knowledge.ts:160`) checks only that `content` and `uri` are present (`:168-180`). A tool-level ingest failure reaching REST is mapped to 500 `INGEST_ERROR`, except conflicts (`rest-api.ts:1529-1541`).

**Error envelopes.**
- **`manageKnowledge`:** `createErrorResponse(message, details)` (`manage-knowledge.ts:150-155`) gives `{ success: false, error: { message, ...details } }`. A code goes in as `error.code`, as the ingest conflict does (`:249-253`).
- **`askQueries`:** `{ success: false, error: { code, message, details? } }` (`src/tools/knowledge-ask.ts:71-81`). REST maps `PLUGIN_UNAVAILABLE` and `AI_NOT_CONFIGURED` to 503, `SYNTHESIS_ERROR` to 500, and every other code to 400 (`rest-api.ts:2193-2198`).
- **REST knowledge search** (`GET /api/v1/knowledge`, `rest-api.ts:1591-1700`): maps any tool failure to 500 `SEARCH_ERROR` (`:1665-1675`).
- **`resolveIntent` and `dispatchIntent` over REST:** both go through `handleToolExecution` (`rest-api.ts:669-814`). It passes the body unvalidated and always answers 200 with the result in `data.result`.

**Where the inputs go.**
- **resolveIntent `sessionId`** (`src/tools/intent-resolution.ts:91-94`):
  - logged in full (`:5101`);
  - echoed (`:5094`, `:5381`);
  - stored in audit `session_id TEXT` (`:4822`), which has a btree index (`migrations/001_create_resolutions_table.sql:5,28`). PostgreSQL limits a btree index entry to about a third of a page (2,704 bytes with 8 KiB pages), so a longer value makes the audit insert fail.
- **dispatchIntent `sessionId`:**
  - echoed in the result;
  - not part of the dispatch audit row;
  - every dispatch call, refused or not, writes an audit row (`src/tools/dispatch-intent.ts:948-985`).
- **The knowledge `query`:**
  - embedded for search;
  - for `askQueries`, also sent to the AI.
  - `searchKnowledgeBase` is also called internally, bypassing both handlers:
    - by `askQueries`' AI-generated sub-queries (`knowledge-ask.ts:197`);
    - by resolveIntent with queries built from the intent, up to about 2,060 characters (`intent-resolution.ts:4403-4407`);
    - by the REST ingest's duplicate check (500 characters).

**MCP schemas are published.** The zod raw shapes are passed to `server.registerTool({ inputSchema })` (`src/interfaces/mcp.ts:227-236`) and to the REST tool registry (`GET /api/v1/tools`, `src/interfaces/rest-registry.ts:129-143`). The dispatch shape is also an AI tool definition (`dispatch-intent.ts:281-284`). When a call fails the SDK's input validation, MCP SDK 1.32.2 answers a generic `isError` text, "Input validation error: …" (`node_modules/@modelcontextprotocol/sdk/dist/cjs/server/mcp.js:225-236`), not the tool's coded result.

**The chart passes the content limits to the server in a form the server rejects (measured, 2026-12-05, Helm v3.20.2).**
- `charts/templates/deployment.yaml:55-58` renders `KNOWLEDGE_CONTENT_MIN_LENGTH` and `KNOWLEDGE_CONTENT_MAX_LENGTH` with `{{ .Values.knowledge.validation.… | quote }}`.
- Helm reads a number from a values file as a float64, and `quote` prints a large one in exponent form. `helm template ./charts` renders the default maximum as `"1.048576e+07"`. With a values file setting `maxContentLength: 20000000`, it renders `"2e+07"`. Only `--set` gives `"20000000"`.
- The server parses these with `parsePositiveIntEnv` (`src/core/env-parse.ts:24-29`). It accepts only `^\d+$` greater than 0, and otherwise keeps the default.
- So the server runs on its default maximum, 10,485,760, whatever a values file says. That the default is also 10,485,760 has hidden this.
- The server also falls back to the default maximum when the maximum is not above the minimum (`request-limits.ts:30-34`).
- Any ingress limit the chart derives must therefore use the maximum the server actually ends up with, not the raw value.

**The ingress.**
- `charts/templates/ingress.yaml:11-16` renders `include "nlp-ms.annotations" (dict "global" .Values.annotations "local" .Values.ingress.annotations)`. The helper (`charts/templates/_helpers.tpl:69-76`) merges local over global and writes the result with `toYaml`.
- `charts/values.yaml:71-73` sets `proxy-body-size: "10m"`.
- The integration cluster installs this chart with `ingress.enabled=true` behind ingress-nginx v1.15.1 (`tests/integration/infrastructure/run-integration-tests.sh:1525`, `:1899-1911`).
- `tests/integration/interfaces/knowledge-rest-api.test.ts:168-180` asserts nginx's 413 for content one character over 10 MiB.
- Chart rendering is unit-tested with `helm template` under `tests/unit/helm/`, which CI runs.

## Goals / Non-Goals

**Goals:**
- One content-length rule, from one function, on the REST and MCP ingests.
- The chart's nginx ingress passes every body the server accepts, and keeps doing so when an operator raises the content limit.
- `sessionId` and the knowledge `query` are bounded, with a controlled, coded error on both transports, before anything stores, embeds, logs or sends them.

**Non-Goals:**
- **The Gateway API path.** The chart's `HTTPRoute` sets no body limit today (archive design `:30`); unchanged.
- **Any other chart setting.** Issue #350 edits the chart in parallel, for the replica guard. This change touches only:
  - the ingress annotation and its values comment;
  - the `knowledge.validation` comment;
  - the rendering of the two content-limit env vars it derives from (D2).
- **Per-field limits on `uri` and `metadata`.** That is the #318 open question; still open.
- **`GET /api/v1/nlp/audit/resolutions?sessionId=`.** It is a read filter, not stored, and is bounded by the URL's length.
- **The ingest workers** (`src/jobs/knowledge-git-sync-worker.ts:158`, `src/jobs/knowledge-ingest-worker.ts:58`). They call the ingest service directly and keep their own paths.
- **Internal searches.** The query limit is for caller input only.
- **Making the new limits configurable.** They are constants, like `MAX_INTENT_LENGTH`.

## Decisions

### D1. One shared content-length check, applied by both ingests, with the full REST rule

Add a function beside `knowledgeContentLimits()` in `src/interfaces/request-limits.ts`. It takes the content and `env` and returns either nothing, or `{ code: 'INVALID_CONTENT', message, details }`:
- **min:** `content.trim().length < min` gives "Content must be at least N characters" with `{ contentLength, minLength }`;
- **max:** `content.length > max` gives "Content must not exceed N characters" with `{ contentLength, maxLength }`.

The messages and details are REST's today.

**REST:** replaces its two inline checks with this call and sends the same 400. Order and output are unchanged, so the call stays before the duplicate search.

**MCP:** `handleIngestOperation` calls it right after the existing `content`/`uri` presence checks, before the plugin check and before job mode branches. It returns `createErrorResponse(message, { code: 'INVALID_CONTENT', operation: 'ingest', ...details })`.

**Why the full rule, minimum included:**
- The issue asks for "the same content-length rule as REST". REST's rule is both bounds.
- The chart documents both bounds as the knowledge-base's validation (`charts/values.yaml:204-209`, "Prevent trivial/low-quality documents").
- A shared function that applied only the maximum on MCP would be a second rule under one name.

The minimum is a behavior change for MCP callers who ingest documents under 50 characters, so it is stated in the proposal, the PR and the changelog. Whitespace-only content over MCP gets `INVALID_CONTENT` from the minimum. MCP has no separate `INVALID_REQUEST` for it, and the presence check keeps its message for a missing or empty string.

**Why `src/interfaces/request-limits.ts`:**
- The file exists so that the content check and the body cap read one value (`:1-5`).
- `src/tools` already imports from `src/interfaces` (`src/tools/version.ts:23`).
- `request-limits.ts` imports only `src/core/env-parse`, so there is no cycle.
- AGENTS.md's MCP-vs-plugin boundary is about `packages/agentic-tools/`, and does not apply between two `src/` files.

**Alternatives considered:**
- **Have the tool check, and map `INVALID_CONTENT` to 400 in REST's failure mapping.** That would move REST's check after its duplicate search, which then runs on content it is about to refuse.
- **A copy of the check in the tool.** The issue rules it out, and it would drift.
- **Maximum only on MCP.** Rejected above.

### D2. The chart derives `proxy-body-size` from the content maximum the server uses, and an explicit annotation wins

**Two parts:**
1. Pass the content limits to the server as plain integers, so the server gets the value the operator set.
2. Derive the ingress limit from the maximum the server will actually use, by the server's own rules.

Both go through new named templates in a new file, `charts/templates/_input-limits.tpl`. `_helpers.tpl` is not edited, because #350 may add its guard there.

- **`nlp-ms.knowledgeContentLengthEnv`** (part 1). It renders a `knowledge.validation` value for the env var:
  - an integral number (float64 or int) is rendered as `printf "%d"`: `10485760` → `"10485760"`;
  - anything else is rendered as its string form, unchanged, so the server's parser judges it exactly as today: `"10m"`, `100.5`, `-5`, `0`.
  
  `deployment.yaml:55-58` uses it for both env lines. Those four lines are the only `deployment.yaml` change. #350's replica change is at `:13`, a different hunk.
- **`nlp-ms.knowledgeContentMaxEffective`** (part 2). It mirrors `knowledgeContentLimits()` (`request-limits.ts:30-34`) over what part 1 renders:
  - each of min and max is accepted only if its rendered string matches `^[0-9]+$` and is greater than 0; otherwise it takes its default (50, 10,485,760);
  - the maximum must be above the minimum, otherwise the default maximum is used.
  
  This is `parsePositiveIntEnv` and its min/max fallback, step for step.
- **The ingress** computes `6 × effectiveMax + 1048576`. It renders that as a plain byte count under `nginx.ingress.kubernetes.io/proxy-body-size`, only when neither `ingress.annotations` nor the global `annotations` sets that key. Precedence: `ingress.annotations`, then global `annotations`, then the derived value. The derived value is merged under the user's annotations before the existing `nlp-ms.annotations` helper is called. That helper and its other callers stay byte-identical.
- **Conversions (CR-005):**
  - The number branch applies `int64` only to number types (`kindIs "float64"`/`"int64"`/`"int"`), and only when the value is integral, before `printf "%d"`.
  - The string branch converts a digit string with `atoi`, never with `int64`. Sprig's `int64 "010"` reads octal and gives 8, while the server's `Number("010")` gives 10.
  - The fail message prints the value as the operator wrote it, not a converted or clamped number.
- **Bound:** if the effective maximum is over 1,000,000,000,000 characters, rendering fails with a message naming the value. The server multiplies in IEEE doubles, which are exact only up to 2^53. At that size neither side's arithmetic is guaranteed exact, and no real deployment configures it. This is the chart's only new `fail`, and it is reachable only through an absurd value.

**Why mirror the server rather than fail rendering on every invalid value:**
- A `fail` would turn a misconfiguration the server tolerates today (it falls back) into a failed `helm upgrade`. That is a chart behavior change beyond the ingress.
- Mirroring keeps the invariant, ingress limit = server cap, for every input, valid or not, with no new failure for any realistic value.

`charts/values.yaml` removes the `"10m"` line and keeps a commented example. Helm cannot tell a default from a value the user set, so a default there would always override the derived value. The comment says:
- the chart sets the limit to the server's body cap, `6 × maxContentLength + 1 MiB`;
- why 6: a JSON `\uXXXX` escape is 6 bytes;
- that an explicit value must be at least that, or the edge refuses ingests the server accepts.

The `knowledge.validation` comment (`:204-206`) drops "raise ingress proxy-body-size to match", since that is now automatic.

**Why derive rather than a literal `"61m"`:**
- A literal drifts the moment an operator raises `maxContentLength`, which the chart invites ("tune higher for large docs"). That drift is exactly how `10m` went stale.
- The derivation is the same formula as `requestBodyLimitBytes()`, so the edge and the server agree for every content limit.

**Why plain bytes:**
- nginx's `client_max_body_size` takes a plain byte count.
- `63963136` is exact. A suffix would need rounding up.

**What an operator sees after upgrade:**
- An operator who had set `proxy-body-size` explicitly keeps it.
- An operator on the default moves from 10 MiB to 61 MiB at the edge. That matches what in-cluster callers could already send, and what the server caps.

**Alternatives considered:**
- **Raise the literal to `"61m"`:** drifts, as above.
- **A new `ingress.proxyBodySize` value:** a second knob for the same fact.
- **Derive from the server at runtime:** not possible for an annotation.

### D3. Checks live in the handlers; the MCP input schemas stay unchanged

Each limit is checked in the handler both transports already share:
- `handleResolveIntentTool`;
- `handleDispatchIntentTool`'s input validation, beside `INVALID_INPUT` (`dispatch-intent.ts:425-438`);
- `handleKnowledgeAskTool`, after the empty-query check (`knowledge-ask.ts:126-131`);
- `handleSearchOperation`, after the missing-query check (`manage-knowledge.ts:646-651`).

**Why not zod `.max()`.** This is #318's D3 reasoning (archive `design.md:99-116`), and it still holds:
- `.max()` would change the published schema in MCP `tools/list`, `GET /api/v1/tools` and the dispatch AI tool definition.
- Over MCP, a too-long value would get the SDK's generic "Input validation error" text instead of the tool's coded result.
- REST does not validate against these schemas, so the two transports would disagree.

The OpenAPI route schemas in `src/interfaces/routes/index.ts` document the new limits. These schemas only document the REST API and are never applied to a request (`knowledge-ask.ts:134-136`). The coder confirms that for each schema touched; if any one is applied at request time, its `.max()` is dropped, so the handler stays the only check.
- **Queries body (`:94-98`):** `query` gains `.max(2000)`.
- **Resolutions body (`:166-170`):** `sessionId` gains `.max(256)`.
- **Search query (`:305-312`):** both aliases, `q` and `query`, gain `.max(2000)`.
- **Dispatches body (`:191-195`):** it is `z.record(z.string(), z.any())`, which has no `sessionId` field to constrain. It becomes `z.object({ sessionId: z.string().max(256).optional() }).catchall(z.any())`, which still documents every other key as accepted.

`schema/openapi.json` is generated and committed by the release workflow (`release.yml:431`), so this change does not hand-edit it. The coder checks whether any test compares it and, if one does, regenerates it with the repository's own script.

**The query check is in the handlers, not in `searchKnowledgeBase`,** because internal callers pass longer queries (Context).

### D4. `sessionId`: 256 characters, `SESSION_ID_TOO_LONG`, never echoed or logged when refused

`MAX_SESSION_ID_LENGTH = 256` in `request-limits.ts`. It counts the JavaScript length of a string `sessionId` as received. A non-string `sessionId` keeps today's handling.

**Why 256:**
- A `sessionId` is an opaque correlation id ("echoed back unchanged", `intent-resolution.ts:93`). The ids clients generate are a UUID (36), a ULID (26) or a prefixed id. 256 leaves several times that.
- It keeps the audit `session_id` index far below PostgreSQL's btree entry limit (2,704 bytes), even at 4 bytes per character (1,024 bytes).
- It keeps log lines and echoed results small.
- Anything that needs more is not an id.

**resolveIntent.** The check sits at the top of `handleResolveIntentTool`, next to the `INTENT_TOO_LONG` check. It uses the same "rephrase" shape (#318 D4): `VALIDATION_FAILED` / `SESSION_ID_TOO_LONG` / 422, with `refinementNeeded: true`.
- **Both inputs too long:** the result carries both errors, so the caller fixes both in one round trip.
- **No echo:** the over-long `sessionId` is not echoed. Echoing it would return the very payload the limit exists to bound.
- **The log line** carries its length only.
- **Nothing runs:** no AI call, search or audit row follows, as for `INTENT_TOO_LONG`.

**dispatchIntent.** The check is the first statement of the input validation in `handleDispatchIntentToolInner`. It runs before the `dryRun`/`override` type checks (`dispatch-intent.ts:425-438`), every one of which echoes the caller's `sessionId`. It also runs before the verdict and token checks and before anything is sent. So a call with an over-long `sessionId` and, say, `dryRun: "yes"` gets `SESSION_ID_TOO_LONG` with no echo, not `INVALID_INPUT` with the value echoed. It returns `{ status: 'error', error: { code: 'SESSION_ID_TOO_LONG', message } }`, without `sessionId`.
- **Audit:** the dispatch audit row is still written, as for every dispatch error. That row does not store the `sessionId`.
- **Why a code of its own, not `INVALID_INPUT`:** it matches resolveIntent's reason, so one id rule has one name across both tools.

**Alternatives considered:**
- **64:** too tight for prefixed or composite ids, for no gain.
- **2,000, matching the intent:** too close to the index limit at multi-byte widths.
- **Truncating instead of refusing:** a correlation id that silently changes breaks correlation.

### D5. Knowledge `query`: 2,000 characters, `QUERY_TOO_LONG`, 400 over REST

`MAX_KNOWLEDGE_QUERY_LENGTH = 2000` in `request-limits.ts`, shared by `askQueries` and `manageKnowledge` `search`. It counts the JavaScript length as received.

**Why 2,000:**
- A query is the same kind of caller text as an intent: a question in natural language. Matching `MAX_INTENT_LENGTH` gives callers one number to remember.
- It is well above any real question.
- It must be at least 500, because the REST ingest's duplicate check calls the search handler with 500 characters (`rest-api.ts:1420`). A failure there is only logged (`:1487-1494`), so a lower limit would silently disable deduplication.
- Embedding models accept far more than 2,000 characters, so the limit bounds caller input and AI cost, not a model constraint.

**Errors:**
- **`askQueries`:** `{ success: false, error: { code: 'QUERY_TOO_LONG', message, details: { queryLength, maxLength } } }`. REST already maps an unlisted code to 400 (`rest-api.ts:2193-2198`), so the route needs no change.
- **`manageKnowledge` search:** `createErrorResponse(message, { code: 'QUERY_TOO_LONG', operation: 'search', queryLength, maxLength })`. REST's `handleKnowledgeSearch` maps that code to 400 `QUERY_TOO_LONG` with `{ queryLength, maxLength }` details, instead of its generic 500 `SEARCH_ERROR`. The handler stays the one place the limit is checked.
- **Logs:** the log lines for a refused query carry its length only.

**Alternatives considered:**
- **A REST pre-check in `handleKnowledgeSearch`:** a second copy of the limit.
- **Separate limits for ask and search:** no reason for them to differ.

### D6. Tests at each limit and one above, on both transports

**Unit tests** (coder; `tests/unit/`):
- **The shared check and the constants:** `tests/unit/interfaces/request-limits.test.ts`. Each bound at the limit and one past it, and env overrides.
- **Each handler at the limit and one above:**
  - the intent-length test file's sibling for `sessionId`;
  - `dispatch-intent-input-validation.test.ts`;
  - `knowledge-ask.test.ts`;
  - the manage-knowledge ingest and search tests.
- **MCP and REST through the real HTTP server and the MCP SDK client:** `tests/unit/interfaces/request-input-limits-http.test.ts`. It covers MCP ingest `INVALID_CONTENT`; ask and search `QUERY_TOO_LONG` (400 over REST); and resolve and dispatch `SESSION_ID_TOO_LONG`. Unit tests may lower `KNOWLEDGE_CONTENT_MAX_LENGTH` through env, so content tests stay small.
- **The schemas are unchanged:** the existing schema-shape tests keep passing unmodified. That is the evidence.
- **The dispatch ordering:** the dispatch unit tests also send an over-long `sessionId` together with a non-boolean `dryRun`, and with a non-boolean `override`. Each gets `SESSION_ID_TOO_LONG` with no echo.
- **The chart:** a new `tests/unit/helm/ingress-body-size.test.ts` renders the chart and checks:
  - the default renders `63963136`;
  - a values-file `maxContentLength: 20000000` renders `121048576`, and the env var renders as `"20000000"`, not `"2e+07"`;
  - the env vars render as plain integers for the defaults;
  - the server's fallbacks give `63963136`: a maximum not above the minimum, `"10m"`, `0`, a negative value, a fractional value, and an invalid minimum;
  - the string `"010"` is read as 10 characters, as the server reads it (not octal). It is not above the minimum of 50, so the annotation is the default cap. A minimum of `"010"` with a maximum of 20 gives `6 × 20 + 1048576`;
  - a YAML `1e20` fails rendering (over the bound);
  - the over-bound value fails rendering;
  - an `ingress.annotations` override and a global `annotations` override each win.

**Integration tests** (tester; `tests/integration/`, REST through the real ingress; CI runs them). Integration tests reach the server only over REST, so the MCP path is covered by the unit HTTP test, as #318 did.
- **The existing edge-413 case** (`knowledge-rest-api.test.ts:168-180`) becomes the server's 400 `INVALID_CONTENT` with `maxLength` for content one character over.
- **A lightweight at-limit case** sends exactly the maximum content, in ASCII, with an invalid `uri`. The uri check runs first, so the server's 400 `INVALID_URI_FORMAT`, not nginx's 413, shows a maximum-length document reaches the server.
- **The ingress at the cap** (CR-004). This case shows that the ingress limit is the server's cap, not merely above 10 MiB:
  - It sends a body of exactly 63,963,136 bytes: maximum-length content written entirely as `\uXXXX` escapes, an invalid `uri`, and metadata padding that fills the body to the cap. The server's 400 `INVALID_URI_FORMAT` proves nginx passed it.
  - The same body one byte longer gets a 413. With the ingress at exactly the cap, that 413 is nginx's.
  - **How the body is built (CR-006).** The content is a control character such as U+0001, repeated to the maximum length. `JSON.stringify` writes each one as a 6-byte `\u0001` escape, so the existing client's `post`, which always stringifies, produces the escaped body. The metadata padding is sized with `Buffer.byteLength` on the stringified body, so the total is exactly the cap, or the cap plus one.
  - **Asserting the 413.** The case asserts the HTTP status. nginx's 413 is an HTML page, which the client surfaces as `INVALID_JSON` with "413" in the message; the server's 413 is JSON `PAYLOAD_TOO_LARGE`. Either is accepted.
  - **A reset connection.** nginx may answer early and close while the client is still writing (#339). The client must then still read the response. If the existing client loses it, the tester uses or adds a send that keeps reading after a write error, as #339's unit-test client does (`tests/unit/interfaces/_helpers/http-test-server.ts`), rather than accepting a reset connection as a pass.
- **Search and ask** with a 2,000- and a 2,001-character query.
- **Resolution and dispatch** with a 256- and a 257-character `sessionId`.

**Integration RED evidence.** The test cluster's name is shared with units running in parallel, so integration tests are not run locally. The tester commits the integration tests on their own. The branch is pushed, and CI is triggered on it with `workflow_dispatch` before the implementation is committed, so the new cases' failure is recorded by a real run. The PR's CI is the GREEN gate.

### D7. Audit follow-ups folded in (security audit of 90ef2adc)

**M1: the OpenAPI auth exemption covers reads only.**
- **Problem:** `src/interfaces/mcp.ts:552-554` skips authentication for any request whose path starts with `/api/v1/openapi`, whatever its method. POST and PUT bodies are then read and parsed (`:586`) before routing. So an unauthenticated caller can make the server buffer and parse a body up to the server cap.
- **Why it belongs here:** the problem predates this change, but D2 makes it six times larger at the edge (10 MiB to 61 MiB).
- **Fix:** the exemption applies only to `GET` and `HEAD`. Every other method on those paths goes through the bearer check, so an unauthenticated POST gets 401 before its body is read. The OpenAPI document is only ever served on GET (`src/interfaces/routes/index.ts:269`).
- **Alternative considered:** reading bodies only after routing. That is a larger restructuring of the request path, left for later.

**H1, found by the audit's second pass: the exemption must match the normalized path the router serves.**
- **Problem:** the exemption tests the raw `req.url` with `startsWith('/api/v1/openapi')` (`src/interfaces/mcp.ts:555-557`), and `restApiRouter.isApiRequest(req.url)` (`:630`) also takes the raw URL. But the router matches `new URL(req.url).pathname`, which resolves `..` and `%2e%2e`. So a GET whose raw path starts with `/api/v1/openapi` but resolves to another route skips authentication and reaches that route's handler. Every GET route is exposed: the audit lists, knowledge search, documents and versions, and the IC-MS/ID-MS GET proxies, which call out with the service's bearer token. The audit confirmed this against a real server with auth enabled.
- **History:** this predates this change, but it sits on the line M1 edits. Without the fix, the claim "only reads of the OpenAPI document skip authentication" would be false.
- **Fix:**
  1. Compute the normalized pathname once per request, exactly as the router does.
  2. Exempt only a GET/HEAD whose normalized pathname equals the OpenAPI route (`src/interfaces/routes/index.ts:269`). If the router serves the document at more than one path, exempt exactly those.
  3. Route with that same pathname, so authentication and routing cannot disagree about which route a request is for.
- **Alternative considered:** rejecting raw URLs that contain dot segments. That would be a second, different normalization rule beside the router's, the very mismatch that caused this.

**M2: a non-string `sessionId` is refused.**
- **Problem:** over REST the body is not validated against the schema, so a `sessionId` that is an array or an object skipped D4's string-only length check. It was then logged, echoed and written to the audit `session_id`.
- **Fix:** a present `sessionId` that is neither a string nor `null` is refused:
  - resolveIntent: reason `SESSION_ID_INVALID`, in D4's result shape;
  - dispatchIntent: `INVALID_INPUT` "sessionId must be a string.", checked first like D4.
- `null` keeps today's handling, as absent, because REST clients send it.
- Over MCP the SDK's schema already rejects a non-string.

**N1: a `null` or empty `proxy-body-size` override counts as unset.** The derived value is used, instead of rendering `null`.

### D8. PR Cross-Agent Review (Codex terra, PR #364) follow-ups

**CR-001: tool traces must not record a refused value, and the traced input is bounded.**
- **Problem:** both transports wrap every tool handler in `withToolTracing` (`src/interfaces/mcp.ts:198` REST, `:226` MCP). Before the handler runs, that wrapper writes the whole input, `JSON.stringify(args, null, 2)`, into the span attribute `gen_ai.tool.input` (`src/core/tracing/tool-tracing.ts:60`). No span attribute length limit is configured anywhere (no `spanLimits` or `attributeValueLengthLimit` in `src/` or the chart). So when tracing is on, a value the handler is about to refuse is exported in full: an over-long or non-string `sessionId`, which D4 and D7 say is never echoed, logged or stored, and an over-long query. Over REST, which does not check the body against the schema, that includes nested values of any size up to the body cap.
- **Fix, part 1 — core stays tool-agnostic:** `withToolTracing` takes an optional `options.traceInput`. When it is given, the span records that value instead of `args`. The handler still receives `args` unchanged, so no error contract changes.
- **Fix, part 2 — the interfaces layer redacts refused values:** a new `toolInputForTrace(toolName, args)` in `src/interfaces/request-limits.ts`, beside the limits it applies, returns a shallow copy of `args`. Both registrations in `mcp.ts` pass that copy as `traceInput`. In the copy, a value the handler will refuse is replaced by a marker string carrying only its length or JSON type, e.g. `[refused: 257 characters]` or `[refused: array]`. No part of the value itself is kept.
  - `resolveIntent`: `sessionId` (a non-string other than `null`, or more than 256 characters), and `intent` (more than `MAX_INTENT_LENGTH`, #318's limit; same mechanism, same reason).
  - `dispatchIntent`: `sessionId`, with the same rule.
  - `askQueries` and `manageKnowledge`: `query` of more than 2,000 characters.
  - Values within the limits are recorded as today.
  - `MAX_INTENT_LENGTH` moves from `src/tools/intent-resolution.ts` to `request-limits.ts`, and the tool module re-exports it. The tool modules already import `request-limits.ts`, so the reverse import would be a cycle. The tool names are written as literals there for the same reason, and a unit test pins them to the tools' name constants.
- **Fix, part 3 — a cap on every tool's traced input:** in `withToolTracing`, the serialized input is recorded only up to 65,536 characters. A longer one is cut there and ends with a marker giving the full length. This bounds what any tool's input can put into a trace, including REST fields that no tool checks, and the legitimate ingest content of up to 10,485,760 characters that is traced in full today. An OTLP exporter would likely drop a span that large anyway (gRPC's default message limit is 4 MiB).
- **Alternatives considered:**
  - Validating before tracing: a refused call would then leave no tool span at all, losing the observability of refusals.
  - Configuring the SDK's `attributeValueLengthLimit`: it truncates, which keeps a prefix of the refused `sessionId` or query, and it applies to every attribute, including AI prompts and responses.
  - Redacting by key name across all tools: `sessionId` and `query` can mean other things in other tools, so the redaction is keyed by tool.

**CR-002: the 1e12 bound on the content maximum applies whether or not the annotation is overridden.**
- **Problem:** `charts/templates/ingress.yaml` calls `nlp-ms.ingressProxyBodySize`, which runs the bound, only when it derives the annotation. With an explicit local or global `proxy-body-size`, a content maximum above 1,000,000,000,000 rendered without error. The server then received that maximum and derived a correspondingly huge body cap.
- **Fix:** with the ingress enabled, `ingress.yaml` always evaluates the effective maximum, and its bound, first. Only then does it choose the annotation value.

## Risks / Trade-offs

- **[Risk] An MCP caller that ingests documents under 50 characters starts getting `INVALID_CONTENT`.** → Mitigation: this is REST's rule already, and the chart's documented validation. It is stated as a behavior change in the proposal, the changelog fragment and the PR. The limit stays configurable through `KNOWLEDGE_CONTENT_MIN_LENGTH`. The git-sync and job workers are unaffected (Non-Goals).
- **[Risk] ingress-nginx's annotation validation refuses a plain byte count.** This was not verified in a cluster. → Mitigation: nginx's `client_max_body_size` accepts plain bytes. The integration at-limit case (D6) runs through ingress-nginx v1.15.1 in CI and fails visibly (nginx 413, or the annotation dropped) if the value is not applied. Fallback if CI shows a problem: render it as whole MiB rounded up (`61m` with the defaults), still derived.
- **[Risk] Fixing the env-var rendering makes a values-file `maxContentLength` or `minContentLength` take effect for the first time.** An operator who set one, believing it applied, gets that value now. → Mitigation: that is the documented meaning of those values. The changelog fragment names the fix. The defaults render to the same numbers the server used before, so a default install is unchanged.
- **[Risk] The at-cap integration case uploads about 61 MiB through the local ingress and makes the server parse it.** → Mitigation: the body is refused at the uri check, before any embedding or storage. #318 sized the pod for this cap. The upload is over loopback inside the kind node. It is a single case.
- **[Risk] An operator who set a global `annotations.nginx.ingress.kubernetes.io/proxy-body-size` sees it overridden.** → Mitigation: the precedence in D2 puts any explicit setting, global or ingress, above the derived value, and the helm unit test pins both.
- **[Risk] Raising the edge limit from 10 MiB to 61 MiB lets external callers send larger bodies.** → Mitigation: the server already caps every body at that size before buffering (#318 D1). In-cluster callers could already send it. Pod memory was sized for that cap in #318.
- **[Risk] A client that sends a long `sessionId` today starts getting errors.** → Mitigation: 256 is several times any generated id. The error says the limit. Nothing is truncated silently.
- **[Risk] Merge conflict with #350**, which edits the chart in parallel. → Mitigation: in `values.yaml`, only the ingress annotation block, its comment and the `knowledge.validation` comment change. Beyond that, `ingress.yaml`, the four env lines at `deployment.yaml:55-58`, and a new `_input-limits.tpl`. #350's replica change is at `deployment.yaml:13`, a different hunk, and its guard is elsewhere. `_helpers.tpl` is not touched. `docs/analysis/deployment-configuration.md` may conflict textually in a different hunk; resolve by keeping both.
- **[Trade-off] The derived ingress limit applies to every route behind the Ingress, not only the ingest** (audit L1).
  - This matches the server, whose one body cap also covers every route (#318 D1 rejected per-route caps).
  - A separate Ingress for the knowledge paths would let other routes keep a smaller edge limit. That is a possible follow-up, not part of this change.
- **[Trade-off] The new ingest-rejection warning logs the `uri`, which has no length limit of its own** (audit I1).
  - The same handler already logged the `uri` before this change.
  - Bounding `uri` is #318's open question on per-field limits.
- **[Trade-off] A tool span now records at most 65,536 characters of input** (D8 CR-001), so a large ingest's content is cut in the trace. → Mitigation: the marker gives the full length. The document itself is in the store, and its `uri` is in the logs. An exporter would likely have dropped a span of several MiB anyway.
- **[Trade-off] The REST knowledge-search 400 for `QUERY_TOO_LONG` adds one code to REST's search error mapping,** rather than a pre-check. One limit, one check.

## Migration Plan

No data migration. Deploy as a normal release.
- **Operators with the default ingress annotations** get the derived limit on `helm upgrade`.
- **Operators who pinned `proxy-body-size`** keep their value. The values comment tells them it must be at least the server cap.

**Rollback:** revert the change. The chart returns to `10m`, and the MCP ingest, `sessionId` and query lose their limits, exactly as before. No stored data depends on the change.

## Open Questions

- **The OpenAPI 400 response schema for `POST /api/v1/nlp/queries`** declares `code: z.literal('BAD_REQUEST')` (`src/interfaces/schemas/knowledge.ts:171-177`). It is already narrower than what the route returns (`INVALID_FILTER`, `INVALID_PARAMETER`). Widening it to an enum is documentation-only and can follow separately.
