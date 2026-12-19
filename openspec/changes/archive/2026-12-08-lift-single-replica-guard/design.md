## Context

See `proposal.md` for why. Line numbers are `main` at `7bd4de0b`. Installed SDK paths (`sdk/…`) are
`node_modules/@modelcontextprotocol/sdk` at 1.32.2, the version the lockfile pins (`package.json:140` asks `^1.29.0`).

Current state:
- **MCP sessions.**
  - `private sessions = new Map<string, McpSession>()` (`src/interfaces/mcp.ts:142`). An `McpSession` holds a server, a
    transport, `clientInfo` and `lastActivity` (`:107-112`).
  - `initialize` creates a session: a new `McpServer` per client, because the SDK's `Protocol` takes one transport
    (`:739-766`, `createSessionServer` `:427-467`). The id is `randomUUID()` and is stored when the SDK reports
    `onsessioninitialized` (`:746-755`).
  - A request with an unknown id gets 405 for a `GET` (`:782-787`) and 404 `SESSION_NOT_FOUND` for anything else
    (`:788-794`). A POST with no id gets the same 404.
  - Sessions are reaped after one idle hour (`:115`, `:481-490`) and closed on `stop()` (`:928-934`).
  - The chart sets no affinity: `service.yaml` has none, `ingress.yaml` carries only body-size annotations, and the HTTPRoute
    has none.
- **What a session holds.** Only `clientInfo` (span attribute `mcp.client`, `:235`, and `trackClientConnected`, `:436-449`)
  and `lastActivity`. `getMcpClientInfo()` (`:182-188`) has no caller. The server advertises `capabilities: { tools: {} }`
  (`:432`) and sends nothing on its own: no sampling, elicitation, notifications, logging, progress, or `eventStore`.
- **Identity is per request.** Bearer authentication runs first, on every request, **when it is configured** (`:619-646`).
  The body read and `transport.handleRequest` run inside `requestContext.run({ identity })` (`:649-816`). Tools read it per call
  (`src/interfaces/request-context.ts:31-33`, `src/tools/version.ts:975`). A session does not capture an identity, and a
  session id is not bound to one.
- **Authentication is optional.** `isAuthEnabled()` is `!!process.env.NLP_MS_AUTH_TOKEN` (`src/interfaces/bearer-auth.ts:106-108`),
  and the chart's secret reference for that variable is `optional: true` (`deployment.yaml:168-174`). With no token, no request is
  authenticated, and any caller who can reach the server can `initialize` and call every tool. The model this change works
  within is therefore: with a token, only a credentialed caller reaches a session or the new path; without one, nobody is checked.
- **Cancellation.** The SDK keeps the abort controller of each request being handled on the `Protocol` that received it
  (`sdk/dist/esm/shared/protocol.js:18,173-179,338-343`), and a `notifications/cancelled` finds it there. The tool wrapper takes
  only `args` (`mcp.ts:232-237`), so the SDK's signal never reaches tool work: a cancel is accepted and has no effect on what
  the tool is doing, on the owning pod too.
- **`extraEnv`.** The chart appends `.Values.extraEnv` after every variable it generates (`deployment.yaml:232-235`), so a
  duplicate name there wins at runtime, and the spent-nonce store is chosen from the effective `POSTGRES_HOST`
  (`confirmation-tokens.ts:201-209`: unset or empty selects memory). #350's own documentation describes configuring Postgres
  through `extraEnv` alone.
- **KB-ingest Jobs are created by apply.** `kubectl_apply` of the manifest (`knowledge-ingestion-job.ts:653-680`), not an
  exclusive create, so two Jobs with one name would be one object.
