# MCP Server Request Flow

Codebase-analysis task 11. Traces the request lifecycle from the raw HTTP
socket in `src/mcp/server.ts` through `src/interfaces/mcp.ts` to tool
execution, for both MCP-protocol and REST clients. Verified against source
on 2026-07-14.

## Entry point and bootstrap (`src/mcp/server.ts`)

`main()` runs once at process start, in this order:

1. Initialize OpenTelemetry tracing (`getTracer().initialize()`) — must
   happen before the HTTP server starts so auto-instrumentation can hook
   outgoing calls.
2. Validate `NLP_MS_SESSION_DIR` exists and is writable (fatal exit if not).
3. Construct `NlpMs` and call `initializeWithoutCluster()` — Kubernetes
   connectivity is lazy, checked only when a tool actually needs it.
4. Discover plugins (`PluginManager.parsePluginConfig()` +
   `discoverPlugins()`), falling back to background retry for any plugin
   that fails initial discovery. A *required* plugin's discovery failure is
   fatal; others are warnings.
5. Discover external MCP servers (`McpClientManager`) — failure here is
   **fatal** (`process.exit(1)`), by explicit design: in Kubernetes,
   crash+backoff is easier to detect than a `Running` pod silently missing
   tools.
6. Construct `MCPServer` and call `.start()`.
7. Register `SIGINT`/`SIGTERM` handlers that drain in-flight requests
   (`mcpServer.stop()`) before closing MCP client connections and flushing
   telemetry/tracing.

Each pod runs exactly one Node process and one `MCPServer` instance. The chart
renders more than one pod only when Postgres is configured, and a pod then
serves a follow-up for a session another pod holds (see the MCP-protocol path
and Coupling risks below).

## HTTP server (`MCPServer.startHttpTransport`)

