# server-horizontal-scaling Specification

## Purpose
Defines what has to hold for the nlp-ms server to run as more than one replica: request ids that do not collide across
processes (a random collision is possible but extremely unlikely), MCP follow-up requests that succeed on any replica, and a chart that renders more than one replica only when the
spent-nonce store of dispatch tokens is shared.

## Requirements

### Requirement: Request ids are unique across server processes
Every request id the server mints (for an MCP tool call, for a REST request, and for an error) SHALL have the form
`<prefix>_<milliseconds>_<uuid>`, where the prefix is `mcp`, `rest` or `req`, `<milliseconds>` is the time of minting in
milliseconds since the epoch, and `<uuid>` is a random version 4 UUID. An id SHALL NOT depend on a per-process counter or on any
other state kept in one process, so two server processes, and two requests in one millisecond, mint the same id only with the
probability that two random UUIDs are equal (2^-122 for a pair).

An id SHALL be a valid Kubernetes label value (at most 63 characters, only `A-Z`, `a-z`, `0-9`, `_`, `.` and `-`, starting
and ending with an alphanumeric), because the knowledge-ingestion Job carries the id as a label. The name of a
knowledge-ingestion Job SHALL be a valid DNS label of at most 63 characters, and its suffix SHALL be the last 16 alphanumeric
characters of the request id, lower-cased. In a version 4 UUID those are 62 random bits (the variant takes two of the 64), so two
ingests of one document in the same millisecond, by different processes, get different Job names except with a probability that
is negligible (2^-62 for a pair). Two request ids that differ within their last 16 alphanumeric characters SHALL give different
Job names, even when they end in the same 8.

The id SHALL still be the one written to the resolution's audit row, returned to the caller and logged for that request.

#### Scenario: Two processes mint an id in the same millisecond
- **WHEN** two server processes, each with no earlier ids, mint a request id of the same prefix in the same millisecond
- **THEN** the two ids differ

#### Scenario: Many ids in one millisecond
- **WHEN** one process mints 10000 ids of one prefix in one millisecond
- **THEN** all 10000 ids are distinct

#### Scenario: An id fits a Job label
- **WHEN** an id of each prefix is minted
- **THEN** it has the form `<prefix>_<milliseconds>_<uuid>`, is at most 63 characters, and is a valid Kubernetes label value

#### Scenario: Two ingests of one document get different Job names
- **WHEN** two knowledge-ingestion Jobs for the same URI are built from two ids minted in the same millisecond
- **THEN** their names differ, each is a valid DNS label of at most 63 characters, and each ends with a suffix taken from its
  own request id

#### Scenario: Ids that share their last 8 characters still give different Job names
- **WHEN** two knowledge-ingestion Jobs for the same URI are built from two ids whose last 8 alphanumeric characters are equal
  and whose characters 9 to 16 from the end differ
- **THEN** their names differ

#### Scenario: A long URI keeps the whole suffix
- **WHEN** a knowledge-ingestion Job is built for a URI whose slug is longer than the slug limit
- **THEN** the name is at most 63 characters and still ends with the 16-character suffix, with no trailing hyphen

#### Scenario: Two ids minted at one clock reading are both persisted
- **WHEN** two server processes, with no earlier ids and the same clock reading, each mint a request id and each persist a
  resolution audit row under it, through the audit repository, to the same database
- **THEN** both rows are stored, each under its own request id, and neither write is rejected by the unique index

#### Scenario: Two replicas both write an audit row
- **WHEN** a resolve is served by each of two replicas at the same time against the same database
- **THEN** both resolutions are stored, each under its own request id, and both are readable from either replica

