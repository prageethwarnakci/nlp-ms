## Why

The MCP server keeps every session in an in-process `Map` (`src/interfaces/mcp.ts`: `this.sessions`, filled by `onsessioninitialized`) and only the idle reaper removes one (`SESSION_TTL_MS`, one hour, checked every five minutes). Two audits (#406) found three weaknesses there:

- **#436.** Full `Mcp-Session-Id` values are logged at `info` (`Session initialized`, `Session closed`, `Reaping inactive session`), so anyone who can read the logs holds a bearer handle that can `DELETE` or cancel a session on the pod that holds it. The SDK transport also keeps one stream per JSON-RPC request id (`_requestToStreamMapping`) and does not reject a second request that reuses an id still in flight on the same session, so the second request takes over the first one's stream and the owner never gets its answer.
- **#438.** The map has no cap. At about 42 KiB of heap per held session (the audit's measurement over 2000 `initialize` calls), roughly 14 `initialize` calls per second per pod reach the chart's 2 Gi memory limit within the reaper's hour. With no `NLP_MS_AUTH_TOKEN`, anyone can send them; behind several replicas a `DELETE` that reaches the wrong pod ends nothing, so the sessions of well-behaved clients pile up the same way.

## What Changes

- **Short session references in logs.** Every log line about an MCP session carries `sessionRef`, the first 12 hex characters of the SHA-256 of the session id (stable per session, not reversible to the id), instead of the id. No log call at any level carries a full id.
- **Duplicate in-flight request ids are refused.** A POST to a held session whose body holds a JSON-RPC request (a message with `method` and `id`) whose id is already in flight on that session, or that repeats an id inside its own batch, is answered `400` with a JSON-RPC error (`-32600`, `id: null`) and never reaches the transport. An id is in flight from the moment the POST that carries it is accepted until that POST's response has been written to its end; if the connection drops first, the id stays held until the session ends (the tool call keeps running and the SDK still routes its result to a stream). A string id longer than 128 characters is refused with the same 400 shape, and a session holds at most 1024 ids (running, dropped or cancelled): a request past that gets 429 and a message telling the client to end the session and open a new one, and holds nothing. The owner's request is untouched and completes; an id that is not in flight (a new id, or one reused after its request completed) is accepted as before.
- **A cap on held sessions.** `MCP_MAX_SESSIONS` (chart value `mcp.maxSessions`) sets the most sessions one pod holds; the default is 10000 (about 410 MiB at 42 KiB each, a fifth of the 2 Gi limit). An `initialize` that would take a session past the cap is refused with `503`, a JSON-RPC error (`-32000`) and `Retry-After`, with one warning log line (rate-limited) that carries the held count and the cap. Existing sessions keep working. A session that closes or is reaped frees its slot. An unset, empty, zero, negative or non-numeric value keeps the default and logs one warning at startup.
- **A session that only ever initialized is reaped sooner.** A session that has received no request after its `initialize` is reaped after 5 minutes of silence instead of an hour. (The reaper still runs every 5 minutes, so it is gone between 5 and 10 minutes after.) Any follow-up request, of any kind, gives it the full hour.
- **Held-session count in the logs.** There is no metrics system in this repository (tracing only, no meter, no `/metrics` route), so the held count is logged as `heldSessions` on `Session initialized`, `Session closed`, the reaper's line and the refusal.

## Capabilities

### New Capabilities

- `mcp-session-handling`: what the MCP server logs about a session, which requests it refuses on a held session, how many sessions a pod holds, and when it reaps one that never did anything.

### Modified Capabilities

None. (The stateless fallback of `lift-single-replica-guard` serves an id this process does not hold and never touches `this.sessions`, so it is not changed.)

## Impact

- Code: `src/interfaces/mcp.ts`; a new `src/interfaces/mcp-session-limits.ts` (the cap parse, the short reference, the in-flight id check); `charts/values.yaml` and `charts/templates/deployment.yaml` (one env var).
- Tests: `tests/unit/interfaces/mcp-session-hardening.test.ts`, `tests/unit/interfaces/mcp-session-limits.test.ts`, `tests/unit/helm/mcp-max-sessions.test.ts`.
- Docs: `docs/troubleshooting.md`, `docs/analysis/deployment-configuration.md`.
- MCP tool schemas and REST paths and shapes: unchanged. The default Helm render gains one env var (`MCP_MAX_SESSIONS=10000`), which changes the pod template, so an upgrade rolls the pods once (it already does for the new image).
- Behaviour a client can see: a duplicate in-flight id gets 400; an `initialize` past the cap gets 503; a session that only initialized and then went silent for 5 to 10 minutes gets 404 on its next request (the specification's cue to initialize again).
- Not in scope: binding a session id to an identity (a signed id, HMAC) so that a replica that does not hold a session can check ownership. That stays with the per-caller authentication work, #405; #436 stays open for it.
