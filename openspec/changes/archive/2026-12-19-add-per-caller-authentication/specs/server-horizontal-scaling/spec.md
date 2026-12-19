## MODIFIED Requirements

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