### Requirement: A follow-up MCP request is served by any replica when the fallback is on
When the environment variable `MCP_STATELESS_FALLBACK` is `true`, a POST to the MCP endpoint that carries an `Mcp-Session-Id`
this process does not hold SHALL be served, instead of being refused with 404. In per-caller mode (capability `caller-authentication`) it SHALL be served only when
the session id verifies for the authenticated caller (capability `mcp-session-handling`, "A session id is bound to the
caller it was issued to"), and otherwise answered 404 `SESSION_NOT_FOUND`. Each kind of message SHALL be answered as it
would be by the process that holds the session: a notification, or a POST of only notifications and responses, is accepted with
202; `ping` is answered; `tools/list` lists the same tools; `tools/call` runs the tool; and a JSON-RPC batch of such messages is
answered message by message. The response SHALL NOT carry a new `Mcp-Session-Id`. `initialize` SHALL behave as it does without
the fallback: the process creates a session and returns its id.

Two things differ from a request served through the session, and SHALL be stated in the documentation. The process has no
client information for the session, so the request's span and telemetry have no client name. And a request is served by a
server that lives for that request only, so a `notifications/cancelled` for a request that another request started is accepted
with 202 and has no effect on it: the in-flight request runs to its end, as every tool call does today, since the server does not
pass the SDK's cancellation signal to tool work. A client that disconnects ends its own request's server and transport.

When a token is configured (`NLP_MS_AUTH_TOKEN` is set; per-caller mode always has one), the request SHALL be authenticated, as every request is, before
it is served. A request that fails authentication SHALL be refused with 401, and the session id it carries SHALL NOT make it any
more acceptable. A session id SHALL NOT be a credential. When no token is configured and authentication is switched off
(`NLP_MS_AUTH_DISABLED=true`), no request is authenticated, and the fallback serves a follow-up with any session id to any
caller that can reach the server, which is what `initialize` already allows, and no more. When there is neither a token nor the
switch, the follow-up is refused with 401, as every request that needs authentication is.

The server and transport built for a fallback request SHALL be closed exactly once, when the response ends, when the client
disconnects before or during their set-up, and when building, connecting or handling the request fails; a failure of the close
itself SHALL be logged and SHALL NOT leave an unhandled rejection; and stopping the server SHALL wait for the closes under way.

A `GET` or a `DELETE` that carries a session id the process does not hold SHALL be answered 405. A request that carries no
session id and is not `initialize` SHALL still be answered 404 `SESSION_NOT_FOUND`.

A session id the process terminated (a `DELETE`, or the idle limit) SHALL be treated like one held by another replica, and
served, subject to the same check in per-caller mode. This deviates from the MCP specification's rule that a terminated session's id is answered 404; the process cannot tell
the two apart, and a session holds no state or permission that outlives its request.

#### Scenario: A follow-up reaches another replica
- **WHEN** a client initializes a session on replica A, then POSTs `notifications/initialized`, `tools/list` and `tools/call`
  with that session id to replica B
- **THEN** replica B answers 202 for the notification, the same tool list as replica A for `tools/list`, and the tool's result
  for `tools/call`

#### Scenario: The response issues no new session id
- **WHEN** replica B serves a follow-up for a session held by replica A
- **THEN** the response has no `Mcp-Session-Id` header, and the client keeps the id replica A issued

#### Scenario: Every kind of follow-up message is served
- **WHEN** a session held by replica A is followed, on replica B, by `ping`, by a JSON-RPC batch of two requests, by a POST of
  only a notification, and by a POST of only a response
- **THEN** replica B answers the `ping`, answers each request of the batch, and answers 202 for the notification and for the
  response

#### Scenario: A cancellation of a request another request started
- **WHEN** a long `tools/call` is in flight on replica A, and `notifications/cancelled` for it is posted with the same session
  id to replica B
- **THEN** replica B answers 202, and the `tools/call` on replica A runs to its end

#### Scenario: A cancellation between two fallback requests of one replica
- **WHEN** a long `tools/call` is in flight on replica B, served by the fallback, and `notifications/cancelled` for it is posted
  to replica B, served by the fallback too
- **THEN** replica B answers 202, and the `tools/call` runs to its end

#### Scenario: A disconnect during a tool call
- **WHEN** the client of a fallback `tools/call` disconnects while the tool is running
- **THEN** the request's server and transport are closed, and the tool runs to its end exactly once, as it does for a request
  served through the session

#### Scenario: A forged session id grants nothing
- **WHEN** authentication is configured and a POST carries a session id the process does not hold but no valid credential
- **THEN** the response is 401, and no tool runs

#### Scenario: A server with no authentication configured
- **WHEN** neither `NLP_MS_AUTH_TOKEN` nor `NLP_MS_AUTH_DISABLED` is set and a POST carries a session id the process does not hold
- **THEN** the response is 401, and no tool runs

#### Scenario: A server with authentication switched off
- **WHEN** no token is configured, `NLP_MS_AUTH_DISABLED` is `true`, and a POST carries a session id the process does not hold
- **THEN** the request is served, as an `initialize` followed by the same request would be

#### Scenario: A failed or abandoned fallback request is cleaned up
- **WHEN** a fallback request's client disconnects before its server is connected, or while it is handled, or building or
  connecting its server fails, or its handler throws
- **THEN** its server and transport are each closed exactly once, and no unhandled rejection occurs

#### Scenario: GET and DELETE for a session held elsewhere
- **WHEN** a `GET` or a `DELETE` carries a session id the process does not hold
- **THEN** the response is 405

#### Scenario: A POST with no session id
- **WHEN** a POST that is not `initialize` carries no `Mcp-Session-Id`
- **THEN** the response is 404 with the code `SESSION_NOT_FOUND`

#### Scenario: The session's own replica still serves its session
- **WHEN** a follow-up reaches the replica that holds the session
- **THEN** that replica serves it through the session, as before

#### Scenario: A terminated session id is served
- **WHEN** a session was closed by a `DELETE`, or expired from idleness, and a POST with its id arrives
- **THEN** the request is served as for a session held by another replica

#### Scenario: Another caller's session id on another replica
- **WHEN** per-caller mode is on, and a caller POSTs to replica B with a session id that replica A issued to another caller
- **THEN** replica B answers 404 with the code `SESSION_NOT_FOUND`, and no tool runs

### Requirement: Without the fallback an unknown session is refused as before
When `MCP_STATELESS_FALLBACK` is not `true` (it is unset, empty, or any other value), the server SHALL answer a request that
carries an `Mcp-Session-Id` it does not hold exactly as it does without this change: a POST or a `DELETE` with 404 and the code
`SESSION_NOT_FOUND`, and a `GET` with 405.

#### Scenario: An unknown session with the fallback off
- **WHEN** the fallback is off and a POST carries a session id the process does not hold
- **THEN** the response is 404 with the code `SESSION_NOT_FOUND`

#### Scenario: A GET for an unknown session with the fallback off
- **WHEN** the fallback is off and a `GET` carries a session id the process does not hold
- **THEN** the response is 405

#### Scenario: A DELETE for an unknown session with the fallback off
- **WHEN** the fallback is off and a `DELETE` carries a session id the process does not hold
- **THEN** the response is 404 with the code `SESSION_NOT_FOUND`, as on `main` (only the fallback turns it into 405)

#### Scenario: A value other than true leaves the fallback off
- **WHEN** `MCP_STATELESS_FALLBACK` is `1`, `yes` or `false`
- **THEN** the server behaves as with the fallback off

### Requirement: The chart renders more than one server replica only when Postgres is configured
The chart SHALL render the server Deployment with the value `replicaCount` as its replica count when that value is a whole
number of at least 0. A whole number above 1 SHALL render only when the audit Postgres is configured (`postgres.enabled` is
true, or `postgres.external.host` is set), because the spent-nonce store of dispatch tokens and verdicts is shared by every
replica only then. When it is not, the render SHALL fail with a message that names the value, says that without Postgres the
spent-nonce store is per process so that one resolve result could send one write per replica, and names GitHub issues #350
and #406.

A `replicaCount` that is not a whole number of at least 0 and at most 2147483647, the largest replica count a Deployment holds (a
fraction, a negative number, a word, or a number so large that it would otherwise wrap to 0 replicas) SHALL fail the render
with a message that names the value.

The chart SHALL set `MCP_STATELESS_FALLBACK` to `true` on the server container when `replicaCount` is above 1, and SHALL NOT
set it otherwise. The render for the default values SHALL still have one replica and SHALL NOT set the variable.

The environment a pod runs with SHALL still honour what the guard checked. With `replicaCount` above 1, the render SHALL fail,
with a message that names the entry, when `extraEnv` defines `MCP_STATELESS_FALLBACK` (the chart owns it), or defines
`POSTGRES_HOST` in any form: a literal, an empty value, a `valueFrom` or an expansion (an empty value, however it comes about,
selects the per-process spent-nonce store, and the chart cannot read what a `valueFrom` or an expansion resolves to). The
message for `POSTGRES_HOST` SHALL say to set the host through `postgres.external.host`, which is where a pooler's address
belongs. The chart's own host SHALL also be a literal: with `replicaCount` above 1, a `postgres.external.host` that contains an
environment-variable reference (`$(`) SHALL fail the render with a message that names the value, because Kubernetes expands
such a reference in an earlier-defined variable and a reference to an empty one gives an empty host.

#### Scenario: The default values
- **WHEN** the chart is rendered with its default values
- **THEN** the server Deployment has one replica, and the server container has no `MCP_STATELESS_FALLBACK`

#### Scenario: Two replicas with the chart's Postgres
- **WHEN** the chart is rendered with `replicaCount=2` and the default `postgres.enabled=true`
- **THEN** the server Deployment has two replicas, and the server container sets `MCP_STATELESS_FALLBACK` to `true`

#### Scenario: Two replicas with an external Postgres
- **WHEN** the chart is rendered with `replicaCount=3`, `postgres.enabled=false` and `postgres.external.host` set
- **THEN** the server Deployment has three replicas, and the server container sets `MCP_STATELESS_FALLBACK` to `true`

#### Scenario: Two replicas with no Postgres
- **WHEN** the chart is rendered with `replicaCount=2`, `postgres.enabled=false` and no `postgres.external.host`
- **THEN** the render fails, and the message names the per-process spent-nonce store, the value 2, and issues #350 and #406

#### Scenario: extraEnv that would undo the guard
- **WHEN** the chart is rendered with `replicaCount=2` and Postgres configured, and `extraEnv` holds `POSTGRES_HOST` as an empty
  value, a non-empty literal, a `valueFrom` or a value with an expansion, or holds `MCP_STATELESS_FALLBACK` with any value
- **THEN** the render fails, and the message names the variable; for `POSTGRES_HOST` it says to use `postgres.external.host`

#### Scenario: An external host that expands
- **WHEN** the chart is rendered with `replicaCount=2`, `postgres.enabled=false` and `postgres.external.host` set to
  `$(KNOWLEDGE_URI_PATTERN)`
- **THEN** the render fails, and the message names the value and says the host must be a literal

#### Scenario: extraEnv at one replica
- **WHEN** the chart is rendered with `replicaCount=1` and `extraEnv` holds `MCP_STATELESS_FALLBACK` or any `POSTGRES_HOST`
- **THEN** the render succeeds, as it does today

#### Scenario: Zero and one replica need no Postgres
- **WHEN** the chart is rendered with `replicaCount` 0 or 1 and no Postgres
- **THEN** it renders that many replicas, and the server container has no `MCP_STATELESS_FALLBACK`

#### Scenario: A value that is not a whole number
- **WHEN** the chart is rendered with `replicaCount` set to `0.5`, `-1` or `two`
- **THEN** the render fails, and the message names the value and says it must be a whole number of at least 0
