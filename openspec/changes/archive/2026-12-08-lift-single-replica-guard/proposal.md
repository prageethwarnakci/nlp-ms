## Why

#350 shares the spent-nonce store of dispatch tokens and verdicts through the audit Postgres, so with Postgres configured one
resolve result is spent once across every replica. The chart still refuses `replicaCount > 1`
(`charts/templates/deployment.yaml:1-15`). Its design (#350, D7) kept the guard for the reasons that remain, and deferred
lifting it to #406:
- **MCP sessions are per pod.** A follow-up request whose `Mcp-Session-Id` reaches another pod is answered 404
  `SESSION_NOT_FOUND`. With N pods, about (N-1)/N of follow-ups fail, including the handshake's own `notifications/initialized`.
- **Request ids come from per-process counters.** Two pods can mint the same id in the same millisecond. The second audit row
  is dropped (`resolutions.request_id` is unique), and the same ids suffix KB-ingest Job names.
- **With no Postgres configured,** the spent-nonce store is still per process.

## What Changes

- **Request ids no longer come from a counter.**
  - One helper builds `<prefix>_<ms>_<uuid>` for the three generators: `mcp_` (the id that reaches audit rows and Job names),
    `rest_` (the response envelope and logs) and `req_` (no caller today).
  - The id keeps its prefix and its millisecond, so logs still sort and `requestId` correlation is unchanged. Its last
    segment is a UUID instead of digits.
  - The KB-ingest Job-name suffix stays derived from the id, is now random, and grows from 8 to 16 characters (62 random bits,
    since the UUID's variant nibble is partly fixed), because 8 (32 bits) can collide and a Job is created by apply, so a collision gives the second ingest the first one's Job name, and its apply is refused as a change to an immutable field (the request id is in the Job's template), so that ingest fails.
- **A server replica serves a follow-up whose session another replica holds, when the chart says so.**
  - Sessions stay stateful on the pod that created them. `initialize` and the `Mcp-Session-Id` handshake do not change.
  - With the new flag `MCP_STATELESS_FALLBACK=true`, a POST that carries a session id this pod does not hold is served by a
    fresh per-request MCP server and stateless transport, instead of 404. No new session id is issued.
  - `GET` and `DELETE` with a session id this pod does not hold answer 405.
  - Authentication still runs first, per request, when it is configured. With no token configured nothing is checked, as for
    `initialize` today, and the path adds no capability.
  - A `notifications/cancelled` for a request another request started is accepted and has no effect. It has none on the owning
    pod either today, because the server never passes the SDK's signal to tool work.
  - Without the flag (the default, and one replica) the behaviour is byte-identical to today.
- **The chart lifts the guard when Postgres is configured.**
  - `replicaCount` above 1 renders when `postgres.enabled` or `postgres.external.host` is set (the condition that sets
    `POSTGRES_HOST` and selects the Postgres store), and the chart then sets `MCP_STATELESS_FALLBACK=true`.
  - With no Postgres it still refuses, and the message says why: the spent-nonce store is per process.
  - `replicaCount` must still be a whole number of at least 0. The default render is unchanged.
  - Above one replica, `extraEnv` may not undo what the guard checked: an entry for `MCP_STATELESS_FALLBACK`, or for
    `POSTGRES_HOST` in any form (a literal, empty, a `valueFrom`, an expansion: an empty result selects the per-process store),
    fails the render. The Postgres host is set through `postgres.external.host`, and above one replica it must be a literal
    (a `$(...)` reference there is refused, since an empty expansion selects the per-process store).
- **A rollout is not seamless.** A rolling update that adds or removes the flag runs old and new pods together, and a follow-up
  that reaches a pod without the fallback gets 404, as after a restart today; whether the client then starts a new session is
  the client's behaviour. The documentation gives the order for going up
  and down.
- **Known limitations are documented, not fixed:** plugin discovery giving up per pod, the per-pod embedding breaker, the
  version tool's per-pod session files, and the missing `mcp.client` attribute on a pod that did not see the `initialize`.
- **A deviation from the MCP spec is accepted on the opt-in path.** The spec says a server MUST answer 404 for a session it
  terminated. A pod cannot tell such an id from one that lives on another pod, so with the flag on it serves both.

Not a breaking change: the shape of every MCP and REST response is unchanged, request ids stay opaque strings, and the new
behaviour exists only when an operator renders more than one replica, which was refused before.

## Capabilities

### New Capabilities
- `server-horizontal-scaling`: what must hold for more than one server replica. Request ids are unique across processes, MCP
  follow-up requests succeed on any replica when the chart enables it, and the chart renders more than one replica only when
  Postgres is configured.

### Modified Capabilities
None. `dispatch-confirmation-gate` already requires spent nonces to be shared by every replica (in the unarchived change
`share-dispatch-spent-nonce-store`); the two-replica integration test proves it and adds no requirement there.

## Impact

- **Code:**
  - `src/core/request-id.ts` (new): the helper. Callers: `src/interfaces/mcp.ts`, `src/interfaces/rest-api.ts`,
    `src/core/error-handling.ts`.
  - `src/interfaces/mcp.ts`: the unheld-session path behind the flag.
  - `src/core/knowledge-ingestion-job.ts`: the Job-name suffix is the last 16 alphanumerics of the id, not 8; a suffix test is new.
- **Chart:** `charts/templates/deployment.yaml` (the guard, the env, the `extraEnv` check), `charts/templates/_helpers.tpl`
  (a named "Postgres configured" helper), `charts/values.yaml` (the `replicaCount` comment).
- **Tests:**
  - New unit tests for request-id uniqueness, the Job-name suffix and the two-server session path.
  - A rewritten Helm test.
  - Tests that pin a digits-only id shape change with it (`mcp-tool-backstop`, `error-handling`, integration `version`).
  - A new two-replica integration test in its own batch and CI job.
- **CI:** one more integration matrix entry (`max-parallel` 16 → 17) and an exception for it in both `SKIP_CNPG` expressions.
- **Docs:** the deployment guide's replica section, the MCP request-flow analysis, the risks analysis, the user guide's token
  paragraph, and a known-limitations list.
- **Operations:**
  - An operator who sets `replicaCount` above 1 gets MCP sessions that work on every pod and the known limitations above.
  - Rolling back is `replicaCount: 1` or reverting the PR. No migration, no storage change.
- **No new dependency.**
- **Process:** the human design gate applies (the issue lists options to choose between; the chosen one changes what a client
  sees on the opt-in path; it supersedes #350's D7 and the active Engram decision
  `architecture/single-server-replica-chart-guard`). The PR goes to green CI and a terminal review, then stops.
