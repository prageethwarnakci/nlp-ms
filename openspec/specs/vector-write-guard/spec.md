# vector-write-guard Specification

## Purpose
Defines the optional per-key write guard of the agentic-tools plugin's `vector_query` and
`vector_store`: its tokens, its refusal of a write whose token is no longer current, what a caller
that does not use it gets, and its one-process limit. Created by change
`make-kb-lifecycle-flips-conditional`.

## Requirements

### Requirement: A guarded read returns a token for its key
The `agentic-tools` plugin's `vector_query` SHALL accept an optional input `guard`, a non-empty string naming a key. When a request carries `guard`, the tool SHALL read the matching points exactly as a request without it does and its result SHALL carry, beside `data`, a field `guardToken`: the key's current token, scoped to the collection. The read and the token SHALL be taken while no guarded `vector_store` for the same collection and key is in progress in the same plugin process. A key that has no token yet SHALL get a new one. A guarded read SHALL NOT replace the key's token.

#### Scenario: A guarded read carries the token
- **WHEN** `vector_query` is called with a filter and `guard: "doc-uri"`
- **THEN** the result is `{ success: true, data, message, guardToken }` with the same `data` as without `guard`, and `guardToken` is a non-empty string

#### Scenario: Two reads see the same token
- **WHEN** two guarded reads of one key are made with no guarded write of that key between them
- **THEN** both return the same `guardToken`

#### Scenario: A read waits for a guarded write in progress
- **WHEN** a guarded `vector_store` of a key is in progress and a guarded `vector_query` of the same key arrives
- **THEN** the read is answered after the write, with the token the write left

### Requirement: A guarded write is stored only while its token is current
The plugin's `vector_store` SHALL accept an optional input `guard`, an object with a non-empty string `key` and a non-empty string `token`. When a request carries `guard`, the tool SHALL, as one step with respect to every other guarded call for the same collection and key in the same plugin process: store the point (an upsert, as without `guard`) only if `token` is the key's current token, and then give the key a new token. Its result SHALL be `{ id, stored: true, guardToken }` with the new token when it stored the point, and `{ id, stored: false }` when the token was not current, in which case nothing SHALL be written; both are successful tool results. When the upsert fails, the key SHALL still get a new token and the result SHALL be a tool error. Guarded calls for different keys SHALL NOT wait for each other, and a failed call SHALL NOT block the next call for its key.

#### Scenario: The token is current
- **WHEN** `vector_store` is called with `guard` carrying the token a guarded read of that key returned, and no guarded write of that key happened since
- **THEN** the point is upserted and the result is `{ id, stored: true, guardToken }` with a token different from the one sent

#### Scenario: Another guarded write happened since
- **WHEN** `vector_store` is called with `guard` carrying a token that a later guarded write of the same key has replaced
- **THEN** nothing is written and the result is `{ id, stored: false }`

#### Scenario: Two writes with one token
- **WHEN** two guarded `vector_store` calls of one key carry the same current token and overlap in time
- **THEN** exactly one stores its point and the other answers `stored: false`

#### Scenario: A failed write still invalidates the token
- **WHEN** the upsert of a guarded `vector_store` fails
- **THEN** the result is a tool error, the token sent is no longer current, and a later guarded call for that key runs normally

#### Scenario: A token from another plugin process
- **WHEN** the plugin process restarted after a token was issued, and a guarded `vector_store` carries that token
- **THEN** nothing is written and the result is `{ id, stored: false }`

### Requirement: Without guard the tools are unchanged, and a wrong guard is refused
A `vector_query` or `vector_store` request without a `guard` input SHALL be answered exactly as before this capability, by the same code path, with no `guardToken` or `stored` field. A present `guard` of the wrong shape (for `vector_query` not a non-empty string; for `vector_store` not an object with a non-empty string `key` and `token`), a `vector_query` that carries both `guard` and `offset`, and a `vector_store` that carries both `guard` and `ifAbsent: true` SHALL each be answered with a tool error that names `guard` and SHALL read or write nothing.

#### Scenario: No guard, no change
- **WHEN** `vector_store` is called without `guard`
- **THEN** the point is upserted and the result is `{ id }` with no `stored` field, and `vector_query` without `guard` answers with no `guardToken`

#### Scenario: A guard of the wrong shape
- **WHEN** `vector_store` is called with `guard` set to a string, an object without `token`, or an object whose `key` is empty
- **THEN** the result is `success: false` with an error that names `guard`, and nothing is written

#### Scenario: Guard combined with paging or insert-if-absent
- **WHEN** `vector_query` carries `guard` and `offset`, or `vector_store` carries `guard` and `ifAbsent: true`
- **THEN** the result is a tool error that names `guard`, and nothing is read or written

### Requirement: The guard is bounded and its limit is one plugin process
The plugin SHALL keep at most 10000 keys' tokens and SHALL drop the key that was used least recently and has no call in progress when it needs room; a write carrying a dropped key's token SHALL be refused. Tokens SHALL include an identifier of the plugin process, so that no token issued by another process is ever current. The guard SHALL be documented as atomic within one plugin process only.

#### Scenario: A dropped key
- **WHEN** a key's token has been dropped to make room, and a guarded `vector_store` carries that token
- **THEN** nothing is written and the result is `{ id, stored: false }`
