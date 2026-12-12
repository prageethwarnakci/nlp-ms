## MODIFIED Requirements

### Requirement: The result carries a per-field verification of the AI's reading
When the `resolveIntent` result is resolved, carries `reasoning`, and `reasoning.semanticAi` is `SUCCESS`, the result SHALL
include `verification`, an object set by the service after the merge with exactly five keys: `overall`, `operation`,
`serviceType`, `location` and `specification`. Each value SHALL be one of `verified`, `contradicted` and `unverified`.

Each of the four fields compares the values of the returned result with a value of the deterministic result for the query as
received (the result the `reasoning` statuses describe). Where the returned result carries a field in more than one place, every
copy that the request body to be dispatched carries is compared, as well as the top-level one:

- `operation`: the returned `operation.operation` with the operation the deterministic path classified, whether or not that
  result resolved. The deterministic path has no value when it classified no operation or classified `unknown`.
- `serviceType`: the returned `constraints.serviceType`, and the returned
  `requestBody.expression.expressionValue.context.constraints.serviceType`, each with the deterministic
  `constraints.serviceType`.
- `location`: the returned `constraints.locationId` with the deterministic `constraints.locationId`. The deterministic path has
  a value only when its location status is `grounded`: a location it kept without verifying it against the knowledge base is
  no value.
- `specification`: the returned `specification.specId`, and the returned `requestBody.intentSpecification.id`, each with the
  deterministic `specification.specId`; and the returned `requestBody.expression.iri` with the deterministic
  `requestBody.expression.iri`.

For `serviceType`, `location` and `specification` the deterministic path has a value only when its result is resolved and the
value is a non-empty string. A field SHALL be `unverified` when the deterministic path has no value for it. Otherwise it SHALL be
`verified` when every compared copy is the same string as its deterministic value, and `contradicted` when any is not, including
when a copy is missing, empty or not a string. The returned `requestBody.expression.iri` is compared only when the deterministic
`requestBody.expression.iri` is a non-empty string. `overall` SHALL be `contradicted` when any field is `contradicted`,
`verified` when all four are `verified`, and `unverified` otherwise.

`verification` SHALL be omitted when no AI provider was available, when the AI path failed or returned an unresolved result (the
result is then the deterministic one), when the result is not resolved, and when the result carries no `reasoning` (a read, a
destructive operation, the authoring of a specification, a missing or too-short query). `interpretedQueryVerified` SHALL keep its
meaning and its value.

#### Scenario: Both paths agree
- **WHEN** the query is `create a surgical slice in Sydney`, and the AI path and the deterministic path both resolve it to
  `createIntent`, the same service type, the same specification and the same grounded location, in the top-level fields and in
  the request body
- **THEN** `verification` is `{ overall: verified, operation: verified, serviceType: verified, location: verified,
  specification: verified }`

#### Scenario: The AI chose a different specification
- **WHEN** both paths resolve the query and agree on everything except the specification id
- **THEN** `verification.specification` is `contradicted`, `verification.overall` is `contradicted`, and the other three fields
  are `verified`

#### Scenario: The AI's request body names a different specification
- **WHEN** both paths resolve the query, the returned `specification.specId` is the deterministic one, and the returned
  `requestBody.intentSpecification.id` is another specification's id
- **THEN** `verification.specification` and `verification.overall` are `contradicted`

#### Scenario: The AI's request body names a different specification IRI
- **WHEN** both paths resolve the query, both specification ids are the deterministic one, and the returned
  `requestBody.expression.iri` differs from the deterministic `requestBody.expression.iri`
- **THEN** `verification.specification` and `verification.overall` are `contradicted`

#### Scenario: The AI chose a different service type
- **WHEN** both paths resolve the query and agree on everything except `constraints.serviceType`
- **THEN** `verification.serviceType` and `verification.overall` are `contradicted`

#### Scenario: The AI's request body names a different service type
- **WHEN** both paths resolve the query, the returned top-level `constraints.serviceType` is the deterministic one, and the
  service type in the returned request body is another
