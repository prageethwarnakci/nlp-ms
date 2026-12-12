## ADDED Requirements

### Requirement: A NUL or a lone surrogate in a value of the dispatches audit row does not lose the row
The `dispatches` audit row SHALL be written when any of the values it stores contains a NUL character (U+0000), in a text
column (`request_id`, `resolution_request_id`, `target_service`, `operation`, `outcome`, `downstream_id`, `target_id`,
`request_path`) or anywhere in a JSON column (`downstream_response`, `error_detail`, `operation_class_mismatch`), in a string
value or in an object key. The row SHALL also be written when a JSON column holds a lone UTF-16 surrogate in a string value or
in an object key; a valid surrogate pair SHALL be kept as written. The row SHALL store each such NUL and each such lone
surrogate as U+FFFD, in the one place the row is written, by the rule of the `resolutions` row. A value without a NUL or a lone
surrogate SHALL be stored exactly as before, and the result the caller receives SHALL NOT change. The values are the caller's
(the posted `requestId`, operation and target) or a downstream service's (its response body and `id`), a database cannot store
a NUL in text or JSONB nor a lone surrogate in JSONB, and the write is fail-open, so an uncleaned one would lose the whole
audit row (and, repeated, open the circuit breaker the audit writes share).

#### Scenario: A NUL in an older text column
- **WHEN** a dispatch is posted with an `operation`, a `requestId` or a downstream `id` that contains a NUL
- **THEN** the audit row is written, with U+FFFD in place of each NUL in `operation`, `resolution_request_id` or `downstream_id`

#### Scenario: A NUL or a lone surrogate in the downstream response
- **WHEN** the downstream service's response body holds a NUL or a lone surrogate in a nested string value or in an object key
- **THEN** the audit row is written, with U+FFFD in place of each, and the response returned to the caller is unchanged

#### Scenario: A valid surrogate pair and a clean value are stored as written
- **WHEN** a response body holds an emoji and the literal text `\u0000` spelled as a backslash and the characters `u0000`
- **THEN** the row holds those values unchanged

### Requirement: The indexed identifier columns of the dispatches audit row a caller or a downstream service writes are bounded
The `resolution_request_id` (the `requestId` the caller posts back), `operation` (the operation the caller posts, or the one the
result names) and `downstream_id` (the `id` of the downstream response body) columns of the `dispatches` audit row SHALL each
carry the value cut to its first 128 characters, with no trimming, no whitespace collapse and no redaction, so that the stored
value is always a prefix of the value. A value that is not a string SHALL be stored as its text, and an absent one as `NULL`. A
real value (a service-minted requestId of at most 55 characters, a catalogue operation name, a downstream UUID) SHALL be stored
unchanged, so a filter by it still matches. The three columns are btree-indexed: an incompressible value over about 2.7 KB fails
the insert ("index row size exceeds btree version 4 maximum 2704"), and the write is fail-open, so an unbounded value would lose
the whole audit row. The JSON columns (`downstream_response`, `error_detail`, `operation_class_mismatch`) SHALL NOT be cut, the
result the caller receives SHALL NOT change, and `request_id`, `target_service` and `outcome`, which the service writes, SHALL NOT
change.

#### Scenario: A real value is stored as written
- **WHEN** a dispatch posts the `requestId` `mcp_1784205119638_6f2a6342-a4a5-4e77-b388-4a31dd9cb402` and the operation `createIntent`, and the downstream answers with a UUID `id`
- **THEN** `resolution_request_id`, `operation` and `downstream_id` hold those values

#### Scenario: A long value is cut to a prefix
- **WHEN** one of the three values is 5000 characters, or has leading and inner whitespace and a newline
- **THEN** the column holds its first 128 characters, or the value as written when it is not longer, and nothing is trimmed or redacted

#### Scenario: A value too large for the index no longer loses the row
- **WHEN** a dispatch posts an incompressible `requestId` or operation of 3000 characters, or the downstream answers with such an `id`
- **THEN** the audit row is written, with a value of 128 characters in that column

#### Scenario: The downstream response is not cut
- **WHEN** the downstream response body is large
- **THEN** `downstream_response` holds the body whole
