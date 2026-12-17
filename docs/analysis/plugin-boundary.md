# Plugin Architecture & agentic-tools Boundary

Codebase-analysis task 16. Covers plugin discovery/lifecycle, the
`packages/agentic-tools` boundary, and how (and how rarely) discovered
tools actually reach an AI call. Verified against source on 2026-07-14.

## Protocol: one HTTP endpoint, two hooks

A plugin is any HTTP service exposing `POST /execute` with a `hook`
discriminator (`PluginClient`, `src/core/plugin-client.ts`):

- `{hook: 'describe'}` → returns `{version, tools: [...]}` — the plugin's
  tool catalog, called once at discovery time (and again on every
  background-retry attempt for a not-yet-discovered plugin).
- `{hook: 'invoke', payload: {tool, args, state}, sessionId?}` → executes
  one named tool, returns `InvokeResponse` (`{success, result | error}`).

**Authentication (GitHub issue #619, added 2026-12-12).** `POST /execute` used
to answer anyone who could reach the plugin's Service, `kubectl_apply` and
`kubectl_exec_command` included, as the chart's ServiceAccount, which then held
wildcard RBAC (narrowed since, GitHub issue #642).
It now needs `Authorization: Bearer <token>` on both hooks:

- **The client side is one optional field.** A plugin entry may carry
  `tokenEnvVar`, the *name* of an environment variable (the shape of the MCP
  server entries' `auth.tokenEnvVar`), never the value, so the token stays out
  of the config JSON, the ConfigMap and the ingest Job manifest.
  `PluginClient.execute` (`src/core/plugin-client.ts`) adds the header at the one
  place it builds headers, reading the variable per request;
  `PluginManager.parsePluginConfig` (`src/core/plugin-manager.ts`) keeps the
  field and throws on a non-string, because dropping it would turn a misconfigured
  entry into "no authentication". A request without it is unchanged. A request
  with it never copies a response body, the token or its encoded forms into an
  error or a log (a fixed `Plugin returned HTTP <status>` with a structured
  `status`, a fixed unreadable-response error, transport failures from a finite
  table, and a refusal of a valid answer that contains the token), which is
  stated, with its limits, in `SECURITY.md`.
- **A request with the token does not follow a redirect.** A plugin never
  redirects, so a redirect means a misconfigured proxy or ingress in the path,
  or something answering in the plugin's place.
  `fetch` follows it by default and, for a redirect to the same origin, sends
  the `Authorization` header on to the target (a redirect to another origin
  drops it), so the one `fetch` in `PluginClient.execute` passes
  `redirect: 'error'` whenever the request carries the credential (found by the
  code review of the change, R-001). The redirect then rejects the call through
  the transport-failure route above: the fixed error
  `Failed to communicate with plugin (TypeError: UNKNOWN)`, one warn line
  (`Plugin request failed at the transport level`, `errorName` `TypeError`,
  `causeCode` `UNKNOWN`), and nothing of the redirect target or the `Location`
  value. Discovery treats it like any transport failure: two attempts, then the
  background retry for a plugin that is not `required`, and a failed discovery
  for a required one. An entry **without** `tokenEnvVar` carries no credential
  and still follows redirects. The cost lands on the operator. The client calls
  `<url>/execute`, so a plugin behind a proxy or ingress that redirects needs a
  `url` whose `/execute` answers without a redirect: a redirect that moves the
  base (http to https, another host or port, a path prefix) is fixed by giving
  the new base in `url`, and a redirect whose target does not end in `/execute`
  (a trailing slash on `/execute`, a different path) cannot be followed by this
  client for any plain base URL, so the proxy or ingress has to answer
  `POST /execute` itself. The log cannot tell a redirect from another
  `fetch failed` with no error code, because the log holds only
  table literals (see [Plugin refusals](../troubleshooting.md#the-agentic-tools-plugin-refuses-calls-or-does-not-start-github-issue-619)
  for how to check).
- **The decision is in the plugin, not in `src/`.** `packages/agentic-tools/src/auth.ts`
  holds two credentials, a server token (all 17 tools) and a worker token that
  may call exactly seven (the ones the ingest Job, the KB sync CronJob and hook
  Job, and the KB reconcile CronJob call), as a fixed `Set` in the plugin's code,
  deny by default, and only on the `knowledge-base` collection (GitHub #644). `packages/agentic-tools/src/server.ts` is the request handler,
  moved out of `index.ts` (which listened at import and was untestable): 401
  before the body is read, 403 for a worker asking for another tool, probes open.
  The MCP-vs-plugin boundary holds: `src/` learned to send a header and nothing
  about which tool a credential may call.
- **The plugin fails closed.** It exits at start without two valid, different
  tokens, unless `AGENTIC_TOOLS_AUTH_DISABLED=true`. The chart supplies them from
  the Secret `secrets.name` and adds an ingress-only NetworkPolicy for the plugin
  (on by default; a CNI that does not enforce it ignores it).
- **Discovery.** Every non-server caller runs `describe` with `required: true`,
  so a refused `describe` (401, 403 or an empty token variable) stops that worker
  at start; the server's own chart-generated entry has no `required`, so for it
  a refusal is a failed attempt in the background retry below. A refused
  attempt used to be logged at debug and is now a WARN with the plugin name and
  the status, or the variable's name. Only discovery is logged this way: a
  refusal of a later call reaches its caller as `Plugin returned HTTP <status>`,
  which the code that made the call logs, or not, as it chooses, and the
  plugin's own log has a line for every refusal (`plugin_auth_refused`,
  `plugin_tool_denied`).

See the [deployment guide](../ai-engine/setup/deployment.md#plugin-authentication)
for the operator's side and `SECURITY.md` for what the model does not cover.

Default per-plugin timeout is 5 minutes (raised from an original 30s,
per an inline comment, specifically to accommodate slow Helm
install/upgrade `--wait` operations) — a single flat timeout across every
tool a plugin exposes, not tunable per-tool. A `timeout` set in a hand-written
plugin entry cannot extend Node's `fetch` waits of 300 s, one for the response
headers and one between two chunks of the body, so a larger value does not
help a plugin that is silent that long; the server warns about it at startup
(GitHub #702; see
[Plugin timeout](../ai-engine/setup/deployment.md#plugin-timeout-timeout)).

There is exactly one plugin configured by default: `agentic-tools`
(`packages/agentic-tools/`), always deployed as a **separate container**
(`charts/templates/plugin-deployment.yaml`), communicating over HTTP —
there is no in-process/same-container execution mode in this codebase
despite that being a plausible reading of "plugin"; deployment topology is
uniformly one Deployment + one Service per configured plugin, dev and
production alike.

## Discovery lifecycle and the required/optional split

`PluginManager.discoverPlugins()` (`src/core/plugin-manager.ts`) does a
"quick" attempt per configured plugin (2 retries, 1s apart) via
`Promise.allSettled` (parallel across plugins). Outcome per plugin:

- Success → registered in `this.plugins`/`this.discoveredPlugins`, its
  tools indexed in `toolToPlugin`.
- Failure + `required: true` → collected and, after all plugins are
  attempted, thrown as one `PluginDiscoveryError` covering every required
  failure — which `src/mcp/server.ts` treats as fatal (`process.exit(1)`,
  consistent with task 11's fail-fast pattern for external dependencies).
- Failure + `required: false`/unset → queued into `pendingPlugins` for
  background retry (every 30s, up to 10 minutes, then gives up silently)
  via `startBackgroundDiscovery()`.

In practice this optional/background path is largely theoretical for the
default deployment: the Helm chart's own documented example
(`charts/values.yaml`, the commented `NLP_MS_PLUGINS_CONFIG` entry under
`extraEnv:`) configures `agentic-tools` with
`"required":true`, and it's the only plugin shipped — so the common case is
"required plugin unreachable → whole process exits," never reaching the
retry queue. The background-retry machinery only activates for a
deployment that explicitly configures a plugin as non-required.

Even when it does activate, the recovery is incomplete: `onPluginDiscovered`'s
callback (wired in `src/mcp/server.ts`) only logs — the inline comment
there states "Tools are automatically registered via pluginManager's
internal maps," but nothing re-registers the newly-available tools on
**already-open MCP sessions** (`MCPServer.createSessionServer()` builds a
session's tool set once, at session-init time, from `getToolDefs()` — a
fixed 5-entry list unrelated to plugin discovery state; see task 11). A
plugin recovering in the background would only affect brand-new sessions
created after that point, via the `invokePluginTool()` path described next
— not via any AI-selectable tool addition.

## The only live integration path: direct, hardcoded `invokePluginTool()` calls

`src/core/plugin-registry.ts` exposes a single global accessor,
`invokePluginTool(plugin, tool, args)`, set up once at startup
(`initializePluginRegistry()` in `src/mcp/server.ts`) and called directly,
by name, from specific tool-handler code — `manage-knowledge.ts` calling
`knowledge_chunk`/`vector_store`/`vector_search`/etc. (task 13) is the
concrete example. This is **deterministic invocation written into the
handler**, not the AI choosing from a menu of available tools. The plugin's
`describe()` response (its full tool catalog — 16 tools as of PRD #66, 17
since GitHub issue #278 added `vector_update_payload`:
`kubectl_apply`, `kubectl_exec_command`, `kubectl_get_resource_json`,
`kubectl_logs`, `kubectl_version`, `knowledge_chunk`, and 10
`vector_*`/`collection_*` tools, retained because they have real callers
in nlp-ms's `src/`. PRD #66 removed the other 24 (all `helm_*`, 11 more
`kubectl_*`, `collection_list`/`collection_delete`, `shell_exec`), which
had zero callers — `packages/agentic-tools/src/tools/`) is
fetched at discovery time but the resulting `AITool[]` list
(`PluginManager.getDiscoveredTools()`) is never handed to any AI
`toolLoop()` — confirmed by grep: its only call site outside
`plugin-manager.ts` itself is `MCPServer.registerRestTools()` in
`src/interfaces/mcp.ts`, and that's purely for a
`.length` startup log line (`pluginToolsAvailableInternally`).

## Dead code: the generic "AI picks from discovered tools" machinery has no caller

Three pieces of infrastructure exist specifically to let an AI tool-loop
call plugin or external-MCP tools *dynamically* (the model deciding which
tool to invoke, not the handler hardcoding one call) — none are wired to
anything live:

- **`PluginManager.createToolExecutor()`** (`src/core/plugin-manager.ts`) —
  builds a `ToolExecutor` that dispatches to whichever plugin tool the AI
  names. Zero callers anywhere in `src/` outside its own definition.
- **`McpClientManager.createToolExecutor()`** (`src/core/mcp-client-manager.ts`)
  — same pattern for externally-discovered MCP-server tools. Also zero
  callers (consistent with task 15's finding that
  `getToolsForOperation('remediate' | 'operate' | 'query')` has no live
  consumer either — this is the same orphaned subsystem viewed from the
  invocation side rather than the auth side).
- **`src/core/internal-tools.ts`** (462 lines; deleted since by PRD #55, #56) — `git_clone`, `fs_list`,
  `fs_read`, `git_create_pr`, path-traversal-hardened and scoped to
  `./tmp/gitops-clones/`. Its own header comment: "Tools that run locally
  in the MCP server, available to the AI during investigation loops
  alongside plugin tools." Confirmed by grep: **zero importers anywhere in
  `src/`**, tests included. A fully-built, security-conscious tool set
  (PRD #407/#408 — an "investigation loop" / remediation-adjacent feature)
  with no entry point left after the scope narrowing.

Net picture: `resolveIntent`'s tool-loop (task 12) — the only AI tool-loop
that actually runs in this fork — hardcodes exactly one tool,
`search_knowledge_base`, built as a custom wrapper around
`manage-knowledge.ts`'s search function, not sourced from any of this
generic tool-discovery infrastructure. All three dead pieces above
predate or were built alongside features (`remediate`, `operate`,
investigation loops) that were removed in the 2026-07-11/07-13 scope cuts;
they were never removed themselves. This is a materially larger dead-code
surface than task 15's single orphaned `attachTo` mechanism — it spans two
entire tool-executor factories plus a 462-line standalone tool module —
and is the strongest concrete cleanup/simplification candidate found across
this analysis so far.
