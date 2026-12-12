## MODIFIED Requirements

### Requirement: A NUL in a value of the audit row does not lose the row
The `resolutions` audit row SHALL be written when any of the values it stores contains a NUL character (U+0000), in a text
column (`request_id`, `session_id`, `human_expression`, `domain_key`, `spec_id`, `spec_key`, `location_id`,
`operation_service`, `operation_name`, `operation_class`, `resolution_path`) or anywhere in a JSON column
(`entity_confidence`, `constraints`, `targets`, `request_body`, `warnings`, `errors`), in a string value or in an object key. The
row SHALL also be written when a JSON column holds a lone UTF-16 surrogate (a high surrogate not followed by a low one, or a
low surrogate not preceded by a high one) in a string value or in an object key; a valid surrogate pair SHALL be kept as
written. The row SHALL store each such NUL and each such lone surrogate as U+FFFD, in the one place the row is written, so the
stored value shows that something odd was seen (a lone surrogate in a text column is stored as U+FFFD by the database driver
already). A value without a NUL or a lone surrogate SHALL be stored exactly as before, so a catalogue value is unchanged, and
the result the caller receives and the value the mapper produces SHALL NOT change. A database cannot store a NUL in text or
JSONB, nor a lone surrogate in JSONB, and the write is fail-open, so an uncleaned one would lose the whole audit row (and,
repeated, open the circuit breaker the audit writes share).

#### Scenario: A NUL in a text column and in the JSON column copy of the same value
- **WHEN** a resolution carries a `locationId` that contains a NUL (it is copied to `location_id` and to `constraints`)
- **THEN** the audit row is written, with U+FFFD in place of the NUL in both

#### Scenario: A NUL deep in a JSON column or in a key
- **WHEN** the `request_body` holds a NUL in a nested string value or in an object key
- **THEN** the audit row is written, with U+FFFD in place of each NUL

#### Scenario: A lone surrogate in a JSON string value or key
- **WHEN** the `request_body` holds a lone surrogate in a nested string value or in an object key
- **THEN** the audit row is written, with U+FFFD in place of each lone surrogate

#### Scenario: A valid surrogate pair beside a lone surrogate
- **WHEN** a JSON string holds an emoji (a valid surrogate pair) and a lone surrogate next to it
- **THEN** the emoji is stored as written and only the lone surrogate becomes U+FFFD

#### Scenario: A value without a NUL or a lone surrogate is stored as written
- **WHEN** a resolution carries values with no NUL or lone surrogate, including the literal text `\u0000` spelled as a backslash and the characters `u0000`
- **THEN** every column holds those values unchanged
