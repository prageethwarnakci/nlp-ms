## ADDED Requirements

### Requirement: The result carries a per-field verification of the AI's reading
When the `resolveIntent` result is resolved, carries `reasoning`, and `reasoning.semanticAi` is `SUCCESS`, the result SHALL
include `verification`, an object set by the service after the merge with exactly five keys: `overall`, `operation`,
`serviceType`, `location` and `specification`. Each value SHALL be one of `verified`, `contradicted` and `unverified`.

Each of the four fields compares a value of the returned result with a value of the deterministic result for the query as
received (the result the `reasoning` statuses describe):

- `operation`: the returned `operation.operation` with the operation the deterministic path classified, whether or not that
  result resolved. The deterministic path has no value when it classified no operation or classified `unknown`.
- `serviceType`: the returned `constraints.serviceType` with the deterministic `constraints.serviceType`.
- `location`: the returned `constraints.locationId` with the deterministic `constraints.locationId`. The deterministic path has
  a value only when its location status is `grounded`: a location it kept without verifying it against the knowledge base is
  no value.
- `specification`: the returned `specification.specId` with the deterministic `specification.specId`.

For `serviceType`, `location` and `specification` the deterministic path has a value only when its result is resolved and the
value is a non-empty string. A field SHALL be `unverified` when the deterministic path has no value for it; otherwise `verified`
when the returned value is the same string, and `contradicted` when it is not, including when the returned value is missing,
empty or not a string. `overall` SHALL be `contradicted` when any field is `contradicted`, `verified` when all four are
`verified`, and `unverified` otherwise.

`verification` SHALL be omitted when no AI provider was available, when the AI path failed or returned an unresolved result (the
result is then the deterministic one), when the result is not resolved, and when the result carries no `reasoning` (a read, a
destructive operation, the authoring of a specification, a missing or too-short query). `interpretedQueryVerified` SHALL keep its
meaning and its value.

#### Scenario: Both paths agree
- **WHEN** the query is `create a surgical slice in Sydney`, and the AI path and the deterministic path both resolve it to
  `createIntent`, the same service type, the same specification and the same grounded location
- **THEN** `verification` is `{ overall: verified, operation: verified, serviceType: verified, location: verified,
  specification: verified }`

#### Scenario: The AI chose a different specification
- **WHEN** both paths resolve the query and agree on everything except the specification id
- **THEN** `verification.specification` is `contradicted`, `verification.overall` is `contradicted`, and the other three fields
  are `verified`

#### Scenario: The AI chose a different service type
- **WHEN** both paths resolve the query and agree on everything except `constraints.serviceType`
- **THEN** `verification.serviceType` and `verification.overall` are `contradicted`

#### Scenario: The operations diverge
- **WHEN** both paths resolve the query and the AI's operation is `submitExistingDraft` where the deterministic path classified
  `createIntent`
- **THEN** `verification.operation` and `verification.overall` are `contradicted`

#### Scenario: The deterministic path found no verb and could not ground the location
- **WHEN** the query is `crat surgical slice in Sydni` and the AI path resolves it
- **THEN** `verification.operation` and `verification.location` are `unverified`, `verification.serviceType` and
  `verification.specification` are `verified`, and `verification.overall` is `unverified`

#### Scenario: Both paths keep the same ungrounded location
- **WHEN** both paths resolve the query with the location `Sydni`, which the knowledge base does not ground
- **THEN** `verification.location` is `unverified`, not `verified`

#### Scenario: The merge replaced the AI's location with the deterministic grounded one
- **WHEN** both paths resolve the query, the AI's location id differs from the deterministic grounded one, and the merge
  returns the deterministic one with `LOCATION_DIVERGENCE`
- **THEN** `verification.location` is `verified`, because the returned value is the deterministic one, and `LOCATION_DIVERGENCE`
  is still present

#### Scenario: Only the AI path resolved
- **WHEN** the AI path resolves the query and the deterministic result is unresolved but classified `createIntent`
- **THEN** `verification.operation` is `verified` when the returned operation is `createIntent`, the other three fields are
  `unverified`, and `verification.overall` is `unverified`

