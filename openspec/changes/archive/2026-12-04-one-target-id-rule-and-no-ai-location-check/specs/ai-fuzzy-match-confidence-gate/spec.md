## MODIFIED Requirements

### Requirement: The missing-target renegotiation follows the catalogue's class and scope
`handleResolveIntentTool` SHALL answer `renegotiationNeeded: true` with `renegotiationReason: "TARGET_ID_REQUIRED"`,
`dispatch.ready: false` and the guidance asking for the specific id, when the operation is in the operation catalogue,
is marked in scope there, has a catalogue safety class of `read` or `destructive`, requires a target there, is
explicitly defined (`reason: "defined"`) and names no target id under any key the dispatcher reads (`id`, `draftId`,
`intentId`, `specId`; see the `dispatch-confirmation-gate` requirement "The id-required renegotiation reads the target id
the way the dispatcher does"). The class and the scope SHALL
come from the catalogue entry, never from the `operationClass` or `inScope` the result carries. An operation that does
not require a target, and a catalogue class of `create` or `conditional`, SHALL NOT produce this renegotiation. The
requirement does not change `evaluateDispatchGate`, whose scope check "A result is dispatch-ready only when it is
resolved and unambiguous, by the catalogue's class" sets: it needs both the `inScope` the result carries and the
catalogue's scope.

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

## ADDED Requirements

### Requirement: The read exemption from the completeness check reads the target id the way the dispatcher does
An AI answer whose operation has the catalogue class `read` SHALL be exempt from needing `constraints.serviceType` and
`specification.specId` when its target names an id under any key the dispatcher reads (`id`, `draftId`, `intentId`,
`specId`), or when the operation is `listIntents`, as the requirement "The operation class that relaxes a check is the
catalogue's, never the AI's label" describes the exemption. An answer whose id is under `id` SHALL therefore be treated as
the same answer with the id under `intentId` (or `draftId` for a draft read) is: it SHALL NOT be turned into
`INCOMPLETE_AI_RESPONSE`, and the merge SHALL give it the decision and the warnings that answer gets. A read that names no
id under any key and is not `listIntents` SHALL still be treated as incomplete.

#### Scenario: An AI-only read with its id under `id`
- **WHEN** only the AI path resolves, and its answer is `getIntent` with `target: { id: "int-7" }` and no service type or
  specification
- **THEN** the result is the AI's `getIntent` with that target, withheld by `AI_ONLY_UNCORROBORATED`, with no confirmation
  token, as for `target: { intentId: "int-7" }`

#### Scenario: A read with its id under `id` against a different deterministic operation is a divergence
- **WHEN** the deterministic path resolves `delete intent int-7` and the AI answers `getIntent` with `target: { id: "int-7" }`
  and no service type or specification
- **THEN** the result carries `OPERATION_DIVERGENCE`, `dispatch.ready` is false and no confirmation token is issued, as for
  `target: { intentId: "int-7" }`; it does not carry `AI_PATH_FAILED`

#### Scenario: Both paths name the same read
- **WHEN** the deterministic path resolves `get intent int-7` and the AI answers `getIntent` with `target: { id: "int-7" }` and
  no service type or specification
- **THEN** the result is the deterministic `getIntent`, dispatch-ready as before, with no `AI_PATH_FAILED` warning

#### Scenario: A read with no id under any key is still incomplete
- **WHEN** the deterministic path resolves `get intent int-7` and the AI answers `getIntent` with an empty target and no service
  type or specification
- **THEN** the AI answer is treated as incomplete and the result carries `AI_PATH_FAILED`

### Requirement: The deterministic path alone gets the location-grounding check
When no AI provider is available and the deterministic path alone produces the result, `LOCATION_NOT_GROUNDED` SHALL be added
under the same conditions, with the same message, as on every other path: a resolved result with a non-empty location whose
`locationStatus` is not `grounded`, for an operation whose catalogue class is not `read` or `destructive`. Such a result SHALL
be not dispatch-ready and SHALL carry no confirmation token, as when an AI provider is configured and fails. A result with a
grounded location, a read or destructive operation, a result with no location, and an unresolved result SHALL behave as
before.

#### Scenario: An unverified location with no AI provider
- **WHEN** no AI provider is available and the deterministic path resolves `create surgical slice in Atlantis`, whose location
  is not a knowledge-base alias
- **THEN** the result carries `LOCATION_NOT_GROUNDED`, `dispatch.ready` is false and no confirmation token is issued, and its
  warnings are those of the same request when the AI provider fails, without `AI_PATH_FAILED`

#### Scenario: A grounded location with no AI provider
- **WHEN** no AI provider is available and the deterministic path resolves `create surgical slice in Sydney`, an exact
  knowledge-base alias
- **THEN** the result carries no `LOCATION_NOT_GROUNDED` and is dispatch-ready with a confirmation token, as before

#### Scenario: A read or delete that mentions a location, with no AI provider
- **WHEN** no AI provider is available and the deterministic path resolves `show me intent int-1 in Atlantis` or
  `delete intent int-7 in Atlantis`
- **THEN** the result carries no `LOCATION_NOT_GROUNDED` and is dispatch-ready, as before

#### Scenario: A spec-draft activation with no AI provider
- **WHEN** no AI provider is available and the deterministic path resolves `submit the draft intent specification
  ispec-edge-001`
- **THEN** the result carries no warning and is dispatch-ready with a confirmation token, as before

### Requirement: An empty AI location does not release a result
An AI answer whose `constraints.locationId` is empty skips `LOCATION_NOT_GROUNDED`, because there is no location to verify.
Such a result SHALL NOT be dispatch-ready on any branch where the AI's location is kept (only the AI resolved, the operations
diverge, or the deterministic path flags a domain ambiguity) or where the deterministic path resolved a location the AI did not
write. Where both paths resolve an operation for which the deterministic path names no location (`authorSpecDraft`), the result
SHALL be the deterministic path's own: the same dispatch decision and the same confirmation body as the deterministic path alone.

#### Scenario: Only the AI resolved
- **WHEN** only the AI path resolves a `createIntent` with an empty location
- **THEN** the result carries `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false and no confirmation token is issued

#### Scenario: Both paths resolved a create
- **WHEN** both paths resolve `create surgical slice in Sydney` or `create surgical slice in Atlantis` and the AI's location is
  empty
- **THEN** the result carries `LOCATION_DIVERGENCE` and `dispatch.ready` is false

#### Scenario: The operations diverge, or the deterministic path is ambiguous
- **WHEN** the AI resolves a `createIntent` with an empty location and the deterministic path resolves `delete intent int-7`, or
  flags a domain ambiguity
- **THEN** the result carries `OPERATION_DIVERGENCE` or `DOMAIN_AMBIGUITY_DIVERGENCE` and `dispatch.ready` is false

#### Scenario: A spec-draft activation both paths resolved
- **WHEN** both paths resolve `submit the draft intent specification ispec-edge-001` as `authorSpecDraft` and the AI's location
  is empty
- **THEN** the result is dispatch-ready with the confirmation body the deterministic path alone gives:
  `PATCH /intentManagement/v5/intentSpecification/draft/ispec-edge-001` with `{ "lifecycleStatus": "ACTIVE" }`
