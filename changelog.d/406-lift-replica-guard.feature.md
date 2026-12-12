## Request ids no longer come from per-process counters, and a knowledge-ingestion Job name carries 16 characters of its request id (issue #406)

The `mcp_`, `rest_` and `req_` request ids ended in a counter that each server process starts at 1, so two replicas minted the same
id in the same millisecond. That id is what a dispatch's audit row, a knowledge-ingestion Job and a client's log line are matched
by, and the audit tables hold `request_id` under a unique index, so the second audit row for an id both pods had minted was refused
and, because the audit write fails open, only logged.

An id is now `<prefix>_<milliseconds>_<uuid>`, for example `mcp_1767225600000_6c1d9a52-7e3b-4f08-8a1c-0123456789ab`. The prefix and
the millisecond are as before; only the last segment changes, from a number to a version 4 UUID. An id depends on no
process-local state, so processes do not mint the same id except by a random collision, which is extremely unlikely, and none
needs to know about another. The longest id, `rest_` with 13 digits, is 55 characters, inside the 63 of a
Kubernetes label value, which a knowledge-ingestion Job carries its request id as. A client that quoted an id back, for example
to `GET /api/v1/nlp/audit/resolutions/:requestId`, quotes the whole string as before; one that parsed the last segment as a number
must stop doing so.

The Job name of a knowledge ingestion, `kb-ingest-<slug>-<suffix>`, took its suffix from the last 8 alphanumerics of the request
id. With an id that ends in a UUID, two ids can share their last 8 (32 bits), and two ingests of one URI would then get the same
Job name. The second request's `kubectl_apply` of that Job is refused as a change to an immutable field (the request id is in
the Job's template), so that ingest fails, and the first Job is left unchanged; the two are not merged into one Job. The error
is shown in `docs/troubleshooting.md`. The suffix is now the last 16 alphanumerics, 62 random bits, which makes that collision
extremely unlikely, and the name stays at most 51 characters.

### The chart renders more than one server replica when Postgres is configured (issue #406)

The chart no longer refuses `replicaCount` above 1 outright. `replicaCount` must be a whole number of at least 0, and a value
above 1 renders only when the audit Postgres is configured (`postgres.enabled`, or `postgres.external.host`), because that is what
makes the chart set `POSTGRES_HOST`, and so share the spent-nonce store of dispatch tokens and verdicts between replicas. With no
Postgres that store is per process, one resolve result could send one write per replica, and the render still fails with a
message that says so and names issues #350 and #406 (it no longer mentions MCP sessions).

Above one replica the chart sets `MCP_STATELESS_FALLBACK` to `true` on the server container, so an MCP follow-up that reaches a
replica which does not hold the session is served instead of refused with `SESSION_NOT_FOUND`. At 0 or 1 replica the chart adds no
such variable, and the render for the default values is unchanged (an `extraEnv` entry named `MCP_STATELESS_FALLBACK` is still
appended at any replica count, and `true` there turns the fallback on at one replica).

Above one replica the render also fails, naming the entry, when `extraEnv` defines `MCP_STATELESS_FALLBACK`, or defines
`POSTGRES_HOST` in any form (an empty value, a literal, a `valueFrom` or an expansion), because `extraEnv` is appended last and
would win over what the guard checked; set the host through `postgres.external.host` instead. That host must be a literal too: a
`postgres.external.host` containing `$(` is refused, because Kubernetes expands `$(VAR)` from an earlier variable and an empty one
gives an empty `POSTGRES_HOST`, which selects the per-process store. At 0 or 1 replica none of this applies. `kubectl scale` and an
HPA of your own still bypass these checks.

### An MCP follow-up is served by any replica when `MCP_STATELESS_FALLBACK` is `true` (issue #406)

An MCP session lives in the memory of the replica that served `initialize`. With more than one replica, a follow-up that the
Service sends to another replica used to get `404 SESSION_NOT_FOUND`. With `MCP_STATELESS_FALLBACK=true` (the chart sets it above
one replica) a POST that carries an `Mcp-Session-Id` this process does not hold is served by a server and transport built for that
request and closed when its response ends: `notifications/initialized`, `ping`, `tools/list`, `tools/call`, a batch of them, and a
POST of only notifications or responses (202). The response carries no `Mcp-Session-Id`, so the client keeps the id the replica that
created the session issued. `initialize`, and a request that reaches the replica holding the session, behave as before. The
variable is read once, when the server starts, and only the exact value `true` turns it on: unset, empty, `1`, `yes` and `false`
leave it off, and then an unknown session is refused exactly as before.

