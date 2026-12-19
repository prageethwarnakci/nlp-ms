# mcp-session-handling Specification

## Purpose
What the MCP server logs about a session, which requests it refuses on a session it holds, how many sessions one pod holds
and when it reaps a session that never did anything (change `harden-mcp-session-handling`): no log line carries a full
`Mcp-Session-Id` (a short reference is logged instead), a JSON-RPC request id already in flight on a session is refused, a
pod holds a bounded number of sessions, a session that never made a request after `initialize` is reaped early, and the
held-session count is logged. In per-caller mode (capability `caller-authentication`) a session id is also bound to the
caller it was issued to and serves no other (change `add-per-caller-authentication`, GitHub issue #436).

## Requirements

### Requirement: No log line carries a full MCP session id
The server SHALL NOT write a full MCP session id (the value of the `Mcp-Session-Id` header it issued) in any log call, at any level. A log line about a session (`Session initialized`, `Session closed`, `Reaping inactive session`, a refusal about a session) SHALL carry `sessionRef` instead: the first 12 hexadecimal characters of the SHA-256 of the session id. One session SHALL have one `sessionRef` in all of its lines, and two sessions SHALL NOT share one except with the probability that the 48-bit prefixes of two hashes are equal.

#### Scenario: A session's lifecycle lines carry the reference
- **WHEN** a client initializes a session, makes a call and ends it with `DELETE`
- **THEN** `Session initialized` and `Session closed` each carry the same `sessionRef`, and no log call at any level carries the full session id

#### Scenario: The reaper does not write the id
- **WHEN** the reaper removes an inactive session
- **THEN** `Reaping inactive session` carries `sessionRef` and no log call carries the full id

#### Scenario: Two sessions have different references
- **WHEN** two sessions are initialized
- **THEN** their `sessionRef` values differ

### Requirement: A request id already in flight on a session is refused
A POST to a held session, from a caller that the session serves (requirement "A session id is bound to the caller it was issued to"), whose body contains a JSON-RPC request (a message with a `method` and an `id` that is a string or a number) whose id is in flight on that session, or that repeats an id within its own batch, SHALL be answered with HTTP 400 and a JSON-RPC error (`code` -32600, `id` null), and SHALL NOT be passed to the transport. A request id is in flight from the moment the POST that carries it is accepted until that POST's HTTP response has been written to its end. If the connection closes before that (the client dropped it, or cancelled the call and left), the id SHALL stay held until the session ends, because the tool call keeps running and the transport still routes that id's result to a stream; a request that reused it SHALL be refused, and SHALL NOT be given the result of the request that owns the id. The refusal SHALL NOT affect the owner's request, which completes and is answered on its own stream. A request whose id is not in flight, including an id reused after the request that had it completed, SHALL be accepted as before. A notification, or a response from the client, carries no request id for this purpose. The refusal SHALL be logged at `warn` with `sessionRef` and SHALL NOT log the id value.

The ids a session holds SHALL be bounded. A request whose id is a string longer than 128 characters SHALL be refused with HTTP 400 and a JSON-RPC error (`code` -32600, `id` null) whose message says the id is too long, and SHALL hold nothing and carry nothing of the id in its answer or the log; a number id has no length bound, and a message whose `id` is neither a string nor a number carries no request id for this purpose. A session SHALL hold at most 1024 ids (those of running requests and those a dropped or cancelled request left behind): a body whose request ids would take it past 1024 SHALL be refused whole with HTTP 429 and a JSON-RPC error (`code` -32000) whose message tells the client to end the session and open a new one, and SHALL hold nothing; the ids the session already holds, and the requests running, SHALL be unaffected. A refusal for a duplicate SHALL still be reported as a duplicate at the cap. Neither bound SHALL be configurable.

#### Scenario: A second request with the owner's id is refused and the owner is answered
- **WHEN** a request with id 7 is in flight on a session (its tool call has not returned) and a second POST to the same session carries a request with id 7
- **THEN** the second POST gets 400 and a JSON-RPC error with code -32600, and the first request then completes and its result is written to its own stream

#### Scenario: A different id is accepted
- **WHEN** a request with id 7 is in flight and a second POST carries a request with id 8
- **THEN** both are answered with their own results

#### Scenario: An id is reusable after its request completed
- **WHEN** a request with id 7 has completed and a later POST carries a request with id 7
- **THEN** it is accepted and answered

#### Scenario: A duplicate inside one batch
- **WHEN** one POST carries a batch with two requests of id 9
- **THEN** it gets 400 and neither request runs

#### Scenario: The same id on two sessions
- **WHEN** a request with id 7 is in flight on session A and a POST to session B carries a request with id 7
- **THEN** the POST to B is accepted

#### Scenario: An id stays held after a disconnect
- **WHEN** the client of an in-flight request with id 7 drops its connection while the tool call is still running, a POST then carries id 7 on the same session, and the owner's tool call then finishes
- **THEN** that POST gets 400 and a JSON-RPC error with code -32600, and its response never carries the owner's result

#### Scenario: An id over 128 characters is refused
- **WHEN** a POST carries a request whose string id is 129 characters long, or one million characters long
- **THEN** it gets 400 and a JSON-RPC error with code -32600 that says the id is too long, the tool does not run, nothing is held, and neither the answer nor any log line carries the id

#### Scenario: An id of 128 characters works
- **WHEN** a POST carries a request whose string id is exactly 128 characters long
- **THEN** it is answered under that id

#### Scenario: The request past 1024 held ids is refused
- **WHEN** a session holds 1024 ids and a POST carries a request with a new id
- **THEN** it gets 429 and a JSON-RPC error with code -32000 that says to end the session and open a new one, it holds nothing, and the ids held and the requests running are unaffected

#### Scenario: A held id is dropped with the session
- **WHEN** the session of a held id ends and a new session is initialized
- **THEN** a request with that id on the new session is accepted, and the ids the ended session held are no longer held

#### Scenario: A cancelled request's id is not reusable
- **WHEN** a request with id 7 is cancelled with `notifications/cancelled` and a POST then carries id 7 on the same session
- **THEN** that POST gets 400 and the owner's result is not delivered to it

### Requirement: A pod holds a bounded number of MCP sessions
The server SHALL hold at most `MCP_MAX_SESSIONS` sessions at once, counting initializations that have been accepted and not yet stored. The default SHALL be 10000. A value that is unset, empty, zero, negative, or not a plain base-10 positive integer (`10k`, `1e3`, `2.5`) SHALL leave the default in force, and the server SHALL log one warning at startup that names the variable when a value was set and was not used. An `initialize` that would take the count past the limit SHALL be refused with HTTP 503, a `Retry-After` header and a JSON-RPC error (`code` -32000), SHALL create no session, server or transport, and SHALL be logged at `warn` with `heldSessions` and `maxSessions` (at most once a minute, with `refusedSinceLastLog`, the number of refusals the line stands for). A session that is closed (`DELETE`, transport close, shutdown) or reaped SHALL free its slot at once. The refusal SHALL NOT remove or affect any existing session. The limit applies to sessions held by this process; the stateless fallback holds none.

#### Scenario: The session past the cap is refused
- **WHEN** the limit is 3 and three sessions are held and a fourth client sends `initialize`
- **THEN** the fourth gets 503 with `Retry-After` and a JSON-RPC error, and the three held sessions still answer calls

#### Scenario: A closed session frees its slot
- **WHEN** the limit is 3, three sessions are held, one is ended with `DELETE`, and a new client sends `initialize`
- **THEN** the new client gets a session

#### Scenario: A reaped session frees its slot
- **WHEN** the limit is 1, the held session is reaped as inactive, and a new client sends `initialize`
- **THEN** the new client gets a session

#### Scenario: Concurrent initializations do not pass the cap
- **WHEN** the limit is 2, one session is held, and four `initialize` calls arrive at once
- **THEN** exactly one of them gets a session

#### Scenario: Invalid values keep the default
- **WHEN** `MCP_MAX_SESSIONS` is `0`, `-5`, `abc` or `10k`
- **THEN** the limit is 10000 and a warning names `MCP_MAX_SESSIONS`; when it is unset or empty the limit is 10000 and no warning is written

#### Scenario: The default does not refuse ordinary use
- **WHEN** `MCP_MAX_SESSIONS` is unset and dozens of sessions are initialized
- **THEN** none is refused

### Requirement: A session that made no request after initialize is reaped after 5 minutes of silence
A session that has received no request since its `initialize` SHALL be reaped when it has been silent for more than 5 minutes (checked at the reaper's existing 5-minute interval), instead of after one hour. Any request routed to the session after `initialize` (a POST, a GET, a DELETE) SHALL give it the one-hour limit from then on. The log line for a reaped session SHALL carry `heldSessions`, the number of sessions held after it is removed.

#### Scenario: A bare initialize is reaped early
- **WHEN** a session received only `initialize`, 6 minutes pass and the reaper runs
- **THEN** the session is gone and a request with its id gets 404

#### Scenario: A session that sent notifications/initialized keeps the hour
- **WHEN** a session received `initialize` and `notifications/initialized`, 6 minutes pass and the reaper runs
- **THEN** the session is still held

#### Scenario: A used session is reaped after the hour
- **WHEN** a session made a request and then 61 minutes pass with no request
- **THEN** the reaper removes it

### Requirement: The held-session count is logged
The `Session initialized` and `Session closed` log lines, and the line for an `initialize` refused at the limit, SHALL carry `heldSessions`, the number of sessions the process holds after the event.

#### Scenario: The count follows the sessions
- **WHEN** two sessions are initialized and one is closed
- **THEN** the lines carry `heldSessions` 1, 2 and 1 in that order

### Requirement: A session id is bound to the caller it was issued to
In per-caller mode the server SHALL issue session ids of the form `<uuid>.<signature>`, where the signature is the unpadded base64url HMAC-SHA256, under the session signing key, of the version label, the uuid and the caller's `id`. An id SHALL verify only when it has exactly that shape and the whole presented string equals, compared in constant time, the id rebuilt for the authenticated caller. A process that holds the session SHALL serve a `POST`, `GET` or `DELETE` for it only when the authenticated caller is the one that initialized it, and SHALL otherwise answer as it answers an id it does not hold with the fallback off: 404 with the code `SESSION_NOT_FOUND` for a `POST` or `DELETE`, and 405 for a `GET`. That refusal SHALL NOT reach the transport, claim a request id or count as activity, and SHALL be logged with `sessionRef` and the caller, never the id. A process that does not hold the session, with the stateless fallback on, SHALL serve a `POST` only when the signature verifies for the authenticated caller. Outside per-caller mode, ids and their handling SHALL be unchanged.

#### Scenario: Another caller cannot act on a held session
- **WHEN** `bob` sends, with alice's session id, a `tools/call` with the id of her in-flight request, a `notifications/cancelled` for it, and a `DELETE`
- **THEN** each is answered 404, alice's call completes and is answered on her stream, and her session still serves

#### Scenario: Another replica
- **WHEN** `bob` POSTs with alice's session id to a replica that does not hold it
- **THEN** the response is 404

#### Scenario: The owner on another replica
- **WHEN** `alice` POSTs a `tools/call` with her session id to a replica that does not hold it
- **THEN** the tool runs

#### Scenario: A forged id
- **WHEN** a POST carries a uuid with no signature, or with one made under another key, to a process that does not hold it
- **THEN** the response is 404

#### Scenario: A rotated token keeps its sessions
- **WHEN** a caller's token is replaced and the key is unchanged
- **THEN** an id signed for that caller still verifies

### Requirement: Replicas share the session signing key
The key SHALL be derived from `DISPATCH_TOKEN_SECRET` with HKDF-SHA256 and the info string `nlp-ms.mcp-session.v1` when that is set, and otherwise SHALL be a random key made by the process. In per-caller mode with `MCP_STATELESS_FALLBACK=true` the server SHALL NOT start without `DISPATCH_TOKEN_SECRET`. The chart SHALL make its Secret key not `optional` when per-caller mode is configured and `replicaCount` is above 1. The key SHALL NOT be logged.

#### Scenario: Two replicas
- **WHEN** the release has two replicas in per-caller mode
- **THEN** both pods derive the same key, and either serves the other's session for its owner

#### Scenario: The fallback without a shared secret
- **WHEN** per-caller mode is on, `MCP_STATELESS_FALLBACK` is `true` and `DISPATCH_TOKEN_SECRET` is unset
- **THEN** the server does not start
