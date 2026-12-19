## MODIFIED Requirements

### Requirement: The indexed identifier columns of the dispatches audit row a caller or a downstream service writes are bounded
The `resolution_request_id` (the `requestId` the caller posts back), `operation` (the operation the caller posts, or the one the
result names) and `downstream_id` (the `id` of the downstream response body) columns of the `dispatches` audit row SHALL each
carry the value cut to its first 128 characters, with no trimming, no whitespace collapse and no redaction, so that the stored
value is always a prefix of the value. A value that is not a string SHALL be stored as its text, and an absent one as `NULL`. A
real value (a service-minted requestId of at most 55 characters, a catalogue operation name, a downstream UUID) SHALL be stored
unchanged, so a filter by it still matches. The three columns are btree-indexed: an incompressible value over about 2.7 KB fails
the insert ("index row size exceeds btree version 4 maximum 2704"), and the write is fail-open, so an unbounded value would lose
the whole audit row. The JSON columns (`downstream_response`, `error_detail`, `operation_class_mismatch`) are not identifiers and
this requirement SHALL NOT cut them (their size is bounded by the requirement "A JSON column of an audit row over 64 KiB is
stored as a marker"), the result the caller receives SHALL NOT change, and `request_id`, `target_service` and `outcome`, which
the service writes, SHALL NOT change.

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
- **THEN** this requirement does not cut it: the 128-character cut applies to the three identifier columns only, and the size of `downstream_response` is the subject of the requirement "A JSON column of an audit row over 64 KiB is stored as a marker", which replaces a value over 64 KiB whole

## ADDED Requirements

### Requirement: A JSON column of an audit row over 64 KiB is stored as a marker
Each JSON column of the audit rows (`downstream_response`, `error_detail` and `operation_class_mismatch` of `dispatches`;
`entity_confidence`, `constraints`, `targets`, `request_body`, `warnings` and `errors` of `resolutions`) SHALL be stored whole
when the compact JSON text of its value is at most 65,536 bytes (64 KiB), and otherwise SHALL be stored as the marker
`{"_truncated": true, "original_bytes": <n>, "sha256": "<hex>"}` in place of the whole value. The text measured is the one the
insert binds, after the clean of NUL and lone surrogates (so a NUL, which the JSON text writes as the six bytes `\u0000`, counts
as the three bytes of the U+FFFD that replaces it), and it is measured in bytes of UTF-8, not in characters. `<n>` SHALL be the
size in bytes of that text and `<hex>` the SHA-256 of its UTF-8 bytes in lowercase hexadecimal. The marker SHALL be valid JSON,
SHALL replace the value of the whole column (never a part of it), and SHALL carry no part of the value. The bound is applied in
the one place the rows are written, so no column and no later writer can skip it. A `null` or absent value SHALL stay `NULL`, a
value at or under the bound SHALL be stored exactly as before, a text column SHALL NOT be affected, and a row already stored
SHALL NOT be rewritten. The result the caller receives (the downstream body is returned whole), the REST paths, the audit query
service and the shape of the audit REST responses SHALL NOT change: an oversized column reads as the marker, in a response whose
row fields are open JSON values already. The write is fail-open and its value is a debugging aid: a very large value can no
longer be read back from its audit row, and its size and digest remain.

#### Scenario: A value at the bound is stored whole
- **WHEN** a JSON column's value serialises to exactly 65,536 bytes
- **THEN** the column holds the value, as `JSON.stringify` writes it

#### Scenario: A value one byte over is stored as a marker
- **WHEN** a JSON column's value serialises to 65,537 bytes
- **THEN** the column holds `{"_truncated": true, "original_bytes": 65537, "sha256": "<hex>"}`, and the row is written

#### Scenario: Bytes are counted, not characters
- **WHEN** a JSON string is of two-byte, three-byte or four-byte characters (`é`, `日`, an emoji) and its text is at the bound in bytes
- **THEN** it is stored whole, and with one more such character it is stored as a marker, although it is far under 65,536 characters

#### Scenario: The whole column is replaced, whatever its shape
- **WHEN** an oversized value is an object with a large string nested inside an array, or an array of numbers
- **THEN** the column holds one marker in place of the whole value, and a nested or short value under the bound is stored as written

#### Scenario: The size is that of the cleaned text
- **WHEN** a value holds many NUL characters, so that its text with the six-byte escapes is over the bound and the text with U+FFFD in their place is under it
- **THEN** it is stored whole, with U+FFFD, and when the cleaned text is over the bound the marker's `original_bytes` and `sha256` are those of the cleaned text

#### Scenario: The marker's digest can be recomputed
- **WHEN** a value over the bound is written
- **THEN** the marker's `sha256` equals the SHA-256 of the UTF-8 bytes of the value's compact JSON text, and the marker is valid JSON with these three keys only

#### Scenario: A null and a text column are not affected
- **WHEN** a JSON column is `null`, or a text column such as `human_expression` holds more than 64 KiB
- **THEN** the JSON column is `NULL` and the text column is bound as it was before

#### Scenario: The audit REST API returns the marker as stored
- **WHEN** a dispatch whose downstream body was over the bound is read with `GET /api/v1/nlp/audit/dispatches` or `GET /api/v1/nlp/audit/resolutions/:requestId`
- **THEN** the response is 200 and the row's `downstream_response` is the marker, with none of the body, every other field of the row is as before, and a response served from the audit response cache carries the same marker

#### Scenario: The caller's result is unchanged
- **WHEN** a downstream answer over the bound is audited
- **THEN** the result returned to the caller holds the whole body, and the audit data the mapper built is not changed by the write
