## ADDED Requirements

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