Authentication still runs first: with `NLP_MS_AUTH_TOKEN` set, a request that carries a session id this process does not hold but
no valid token gets 401, and a session id is never a credential. With no token configured no request is authenticated, so the
fallback serves any caller that can reach the server, which `initialize` already allows; building a server for each such request
is not rate-limited, so bound the request rate at the ingress if that matters to you.

What differs from a request served through the session:
- There is no client information, so the request's span has no `mcp.client` attribute and no client-connected telemetry fires for it.
- A `notifications/cancelled` for a request that another request started is accepted with 202 and has no effect on it. A cancel
  stops no tool on the replica that holds the session either, because the server does not pass the SDK's cancellation signal to
  tool work, so no client loses anything it had. A client that disconnects mid-call ends its own request's server and transport,
  and the tool still runs to its end.
- A session id that this process terminated (a `DELETE`, or the idle hour) is served like one held elsewhere, where the MCP
  specification says a terminated session answers 404: a replica cannot tell the two apart and keeps no record of ended sessions.
  A session holds no state or permission that outlives a request.
- `GET` and `DELETE` for a session this process does not hold answer 405, so a `DELETE` does not end the session early (its holder
  reaps it after an idle hour), and a POST with no session id that is not `initialize` still answers 404 `SESSION_NOT_FOUND`.

Logging: the server writes one `info` line at start when the fallback is on, and one `debug` line for each request the fallback
serves, which carries the request id and nothing the caller sent: not the session id, not even a prefix of it, not the token and not
the body. It is `debug` because with several replicas and no session affinity most follow-ups take this path. A failure to close the
per-request server or transport is logged at `error`. The existing debug line that logs each request's headers now shows
`Mcp-Session-Id` as `***REDACTED***`, because on a server that does not hold the session the value is whatever the caller sent. The
ids a server issues itself are still logged, in full, by the `Session initialized` and `Session closed` lines.

A rolling update that adds or removes the variable runs old and new pods side by side, and a follow-up that reaches a pod
without the fallback gets 404 `SESSION_NOT_FOUND`, as it does after any restart. Whether a client then starts a new session is the
client's behaviour: the MCP TypeScript SDK's client reports the 404 as an error and does not re-initialize by itself.

Going from 1 replica to 2 ran three server pods at once for about a minute (measured), so the node needs the requests of two extra
server pods free (400m CPU and 1024Mi memory at the chart's defaults); where it does not, a pod stays `Pending`, `helm upgrade --wait`
times out and the revision is recorded as `failed`. After that, **undo the failed upgrade first**, with `helm rollback <release> <good
revision> -n <namespace> --wait` as the first Helm command that changes the release (measured: a rollback run after another
upgrade left `MCP_STATELESS_FALLBACK` on and needed `--force`); then make the room (add a node or stop other workloads, which change no
release, or lower `resources.requests` in an upgrade of its own) and retry. The `<good revision>` is the most recent revision in
`helm history <release> -n <namespace>` before the failed one whose status is not `failed`, not the row just above it taken for
granted: a history can hold several failed revisions in a row. Only one failure was measured (revision 12 `deployed`, then 13
`failed`), so what the status column shows after two failures in a row, or after a rollback or an upgrade, was not. When no such
revision is left (a failed first install, or `--history-max` trimmed it), do not guess one: rollback cannot be used, and an uninstall
or a fix-forward upgrade, after reading the Deployment, was not measured. Only the 1-to-2 rollout was measured: a rollout from N to
1, a rollout to more than 2 replicas, the umbrella chart (`nlp-ms-stack`) and `helm upgrade --atomic` are reasoned from the chart and
the design, or untried. See `docs/analysis/deployment-configuration.md` ("Capacity for a 1-to-N upgrade", "After a failed upgrade")
and `docs/troubleshooting.md`.
