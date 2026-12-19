# Tracing, Telemetry, and Error Handling

Codebase-analysis task 17. Covers OpenTelemetry tracing, PostHog telemetry,
debug logging, and error/header handling. Verified against source on
2026-07-14.

## Two observability mechanisms, opposite default postures

Worth stating up front since it's easy to conflate them: **tracing is
opt-in, telemetry is opt-out.**

- **OpenTelemetry tracing** (`core/tracing/config.ts`,
  `isTracingEnabled()`): default is `false` ("disabled to keep logs clean"
  per the source comment) unless `OTEL_TRACING_ENABLED=true`. Even when
  enabled, the exporter defaults to `console` (local stdout spans,
  zero-config) unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, which switches
  it to real OTLP export. Sampling defaults to 1.0 (always-on) once
  enabled, overridable via `OTEL_SAMPLING_PROBABILITY`. Entirely local by
  default — nothing leaves the process unless explicitly pointed at a
  collector.
- **PostHog telemetry** (`core/telemetry/config.ts`, `isTelemetryEnabled()`):
  default is `true` — every deployment sends anonymous usage events to an
  external SaaS endpoint (`https://eu.i.posthog.com` by default) unless the
  operator explicitly sets `NLP_MS_TELEMETRY=false`. The write-only PostHog
  project key is hardcoded in source (`DEFAULT_POSTHOG_KEY`) — the code
  comment notes this is intentional and safe ("can only write events, not
  read data"), not a leaked secret.

## What telemetry actually captures

Five event types (`telemetry/types.ts`): `tool_executed`, `tool_error`,
`server_started`, `server_stopped`, `client_connected`. Every event carries
`nlp_ms_version`, `ai_provider` (inferred from env — explicit `AI_PROVIDER`,
else first of `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`GOOGLE_API_KEY`/
`XAI_API_KEY`/`AWS_ACCESS_KEY_ID` that's set, else `'unknown'`), and
`is_internal`. Tool-level events add `tool` name, `success`, `duration_ms`,
and MCP client name/version — `tool_error` deliberately captures only the
error's `error_type` (constructor name), not its message, "for privacy"
(source comment). `withToolTracing()` (`tracing/tool-tracing.ts`) is the
single call site firing `tool_executed`/`tool_error` for every tool
invocation across both MCP and REST transports (task 11) — telemetry and
tracing are wired through the exact same wrapper, so any of the 5 tools
firing a span always also fires a telemetry event (subject to each
mechanism's own enabled/disabled state independently).

One stale field pair: `ServerStartedEventProperties` still declares
`k8s_version?`/`deployment_method?`, but `src/mcp/server.ts` calls
`getTelemetry().trackServerStart()` with **zero arguments** — both fields
are `undefined` in every `server_started` event actually sent. The
call-site comments explain why ("PRD #343: K8s version obtained via plugin
at runtime, not at startup"; "PRD #345: Deployment method tracking removed
(Kubernetes-only)") — the removal was deliberate, but the now-always-`undefined`
fields were left on the type/interface rather than removed, so anyone
querying PostHog data for `deployment_method` would find every row empty
without that context.

## `withToolTracing`: one wrapper, two outputs

`tool-tracing.ts`'s `withToolTracing(toolName, args, handler, options)`
creates one OpenTelemetry `INTERNAL` span per tool call (GenAI semantic
convention attributes: `gen_ai.tool.name`, `gen_ai.tool.input`,
`gen_ai.tool.duration_ms`, `gen_ai.tool.success`) and,
in the same call, fires the matching telemetry event — success or error,
with duration either way. Exceptions are recorded on the span
(`span.recordException`) and re-thrown unchanged, so tracing/telemetry
never alters tool error-handling behavior.

`gen_ai.tool.input` is the tool's input as pretty-printed JSON, with two
limits (issue #345, OpenSpec change
`bound-mcp-ingest-session-and-query-length`, design D8):
- **Refused values are markers.** Both registrations in `mcp.ts` pass
  `traceInput: toolInputForTrace(name, args)`
  (`src/interfaces/request-limits.ts`), which the span records instead of
  the args. In it, a value the tool will refuse is replaced by a marker
  carrying only its length or JSON type, `[refused: 257 characters]` or
  `[refused: array]`: a `sessionId` on `resolveIntent` or `dispatchIntent`
  over 256 characters, or present and neither a string nor `null`; an
  `intent` on `resolveIntent` over 2,000 characters; a `query` on
  `askQueries` or `manageKnowledge` over 2,000 characters. Values within
  the limits are recorded as sent, and the handler always receives the
  args unchanged. REST's `POST /api/v1/nlp/queries` calls the askQueries
  handler directly, so it creates no tool span.
- **At most 65,536 characters, for every tool.** A longer serialization is
  cut there and ends with `…[truncated: N characters]`, `N` being its full
  length (`MAX_TRACED_TOOL_INPUT_LENGTH`, `tool-tracing.ts`). A large
  ingest's content is therefore cut in the trace.

Its own doc-comment example uses
`'recommend'` as the sample tool name — another tool removed from this fork
(alongside `remediate`/`operate`/`query`, per `docs/analysis/architectural-map.md`)
— a purely cosmetic staleness matching the pattern already seen in
`internal-tools.ts` and `NoOpAIProvider` (tasks 14/16).

## Specialized span helpers

Three narrower tracing modules layer domain-specific spans on top of the
same tracer: `ai-tracing.ts` (`withAITracing`, wraps AI provider calls —
used by `embedding-service.ts`'s embedding generation and presumably
`VercelProvider`'s chat calls), `http-tracing.ts` (`createHttpServerSpan`,
the top-level span created for every incoming HTTP request in `mcp.ts`,
task 11; it never throws, since it runs before the request handler's error
handling: a request URL that does not parse gets the placeholder
`<unparseable>` as `url.path` and in the span name and no `http.route`, and a
Host header that is not a valid authority adds no `server.address` or
`server.port`, issue #365; a request that goes to the MCP protocol rather
than a REST route has its span renamed `MCP <path>`, the router's path, the
same as `url.path`, with no query string and no user info, issue #368), and `qdrant-tracing.ts` (vector operation spans). All three
nest under whatever parent span is active via `context.with()`, so a full
trace for one `resolveIntent` call — HTTP span → tool span → AI span (with
nested KB-search tool-loop iterations) → any Qdrant spans inside that
search — composes correctly when OTLP export is enabled, even though
tracing is off by default.

## Header redaction is a small, deliberately isolated module

`interfaces/header-redaction.ts` (71 lines) redacts exactly 6 lowercased
header names before any request-header logging (`SENSITIVE_HEADER_NAMES`):
`authorization`, `x-nlp-ms-authorization`, the Git-token header
(`GIT_TOKEN_HEADER_LC`, shared constant with `cors-headers.ts` so the two
lists can't drift), `cookie`, `proxy-authorization` and `mcp-session-id`. The
first five are credentials. `mcp-session-id` is not one: it is caller-supplied,
and with `MCP_STATELESS_FALLBACK` a server serves a request that names a
session it does not hold, so the value can be any text of any length, and the
`HTTP request received` debug line logs the headers before any routing (GitHub
issue #406). The ids a server itself issues are not logged: its own info lines
(`Session initialized`, `Session closed`, `Reaping inactive session`) carry `sessionRef`, the first 12 hex characters of
the SHA-256 of the id (GitHub issue #436). The
module also redacts a malformed Host value
(`isMalformedHostHeader`), which can carry user info such as
`user:secret@host`. The server refuses such a request with 400, but its
debug line lists the headers first (issue #368). Deliberately factored out of `mcp.ts` "so
the redaction is unit-testable without importing the heavy mcp.ts server
module" (source comment) — a small but genuinely good separation-of-concerns
example: security-sensitive, narrowly-scoped, independently tested logic
pulled out of a 900-line file specifically to keep it easy to verify in
isolation.

The request URL gets the same treatment wherever it is logged:
`sanitizeRequestUrlForLogging` (`interfaces/rest-api.ts`) cleans it for the
five log lines that record it (`HTTP request received`, `Routing to REST API
handler` and `REST API request received` at debug level; the warnings
`Request body too large` and `Request body is not valid JSON`).
- **An origin-form URL** (`/path?query`, the usual form) is logged with its
  query string replaced by `?<redacted>`.
- **Any other form** is logged as the path the REST router matches, with
  `?<redacted>` when it had a query string, and no scheme, host, user info or
  fragment. That covers absolute form (`http://user:secret@host/path`),
  scheme-relative (`//user:secret@host/path`) and `/\user:secret@host/path`.
  Node passes all three to the server unchanged, and the router's URL parser
  reads user info from each (issue #368).
- **A URL that does not parse** is logged as `<unparseable>`.

## Error handling: one `Logger` interface, one concrete implementation

`core/error-handling.ts` (586 lines) defines the `Logger` interface (`info`/
`warn`/`error`/`debug`, each accepting a structured metadata object) used
uniformly across every tool handler, and `ConsoleLogger`, its sole
production implementation — writes structured JSON-ish output to
stdout/stderr depending on level, prefixed with a component name (e.g.
`'MCPServer'`, `'PluginManager'`, seen throughout tasks 11/13/16).
`interfaces/error-response.ts`'s `sendErrorResponse()` is the single
HTTP-error-shaping function used by both the MCP transport and REST router
(task 11) — every 4xx/5xx response in the system goes through one function,
so error body shape (`{error: {code, message, ...}}`) is consistent
regardless of which transport or tool produced it.
