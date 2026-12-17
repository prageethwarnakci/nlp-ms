## ADDED Requirements

### Requirement: A dry run of a read reports that nothing was sent
A dispatch of a catalogue `read` operation with `dryRun:true` SHALL return `status: "dry_run"`, the way a dry run of a create,
an update or a delete does, and SHALL NOT return `status: "dispatched"`. It SHALL carry the GET request that would be sent, with
the same method, path and headers (no `Authorization`) as the same read without `dryRun`, and no `response`. Nothing SHALL be
sent to IC-MS or ID-MS. The dispatch audit row for the call SHALL record `outcome: "dry_run"`. A dispatch of a read without
`dryRun` SHALL be unchanged: `status: "dispatched"`, the request sent, no token demanded. No tool schema gains or loses a status
value: `dry_run` is already one.

#### Scenario: A dry run of a read says it was a dry run
- **WHEN** a dispatch with `dryRun:true` names a catalogue read operation, for example `getIntent` with a target or `listIntents`
- **THEN** the result has `status: "dry_run"` and carries the GET request that would be sent, no `response`, and nothing is
  sent to IC-MS or ID-MS

#### Scenario: A dry run of a read is audited as a dry run
- **WHEN** the same dispatch is made, with or without `override:true`
- **THEN** the audit row has `outcome: "dry_run"`, `http_status` and `downstream_response` null, and the request path that was
  built

#### Scenario: A real read is unchanged
- **WHEN** a dispatch without `dryRun` names a catalogue read operation
- **THEN** the result has `status: "dispatched"`, the GET is sent once, no token is demanded, and the audit row has
  `outcome: "dispatched"`

#### Scenario: A dry run of a read with a target that cannot fill the path is still refused
- **WHEN** a dispatch with `dryRun:true` names a read whose path takes an id and the id is `..`
- **THEN** the result is the `INVALID_TARGET_ID` refusal, as before

#### Scenario: A dry run of a report read is refused like the real read
- **WHEN** a dispatch with `dryRun:true` names `getIntentReport` or `listIntentReports`, whose `{intentId}` no target fills
- **THEN** the result is the `UNSUPPORTED_OPERATION` refusal that the same read without `dryRun` gets (issue #284), and no
  request is built or sent
