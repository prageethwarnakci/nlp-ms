# vector-payload-update Specification

## Purpose
Defines the agentic-tools plugin's `vector_update_payload` tool: it updates only a point that exists,
its answer, its optional guard, and how a wrong input is answered. Created by change
`stop-lifecycle-flips-recreating-deleted-chunks`.

## Requirements

### Requirement: vector_update_payload updates only a point that exists
The `agentic-tools` plugin SHALL provide a tool `vector_update_payload` with the required inputs `collection`, `id` and `payload` (an object). It SHALL replace the whole payload of the point `id` in `collection` with `payload` and SHALL NOT change the point's vector. It SHALL NOT create a point: when Qdrant answers that no point with `id` exists, or that the collection does not exist, nothing SHALL be written and the result SHALL be `{ id, updated: false }`; when the point existed, the result SHALL be `{ id, updated: true }`. Whether the point exists SHALL be decided by Qdrant when it applies the update, not by a separate read. Any other failure SHALL be a tool error carrying Qdrant's message.

#### Scenario: An existing point
- **WHEN** `vector_update_payload` is called for a point that exists
- **THEN** the point's payload is the payload sent, its vector is unchanged, and the result is `{ id, updated: true }`

#### Scenario: A point that was deleted
- **WHEN** `vector_update_payload` is called for a point that was deleted, or never existed
- **THEN** no point with that id exists afterwards and the result is `{ id, updated: false }`

#### Scenario: A delete at the same moment
- **WHEN** a delete of a point and `vector_update_payload` of the same point are sent at the same moment
- **THEN** the point does not exist after both, whichever Qdrant applied first

### Requirement: A guarded update follows the write guard
`vector_update_payload` SHALL accept an optional input `guard`, an object with a non-empty string `key` and a non-empty string `token`, with the same per-key lock and the same tokens as the guard of `vector_store` (capability `vector-write-guard`), so that guarded calls of one collection and key to either tool are ordered against each other and each invalidates the other's tokens. When `token` is not the key's current token, nothing SHALL be written, Qdrant SHALL NOT be called, and the result SHALL be `{ id, updated: false, refused: true }`. When it is current, the update SHALL be made as without `guard`, and the key SHALL get a new token whatever the update's outcome (updated, no such point, or a failure); the result SHALL carry it as `guardToken` beside `updated`, and a failure SHALL be a tool error.

#### Scenario: The token is current
- **WHEN** `vector_update_payload` is called with the token a guarded read of the key returned, and the point exists
- **THEN** the payload is replaced and the result is `{ id, updated: true, guardToken }` with a token different from the one sent

#### Scenario: The token is current and the point is gone
- **WHEN** `vector_update_payload` is called with a current token for a point that does not exist
- **THEN** nothing is written or created, and the result is `{ id, updated: false, guardToken }` with a new token

#### Scenario: Another guarded write happened since
- **WHEN** a guarded `vector_store` of the same key replaced the token after it was read, and `vector_update_payload` is called with the old token
- **THEN** nothing is written, Qdrant is not called, and the result is `{ id, updated: false, refused: true }`

### Requirement: A wrong input is an error, and no other tool changes
A `vector_update_payload` request whose `payload` is not an object, or whose present `guard` is not an object with a non-empty string `key` and `token`, SHALL be answered with a tool error that names the input and SHALL write nothing. Every other plugin tool (`vector_store`, `vector_get`, `vector_delete`, `vector_query` and the rest) SHALL be answered exactly as before this capability. A plugin that does not have `vector_update_payload` answers it with the error code `UNKNOWN_TOOL` and runs nothing; a caller SHALL treat that answer as "nothing was written".

#### Scenario: A payload that is not an object
- **WHEN** `vector_update_payload` is called with `payload` set to a string, an array or `null`
- **THEN** the result is `success: false` with an error that names `payload`, and Qdrant is not called

#### Scenario: A guard of the wrong shape
- **WHEN** `vector_update_payload` is called with `guard` set to a string, or an object without `token`, or with an empty `key`
- **THEN** the result is `success: false` with an error that names `guard`, and Qdrant is not called
