## ADDED Requirements

### Requirement: The grounding status of a result resolved by both paths belongs to the deterministic path
When both the AI path and the deterministic path resolve a request, the merged result's
`entityConfidence.locationStatus` SHALL be the status the deterministic path computed, and SHALL be absent when the
deterministic path computed none. A `locationStatus` the AI wrote SHALL NOT survive into such a result, and SHALL NOT
suppress `LOCATION_NOT_GROUNDED`, whether or not the deterministic path named a location. The requirement changes only
the both-resolved merge: the AI-only result, and the dispatch gating of an AI-only write, are as the requirement "A
write resolved by the AI path alone stays dispatch-gated" says.

#### Scenario: An AI claim of grounded does not override an unverified deterministic location
- **WHEN** both paths resolve `create load balancer in Atlantis`, the deterministic location status is `unverified`
  and the AI writes `entityConfidence.locationStatus: "grounded"`
- **THEN** the result's `locationStatus` is `unverified`, `warnings` contains `LOCATION_NOT_GROUNDED` and
  `dispatch.ready` is false

#### Scenario: An AI claim of grounded does not waive the gate where the deterministic path has no status
- **WHEN** both paths resolve `submit the draft intent specification ispec-edge-001` (the deterministic result carries
  an operation and a fixed body, no location and no status), the AI answer carries a non-empty
  `constraints.locationId` and writes `locationStatus: "grounded"`
- **THEN** the result carries no `locationStatus`, `warnings` contains `LOCATION_NOT_GROUNDED`, and the result is
  identical, for `warnings`, `dispatch.ready` and the confirmation token, to the result of the same AI answer without
  the claim

#### Scenario: A deterministic grounded location is kept whatever the AI wrote
- **WHEN** both paths resolve `create load balancer in Sydney DC`, the deterministic status is `grounded` and the AI
  writes `locationStatus: "absent"`
- **THEN** the result's `locationStatus` is `grounded`, it carries no `LOCATION_NOT_GROUNDED` and, with no other gating
  warning, `dispatch.ready` is true

### Requirement: The operation class that relaxes a check is the catalogue's, never the AI's label
A decision that skips or relaxes a check SHALL be made from the operation catalogue's safety class of the operation
the result names, never from the `operationClass` the AI wrote. This applies to two decisions: the exemption of an
AI answer from needing `constraints.serviceType` and `specification.specId` (an operation of catalogue class
`destructive`, or of class `read` with a target id or named `listIntents`), and the treatment of two read operations,
or two destructive operations, as agreeing in the merge (no `OPERATION_DIVERGENCE`). An operation that the catalogue
does not contain SHALL NOT be exempt and SHALL NOT agree. An answer whose label equals the catalogue class of its
operation SHALL behave as before. The requirement SHALL NOT rewrite the label, and the dispatch gate's refusal of a
label that disagrees with the catalogue is unchanged. The skip of `LOCATION_NOT_GROUNDED` for an operation labelled
read or destructive is not part of this requirement: on an AI-only result the provenance backstop of "A write
resolved by the AI path alone stays dispatch-gated" holds it, and on a both-resolved result the operation is the
deterministic one or the result carries `OPERATION_DIVERGENCE`.

#### Scenario: A destructive label on a create does not waive the completeness check
- **WHEN** the AI answers `create load balancer in Sydney DC` with operation `createIntent` labelled
  `operationClass: "destructive"`, `constraints: { locationId }` with no service type, no `specification` and its own
  `requestBody`, and the deterministic path resolves the request
- **THEN** the AI answer is treated as incomplete, the result is the deterministic one with an `AI_PATH_FAILED`
  warning, and the confirmation body carries the deterministic request body and not the AI's

#### Scenario: A read label on a delete does not hide the divergence
- **WHEN** the deterministic path resolves `list all intents` as `listIntents` and the AI answers `deleteIntent`
  labelled `operationClass: "read"` with a target id
- **THEN** the result carries `OPERATION_DIVERGENCE` and `dispatch.ready` is false, as for the same answer labelled
  `destructive`

#### Scenario: An honest read pair still agrees
- **WHEN** the deterministic path resolves `list all intents` as `listIntents` and the AI answers `getIntent` labelled
  `read` with a target id
- **THEN** the result carries no `OPERATION_DIVERGENCE`

#### Scenario: An uncatalogued operation is never exempt
- **WHEN** the AI answers with an operation named `purgeEverything`, labelled `destructive`, and no `constraints` and
  no `specification`
- **THEN** the answer is treated as `INCOMPLETE_AI_RESPONSE`

### Requirement: The missing-target renegotiation follows the catalogue's class and scope
`handleResolveIntentTool` SHALL answer `renegotiationNeeded: true` with `renegotiationReason: "TARGET_ID_REQUIRED"`,
`dispatch.ready: false` and the guidance asking for the specific id, when the operation is in the operation catalogue,
is marked in scope there, has a catalogue safety class of `read` or `destructive`, requires a target there, is
explicitly defined (`reason: "defined"`) and carries no `intentId`, `draftId` or `specId`. The class and the scope SHALL
come from the catalogue entry, never from the `operationClass` or `inScope` the result carries. An operation that does
not require a target, and a catalogue class of `create` or `conditional`, SHALL NOT produce this renegotiation. The
requirement does not change `evaluateDispatchGate`, which keeps evaluating `inScope` as the result carries it.

#### Scenario: A label that hides a missing target still renegotiates
- **WHEN** an AI-only result names `getIntent` with no target id, labelled `operationClass: "create"`
- **THEN** the result has `renegotiationNeeded: true`, `renegotiationReason: "TARGET_ID_REQUIRED"` and
  `dispatch.ready` false

#### Scenario: A false inScope does not turn the renegotiation off
- **WHEN** an AI-only result names `deleteIntent` with no target id, labelled `destructive` with `inScope: false`
- **THEN** the result has `renegotiationReason: "TARGET_ID_REQUIRED"`

#### Scenario: An operation that needs no target is not asked for one
- **WHEN** an AI-only result names `listIntents` labelled `operationClass: "destructive"` with no target id
- **THEN** the result carries no `renegotiationReason`

#### Scenario: An honest read with no target id is unchanged
- **WHEN** the deterministic path resolves `what is the status of intent` as `getIntent` with no target id
- **THEN** the result has `renegotiationReason: "TARGET_ID_REQUIRED"`, as before