#### Scenario: The deterministic path flagged a domain ambiguity the AI resolved
- **WHEN** the query names two services, the deterministic path flags the ambiguity, and the AI path resolves it
- **THEN** `verification.serviceType`, `verification.location` and `verification.specification` are `unverified`

#### Scenario: No AI provider
- **WHEN** no AI provider is available and the deterministic path resolves the query
- **THEN** the result has no `verification`

#### Scenario: The AI path failed
- **WHEN** the AI path rejects, returns a failed result, returns an unresolved result, or flags a domain ambiguity without
  resolving, and the result is the deterministic one
- **THEN** the result has no `verification`

#### Scenario: The result is not resolved
- **WHEN** neither path resolves the query, or both flag a domain ambiguity
- **THEN** the result has no `verification`

#### Scenario: No reasoning block
- **WHEN** the result carries no `reasoning`, for example a read or a destructive operation the AI resolved
- **THEN** the result has no `verification`

### Requirement: The verification is the service's: an AI-written value never reaches the result
`verification` SHALL be set by the service only. A `verification` key in the AI's output SHALL be removed before anything reads
the AI's output, on every path, whatever its value or shape, and no part of it SHALL appear in the result. When the rule above
gives a `verification`, the result SHALL carry the service's; when it gives none, the result SHALL carry none. A failure while
computing `verification` SHALL omit it and SHALL NOT fail the request. A log line about it SHALL carry the states only, never a
value it compared.

#### Scenario: A forged verification on a path that computes one
- **WHEN** the AI's output carries `verification` with every value `verified` and an extra key, and the AI's specification differs
  from the deterministic one
- **THEN** the result's `verification` is the service's, with `specification` and `overall` `contradicted`, and none of the AI's
  value appears in the result

#### Scenario: A forged verification on a path that computes none
- **WHEN** the AI's output carries `verification` and the result has none under the rule above (both paths failed, the AI's
  answer was unresolved, or the operation is a read)
- **THEN** the result has no `verification`

#### Scenario: The log carries states only
- **WHEN** the service records the reasoning summary for a result with a `verification`
- **THEN** its log line carries the five states and no service type, location id or specification id

### Requirement: The verification never changes what is gated
`verification` SHALL be optional and additive. It SHALL NOT change `dispatch.ready`, the confirmation token, the content or order
of `warnings` and `errors`, `guidance`, `reasoning`, `interpretedQuery`, `originalQuery`, `interpretedQueryVerified`,
`requestBody`, or any other field a `resolveIntent` result carries. A result whose `verification.overall` is `contradicted` or
`unverified` SHALL be dispatch-ready exactly when the existing gates make it so, and one whose `verification.overall` is `verified`
SHALL still need `override:true` wherever a gating warning withholds it. `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` SHALL declare
`verification` as optional, so a result without it stays valid, and `dispatchIntent` SHALL accept a `resolveResult` that carries
the `verification` its `resolveIntent` call returned.

#### Scenario: A contradicted specification stays dispatch-ready
- **WHEN** both paths resolve the query, agree on everything except the specification id, and no gating warning is computed
- **THEN** `verification.overall` is `contradicted`, `dispatch.ready` is `true` and a confirmation token is issued, as without the
  field

#### Scenario: A verified result keeps its gating warning
- **WHEN** `verification.overall` is `verified` and the result carries a gating warning
- **THEN** `dispatch.ready` is `false` and no confirmation token is issued

#### Scenario: The dispatch gate does not read the field
- **WHEN** the same result is evaluated by the dispatch gate with `verification.overall` `contradicted`, `verified`, or no
  `verification`
- **THEN** the gate's decision is the same in every case

#### Scenario: Dispatch accepts the field
- **WHEN** a caller passes a `resolveResult` that includes the `verification` returned by `resolveIntent` to `dispatchIntent`
- **THEN** the input is accepted and the call is processed as for the same result without it