- **THEN** `verification.serviceType` and `verification.overall` are `contradicted`

#### Scenario: The AI's request body lacks a copy
- **WHEN** both paths resolve the query, the top-level fields agree, and the returned request body has no
  `intentSpecification.id`, no `expression.iri` or no service type
- **THEN** the field that copy belongs to is `contradicted`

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

#### Scenario: Only the AI path resolved, and its top level and body disagree
- **WHEN** the AI path resolves the query, the deterministic result is unresolved, and the returned `specification.specId`
  differs from the returned `requestBody.intentSpecification.id`
- **THEN** `verification.specification` is `unverified`, because the deterministic path has no value to compare either copy with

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

### Requirement: A contradicted specification or service type withholds dispatch; a contradicted operation or location only warns
`verification` SHALL stay optional and additive, with the same shape, values and presence. Whether a field is contradicted SHALL
be decided by the same field comparison that builds `verification`, for every result whose AI path resolved and that the
dispatch gate treats as resolved. That comparison covers every copy of the specification and the service type that the returned
result carries, the top-level ones and those in the request body to be dispatched. That holds whether or not the `verification`
field could be attached to the result, and whether or not `resolved` is the boolean `true`.

When the specification or the service type is contradicted, the result SHALL carry one warning with reason
`VERIFICATION_CONTRADICTED`, `code` `VALIDATION_WARNING` and `httpStatus` 200. Its message SHALL name each contradicted field among
these two, and SHALL say that dispatch is withheld and that the request must be re-sent. The warning SHALL withhold dispatch:
`dispatch.ready` SHALL be `false` and no confirmation token SHALL be issued, whatever the other gates decide. The hold SHALL NOT
offer `override:true`.

When the operation or the location is contradicted, the result SHALL carry one warning with reason
`VERIFICATION_CONTRADICTED_ADVISORY`, `code` `VALIDATION_WARNING` and `httpStatus` 200, naming each such field. A field SHALL be
left out of it when the result already carries the warning that reports the same disagreement: `OPERATION_DIVERGENCE` for the
operation, `LOCATION_DIVERGENCE` for the location. When no field is left, there SHALL be no such warning. This warning SHALL NOT
withhold dispatch, and it SHALL NOT be a hold in the dispatch verdict.

Neither message SHALL contain text written by the AI. A field that is `verified` or `unverified` SHALL add neither warning. Apart
from these two warnings and what the hold withholds, the rule SHALL NOT change any other field of the result: `guidance`,
`reasoning`, `interpretedQuery`, `originalQuery`, `interpretedQueryVerified`, `requestBody`, or the other warnings and errors.
`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` SHALL declare `verification` as optional, and `dispatchIntent` SHALL accept a `resolveResult`
that carries the `verification` its `resolveIntent` call returned.

#### Scenario: A contradicted specification withholds dispatch
- **WHEN** both paths resolve the query and agree on everything except the specification id, and no other gating warning is
  computed
- **THEN** `verification.specification` is `contradicted`, the result carries `VERIFICATION_CONTRADICTED` naming the
  specification, `dispatch.ready` is `false` and no confirmation token is issued

#### Scenario: A specification contradicted only in the request body withholds dispatch
- **WHEN** both paths resolve the query, every top-level field agrees with the deterministic reading, the request body's
  `intentSpecification.id` or `expression.iri` differs from the deterministic one, and no other gating warning is computed
- **THEN** `verification.specification` is `contradicted`, the result carries `VERIFICATION_CONTRADICTED` naming the
  specification, `dispatch.ready` is `false`, no confirmation token is issued, the dispatch verdict withholds dispatch for that
  hold and refuses override for it, and `dispatchIntent` refuses the result with and without `override:true`

#### Scenario: A contradicted service type withholds dispatch
- **WHEN** both paths resolve the query and agree on everything except the service type
- **THEN** `verification.serviceType` is `contradicted`, the result carries `VERIFICATION_CONTRADICTED` naming the service type,
  `dispatch.ready` is `false` and no confirmation token is issued

