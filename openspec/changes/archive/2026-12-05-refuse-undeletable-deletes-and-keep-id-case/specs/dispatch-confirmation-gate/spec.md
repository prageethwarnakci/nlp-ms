## ADDED Requirements

### Requirement: A delete that names something no operation deletes is not deleteIntent
The deterministic classifier SHALL NOT classify a request with a delete verb and no create verb as `deleteIntent` when the
request names a report (`report`, `reports`, `intent report(s)`, `intentReport(s)`) or a specification (`spec`, `specs`,
`specification(s)`, `intent specification(s)`, `intentSpecification(s)`), in any letter case and anywhere in the text. A noun
SHALL count wherever the characters on both sides of it are not letters or digits, so a compound joined by any punctuation
(`intent-report`, `intent.report`, `weekly_report`) and an id written onto the noun (`report-7`, `spec.v1`) name it. Such a request SHALL be classified as the `unknown` operation with
`reason: "unsupported"`, confidence 0 and no target, and a `confidenceReason` that names the thing asked to be deleted, says that
the request cannot be dispatched and how to ask for an intent to be deleted, and repeats nothing from the request text. The id
the delete would target SHALL NOT be read as a noun, whatever it contains (`q3-report`, `spec-001`); only that occurrence SHALL be
exempt, and the same text elsewhere in the request SHALL still be read. A longer word SHALL NOT count (`reporting`,
`special`, `ispec`, `report2go`). Every other delete SHALL be classified as before.

`resolveIntent` SHALL return such a request with `resolved: false`, `refinementNeeded: true`, `dispatch.ready: false`, no
confirmation token, no request body, the classifier's operation, and the classifier's `confidenceReason` as `guidance`. It SHALL
NOT ask the AI path or search the knowledge base for it, and the result SHALL be the same with and without an AI provider.
`dispatchIntent` SHALL send nothing for it: it is refused with `DISPATCH_NOT_READY`, and with `OVERRIDE_NOT_ALLOWED` when
`override: true` is posted.

#### Scenario: A delete of a report of an intent
- **WHEN** the request is "delete report rep-2 of intent int-1" or "remove report REP-9 for intent INT-ABC1"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, confidence 0, no target, and a `confidenceReason` that
  begins "Asked to delete a report"

#### Scenario: The report is named after the intent
- **WHEN** the request is "delete intent int-1 report rep-2"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, not `deleteIntent`

#### Scenario: A compound or a joined id names the report
- **WHEN** the request is "delete intent-report rep-2 of intent int-1", "delete intent.report rep-2 of intent int-1", "delete
  the weekly-report of intent int-1" or "delete report-7 of intent int-1"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, not `deleteIntent`

#### Scenario: Text equal to the target id is still read elsewhere
- **WHEN** the request is "delete intent intent-report and delete its intent-report rep-2"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, not `deleteIntent` of `intent-report`

#### Scenario: A delete of a specification
- **WHEN** the request is "remove the intent specification draft ispec-draft-1" or "delete specification ispec-001"
- **THEN** the classification is `unknown` with `reason: "unsupported"` and a `confidenceReason` that begins "Asked to delete a
  specification"

#### Scenario: A plain delete of an intent is unchanged
- **WHEN** the request is "delete intent int-1"
- **THEN** the classification is `deleteIntent` with target `{ intentId: "int-1" }`, confidence 1 and `reason: "defined"`

#### Scenario: The target id is an id, whatever it contains
- **WHEN** the request is "delete intent spec-001", "delete intent report-7", "delete intent q3-report" or "delete the
  reporting intent int-1"
- **THEN** the classification is `deleteIntent` of `spec-001`, `report-7`, `q3-report` or `int-1`

#### Scenario: resolveIntent asks the caller to rephrase
- **WHEN** `resolveIntent` is called with "delete report rep-2 of intent int-1", with or without an AI provider
- **THEN** the result is not resolved, needs refinement, is not dispatch-ready and carries no confirmation token; its `guidance`
  equals its operation's `confidenceReason`; the AI path is not asked and the knowledge base is not searched

#### Scenario: The refused result cannot be dispatched
- **WHEN** that result is posted to `dispatchIntent`, plainly or with `override: true`
- **THEN** it is refused with `DISPATCH_NOT_READY`, or `OVERRIDE_NOT_ALLOWED` with the classifier's reason, and no request is
  built or sent

### Requirement: An extracted id keeps the case of the request text
Every target id the deterministic classifier extracts SHALL be the token as it appears in the request text, in the case the user
typed, on every branch that extracts one (delete, read, report read, specification activation, draft submission). The noun before
the id, and an `id`, `number` or `#` marker, SHALL be matched in any letter case. Letter case SHALL NOT change whether a token is
read as an id.

#### Scenario: A read of a mixed-case intent id
- **WHEN** the request is "get intent INT-ABC123"
- **THEN** the classification is `getIntent` with target `{ intentId: "INT-ABC123" }`

#### Scenario: A report read with mixed-case ids
- **WHEN** the request is "show report Rep-7 of intent Int-42"
- **THEN** the classification is `getIntentReport` with target `{ intentId: "Int-42", id: "Rep-7" }`

#### Scenario: A resolved report read reaches the report as typed
- **WHEN** `resolveIntent` resolves "show report IR-<uuid>-001 of intent <uuid>" and the result is dispatched
- **THEN** the request path is `/intentManagement/v5/intent/<uuid>/intentReport/IR-<uuid>-001`, with the report id's capitals

#### Scenario: Capitals do not make a token an id
- **WHEN** the request is "show intent ABC"
- **THEN** no target id is extracted
