# Authentication, Authorization, and RBAC Remnants

Codebase-analysis task 15. Audits what's active vs. legacy in the auth
surface. Verified against source on 2026-07-14.

## Inbound: one shared-secret bearer token, no RBAC, no OAuth/Dex

Fully covered in `docs/analysis/mcp-request-flow.md` (task 11) — summary:
`checkBearerAuth()` (`src/interfaces/bearer-auth.ts`) does a constant-time
comparison against a single `NLP_MS_AUTH_TOKEN`, resolving every
successful request to the same fixed identity
(`{userId: 'anonymous', groups: [], source: 'token'}`). There is no
per-caller distinction, no scopes, no roles.

Since GitHub issue #806 (after the audit date above) a server with no token
refuses every request that needs authentication; it serves without one only
when `NLP_MS_AUTH_DISABLED=true` (chart value `auth.enabled=false`).
`authMode()` in the same file is the one place that decides it.

Confirmed for this task, by direct search, that this is the **entire**
inbound auth surface:

- **No OAuth/Dex code remains.** `src/interfaces/oauth/` does not exist.
  `grep -rl "Dex\b" src/` (excluding tests) returns zero files. The only
  vestige is cosmetic: the 401 response's `WWW-Authenticate` header still
  points at a `.well-known/oauth-protected-resource` URL that no OAuth
  provider actually serves (flagged as a cleanup candidate in task 11's
  doc).
- **No application-level RBAC exists.** Every `RBAC`/`SubjectAccessReview`
  hit in `src/core/` (`command-executor.ts`, `discovery.ts`) refers to
  **Kubernetes** RBAC — checking the plugin container's ClusterRole
  permissions (`kubectl auth can-i ...`) as part of cluster-capability
  discovery — not any access-control layer over MCP/REST callers. There is
  no `SubjectAccessReview`, role, or permission model applied to the fixed
  `anonymous` identity `requestContext` carries. This matches the
  documented rationale for removing `manageIntent`/`manageIntentSpecification`
  (`docs/analysis/architectural-map.md`): no real per-user RBAC boundary
  exists inside nlp-ms to build a passthrough proxy in front of.
- The one `jsonwebtoken` (`jwt.sign`) usage in the codebase
  (`src/core/git-utils.ts`, `generateGitHubAppJWT`) is unrelated to
  request auth — it signs a short-lived JWT to exchange for a GitHub App
  installation token, used only for authenticating outbound Git clones
  during KB sync (task 13), not for anything inbound.

## Outbound MCP client auth: real, tested, but currently orphaned

`src/core/mcp-client-manager.ts` (PRD #414) is a fully-implemented,
independently-tested outbound authentication layer for connecting to
*external* MCP servers configured via
`/etc/nlp-ms-mcp/mcp-servers.json` — distinct from inbound auth entirely.
`resolveTransportAuth()` supports three auth modes plus a no-auth baseline,
all four verified passing in `tests/integration/tools/mcp-client-auth.test.ts`
(15/15, re-confirmed this session after commit `c8743013` removed that
file's dead, always-skipped Live-K3s-cluster block — see git history):

- **M1 — static token**: `auth.tokenEnvVar` → `StaticTokenAuthProvider`
  (hand-rolled `OAuthClientProvider` implementation that just returns a
  fixed bearer token; used when a target server expects MCP-spec-shaped
  auth but the credential is a pre-provisioned service-account token, not
  an interactive OAuth flow).
- **M2 — custom headers**: `auth.headersEnvVar` → arbitrary JSON header map
  merged into `requestInit`, validated to be a flat string-keyed object
  (rejects non-string values and non-object JSON up front).
- **M4 — OAuth `client_credentials`**: `auth.oauth` → the MCP SDK's own
  `ClientCredentialsProvider` (not a custom implementation) — handles
  `client_secret_basic` auth, token caching, and automatic refresh on 401.
  Deliberately no PKCE (client_credentials is non-interactive per RFC 6749
  §4.4).
- **Baseline**: no `auth` block at all → connects with neither
  `authProvider` nor extra headers.

All three configured-auth modes fail loud at startup — a referenced env var
that's empty/unset throws immediately, rather than silently connecting
unauthenticated — consistent with task 11's finding that MCP server
discovery failure is fatal-by-design (`process.exit(1)`) for the whole
process, not just that one server's tools.

### The mechanism this auth layer feeds has no consumer in this fork

`McpClientManager`'s own file header states its purpose plainly: "discovers
[external MCP servers'] tools, and makes them available to dot-ai operations
(**remediate, operate, query**) via the `attachTo` routing mechanism." All
three of those consuming tools — `remediate`, `operate`, `query` — were
removed from this fork on 2026-07-11 (the 9→5 tool cut; see
`docs/analysis/architectural-map.md`). Concretely, per source:

- `McpAttachableOperation` (`src/core/mcp-client-types.ts`) is still typed as
  `'remediate' | 'operate' | 'query'` — the closed set a discovered
  server's tools can be `attachTo`'d to.
- `McpClientManager.getToolsForOperation(operation)` — the one function
  that would actually hand a live tool handler the discovered external
  tools for its AI tool-loop — has **zero call sites** anywhere in `src/`
  outside its own definition and a JSDoc example comment in
  `mcp-client-registry.ts` (which itself uses `'remediate'`, a removed
  operation, as the example argument).
- Of the current 5 tools' handlers, only `version.ts` touches the MCP
  client registry at all (`getMcpClientManager()`), and only for
  diagnostics/stats reporting — not to pull any discovered tool into an AI
  call. `resolveIntent`'s AI tool-loop (task 12) uses exactly one tool,
  `search_knowledge_base`; it never queries the MCP client registry.

Net effect: external MCP server discovery, connection, and all three auth
modes work correctly and are tested end-to-end — but a deployment that
configures `mcp-servers.json` today gets servers connected and
authenticated for no operational benefit, since nothing in the live 5-tool
surface can ever route a request to their tools. This is a materially
different situation from the `manageIntent`/`manageIntentSpecification`
removal (task 12) — there, the *consumer* was deleted outright; here, the
*producer* (discovery+auth) remains fully wired and actively maintained
(PRD #414 shipped after the 07-11 tool cut), while its only consumer path
was removed out from under it and never reconnected. Worth a scoping
decision: either wire `getToolsForOperation()` into one of the surviving
tools' tool-loops (most plausibly `resolveIntent`, the only one with an
existing `toolLoop`), retype `McpAttachableOperation` to reflect tools that
actually exist, or explicitly document external-MCP-server support as
currently inert.