#### Scenario: A service type contradicted only in the request body withholds dispatch
- **WHEN** both paths resolve the query, every top-level field agrees with the deterministic reading, and the service type in
  the request body differs from the deterministic one
- **THEN** `verification.serviceType` is `contradicted`, the result carries `VERIFICATION_CONTRADICTED` naming the service type,
  `dispatch.ready` is `false` and no confirmation token is issued

#### Scenario: A contradicted top-level value over an agreeing body still withholds dispatch
- **WHEN** both paths resolve the query, the request body's specification id, IRI and service type agree with the deterministic
  reading, and the top-level `specification.specId` or `constraints.serviceType` differs from it
- **THEN** the result carries `VERIFICATION_CONTRADICTED` naming that field and is not dispatch-ready

#### Scenario: Both fields contradicted give one warning
- **WHEN** the specification and the service type are both contradicted, in the top-level fields, in the request body, or one
  in each
- **THEN** the result carries exactly one `VERIFICATION_CONTRADICTED` warning, and it names both fields

#### Scenario: A verified specification and service type add no hold
- **WHEN** both paths resolve the query and agree on the specification id, the specification IRI and the service type, in the
  top-level fields and in the request body
- **THEN** the result carries no `VERIFICATION_CONTRADICTED`, and `dispatch.ready` is what the other gates decide

#### Scenario: A result the gate treats as resolved is checked
- **WHEN** the result's `resolved` is a truthy value other than `true`, the AI path resolved, and the specification is
  contradicted
- **THEN** the result carries `VERIFICATION_CONTRADICTED` and is not dispatch-ready

#### Scenario: A contradicted operation already reported adds no warning
- **WHEN** both paths resolve the query, the operations differ and the result carries `OPERATION_DIVERGENCE`
- **THEN** `verification.operation` is `contradicted` and the result carries no `VERIFICATION_CONTRADICTED_ADVISORY` for the
  operation

#### Scenario: A contradicted operation not otherwise reported gets an advisory warning
- **WHEN** the AI path alone resolves the query with an operation other than the one the deterministic classifier found, and the
  result carries no `OPERATION_DIVERGENCE`
- **THEN** the result carries `VERIFICATION_CONTRADICTED_ADVISORY` naming the operation, and its dispatch readiness and holds are
  those of the same result without that warning

#### Scenario: A contradicted location gets an advisory warning unless already reported
- **WHEN** a result's returned location differs from the deterministic grounded location
- **THEN** it carries `VERIFICATION_CONTRADICTED_ADVISORY` naming the location unless it carries `LOCATION_DIVERGENCE`, and the
  warning does not change `dispatch.ready`

#### Scenario: A verified operation and location add no warning
- **WHEN** the returned operation and location equal the deterministic ones
- **THEN** the result carries no `VERIFICATION_CONTRADICTED_ADVISORY`

#### Scenario: The hold does not depend on the display step
- **WHEN** the step that attaches `reasoning` and `verification` fails, and the specification is contradicted
- **THEN** the result carries no `verification`, but it still carries `VERIFICATION_CONTRADICTED` and is not dispatch-ready

#### Scenario: A malformed id copy is held, not an error
- **WHEN** both paths resolve the query and the AI's request body carries `intentSpecification` as a value that is not an
  object, `intentSpecification.id`, `expression.iri` or the body's service type as a value that is not a string, or
  `expression` as a value that is not an object, while the body's `context`, `constraints` and `constraints.location` (when
  present) are objects
- **THEN** the result carries `VERIFICATION_CONTRADICTED` and is not dispatch-ready, and the call does not fail with an internal
  error

#### Scenario: No AI reading, no new warning
- **WHEN** the AI path did not run, failed, or the result is not resolved
- **THEN** the result carries neither new warning

#### Scenario: Dispatch accepts the field
- **WHEN** a caller passes a `resolveResult` that includes the `verification` returned by `resolveIntent` to `dispatchIntent`
- **THEN** the input is accepted, and the call is processed according to the result's signed verdict