A single raw `node:http` server (no framework) handles every request. The
handler is wrapped in `guardRequestHandler`
(`src/interfaces/request-handler-guard.ts`), a backstop for any error that
escapes the handler's own error handling: it logs the error and answers 500
`INTERNAL_ERROR`, or ends the connection if a response had already started.
Without it such an error would be an unhandled rejection, and
`src/mcp/server.ts` exits the process on those (issue #365). Per request, in
order:

1. Start an OpenTelemetry HTTP-server span, execute the rest of the handler
   inside `context.with(trace.setSpan(...))` so downstream spans nest
   correctly. Opening the span never throws (`createHttpServerSpan`, issue
   #365). It reads the path the way the REST router does, so the Host
   header cannot affect it. A request URL that does not parse is recorded
   with the placeholder `<unparseable>` as `url.path` and in the span name.
   Every log line that records the request URL records it through
   `sanitizeRequestUrlForLogging` (`rest-api.ts`): the query string is
   redacted, and a URL that is not in origin form, such as
   `http://user:secret@host/path`, is logged as the router's path only, so
   no user info reaches the log (issue #368). A path that holds a literal `@`
   is recorded as `<unparseable>` in the log lines and the span, because an
   ingress may forward `//user:password@host/path` as the path text
   `/user:password@host/path` (Traefik does; GitHub #608).
2. Set CORS headers (`Access-Control-Allow-Origin: *`,
   `MCP_CORS_ALLOW_HEADERS` allowlist shared with the REST layer via
   `cors-headers.ts`).
   - **Malformed URL or Host:** a request URL that does not parse the
     router's way (`normalizedRequestPathname` returns `undefined`, e.g.
     `//`, `//:99999/x`, `http://x:99999/`) gets 400 `INVALID_REQUEST`
     "Malformed request URL". A Host header that is not a valid authority
     (`isMalformedHostHeader` in `src/core/request-target.ts`: a port over
     65535, `[`, a second colon, whitespace, or any of `/ \ ? # @`) gets 400
     `INVALID_REQUEST` "Malformed Host header". An absent or empty Host is
     accepted. Both answers come before authentication and before any body
     is read (issue #365). Before that fix, either request made the process
     exit.
   - `OPTIONS` short-circuits with 204.
3. `GET /healthz` short-circuits with `{status: "ok"}`, unauthenticated —
   this is the Kubernetes liveness/readiness probe target.
4. **Bearer auth check** (skipped for `GET` and `HEAD` on the OpenAPI
   document route, and altogether only when `authMode()` is `disabled` —
   `NLP_MS_AUTH_DISABLED=true` with no `NLP_MS_AUTH_TOKEN`; with neither,
   every request here gets 401, GitHub issue #806):
   `checkBearerAuth()` does a constant-time comparison of the
   `Authorization` (or `X-Nlp-Ms-Authorization` fallback, for K8s
   API-server-proxy scenarios that overwrite the standard header) bearer
   token against `NLP_MS_AUTH_TOKEN`. Failure → 401 with a
   `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource"`
   header (the URL is cosmetic/RFC-shaped; there is no OAuth provider
   behind it — see below).
   - **OpenAPI route:** the skip applies only when the request's normalized
     pathname is exactly `/api/v1/openapi` (`OPENAPI_DOCUMENT_PATH`). That is
     the pathname the REST router matches: dot segments, plain or
     percent-encoded, resolved and the query string ignored
     (`parseRequestUrl` / `normalizedRequestPathname` in `rest-api.ts`). A
     path that only starts with the route (`/api/v1/openapiX`,
     `/api/v1/openapi/`) or resolves to another route needs the token (issue
     #345, design D7 H1). A request URL that does not parse never gets this
     far: step 2 answers it with 400.
   - Any other method on the route needs the token too, so an
     unauthenticated `POST` gets 401 before step 6 reads its body (issue
     #345, design D7).
5. The resolved identity — always the same fixed shape,
   `{userId: 'anonymous', groups: [], source: 'token'}`, since auth is a
   single shared secret with no per-user distinction — is threaded through
   `requestContext.run()` (an `AsyncLocalStorage`) so every downstream tool
   handler can call `getCurrentIdentity()` without a signature change.
6. Request body is buffered, decoded as UTF-8 and `JSON.parse`d for
   `POST`/`PUT` via `parseRequestBody(req, maxBytes?)`.
   - **Decoding:** one `StringDecoder` decodes the whole body, so a
     multi-byte character whose bytes two chunks split between them is read
     whole (issue #344). Before that fix each chunk was decoded on its own,
     and such a character became replacement characters (U+FFFD) with no
     error. Bytes that are not valid UTF-8 still become U+FFFD.
   - **Cap:** the handler passes `requestBodyLimitBytes()` as `maxBytes` for
     every POST and PUT (issue #318). The cap counts bytes, not characters,
     and a body over it gets 413 `PAYLOAD_TOO_LARGE` (see
     `deployment-configuration.md`). The route-specific 512 KiB cap that
     `maxBytes` first guarded (`POST /api/v1/prompts/sources`) went with the
     Prompts REST/MCP surface (commit `8e1bae62`, 2026-07-13).
7. Dispatch: `restApiRouter.isApiRequest(pathname)` decides REST vs
   MCP-protocol handling, on the same normalized pathname step 4 used, so
   the auth decision and the routing decision cannot disagree about the
   route. Both are exercised inside the same span/request-context scope.
   An MCP-protocol request renames the span `MCP <path>`, where the path is
   that same normalized pathname, never the raw request URL with its query
   string or user info (issue #368).

### REST path

`RestApiRouter.handleRequest()` (`src/interfaces/rest-api.ts`) owns request
parsing, route matching against `src/interfaces/routes/index.ts` (the single
source of truth for both dispatch and OpenAPI generation), and
endpoint-specific orchestration. It calls into the same tool handlers as the
MCP path via `RestToolRegistry` — REST and MCP are two transports over one
tool-handler layer, not two separate implementations.

### MCP-protocol path — per-session server instances

This is the least obvious part of the design. The `@modelcontextprotocol/sdk`
`McpServer`/`Protocol` class supports exactly **one transport per instance**,
so a multi-client server can't share one `McpServer`. `MCPServer` works
around this by giving **every MCP client session its own `McpServer` +
`StreamableHTTPServerTransport` pair**:

- An `initialize` request (checked via SDK's `isInitializeRequest`) creates a
  fresh `McpSession` (`{server, transport, clientInfo?, lastActivity}`),
  builds a new `McpServer` via `createSessionServer()` (which re-registers
  **all five tools** on that instance — tool defs come from one shared
  `getToolDefs()` array, so REST and every MCP session stay consistent by
  construction), and stores it in `this.sessions` keyed by the transport's
  generated session ID once the SDK reports `onsessioninitialized`.
- An `initialize` past `MCP_MAX_SESSIONS` (default 10000 per pod) is refused
  before anything is built: 503, `Retry-After`, a JSON-RPC error `-32000`
  (GitHub issue #438). Sessions already held are untouched; a closed or reaped
  session frees its slot.
- Every subsequent request must carry the `Mcp-Session-Id` header; the
  handler looks up the matching `McpSession`, refuses a POST whose JSON-RPC
  request id is already in flight on that session (400, JSON-RPC `-32600`;
  the SDK would let it take over the owner's stream, GitHub issue #436),
  bumps `lastActivity`, and
  forwards to that session's `transport.handleRequest()`. No matching
  session → 404 `SESSION_NOT_FOUND` (or 405 for a bare `GET` probe, which
  tells SDK clients to fall back to POST-only mode instead of treating it as
  a fatal transport error).
- **With named callers a session belongs to the caller that initialized it**
  (GitHub issue #436). The id is `<uuid>.<signature>`
  (`src/interfaces/mcp-session-id.ts`); the pod that holds the session refuses
  any other caller with 404 (405 for a `GET`) before the request id is claimed
  or the transport sees the request, and a pod that does not hold it serves a
  `POST` through the fallback below only when the signature verifies for the
  authenticated caller. With one shared token ids are plain UUIDs.
- **A session id this pod does not hold, with `MCP_STATELESS_FALLBACK=true`**
  (GitHub issue #406; the chart sets it above one replica, and the default,
  one replica, leaves it off so the 404 above is unchanged). A session lives
  in the memory of the pod that served `initialize`, so with more than one
  replica a follow-up often reaches another pod. Such a `POST` is served by
  `serveWithoutSession()`: a throwaway `McpSession` (no `clientInfo`, never
  stored), a fresh `McpServer` from `createSessionServer()` and a fresh
  `StreamableHTTPServerTransport` with `sessionIdGenerator: undefined`, both
  closed exactly once when the response ends, when the client disconnects
  or when building, connecting or handling fails. The response carries no
  `Mcp-Session-Id`, so the client keeps the id the owning pod issued. It
  sits after bearer authentication, the body read and the body cap
  (steps 4 to 6), and inside the same `requestContext.run()`, so the tool
  sees the caller's identity as on any other path. A `GET` for an unheld
  session stays 405, a `DELETE` is 405 (the holder reaps the session; a
  stateless `DELETE` would answer 200 and end nothing), and a `POST` with no
  session id that is not `initialize` stays 404 `SESSION_NOT_FOUND`. The
  flag is read once at start, and only the exact value `true` turns it on.
  What differs from a request served through the session:
  - no `mcp.client` span attribute and no client-connected telemetry, since
    this pod never saw the `initialize`;
  - a `notifications/cancelled` for a request another request started is
    accepted with 202 and has no effect, because the abort controller of a
    request lives on the server that received it. A cancel does not stop a
    tool on the owning pod either: the tool wrapper in `registerMcpTool`
    never passes the SDK's signal to tool work;
  - an id this pod itself terminated (a `DELETE`, or the idle hour) is
    served, where the MCP specification says a terminated session answers
    404: the pod cannot tell it from one held elsewhere and keeps no record
    of ended sessions. A session holds no state or permission that outlives
    a request;
  - with authentication switched off the path serves any caller, as
    `initialize` already does, and nothing rate-limits it. An ingress rate limit is the
    lever (`deployment-configuration.md` has the measured costs and the full
    list of limitations).
- Sessions are reaped by a `setInterval` GC loop (`SESSION_GC_INTERVAL_MS` =
  5 min) that closes and deletes any session idle longer than
  `SESSION_TTL_MS`, or longer than `UNUSED_SESSION_TTL_MS` (5 min) when no
  request ever followed its `initialize` (1 hour — chosen to match JWT expiry from an earlier,
  now-removed OAuth design; the comment is a leftover but the TTL value
  itself is still a reasonable idle-session policy on its own merits).

Tool registration itself happens twice per tool, from the same `getToolDefs()`
list: once into the shared `RestToolRegistry` at server construction
(`registerRestTools()`, one-time), and once per MCP session
(`createSessionServer()` → `registerMcpTool()`). Both wrap the handler in
`withToolTracing()` for span creation; the MCP path additionally tags spans
with the session's `clientInfo` (populated from the SDK's
`server.oninitialized` callback, which also fires `telemetry.trackClientConnected()`).

## Tool registration boundary

The five registered tools (`version`, `manageKnowledge`, `askQueries`,
`resolveIntent`, `dispatchIntent` — see
`docs/analysis/architectural-map.md`) are defined once in
`MCPServer.getToolDefs()` as `{name, description, schema, handler, category,
tags, annotations, outputSchema}`. This is the actual single source of truth
for tool surface, not `src/tools/index.ts` (which only re-exports handler
functions) or any REST route file. Each def's `handler` closes over
`this.dotAI`/`this.logger`, generates a per-call `requestId`
(`mcp_<milliseconds>_<uuid>`, from `generateRequestId()` in
`src/core/request-id.ts`: a random version 4 UUID, not a per-process counter,
so the id depends on no process-local state and two replicas do not mint the
same id except by a random collision, which is extremely unlikely), and calls the real tool
implementation in `src/tools/*.ts`.

Annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`) are hand-set per tool and double as documentation of side
effects: `manageKnowledge` and `dispatchIntent` are both marked
non-read-only/destructive since they can delete KB documents or execute
writes against IC-MS/ID-MS; `resolveIntent` is explicitly annotated
read-only because it never dispatches, only returns a plan plus a
confirmation token for a *separate* `dispatchIntent` call.

## Coupling risks

- **Sessions are per pod; more than one replica relies on the fallback**:
  `this.sessions` is an in-memory `Map` on one process, and the Helm chart
  configures no sticky routing (`service.yaml`, `ingress.yaml`). Replicas do
  not share MCP session state, so without `MCP_STATELESS_FALLBACK=true` a
  client bound to session A on pod 1 gets 404 `SESSION_NOT_FOUND` if a
  subsequent request lands on pod 2. The chart renders more than one replica
  only when Postgres is configured and then sets that flag (GitHub issue
  #406), so a follow-up is served by whichever pod receives it (the
  MCP-protocol path above lists what differs). Two limits remain:
  - **A rollout is not seamless.** A rolling update that adds or removes the
    flag runs old and new pods together, and a follow-up that reaches a pod
    without the fallback gets 404 `SESSION_NOT_FOUND`, as after any restart.
    The MCP TypeScript SDK's own client then rejects with a
    `StreamableHTTPError` whose `code` is 404 and does not re-initialize by
    itself, so an application built on it must reconnect.
    `deployment-configuration.md` gives the order for going up and down, the
    node capacity a 1-to-N upgrade needs (it runs more pods than N for a
    while), and what to run after a failed upgrade.
  - **Other state is per pod too:** plugin discovery, the embedding circuit
    breaker and the version tool's session files (the full list is in
    `deployment-configuration.md`).

  REST calls are stateless and unaffected.
- **Fatal-by-design external dependency**: MCP-server discovery failure at
  startup calls `process.exit(1)` unconditionally (comment explicitly
  chooses fail-fast over degraded-mode). This is a deliberate operational
  tradeoff (CrashLoopBackOff visibility > silent tool gap) but means an
  external MCP server outage takes this server down too, not just that
  server's tools.
- **Single shared secret, no per-request identity**: `checkBearerAuth`
  always resolves to the same `userId: 'anonymous'` — `requestContext`'s
  plumbing exists but currently carries no information that varies per
  caller. This matches the documented rationale for removing
  `manageIntent`/`manageIntentSpecification` (no real per-user RBAC boundary
  existed to justify a passthrough proxy) — worth keeping in mind if any
  future tool's design assumes `getCurrentIdentity()` returns something
  meaningfully distinguishing one caller from another.

## Cleanup candidates

- ~~`INGEST_MAX_RAW_BODY_BYTES`, `PROMPTS_INGEST_PATHNAME`,
  `isPromptsIngestRequest()`~~ — removed 2026-07-28 (cross-agent review
  finding CR-003). `RequestBodyTooLargeError` and `parseRequestBody`'s
  `maxBytes` param were kept: unlike the removed pieces, they were never
  scoped to that one route specifically, and stay available for any future
  untrusted route that needs a body-size cap.
- The `WWW-Authenticate` header's `resource_metadata` URL points at
  `.well-known/oauth-protected-resource` even though there is no OAuth
  provider (`src/interfaces/oauth/` no longer exists in this fork). The
  header is RFC-7235-shaped boilerplate a client won't be able to resolve
  usefully; low-priority but worth a comment noting it's vestigial from a
  prior design, or removing the `resource_metadata` param entirely.
