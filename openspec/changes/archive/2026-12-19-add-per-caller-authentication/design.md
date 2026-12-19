## Decisions the owner made

The owner accepted all nine recommendations on 2026-12-19 (comment on PR #807). Each has its options and consequences in the section named, kept as the record of what was weighed. Since then #806 (PR #813) has done number 7, and #805 (PR #810) has turned proxy writes off by default, which narrows numbers 4 and 9. The rest of this design is not implemented.

| # | Question, in plain words | Accepted | Section |
|---|---|---|---|
| 1 | How does the server know who is calling? | A named token for each caller, listed in a Secret | D1 |
| 2 | Which roles exist? | Three, only on the dangerous actions: `override-approver`, `knowledge-writer`, `proxy-writer` | D2 |
| 3 | What may the old shared token still do once named callers are on? | Read, resolve and dispatch, but no role | D3 |
| 4 | Who may write through the `/intentManagement/v5/*` proxy, which skips every dispatch check? | Only a caller given `proxy-writer`, and only where proxy writes are turned on (#805) | D4 |
| 5 | May one caller dispatch another caller's resolve result? | Yes; both names are recorded | D7 |
| 6 | How is an MCP session tied to its owner across replicas (#436)? | A signed session id, its key derived from the dispatch secret | D8 |
| 7 | Should a server with no credential configured keep serving everyone? | No: refuse, unless switched off explicitly (a separate change, done: #806) | D9 |
| 8 | Who may read the audit trail, which will now name people? | Every authenticated caller, as today | D10 |
| 9 | May #405, #436 and #431 be closed once named callers exist, although a single-token deployment stays unrestricted? | Yes, documented as such | D14 |

## Context

Line numbers were read at `882ba384`, after #805 and #806.

### What exists today

- **One token, no caller.** `checkBearerAuth` compares the presented token with `NLP_MS_AUTH_TOKEN` in constant time and returns the fixed identity `{ userId: 'anonymous', groups: [], source: 'token' }` (`src/interfaces/bearer-auth.ts:28-101`, identity at `:96`). `X-Nlp-Ms-Authorization` wins over `Authorization` (`:43-44`).
- **One check, for REST and MCP.** The HTTP handler authenticates before routing (`src/interfaces/mcp.ts:936-964`) and runs the rest of the request inside `requestContext.run({ identity })` (`:966`). `UserIdentity` and `getCurrentIdentity` are in `src/interfaces/request-context.ts:15-33`. Only the `version` tool reads it, to echo it back (`src/tools/version.ts:1111-1116`). Nothing decides anything from it.
- **No credential means no access (#806).** `authMode` (`src/interfaces/bearer-auth.ts:112-115`) is `token` when `NLP_MS_AUTH_TOKEN` is set, `disabled` when it is not and `NLP_MS_AUTH_DISABLED` is `true`, and `unconfigured` otherwise. The handler skips the check only for `disabled` (`src/interfaces/mcp.ts:941`), so an unconfigured server answers 401. The chart sets the switch only with `auth.enabled: false` (`charts/templates/deployment.yaml:471-484`). When this design was first written, a server with no token served everyone.
- **Override has no identity condition.** `dispatchIntent` checks the operation and the signed verdict, then sets `trail.overrideAccepted` (`src/tools/dispatch-intent.ts:514-562`). The verdict payload names no caller (`src/tools/dispatch-verdict.ts:48-56`). The audit row has no caller column (`src/db/audit-types.ts:47-76`).
- **The proxy writes without any dispatch check, and is off by default (#805).** `PUT`, `POST` and `DELETE` on `/intentManagement/v5/*` are routed to IC-MS or ID-MS (`src/interfaces/rest-api.ts:511-523`). Unless `IMS_PROXY_WRITES_ENABLED` says yes (chart `intent.dispatch.allowProxyWrites`, default `false`), a write is answered 403 `PROXY_WRITES_DISABLED` and nothing is sent (`:2406-2410`). Where it is on, the write is forwarded with the service's own credential: no verdict, no confirmation token, no override rule and no audit row. A `GET` proxy route with `X-HTTP-Method-Override: PATCH` counts as a write (`:2400-2402`). The route table describes the routes as for integration test state verification (`src/interfaces/routes/index.ts:452-453`). The open proxy was found while reading for this design and fixed on its own (`openspec/specs/ims-proxy-writes`).
- **Knowledge writes need only the token.** The MCP tool switches on `operation` (`src/tools/manage-knowledge.ts:1326-1362`); the REST knowledge routes have their own handlers that do not go through it (for example `src/interfaces/rest-api.ts:1381`).
- **MCP sessions.** Ids are `randomUUID()` (`src/interfaces/mcp.ts:1075`), held per pod in a map (`:179`, `:1078`) and looked up by the header alone (`:1115-1120`). Above one replica a POST with an id the pod does not hold is served by a throwaway server (`:1138-1143`, `:647`). Since #469 ids are not logged and a duplicate in-flight request id is refused (`:1167`).
- **Server to plugin** has its own two tokens and optional TLS (`openspec/specs/plugin-execute-authentication`, `openspec/specs/plugin-transport-tls`). That boundary identifies a workload, not a person.
- **Stale text says the knowledge routes are access-controlled.** `docs/knowledge-restful-api.md:717,733` and a comment at `src/interfaces/rest-api.ts:499` name an `enforceKnowledgeAccess` check that no longer exists.
- **A 401 names a route that does not exist**: `WWW-Authenticate` points at `/.well-known/oauth-protected-resource` (`src/interfaces/mcp.ts:947-958`), left from the OAuth removal below.

### What the repository already has about users

- **It had OAuth, Dex and RBAC, and they were removed.** Upstream PRD #380 (`prds/done/380-gateway-auth-rbac.md`, "Complete") made the server an OAuth authorization server backed by Dex; tool-level Kubernetes RBAC followed (`c8cd08a8`). Commit `7c674f92` (2026-07-13, "replace OAuth/Dex/RBAC with static bearer-token auth") deleted `src/interfaces/oauth/`, `src/core/rbac/` and the Dex chart. `UserIdentity` is what remains of it. `docs/analysis/architectural-map.md:114` and the `dex-theme/` folder still mention Dex.
- **Not built:** PRD #360 and #361 (`prds/done/`, both "No Longer Needed"), PRD #401 (user impersonation for kubectl, "Draft").
- **Also written down:** `docs/analysis/auth-and-rbac.md` audits today's surface (one token, no roles); PRD #257 (`prds/done/`) is the bearer token and PRD #392 the removed RBAC.
- **Downstream has its own users.** `docs/analysis/architectural-map.md:76-80` says the target deployment puts IC-MS and ID-MS behind a gateway with per-user authentication of their own, and calls the service tokens in nlp-ms test-only credentials.
- **Engram** held no architecture decision on caller identity before this design; the related ones are the plugin's two token classes (#619), the signed verdict (#237), the audit of accepted overrides and, since, the server's refusal without a token (#806).
- **Waiting on it:** `openspec/specs/mcp-session-handling/spec.md:8` and the Non-Goals of the archived changes for #237, #350, #423, #431 and #436 point to #405.

### MCP specification

Revision 2025-06-18, which covers the session protocol this server speaks: authorization is optional; a server with it acts as an OAuth resource server, may use an external authorization server, must publish protected resource metadata and must not pass a client's token on ([authorization](https://modelcontextprotocol.io/specification/2025-06-18/basic/authorization)). A server should bind session ids to the user and must not use a session as authentication ([security best practices](https://modelcontextprotocol.io/specification/2025-06-18/basic/security_best_practices)). A session id is visible ASCII, and a client that gets 404 for it must start a new session ([transports](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports)). The current revision, 2026-07-28, [removes protocol sessions](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http); the SDK in the lockfile (1.32.2) is still used here with sessions.

## Goals / Non-Goals

**Goals:**
- The server knows which caller sent each REST or MCP request, and records it.
- `override: true`, knowledge base writes and proxy writes can be limited to named callers.
- A session belongs to its caller, on every replica.
- A deployment that configures nothing behaves exactly as today.
- After the base, #405, #436 and #431 can each be delivered alone.

**Non-Goals:**
- An OAuth or OIDC login, or any token the server issues.
- Knowing the end user behind a web UI or an agent that calls with its own token: such a client is one caller.
- Per-caller authorisation in the plugin, or forwarding the caller or its token to the plugin, to user MCP servers, to IC-MS or to ID-MS.
- Read-only callers, per-domain or per-document permissions, rate limits or session quotas per caller.
- Changing the 401's `WWW-Authenticate` value, or anything about the plugin's tokens and TLS.

## Decisions

### D1. Accepted: a named token for each caller

| Option | For | Against |
|---|---|---|
| **A0. One extra token per role** (an "approver token", a "knowledge token"), as the plugin has a server and a worker token | Smallest change. No file to manage | Names a role, not a person: the audit cannot say who (#405 asks). Holders of one role can act on each other's sessions. Removing one holder means a new token for all of them |
| **A. Named caller tokens in a Secret** (recommended) | Names each caller. No new dependency and no external service. Works with any MCP client that can send a header (`docs/mcp/index.md:25-26`). Same check for REST and MCP. One caller can be removed alone | Long-lived secrets the operator creates and hands out. No single sign-on, MFA or expiry. Meant for tens of callers, not thousands. A change applies after a restart (D11) |
| **B. The organisation's identity provider** (OIDC: the server verifies a JWT and maps a claim to roles) | Real people, single sign-on, MFA, short-lived tokens, central removal | The server depends on the provider at run time. MCP clients need OAuth support and a client registration the provider accepts; CI needs machine credentials. Needs a verifier that fetches the provider's keys (`jose`, already in the lockfile through the MCP SDK) beside the `jsonwebtoken` the server uses for GitHub App tokens. Much more code and configuration |
| **C. A gateway says who the caller is** (identity headers) | No token code; reuses a gateway the organisation may have | The chart renders no NetworkPolicy for the server, so any pod that reaches the Service could write the headers, unless gateway and server share a further secret. Ties an install to a gateway. PRD #380 rejected it (`prds/done/380-gateway-auth-rbac.md:21`) |
| **D. Kubernetes service account tokens** (the server calls TokenReview) | Short-lived, no new secrets to store | A desktop MCP client would have to mint and refresh tokens; the server needs a cluster-wide permission; only helps callers who have a cluster account |

**Why A:** it answers all three issues, adds nothing to run, and keeps the choice of 2026-07-13 to use static tokens (`7c674f92`) while adding what that model lacks, a name. The rest of the design depends only on the identity object (`UserIdentity`, extended with `roles`), so B can be added later as a second way to produce it, without touching the three issues' code. B is the better choice if people, not services, are the main callers and the organisation requires single sign-on now.

Also rejected: client certificates (the server serves plain HTTP, and clients handle them poorly); restoring the removed OAuth server (the MCP specification asks a server only to verify tokens, not to issue them).

### D2. Accepted: three roles, only on what needs restricting

Every authenticated caller may read, resolve, ask and dispatch, as today. A caller has zero or more roles:

| Role | Allows | Issue |
|---|---|---|
| `override-approver` | `dispatchIntent` with `override: true` | #405 |
| `knowledge-writer` | ingest, delete, delete all, rollback and re-ingest of the knowledge base | #431 |
| `proxy-writer` | `PUT`, `POST`, `DELETE` on `/intentManagement/v5/*`, where proxy writes are turned on | #405 (D4) |

| Option | For | Against |
|---|---|---|
| **R1. The three above** (recommended) | Exactly what the issues ask; no caller loses anything else | There is no read-only caller |
| R2. R1 and a `dispatcher` role | Dashboards can be read-only | Every existing caller must be granted it; no issue asks for it. Can be added later |
| R3. Two roles, `user` and `admin` | Simplest to explain | Whoever curates documents can also override dispatch holds |
| R4. Configurable permissions per route and operation, or Kubernetes SubjectAccessReview as removed | Flexible | A policy language or cluster RBAC to build, document and test |

A further question inside this decision: should a catalogue document (`spec-identity-catalogue.md`) need its own `catalogue-writer` role? **Accepted: no.** #431 asks for write authority separate from dispatch, which `knowledge-writer` gives. A second role would have to be checked on every path that deletes, rolls back or replaces documents, including "delete all". The consequence of "no": whoever may edit any document may define the catalogue.

### D3. Accepted: the shared token stays, with no role

In per-caller mode the old token is the caller `shared-token`.

| Option | Consequence |
|---|---|
| **No role by default** (recommended) | Scripts keep reading, resolving and dispatching. Scripts that override, ingest or write through the proxy (where proxy writes are on) with it stop working until they get their own token, or the operator gives the shared token a role |
| All roles | Nothing breaks, and nothing is restricted while anyone still holds it |
| Refused | Cleanest; every client must move in one step |

The operator can change it: `callerAuth.sharedToken.roles` (default empty) and `callerAuth.sharedToken.enabled` (default true). Everyone who holds the shared token is one caller, so they are not told apart in the audit and can act on each other's sessions.

### D4. Accepted: proxy writes need `proxy-writer`

Since #805 the proxy refuses every write unless the operator turns writes on. Where they are on, the override limit is empty without a rule here: a caller refused `override: true` can `PUT` or `DELETE` the same intent through the proxy.

With named callers a proxy write therefore needs two things: the switch (`intent.dispatch.allowProxyWrites`, `IMS_PROXY_WRITES_ENABLED`) and the role. The role is checked in `dispatchRoute` with the rest of the table (D5), the switch after it in the proxy handler, so a caller without the role gets `FORBIDDEN` whatever the switch says, and a caller with it gets `PROXY_WRITES_DISABLED` while writes are off. The role turns nothing on. A test setup that writes through the proxy as a named caller sets both.

| Option | Consequence |
|---|---|
| **A role nobody has unless named** (recommended) | No route changes. The holder still writes with no confirmation and no audit row; each such write is logged with the caller. Test setups that write through the proxy turn writes on and grant the role |
| Leave to the switch alone | #405 is not met where proxy writes are on |
| Remove the write routes | A REST break, also for single-token deployments; the cleanest surface |

The rule goes by the method sent upstream: a `GET` route asked to send `PATCH` is a write and needs the role. Proxy reads stay open to every authenticated caller, as today. In single-token mode the switch is the only control: with it on, every holder of the token writes with no confirmation and no audit row.

### D5. One authorisation table, refusing what it does not list

A new module maps each REST route key (the keys of the handler map, `src/interfaces/rest-api.ts:483`) and each MCP tool, with its `operation` where it has one, to `any` or a role.

- REST is checked in `dispatchRoute` before the handler, because the knowledge routes call core functions directly. A proxy write is therefore refused for its role before the handler reads the switch of #805 (D4). MCP is checked in the wrapper every tool is registered through (`src/interfaces/mcp.ts:297`), before the handler.
- `override: true` depends on the body and is checked in the dispatch handler, beside the other override checks, so a refusal is audited.
- Public entries are decided first (`OPTIONS`, `/healthz` and the OpenAPI document are served with no identity). Then, in per-caller mode, a route or operation with no entry is refused, and so is a request with no identity in its context. A unit test fails when a registered route or tool has no entry.
- A refusal is HTTP 403 `FORBIDDEN` over REST and an `isError` tool result over MCP, naming the role needed. Override keeps the dispatch envelope with `OVERRIDE_NOT_ALLOWED`, as #405 asks.

| Needs | REST | MCP |
|---|---|---|
| nothing (public) | `OPTIONS`, `GET /healthz`, `GET` and `HEAD /api/v1/openapi` | |
| any authenticated caller | `GET /api/v1/tools`, `GET /api/v1/version`, `POST /api/v1/nlp/resolutions`, `…/queries`, `…/dispatches`, the three audit reads, `GET /api/v1/knowledge`, `…/documents`, `…/versions`, the three proxy `GET`s | `version`, `resolveIntent`, `askQueries`, `dispatchIntent`, `manageKnowledge` `search` and `listVersions` |
| `knowledge-writer` | `POST`, `PUT`, `DELETE /api/v1/knowledge`, `DELETE …/source/:id`, `POST …/rollback`, `POST …/source/:id/reingest` | `manageKnowledge` `ingest`, `deleteByUri`, `deleteAll`, `rollback` |
| `override-approver` | `…/dispatches` with `override: true` | `dispatchIntent` with `override: true` |
| `proxy-writer` | the eight proxy `PUT`, `POST`, `DELETE` routes, and any proxy route with `X-HTTP-Method-Override: PATCH` | |

Tool lists are not filtered by role: schemas are unchanged, and the cached `tools/list` answer stays one per tool set.

### D6. The caller on the audit rows

- Migration 006 adds `caller_id TEXT` (nullable) to `resolutions` and `dispatches`. It is the caller's name or `shared-token`, and `anonymous` in single-token mode, also when authentication is switched off; `NULL` means written before the column. An accepted override is a row with `override_accepted` true, and its `caller_id` is the overriding identity.
- The server role has table-level `INSERT` (`src/db/audit-roles.ts:59-60`), which covers the new column. The audit queries use `SELECT *`, so their responses gain `caller_id`.
- The chart migrates in a post-upgrade hook (`charts/templates/audit-retention-cronjob.yaml:96`), so new pods can write before the column exists. An insert that fails with `undefined_column` (SQLSTATE 42703) is retried once without it, inside the same guarded write (one deadline, one circuit breaker outcome), and the first time a process does this it logs a warning that migration 006 is not applied.
- "Dispatch override accepted" and every refusal line carry the caller's name: the audit write is fail-open. Knowledge writes have no audit table; they get a log line with the caller. Caller names are not sent to telemetry.

### D7. Accepted: a resolve result is not tied to its caller

Every dispatch call is checked against the roles of the caller who sends it, so another caller's result gives no extra right. It allows "one person resolves, an approver overrides". Both names are kept: `resolutions.caller_id` and `dispatches.caller_id`, joined by `resolution_request_id`. Consequence: whoever obtains another caller's ready result can send it once, within the token lifetime, under their own name.

The alternative, the caller inside the signed verdict, stops that, and also stops an approver from approving what someone else resolved; and it changes the verdict format, which refuses every result in flight at the upgrade.

### D8. Accepted: a signed session id (#436)

Only in per-caller mode; otherwise ids are UUIDs as today.

- The id is `<uuid>.<base64url HMAC-SHA256(key, "nlp-ms.mcp-session.v1\n<uuid>\n<caller>")>`, 80 visible ASCII characters.
- A pod that holds the session also stores the caller's name, and compares it on every `POST`, `GET` and `DELETE`, before the request id is claimed and without counting it as activity. A mismatch is answered as an unknown id is today: 404 `SESSION_NOT_FOUND` for `POST` and `DELETE`, 405 for `GET`.
- A signature is checked by rebuilding the id from its uuid and the caller and comparing the whole string in constant time, after a strict shape check.
- With the stateless fallback, a pod that does not hold the session serves a `POST` only if the signature verifies for the authenticated caller; otherwise 404. `GET` and `DELETE` stay 405.
- The key is HKDF-SHA256 of `DISPATCH_TOKEN_SECRET` with the info string `nlp-ms.mcp-session.v1`: every replica already has to share that secret for dispatch. Without it the key is random per process, which is enough for one pod, because sessions die with the process; with `MCP_STATELESS_FALLBACK` on and no secret the server does not start in per-caller mode. A new secret makes old ids answer 404 and clients start again.

| Option | For | Against |
|---|---|---|
| **Signed id, key derived from the dispatch secret** (recommended) | Any replica checks ownership with no shared state, no new secret or chart value | Rotating the dispatch secret also ends every session; a multi-replica install without dispatch must still set it |
| Signed id with its own `MCP_SESSION_SECRET` | The two secrets rotate apart | One more secret, chart value and replica rule |
| A table of session owners in Postgres | The server can also end a session everywhere | A database read on every MCP request, and MCP stops working without Postgres |
| Do nothing until the server adopts sessionless MCP (2026-07-28) | No code, nothing to remove later | The gap stays open for an unknown time. It is small: ids are random and no longer logged |

### D9. A server with no credential configured (accepted: refuse; done in #806)

In per-caller mode authentication is always on: the server does not start there without the shared token (D11), so `authMode` is `token` whatever `NLP_MS_AUTH_DISABLED` holds, and the check needs no further condition. The chart refuses `auth.enabled: false` there (D12).

For single-token mode the choice was:

| Option | Consequence |
|---|---|
| **Refuse every request unless `NLP_MS_AUTH_DISABLED=true`** (recommended) | As the plugin already does (#619). A breaking change for a deployment that runs open, on purpose or by mistake |
| Keep serving everyone (as before #806) | A missing Secret key silently opens dispatch, with the service's credentials, to anyone who reaches the server |

It was not needed by the three issues, so it was built as its own change: #806, merged as PR #813 (capability `server-authentication`). With no token the server answers 401 to every request that is not public unless `NLP_MS_AUTH_DISABLED=true` (chart `auth.enabled: false`).

### D10. Accepted: audit reading stays open to every caller

The rows will name who sent what, including other callers' intents (already readable today, without names). The alternative is an `auditor` role on the three audit routes, which takes the trail away from existing clients. Not needed by the three issues.

### D11. The callers file

`NLP_MS_CALLERS_FILE` names it. Setting it switches per-caller mode on; set but empty is a start-up error.

```json
{"callers": [{"id": "alice", "tokenSha256": ["<64 hex>"], "roles": ["override-approver"]}]}
```

- **Hashes, not tokens**: a copy of the file cannot be used to call. Tokens are 32 random bytes, so SHA-256 is enough; the server cannot check a token's strength, and the docs give the command that makes one. Two hashes allow a rotation with no gap.
- The presented token is hashed and compared with every stored digest with `timingSafeEqual`, without stopping early; then with the shared token, if enabled.
- **Read once, at startup.** Changing or removing a caller takes a restart (`kubectl rollout restart`). Watching the file would revoke faster, and would need a rule for a half-written or broken file in a running server.
- **A change on disk is visible.** An edited Secret reaches a mounted volume without a restart, so pods restarted later would differ from the others. The server logs, at start, the caller count and a short digest of the file, and checks the file once a minute: if it differs from what was loaded it logs a warning to restart, naming the broken rule if it no longer validates. It never reloads.
- **`NLP_MS_AUTH_TOKEN` must be set**, and `NLP_MS_AUTH_DISABLED=true` does not lift that. The shared token is switched off with `NLP_MS_SHARED_TOKEN_ENABLED=false`, never by removing it, so that an older image, which knows nothing of callers, still authenticates: without a token, one from before #806 serves everyone, and a later one refuses everyone. `NLP_MS_SHARED_TOKEN_ROLES` is a comma-separated list of role names (empty: none); an unknown name stops the server.
- **The server does not start** on a file it cannot read or parse, or that breaks a rule: at least one caller; `id` matches `^[a-z0-9][a-z0-9._-]{0,62}$`, is unique and is not `shared-token` or `anonymous`; every hash is 64 hex characters, belongs to one caller, and is not the hash of the shared token or of the empty string; roles are from D2; no unknown key. The message names the entry and the rule, never a hash. It never falls back to single-token mode.
- The shared token settings without a callers file are also a start-up error, so nobody believes it is switched off when it is not.

### D12. Chart

| Value | Default | Effect |
|---|---|---|
| `callerAuth.existingSecret`, `callerAuth.key` | `""`, `callers.json` | Empty: nothing is rendered. Set: the Secret is mounted read-only (not `optional`), `NLP_MS_CALLERS_FILE` is set, and `NLP_MS_AUTH_TOKEN`'s key stops being `optional`. The render fails with `auth.enabled: false`, which would render no token. `extraEnv` may not then define `NLP_MS_AUTH_TOKEN`, `NLP_MS_CALLERS_FILE` or `NLP_MS_SHARED_TOKEN_*`, as it may not define `SPENT_NONCE_STORE` above one replica |
| `callerAuth.sharedToken.enabled`, `.roles` | `true`, `[]` | D3. A change without `existingSecret` fails the render |
| `secrets.dispatchToken.keyName` (existing) | `dispatch-token-secret` | D8. Its key stops being `optional` above one replica in per-caller mode |

The chart does not generate caller tokens. A release upgraded with `--reuse-values`, where these values are absent, renders as before.

### D13. Server to plugin, IC-MS and ID-MS: unchanged

The server authorises the caller, then calls the plugin with its server token, over TLS where that is on. The ingest Job and the KB workers keep the worker token; none of them calls the server's API, so none needs a caller entry. No caller name or token goes to the plugin, to a user MCP server, to IC-MS or to ID-MS: they keep receiving nlp-ms's own credentials, and nlp-ms's audit rows are the record of who asked. The ownership of intents and specifications stays with IC-MS and ID-MS.

### D14. Accepted: close the three issues on the opt-in mechanism

With nothing configured there is one caller, so any holder of the shared token can still override, write the catalogue and act on a session, and, where the operator has turned proxy writes on (#805), write through the proxy.

| Option | Consequence |
|---|---|
| **Close them when their group ships** (recommended) | The docs say a single-token deployment has no such limits (proxy writes are off by default there, for every caller). Operators who want the limits configure callers |
| Also restrict single-token mode (override off unless enabled; proxy writes already are, since #805) | Protects the default install; a breaking change, to be designed separately |

## Risks / Trade-offs

- [A broken callers file stops the new pod; a rolling update then keeps the old pods, with the old callers] → The pod's log names the entry. A removal is in force only once the rollout succeeds; the docs say to check it.
- [A removed caller keeps working until the restart] → D11; the docs give the command.
- [The Secret is edited in place, by hand or by a secret manager, with no restart: pods drift apart, and a broken edit crash-loops them later] → The once-a-minute warning and the logged digest (D11); the docs require a restart, or a reloader for a secret manager that syncs on its own.
- [A per-caller deployment without a shared token is rolled back to a version without per-caller authentication, which then serves everyone (before #806) or refuses everyone (after it)] → The server does not start in per-caller mode without the token, and the chart refuses to have it replaced through `extraEnv` or dropped by `auth.enabled: false`.
- [A new route or tool is added without a table entry] → Refused in per-caller mode, and a unit test fails.
- [The identity is lost inside the MCP SDK's call path] → A missing identity has no role and is refused; an integration test calls two sessions as two callers and reads each identity back.
- [Writes that do not pass the server: the git repository of the KB sync, a holder of the plugin's worker token, direct access to Qdrant] → Not covered by caller roles. Their controls are unchanged (repository permissions, NetworkPolicy). `knowledge-writer` is not the only way to change the knowledge base.
- [The audit write fails open, so a database outage loses the caller too] → The override and refusal log lines carry it.
- [A web UI or shared agent hides its users behind one caller] → A known limit of named tokens; option B of D1 removes it.
- [Signed session ids become dead code under sessionless MCP] → Small and contained; accepted.

## Migration Plan

**Single-token deployments need to do nothing.** The upgrade runs migration 006; audit rows say `anonymous`.

**Switching on:**
1. Upgrade to a version with this change, values unchanged, and let it finish.
2. Make a token per caller, put the hashes and roles in the Secret. Grant `proxy-writer` to whatever writes through the proxy, and keep `intent.dispatch.allowProxyWrites: true` for it.
3. Set `callerAuth.existingSecret`, with `auth.enabled` not `false` (above one replica the chart's Secret must also hold the dispatch token secret, or the new pods do not start) and upgrade. While pods roll, the old ones answer 401 to named tokens: keep clients on the shared token until it finishes. A new pod refuses a session id it did not sign and does not hold, so an MCP client starts a new session once.
4. Move clients to their own tokens. Then give the shared token a new value nobody holds, which also protects a later rollback; `callerAuth.sharedToken.enabled: false` additionally refuses it.

**Rollback:** remove `callerAuth.*` (or `helm rollback`). The server is in single-token mode: named tokens get 401, the shared token has every right again (proxy writes still only with the switch on), so clients need it back and it should be rotated if it is not known to be safe. The `caller_id` columns stay and older code ignores them. Sessions start again. Never delete the `auth-token` key.

## Delivery

One PR per group in `tasks.md`. The base comes first. #405, #436 and #431 each need only the base and can go in any order or alone. Until a group ships, its action stays open to every authenticated caller (proxy writes only where they are turned on): an operator who switches per-caller mode on with only the base gets names in the audit and no new restriction. For such a deployment, the upgrade that brings group 2 or group 4 then restricts with no change of values: their changelog fragments are marked breaking. The base accepts all three role names, so they can be granted beforehand.

## Open Questions

None. The owner answered the table at the top on 2026-12-19.