- **History.** PRD #89 Decision 7 chose a stateless transport for Kubernetes
  (`prds/done/89-http-transport-kubernetes.md:520-556`). #394 (`5cbc3eb2`) removed "stateless session mode (incompatible with
  OAuth)". The mode it removed was one process-wide `_stateless` `McpServer` and transport shared by every client (upstream
  commit `d210171`), not a server per request. OAuth is gone (`7c674f92`), and the chart still set a `SESSION_MODE=stateful`
  that no code reads (`charts/templates/deployment.yaml:57-58`; removed by #434).
- **SDK, `sessionIdGenerator: undefined`** (paths under `sdk/dist/esm/`).
  - `validateSession` returns at once (`server/webStandardStreamableHttp.js:737-742`). A message that is only notifications
    is answered 202 (`:574-578`). `tools/list` and `tools/call` need no `initialize` (`shared/protocol.js` has no
    initialization gate). A session id the transport did not issue is ignored, and the response carries none.
  - A second `handleRequest` throws "Stateless transport cannot be reused" (`server/webStandardStreamableHttp.js:177`), and
    connecting a server a second time throws "Already connected" (`shared/protocol.js:221`). Both must be fresh for each
    request.
  - A client overwrites its stored id only when a response carries one (`client/streamableHttp.js:322-325`), treats 405 for
    a `GET` as "no SSE stream" (`:114-116`) and accepts 405 for a `DELETE` (`:460-462`).
  - A stateless `GET` would open an SSE stream that nothing writes to, with a 15 s keep-alive
    (`server/webStandardStreamableHttp.js:222`, `server/sseKeepAlive.js`).
- **MCP specification 2025-11-25, session management.** A server that terminated a session MUST answer 404 to requests with
  its id, and a client that gets 404 MUST start a new session. A server MAY answer a `DELETE` with 405. The specification
  says nothing about several server instances.
- **Request ids.**
  - `mcp_${Date.now()}_${++this.requestIdCounter}` (`mcp.ts:138,492-494`), minted in every tool handler (`:285,300,322,348,374`)
    and in the backstop for an exception that escapes one (`:244`).
  - `rest_${Date.now()}_${++this.requestCounter}` (`src/interfaces/rest-api.ts:2408-2410`).
  - `req_${Date.now()}_${++this.requestIdCounter}` (`src/core/error-handling.ts:274,287-289`), with no caller in `src`.
  - A REST tool route passes its `rest_` id to the tool handler, but `restTracedHandler` drops it (`mcp.ts:202-207`), and the
    tool mints its own `mcp_` id. So the `mcp_` id is the one in `resolutions.request_id` (`TEXT NOT NULL`, unique,
    `migrations/001_create_resolutions_table.sql:4,27`) and the one on KB-ingest Jobs.
  - A KB-ingest Job carries it as the label `requestId` (`src/core/knowledge-ingestion-job.ts:201-205`) and the env
    `KNOWLEDGE_INGESTION_REQUEST_ID` (`:113`). The Job name ends with its last 8 alphanumerics, lower-cased (`:35-43`).
  - Nothing else parses an id: the audit routes match it exactly, and the schemas are `z.string()`.
- **Postgres configured.** `nlp-ms.auditPostgresEnv` emits `POSTGRES_HOST` when `postgres.enabled`, else when
  `postgres.external.host` is set (`charts/templates/_helpers.tpl:195-225`). The migrate Job repeats the condition inline
  (`audit-retention-cronjob.yaml:32-33`). The server selects the Postgres spent-nonce store when `POSTGRES_HOST` is set
  (`src/tools/confirmation-tokens.ts:201-214`). `DISPATCH_TOKEN_SECRET` comes from the chart's Secret, so a token minted on
  one pod verifies on another (`deployment.yaml:176-181`).
- **The guard.** `deployment.yaml:1-15` and `values.yaml:14-23`, pinned by `tests/unit/helm/single-replica-guard.test.ts`.
  `charts/nlp-ms-stack` has no guard of its own; it inherits this one.

## Goals / Non-Goals

**Goals:**
- With Postgres configured, `replicaCount` above 1 renders, and every MCP follow-up succeeds on every replica.
- Request ids depend on no process-local state, so two processes do not mint the same id except by a random collision (extremely unlikely, D1), and `requestId` correlation (audit row, response, logs, Job) is unchanged.
- The MCP contract changes for no deployment that does not opt into more than one replica.
- A rollback is a value change or a revert, with nothing to migrate.

**Non-Goals:**
- Making a terminated session answer 404 on every replica. Only shared state could do that (option (c) below).
- Horizontal scaling machinery: an HPA, a PodDisruptionBudget, anti-affinity, a rollout strategy, session affinity.
- Server-initiated messages, SSE streams and resumability. The server sends none today.
- `dispatches.request_id`, which is `Math.random().toString(36).substring(7)` (`src/tools/dispatch-intent.ts:1024`, unique
  index `migrations/002_create_dispatches_table.sql:18`) and can collide on one pod too; the failed insert is swallowed
  (`auditDispatch`). It is not a per-process counter, so a second replica adds no collision of its own, but more replicas can
  mean more dispatches and so more chances. It is a separate defect in a file #414 is editing; a follow-up issue records it.
- Cancelling tool work (passing the SDK's signal to tool handlers), and any routing or shared correlation of a cancel across
  servers. Nothing is cancellable today, so nothing is lost (D2).
- The dead `SESSION_MODE` env (follow-up issue), and fixing the per-pod effects D4 lists.

## Decisions

### D1. One request-id helper, `<prefix>_<ms>_<uuid>`

`src/core/request-id.ts` exports `generateRequestId(prefix)`, which returns `` `${prefix}_${Date.now()}_${randomUUID()}` ``
(`randomUUID` from `node:crypto`, already used at `mcp.ts:747`). `mcp.ts`, `rest-api.ts` and `error-handling.ts` call it and
drop their counters.

- **Why this shape.** It keeps the prefix and the millisecond, so logs sort, grep for an id still finds the audit row, and the
  `requestId` correlation is unchanged. Only the last segment changes, from digits to a UUID. The longest id is
  `rest_` + 13 + `_` + 36 = 55 characters, inside a label's 63 (`knowledge-ingestion-job.ts:204`). A 14-digit millisecond
  count would not occur before the year 2286.
- **The Job-name suffix grows from 8 to 16 characters** (`getJobName`, `knowledge-ingestion-job.ts:42`: `.slice(-8)` becomes
  `.slice(-16)`). With the id ending in a UUID, the last 16 alphanumerics are the last 16 hex digits of a version 4 UUID, and
  the variant nibble among them (`[89ab]`) fixes two of its bits, so the suffix carries 62 random bits, not 64 (design review
  CR-007). The name stays greppable to its id. Eight characters (32 bits) were not enough (design review CR-003): different UUIDs
  can share their last 8, a collision reaches `kubectl_apply`, which refuses the second request's apply as a change to an immutable field (the id is in the Job's template), so that ingest fails, and the birthday bound reaches
  1% at about 9300 live Jobs with one slug. With 62 bits the same bound needs about 3 x 10^8 live Jobs. The name stays at most
  `kb-ingest-` (10) + slug (24) + `-` + 16 = 51 characters, inside 63. Guarantees are probabilistic, as any random id's are, and
  the spec says so (2^-62 for a pair); exclusive creation of the Job is not added, because nothing else here makes a name
  collision plausible. Two ids that agree in their last 16 characters give one name, which is the same guarantee, so the
  deterministic test uses ids that agree in their last 8 and differ in characters 9 to 16 from the end. Tests pin the suffix,
  that case, the 63-character bound and the trailing-hyphen trim, because `getJobName` has no test today.
- **`rest_` and `req_` change too.** Only `mcp_` reaches an audit row or a Job, but the three are the same defect, a
  per-process counter that collides across pods. `rest_` is the `meta.requestId` callers see and quote. `req_` has no caller;
  moving it keeps one rule instead of one rule with a known exception.
- **Alternatives.**
  - A counter plus a pod name or `HOSTNAME`: needs an input the process may not have, and keeps a counter to reason about.
  - A bare UUID: loses the prefix that tells an MCP id from a REST one, and the time.
  - A random integer in place of the counter: not what #406 asks, and no uniqueness guarantee beyond its width.
- **Shape change.** Tests that pin digits only change with it: `tests/unit/interfaces/mcp-tool-backstop.test.ts:122`,
  `tests/unit/core/error-handling.test.ts:420`, `tests/integration/tools/version.test.ts:199,339`. Docs that show an id show
  sample output, and change only where they state a format.

### D2. MCP across replicas: stateful where created, stateless elsewhere, behind a flag

| Option | Works | What an MCP client sees | What the cluster must provide | Rollback |
|---|---|---|---|---|
| (a) Stateless transport (PRD #89, Decision 7) | Yes | `initialize` no longer returns `Mcp-Session-Id`; no `clientInfo` on any request; reverses #394's removal | Nothing | Revert |
| (b) `nginx.ingress.kubernetes.io/upstream-hash-by: "$http_mcp_session_id"` | **No** | Unchanged, but broken | One controller type (nginx); Gateway API and a direct Service have no equivalent | n/a |
| (c) Shared session store, rebuilding a stateful transport from it | Brittle | Unchanged | Postgres (already required) | Harder: a new table and a write on every `initialize` |
| (c') Shared registry of terminated sessions, plus the stateless path of (d) | Yes | As (d), but a terminated id gets 404 on every replica, as the specification says | Postgres (already required) | Harder: a table (a migration a revert does not undo), a write on `initialize` and `DELETE`, a read on every follow-up |
| **(d) Stateful where created, stateless elsewhere, behind a flag** | Yes | Nothing on one replica. With more than one: an unknown session is served instead of 404; a cancel of a request another request started has no effect | Nothing | `replicaCount: 1`, or revert |

- **(a) Pure stateless.**
  - The reason #394 gave does not carry over: its mode was one server shared by every client, not a server per request, and
    identity is per request here (Context).
  - Even so, this option removes `Mcp-Session-Id` from every response, which changes what every client sees, on every
    deployment, to fix a case that exists only with more than one replica. It also drops `clientInfo` for every request.
- **(b) Hash by session id does not work, as the issue states it.**
  - `initialize` carries no `Mcp-Session-Id`, and the id the pod then issues is a random UUID. Its hash is unrelated to the pod
    that created it, so a follow-up lands on the creating pod with probability 1/N.
  - It is also nginx-only: the Gateway API HTTPRoute and a direct Service call have no such setting. Cookie affinity does not
    suit non-browser clients, and Service `ClientIP` affinity sees the ingress controller's address, not the client's.
  - A variant that does route correctly issues ids that name their pod, and routes on the name, through a proxy, a directory or
    controller-specific routing. That is an operational design of its own (topology changes, a pod that is gone) and ties
    every deployment to one routing layer. It is not weighed further.
- **(c) A shared store** needs the SDK to rebuild a stateful transport from stored state. It has no API for that: the
  `_initialized` flag and the id are private. The store would also add a write to every `initialize`, and a failure mode on the
  handshake path. It would buy the 404 for a terminated session, and nothing else the server uses.
- **(c') A registry of terminated sessions** is the cheapest way to honour the specification's 404 on every replica, and the
  design review (its "Decisions, alternatives, and validation" notes) names it as a distinct design. It keeps the stateless path of
  (d), and adds a Postgres table and a read on every fallback request. A read failure forces a choice between refusing every
  follow-up (availability) and serving an id that may be terminated (the deviation, back again). A new table is a migration that
  reverting does not undo, which is its own gate item. What it buys is the 404 for a terminated session; a session holds no
  state or permission, so it buys no security property. It is the option to take if a client is found that depends on that 404.
- **(d) Chosen.**
  - **Unchanged:** `initialize`, the `Mcp-Session-Id` it returns, requests that reach the replica holding the session, the
    reaper, and `stop()` for held sessions (it still closes them). `stop()` also waits for the closes of fallback requests, and a
    fallback request in flight is **drained, not closed**: `httpServer.close()` waits for it to finish, where a held session's
    in-flight request is ended by the session close. The bound is the pod's termination grace period (30 s in the chart),
    after which the process is killed; that is the same bound a request on a held session has once its response is being
    written. Closing in-flight fallback requests on `stop()` is not done: it would end a tool call that the drain lets finish
    (audit finding 3a).
  - **Changed, only when the fallback is on:** a POST with an `Mcp-Session-Id` this process does not hold is served by a
    fresh `McpServer`, built the way a session's server is (`createSessionServer`, with a throwaway `McpSession` that has no
    `clientInfo`), connected to a fresh `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse:
    false })`. Both are closed when the response closes (`res.on('close')`), which also covers a client that aborts.
  - **The response** carries no session id, so the client keeps the one the owning replica issued.
  - **`GET` with an unheld id** stays 405, as today (`:782-787`). **`DELETE`** with an unheld id is 405 when the fallback is
    on, which the client accepts; a stateless `DELETE` would answer 200 without ending the real session. **A POST with no id**
    stays 404.
  - **The flag** is `MCP_STATELESS_FALLBACK`, read once when the server is built, into the server's config
    (`statelessFallback`), so a test can run two servers with different settings in one process. Only the exact value `true`
    turns it on; anything else is off, so a mistyped value fails toward today's behaviour.
  - **Where it sits.** After authentication (when configured), body read and the cap, so a request that fails any of those never
    reaches it. The request runs inside the same `requestContext.run`, so the tool sees the caller's identity as on any other path.
  - **What is the same.** The server advertises only `tools` and sends nothing unprompted; the SDK serves
    `notifications/initialized`, `ping`, `tools/list`, `tools/call` and a batch of them without an `initialize`, and answers a
    POST of only notifications or responses with 202. The unit test of task 3.4 covers each (a single request, a batch, `ping`, a
    notification, a response), because the SDK's batch and response handling should be seen, not inferred.
    A response to a server-initiated request would need the `Protocol` that sent the request, but the server sends none.
  - **What is lost, and said so.**
    - `clientInfo`: spans have no `mcp.client` attribute and `trackClientConnected` does not fire for a request served this way.
    - Cancellation (design review CR-001): the abort controller of a request lives on the `Protocol` that received it, so a
      `notifications/cancelled` that reaches another server, on this pod or another, finds nothing and has no effect. It is accepted
      with 202. This loses nothing a client has today, because the tool wrapper never passes the SDK's signal to tool work
      (`mcp.ts:232-237`), so a cancel does not stop a tool on the owning pod either. If tool work is ever made cancellable, a
      cancel across servers needs routing or shared correlation, and that change owns it. A cancel on the owning pod also leaves
      the call running, and the SDK then never answers that request, so the owner's client gets no response to it (today's
      behaviour, pinned by a unit test). A client that disconnects mid-request still ends that request's server and transport
      (below), and the tool runs to its end once.
  - **Authentication is optional** (design review CR-004, security review CR-001). With a token configured, only a credentialed
    caller reaches the path, and a forged id adds nothing. With none configured, no request is checked: any caller can already
    `initialize` and call every tool, so the path adds no capability. It does add a cost profile (security design review
    CR-004): a caller needs one POST, not two, to make the server build, run and tear down a server, and nothing bounds the rate
    of either `initialize` or the fallback today. Whether the fallback is cheaper or dearer than `initialize`, or than a
    follow-up on an owned session, is not asserted here: task 4.4 measures all three under the same concurrent workload
    (CPU, latency and memory) and the figures go into the Risks. The decision is to accept and document the unbounded exposure,
    and not to add a rate limit or to make the chart refuse more than one replica without a token: either would change the
    security model, which is outside this issue, and an operator can bound request rate at the ingress. Two tests pin the
    behaviour: a 401 with a token configured, and a served request with none (task 3.4).
  - **Cleanup** (security review CR-003). The close is idempotent and registered before the first `await` of the set-up, so a
    client that disconnects early still triggers it. It checks whether the response already closed, closes the transport and the
    server exactly once, observes a failure of `close()` (logs it, no unhandled rejection), and runs from a `try/finally` over
    building, connecting and handling, so a thrown error cleans up too. A close that arrives while the server or transport is
    still being built or connected must not be consumed before they exist: each resource is closed as soon as it is allocated
    when the close has already fired (the check after each `await`), so the ordering is tested, not only the end state. `stop()`
    waits for the closes under way. Task 3.4 tests
    a disconnect before and during connect, injected failures of build, connect and handle, a rejecting `close()`, and a
    notification-only POST, each asserting one close and no unhandled rejection.
  - **Logging.** One structured line when the fallback is switched on at start (info), one line per request served by it, and
    close failures (error, through the bounded and redacted helper the neighbouring code uses). The per-request line carries the
    `requestId` and no session id at all (code review CR-001: the header is caller-supplied, so a short value would be logged whole),
    never the token or the body. The pre-existing `HTTP request received` debug line, which logs the request's headers before any
    routing, also carried the header whole (found while fixing CR-001), so `mcp-session-id` is now one of the redacted header names
    (`src/interfaces/header-redaction.ts`) for every request, held sessions included; the ids the server issues are still logged by
    their own info lines (#436 follows that up). The fallback line is logged at
    **debug**, not info: with N replicas and no affinity most follow-ups take this path, and at the measured rate (about 800 to 900
    per second on a saturated core, Risks) an info line per request would be the loudest line the server writes. The decision
    branch stays observable at debug and in the start line.
- **Why a flag.** Without it, the 404 for an unknown session is the contract today, and a restart is how a client learns to
  start a new session. With one replica that is the better behaviour, and a deployment that never sets `replicaCount` above 1
  should not change. The chart sets the flag exactly when it renders more than one replica (D3). The alternative is always on:
  one code path and no env var, but it changes the one-replica contract, since after a restart a client would never be told
  to re-initialize. That is the alternative D7 asks the human to weigh.
- **Accepted deviation.** The MCP specification says a terminated session's id MUST be answered 404. A process cannot tell an
  id it terminated (a `DELETE`, or the reaper) from one that lives on another replica, and it holds no tombstones, so with the
  fallback on it serves both. This is harmless here: a session holds no state or permission that outlives a request, and
  authentication is per request. Pod-tagged session ids would let a pod refuse its own terminated ids, but they change the id
  format every client sees, and still cannot cover an id another pod terminated.
- **Owner reaping.** A fallback request does not refresh the owning pod's `lastActivity`, so the owner reaps a session whose
  client is active only through other pods after the idle hour. Its later requests are then served by the fallback on every
  pod. Nothing breaks.

### D3. The chart: lift the guard when Postgres is configured, and set the flag

`charts/templates/deployment.yaml` keeps one `fail` block at its top, with these rules:
- `replicaCount` must be a whole number from 0 to 2147483647 (the int32 a Deployment's `replicas` takes; found in implementation:
  a long digit string overflowed `atoi` to 0 and would have rendered 0 replicas silently). Anything else (`0.5`, `-1`, `two`, null, a value helm keeps as the
  string `1.0`) fails with a message that names it and says it must be a whole number of at least 0. The shapes #350's CR-001
  pinned stay refused; a numeric string such as `"2"` is judged by its value, like the number.
- A value above 1 renders only when Postgres is configured, by a named helper `nlp-ms.postgresConfigured` in `_helpers.tpl`
  (true when `postgres.enabled` or `postgres.external.host`). That is the condition that sets `POSTGRES_HOST` and so selects the
  Postgres spent-nonce store. Without it, the render fails with a message that names the value, says the spent-nonce store of
  dispatch tokens and verdicts is then per process so one resolve result could send one write per replica, and names #350 and
  #406. The message no longer mentions MCP sessions.
- The server container gets `MCP_STATELESS_FALLBACK: "true"` when `replicaCount` is above 1. At 0 or 1 it gets nothing, so
  the default render keeps its one replica and gains no environment variable.
- **`extraEnv` cannot undo the guard** (security review CR-002). The chart appends `extraEnv` last, so a duplicate name wins at
  runtime, and the guard reads values, not the effective environment. With `replicaCount` above 1, the render fails when
  `extraEnv` holds `MCP_STATELESS_FALLBACK` (the chart owns that variable), or **`POSTGRES_HOST` in any form** (design review
  CR-006, security review CR-002): an empty literal, a non-empty literal, a `valueFrom`, or a value with an expansion. The chart
  cannot read what a `valueFrom` (a Secret or ConfigMap key) or an expansion resolves to at runtime, and an empty result
  selects the per-process store on every pod, which is what the guard refuses; allowing any override would leave that hole.
  The message names the entry and says to set the host through `postgres.external.host`, which is where a pooler's address
  belongs and which the chart emits as `POSTGRES_HOST` itself. **The chart's own host must be a literal too** (security review
  CR-002, round 2): the chart renders `KNOWLEDGE_URI_PATTERN` before the Postgres block (`deployment.yaml:68-70,130-133`), and
  Kubernetes expands `$(VAR)` in the value of a later variable from an earlier one, so `postgres.external.host:
  '$(KNOWLEDGE_URI_PATTERN)'` with an empty pattern gives an empty `POSTGRES_HOST` and so the per-process store. With
  `replicaCount` above 1, a `postgres.external.host` containing `$(` fails the render, with a message that names it. The scope
  is explicit: this guards the chart's own render. An operator who sets the variable on the Deployment by another means
  (`kubectl set env`, a patch) is outside the chart, as `kubectl scale` is. At 0 or 1 replica nothing changes, so no existing release breaks. An operator who configures Postgres
  through `extraEnv` alone is refused above 1 (the values name no Postgres). That is a refusal where the runtime might be
  safe, and the safe side of the two errors. A runtime check (the server refusing to serve when it is told it is one of
  several replicas and `POSTGRES_HOST` is empty) is not added: the server does not know the replica count, and giving it one
  is a new contract this issue does not ask for. It is listed in the follow-ups if the audit wants it.

The migrate Job's inline copy of the condition (`audit-retention-cronjob.yaml:32-33`) keeps its own expression; the helper is
used by the guard only, so this change does not touch another template.

Header comment of `deployment.yaml` and the `replicaCount` comment in `values.yaml:14-23` say what the guard does now, why
Postgres decides it, and what the fallback is. `SESSION_MODE` was left as it was here (removed later by #434).

Not added: an HPA, a PodDisruptionBudget, anti-affinity, a rollout strategy or affinity annotations. The chart has no scheduling
values for the server pod (`values.yaml` offers `resources` and `extraEnv` only), so replicas may share a node. An operator who
needs them spread adds that outside the chart (an overlay or a post-renderer); the documentation says so. Giving the chart
those knobs is a separate change.

### D4. Per-pod effects that stay, and are documented

- Plugin discovery gives up per pod (`src/core/plugin-manager.ts:32,35,276-333`): a pod whose discovery failed has no plugin
  tools until it restarts, while another pod serves them.
- The embedding circuit breaker is per pod (`src/core/embedding-service.ts:63-67`).
- The version tool writes a visualization session file under `NLP_MS_SESSION_DIR` (`src/tools/version.ts:962`), on that pod's
  disk. No reader of it was found in this repository.
- Spans and telemetry lack `mcp.client` for a request served by a non-owning pod (D2).
- The chart cannot stop `kubectl scale` or an HPA of the operator's own, and with no Postgres that still lets one resolve
  result send one write per replica. The guard only governs what the chart renders.
- The `extraEnv` check covers `POSTGRES_HOST` and `MCP_STATELESS_FALLBACK`. An `extraEnv` override of `POSTGRES_DB`,
  `POSTGRES_PORT` or `POSTGRES_USER` renders above one replica: a value that is the same on every pod keeps one shared store,
  and a value that names a database that does not exist makes dispatch fail closed. Only a deliberately per-pod value (a
  `fieldRef` with `$(…)`) could split the store (audit finding 6, informational).
- A string value interpolated into the Deployment without `| quote` (for example `secrets.anthropic.keyName`) can carry
  newlines that add env entries after the chart's own, and Kubernetes keeps the last duplicate. It needs a crafted value from a
  trusted operator and is the same class as `kubectl set env`; the fix is to quote those fields, which changes the default
  render, so it is a follow-up (#437).
- A session id is not bound to a caller; anyone who passes authentication and knows a full id can `DELETE` it, cancel its calls
  or reuse its in-flight JSON-RPC id on the pod that holds it. That holds at one replica on `main` and is a follow-up (#436);
  the fallback does not worsen it, since a pod that does not hold the id serves an isolated server.

### D5. Tests

Written first and seen to fail, per project rules.
- **Unit, request ids** (`tests/unit/core/request-id.test.ts`): many ids in one frozen millisecond are distinct; several
  simulated processes (fresh module instances with the same clock) never mint the same id; the shape and the 63-character,
  label-value bound hold for each prefix; `mcp`, `rest` and `req` ids come from the helper.
- **Unit, Job name** (extend `knowledge-ingestion-job.test.ts`): two ids from one millisecond give different names; two ids
  that share their last 8 alphanumerics and differ in characters 9 to 16 from the end give different names (the deterministic
  case review CR-003 asked for); each name is a DNS label of at most 63 characters with a long slug, trimmed of a trailing
  hyphen; the suffix is the last 16 alphanumerics of the id.
- **Unit, sessions** (`tests/unit/interfaces/mcp-cross-pod-sessions.test.ts`, after `mcp-streamable-http-client.test.ts`): two
  `MCPServer`s in one process, fallback on, `initialize` on the first and the follow-ups on the second: `notifications/initialized`,
  `ping`, `tools/list`, `tools/call`, a batch of two requests, a POST of only a notification and of only a response; no
  `Mcp-Session-Id` on the second's responses; `GET` and `DELETE` 405; a POST with no id 404; a terminated id served; two
  interleaved sessions do not mix, and concurrent calls each see their own identity.
  - **Authentication:** with a bearer token configured, 401 for a held-elsewhere id with no or a wrong credential; with none
    configured, the request is served (the model stated in D2).
  - **Cancellation** (design review CR-001), on both routing paths, with a tool that counts its completions and side effects:
    a slow call on the first server and `notifications/cancelled` for it on the second (202, and the call completes once); a
    slow call served by the fallback on the second server and a cancel for it on the second server, itself served by the
    fallback (202, the call completes once); and a cancel on the owning server, which also leaves the call running, since the
    wrapper ignores the signal (`mcp.ts:232-237`). A client that disconnects mid-call ends the request's server and transport,
    and the tool still runs to its end exactly once, with its side effect counted once. These cases pin the documented
    semantics instead of inferring them from the SDK.
  - **Cleanup** (one close each, no unhandled rejection): response end; disconnect before the server is connected, during the
    connect, and during the handling, each asserting that what was allocated by then is closed once (the ordering of D2's
    cleanup, not only the end state); injected failure of build, connect and handle; a rejecting `close()`; `stop()` waits for
    closes under way.
  - **Mixed old and new pods:** a server with the fallback off beside one with it on. A session initialized on the new one and
    followed up on the old one gets 404; one initialized on the old one and followed up on the new one is served.
  - **Client recovery** (design review CR-002): the MCP SDK's own client against the mixed pair behind a router that sends each
    request to a chosen server. After a follow-up that reaches the pod with no fallback and gets 404, the test records what the
    client does (the SDK client's behaviour is reported as it is, not assumed): whether it surfaces the error or starts a new
    session, and what happens to an operation in flight. The documentation states that behaviour for this SDK and nothing
    stronger for other clients.
  - **Fallback off:** unset, empty, `1`, `yes` and `false` give 404 and 405 as today (`mcp-streamable-http-client.test.ts:105-120`
    already pins the 404).
- **Helm** (rewrite `single-replica-guard.test.ts`): the cases in the spec's chart requirement, including `extraEnv` holding
  `POSTGRES_HOST` as an empty value, a non-empty literal, a `valueFrom` (a Secret key) or a value with an expansion, or
  `MCP_STATELESS_FALLBACK`, each above one replica (refused, naming the entry), the same at one replica (rendered). A test also
  renders the chart and reads the effective container environment, so a duplicate name is seen as the cluster would see it
  (last wins), and asserts that above one replica the effective `POSTGRES_HOST` is the chart's own non-empty value.
- **Integration** (tester, `tests/integration/tools/multi-replica-mcp-and-nonce.test.ts`): `helm upgrade --reuse-values --set
  replicaCount=2` (not `kubectl scale`, which skips the guard); wait for two ready server pods. A session initialized on the
  single pod before the upgrade still answers after the rollout. Per-pod `kubectl port-forward` gives deterministic addressing:
  `initialize` on pod A, then `notifications/initialized`, `tools/list` and `tools/call` on pod B and on A alternately, then further
  follow-ups through the ingress, with both pods shown to have served requests (their logs, not an assumption). The token
  proof is strict (design review CR-005):
  - one **real** dispatch (not a dry run) of one confirmation token succeeds on pod A, and the stub IC-MS then shows exactly one
    create for it;
  - the replay on pod B answers `TOKEN_ALREADY_USED`, and the stub IC-MS still shows exactly one create;
  - the same token posted on A and on B at the same time gives exactly one success and one `TOKEN_ALREADY_USED`, and one create;
  - these assertions fail when the two pods have independent stores: pod B would accept the replay and the stub IC-MS would show
    a second create. The test says so in a comment, and the tester confirms it by reading the assertions, since the cluster
    cannot be made to run without Postgres in the same batch;
  - **Audit persistence across replicas is a mandatory assertion** (design review CR-005 and CR-008), in two parts, because the
    minting millisecond cannot be controlled across two pods and a unique index plus distinct ids does not show that both
    writes were attempted and succeeded (the audit write fails open):
    1. *Same clock reading, real repository.* The test mints two ids with `generateRequestId` under one frozen clock, as two
       simulated processes, and persists a resolution row for each through the real audit repository to the cluster's Postgres
       (port-forwarded), then reads both back. This forces the case the unit test cannot.
    2. *Two replicas.* A resolve is served by each pod at the same time, and both resolutions are read back under two request
       ids from either pod, through whatever deterministic resolve fixture the integration cluster has (the AI stub that other
       batches use). If the tester finds no fixture that makes a resolve possible in this batch, that is reported to the
       orchestrator as a blocker. The assertion is not skipped, and the PR does not claim it.
    The test file holds no conditional skip for either part.
  The test then restores `replicaCount` 1 in `afterAll`, and asserts that an unknown session id gets 404 on the single pod
  and that a fresh `initialize` works (the flag left the render).
  - **Wiring:** an own batch (`BATCH_*`, `BATCH_ORDER`, `sequential_batches` in `run-integration-tests.sh`), an own CI matrix
    entry with `max-parallel` 16 → 17, both `SKIP_CNPG` expressions, and `scripts/audit-integration-test-coverage.sh`. It runs
    alone because it changes the replica count, like `dispatch-spent-nonce-restart`.
  - **Cluster:** `nlp-ms-test` does not exist when this is written, so the first run is a fresh run. Only one unit may use it at
    a time, and a fresh run deletes and recreates it.

### D6. Rollback

Set `replicaCount` to 1: the flag leaves the render and the unheld-session path is dead code (after a successful upgrade; after a
failed one see "A failed upgrade" below). Or revert the PR: the guard
returns, and ids go back to counters, which an old and a new pod can run together without conflict, since both are opaque
strings. There is no migration and no storage change.

**Order matters, and a rollout is not seamless** (design review CR-002). The Deployment has no strategy of its own
(`deployment.yaml:27-32`), so Kubernetes runs its default rolling update, and a change of `replicaCount` that adds or removes the
flag changes the pod template, so old and new pods run side by side for a while.
- **Going from 1 to N.** A session initialized on a new pod and followed up on the old pod gets 404 during the overlap, because
  the old pod has no fallback. A session the old pod held is served by the new pods, before and after the old pod ends. After
  the rollout, every follow-up works on every pod, including for a session initialized before it.
- **Going from N to 1.** Sessions held by the pods that end are followed up on a pod with no fallback, and get 404. That is a
  refused follow-up for each such session, as on any restart today.
- **What a client does with a 404.** The specification requires a client to start a new session, but whether a given client
  library does so by itself, and what happens to an operation that was in flight, is that client's behaviour (design review
  CR-002). So the claim is conditional, and the unit test of D5 observed what the MCP SDK's own client does: its next request
  rejects with a `StreamableHTTPError` whose `code` is 404 and whose message carries the server's `SESSION_NOT_FOUND` body (the
  message text has no "404" digits, so a client that matches on the text would miss it); it sends no `initialize` and keeps its
  session id, so it does **not** recover by itself; a call in flight on the other pod completes normally; its requests are served
  again only when they reach a pod that can serve that id (any new pod, or the pod that holds it); and a fresh `initialize` works.
  So an application built on that client must reconnect itself during a rollout, and the documentation says so. The integration
  test shows the protocol side: after the 404, a fresh `initialize` works.
- **Capacity: a 1-to-N upgrade runs more pods than N, for a while** (found when this change's new CI job failed on a 2-CPU
  runner; measured by the tester with Helm 3.20.2). A `helm upgrade` that raises `replicaCount` also changes the pod template
  (the flag), so the Deployment controller scales the old ReplicaSet to N at once and the rolling update then surges one pod of
  the new one: going from 1 to 2 ran **three** server pods together for about a minute (a fourth, terminating, for a second),
  with at most two ready. At the chart's default requests (200m CPU, 512Mi each) the node needs room for two extra server pods
  beyond the final two. On the CI runner's 2000m node (kube-system about 950m, the stack 750m, so 300m free at one replica) the
  new pod stayed Pending ("Insufficient cpu") for the whole 420 s wait and the upgrade failed. The old pods keep serving, so
  nothing goes down, but the rollout does not finish. The chart has no `strategy` value and none is added (D3's non-goals). The
  integration test lowers the server's CPU request before it starts and checks the node's free CPU first; the documentation
  tells an operator to check headroom.
- **A failed upgrade** (same finding, measured). The failed revision stays applied: the Deployment has the new replica count and
  `MCP_STATELESS_FALLBACK=true`, with a pod Pending. A later `helm upgrade --reuse-values --set replicaCount=1` brings the
  replica count back and **leaves the flag on**, and `helm get values` looks as before, so it does not show it. Helm patches
  against the previous revision's manifest, which never had the flag, so nothing removes it. A plain `helm rollback <good
  revision>` run after that upgrade leaves it too; `helm rollback` as the **first** Helm command after the failure removes it,
  and `helm rollback --force` removes it at any later time. The flag on at one replica grants nothing (audit finding 6c: the pod only serves unheld sessions, as the others do),
  so this is untidy, not unsafe; the documentation says to roll back first and to check the Deployment, not `helm get values`.
  `helm upgrade --atomic` would roll back by itself; it was not tested here and is not claimed.
- **Reverting the chart.** A chart from before this change refuses `replicaCount` above 1, so set it to 1 before installing it.
  A bare `helm rollback` to the previous release restores that release's values, which hold 1.
- **In-flight requests** on a pod that is replaced are cut, as on any rolling update; the fallback does not change that.

The guard itself stays for a release with no Postgres, so Engram `architecture/single-server-replica-chart-guard` (#1032) is
updated rather than retired, and the #350 design D7 ("The single-replica guard stays, with a new reason") is superseded by D3.

### D7. Human design gate

The human design gate in AGENTS.md applies, so the PR is taken to green CI and a terminal review and is not merged. Its body
starts with `## Human decision needed`:
- **Question:** serve an MCP follow-up for a session another replica holds, statelessly, as D2 (d) says? That means accepting,
  on the opt-in multi-replica path: (1) a terminated session's id is served, not answered 404 as the specification says;
  (2) a `notifications/cancelled` for a request another request started has no effect (it has none on the owning pod either,
  today); (3) a rollout that adds or removes the flag runs old and new pods together and refuses the follow-ups that reach a pod
  without the fallback, as a restart does, so a client must re-initialize (the MCP SDK's own client does not do so by itself:
  D6); (4) with no authentication configured, the path serves any caller, as `initialize` already does, and its
  construction cost is not rate-limited.
- **Options:**
  - (d) behind `MCP_STATELESS_FALLBACK`, set by the chart for more than one replica. Recommended.
  - (d) always on: one code path and no variable, but the one-replica contract changes.
  - (c') a registry of terminated sessions in Postgres, plus the stateless path: honours the 404 on every replica, at the price
    of a table (a migration a revert does not undo), a write on `initialize` and `DELETE`, and a read on every follow-up.
  - (a) pure stateless: `Mcp-Session-Id` disappears for every client.
  - (b) does not work and (c) is brittle; neither is offered.
- **Why it is a human's call:** the issue lists (a), (b) and (c) for a human to choose between; the choice changes what an MCP
  client sees on the opt-in path; and lifting the guard supersedes an active Engram architecture decision and #350's D7.

## Risks / Trade-offs

- [A fresh `McpServer` and transport are built for each fallback request, so a client whose session is held elsewhere pays
  their construction on every call, and a flood of them is a cheap way to burn CPU] → Not bounded, and not claimed to be. With a
  token configured, only a credentialed caller reaches it, after the body cap. With none configured, anyone can reach it, as
  anyone can already `initialize` and call every tool. No rate or concurrency limit is added (D2); an operator can bound the
  request rate at the ingress. **Measured** (task 4.4, `scripts/bench-mcp-stateless-fallback.ts`; 16 cores, node v26.14, loopback,
  the server in one child process on one core, 3000 requests per case after 300 of warm-up, 8 and 32 concurrent callers, with
  authentication on and off): a fallback `tools/list` costs 1.23 to 1.41 ms of server CPU and one core serves about 860 to 890
  of them per second, against 1.02 to 1.07 ms and about 1040 per second for the same call on the owning pod. With `ping` (no
  tool work) the fallback costs 0.40 ms against 0.16 ms owned, so building and closing a server adds about 0.25 ms. An
  `initialize` plus its `DELETE` costs 0.47 to 0.54 ms, so a flood of fallback follow-ups is of the same order for a server to
  absorb as a flood of `initialize`, which is open today. Authentication on or off differs by under 5%. The heap after a forced
  collection is flat across 8 configurations of 3300 requests (no leak), so a flood exhausts a replica's CPU, not its memory.
  The exposure stays unbounded and an ingress rate limit is the lever. Not part of this change and recorded as a follow-up:
  `tools/list` regenerates its schemas on every call (about 1 ms of the figures above, on the owning pod too).
- [A `DELETE` that reaches a pod which does not hold the session is answered 405 and the holder keeps the session until its
  idle hour ends, so with N replicas and no affinity a client that always ends its session leaves it behind (N-1) times in N]
  → Measured by the audit: about 42 KiB of heap per held session, so about 14 `initialize` calls per second per pod, sustained
  for an hour, reach the chart's 2 Gi limit. A flood of `initialize` already did that on `main` (the map has no cap, and with no
  token anyone can send them); this change adds only that polite clients no longer free their sessions. Not fixed here (it
  needs a cap or cross-pod state): follow-up #438. An operator can bound the `initialize` rate at the ingress.
- [A forged or stale session id is served] → A session id is not a credential: with a token, authentication is per request and
  runs first; without one, nothing is checked and `initialize` is as open. A session holds no state or permission. Tests pin the
  401 with a token and the served request without.
- [The specification's 404 for a terminated session is not honoured with the fallback on] → Accepted, documented (D2), and put
  to the human (D7), with (c') as the alternative that honours it.
- [A client aborts mid-response, or the set-up throws, and the per-request server or transport leaks] → One idempotent cleanup,
  registered before the first `await`, closes both exactly once from the response's `close` event and from a `finally`, observes a
  failing `close()`, and `stop()` waits for it; tests inject each case (D2, task 3.4).
- [A cancel for a request another request started has no effect] → It has none on the owning pod either, since the tool
  wrapper ignores the SDK's signal (`mcp.ts:232-237`). Documented, and tested as accepted with 202 and the call completing.
- [Operators scale with `kubectl scale` or an HPA and bypass the guard] → Not stopped, as before; the documentation says that
  without Postgres this still lets one resolve result send one write per replica, and that the fallback flag is then not set
  unless the operator sets it.
- [`extraEnv` undoes what the guard checked: a `POSTGRES_HOST` override that is or resolves to an empty value selects the
  per-process store, a duplicate flag turns the fallback on or off] → The render fails above one replica for any
  `POSTGRES_HOST` entry in `extraEnv` (a literal, an empty value, a `valueFrom`, an expansion) and for the flag (D3), and the
  effective environment is tested. Left open and said so: a variable set on the Deployment outside the chart (`kubectl set env`)
  is outside the guard, as `kubectl scale` is.
- [A rolling update that adds or removes the flag runs old and new pods together, and a follow-up that reaches a pod without
  the fallback gets 404] → Not avoidable without a transition design the issue does not ask for. Documented (D6) as refused
  follow-ups during the rollout, the same as a restart today; whether a client re-initializes is its own behaviour, the unit
  test records what the SDK's client does, and the integration test shows that a fresh `initialize` works. The 1-to-N direction
  is no worse after the rollout than during it, and N-to-1 is a restart.
- [Two Jobs of one name would be one object, because Jobs are created by apply] → The suffix carries 62 random bits (D1), so a
  collision is negligible (2^-62 for a pair), and a test pins ids that share their last 8 characters. Exclusive creation is not
  added.
- [`dispatches.request_id` (`Math.random`) can collide, and more replicas can raise the number of dispatches in the database, so the
  chance that an audit row is dropped (the write fails open) rises with traffic] → Not a counter, so not made worse by a second
  process's counter, but not made safe either; the follow-up issue records it, and the PR does not claim otherwise.
- [The UUID in an id makes it longer for anyone who quotes it] → 55 characters at most; the prefix and the millisecond stay.
- [Spans and telemetry lose `mcp.client` for a request served by a non-owning pod] → Documented as a known limitation (D4).
- [Another unit works in the same files: #414 in `src/db/client.ts`, `audit-repository.ts` and `dispatch-intent.ts`, #407 in
  `src/tools/`] → This change touches none of those files; main is merged into the branch, never rebased, if it moves.

## Migration Plan

1. Merge. With the default `replicaCount: 1` nothing changes for a deployment, apart from ids that end in a UUID and a longer
   KB-ingest Job suffix.
2. An operator who wants more than one replica confirms Postgres is configured through the chart's values (`postgres.enabled` or
   `postgres.external.host`; `extraEnv` may not set `POSTGRES_HOST`), then sets `replicaCount` above 1 in the next `helm upgrade`. The chart sets the fallback. During the
   rollout a follow-up that reaches a pod without the fallback is refused with 404 (D6), and whether the client then starts a
   new session is the client's behaviour, so the change is best made when clients can re-initialize.
3. To go back, set `replicaCount` to 1 first, and only then install an older chart. No data is involved.

No data or storage migration. Old and new pods side by side during a rollout is safe for ids, which are opaque, and not
seamless for sessions (D6).

Documentation: the deployment guide's replica section is rewritten; the MCP request-flow analysis, the risks analysis and the
user guide's token paragraph stop saying the chart runs one replica; the known limitations of D4 are listed once.
