## ADDED Requirements

### Requirement: The other AI-written identifier columns of the audit row are bounded the same way
The `domain_key` (`constraints.serviceType`), `spec_key` (`specification.specKey`), `location_id` (`constraints.locationId`),
`operation_service`, `operation_name` and `operation_class` columns of the `resolutions` audit row SHALL each carry the
result's value cut to the identifier bound (64 characters, the cut ending in the `...(truncated)` marker), on one line,
trimmed of surrounding whitespace, with credential-shaped text redacted, by the same rule as the `spec_id` column. An absent
value SHALL be stored as `NULL`, and an empty string as an empty string. The other columns, the JSON columns (`constraints`,
`targets`, `request_body`, `warnings`, `errors`) and the result the caller receives SHALL NOT change. `domain_key`,
`location_id` and `operation_name` are filter or join values, but a catalogue value (`AU-NSW-SYD-HOSP-001`, `createIntent`)
is one short token and passes through unchanged, so a filter by a real value still matches; a value the rule changes was
never a catalogue value. `domain_key`, `location_id` and `operation_name` are btree-indexed: an incompressible value over
about 2.7 KB fails the insert ("index row size exceeds btree version 4 maximum 2704"), and the write is fail-open, so an
unbounded value would lose the whole audit row.

#### Scenario: A catalogue value is stored as written
- **WHEN** a resolution carries the `locationId` `AU-NSW-SYD-HOSP-001`, the operation `createIntent` and the `specKey` `lb-spec`
- **THEN** the row's `location_id`, `operation_name` and `spec_key` are those values

#### Scenario: A long value is cut
- **WHEN** a resolution carries a `locationId`, `serviceType`, `specKey`, operation name, service or class of 5000 characters
- **THEN** the matching column is at most 64 characters and ends in `...(truncated)`, and the result carries the full value

#### Scenario: A multi-line or credential-bearing value is flattened and redacted
- **WHEN** one of those values contains a newline, or URL user-info such as `user:secret@host`
- **THEN** the column holds no newline or carriage return and no part of the secret

#### Scenario: A value too large for the index no longer loses the row
- **WHEN** a resolution carries an incompressible `locationId`, operation name or `serviceType` of 3000 characters
- **THEN** the audit row is written, with a value of at most 64 characters in that column

#### Scenario: An absent value stays null
- **WHEN** the result has no `specification`, `constraints` or `operation`
- **THEN** the six columns are `NULL`
