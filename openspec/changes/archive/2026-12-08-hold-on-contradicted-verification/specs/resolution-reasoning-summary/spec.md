## REMOVED Requirements

### Requirement: The verification never changes what is gated
**Reason**: It said the `verification` field never changes `dispatch.ready`, the token or the warnings. A contradicted specification or service type now withholds dispatch and a contradicted operation or location now adds an advisory warning (issue #347), so its three scenarios "A contradicted specification stays dispatch-ready", "A verified result keeps its gating warning" and "The dispatch gate does not read the field" no longer hold.

**Migration**: Replaced by "A contradicted specification or service type withholds dispatch; a contradicted operation or location only warns", which keeps the rules that `verification` stays optional and additive and that `dispatchIntent` accepts it.

## ADDED Requirements

### Requirement: A contradicted specification or service type withholds dispatch; a contradicted operation or location only warns
`verification` SHALL stay optional and additive, with the same shape, values and presence. Whether a field is contradicted SHALL
be decided by the same field comparison that builds `verification`, for every result whose AI path resolved and that the
dispatch gate treats as resolved. That holds whether or not the `verification` field could be attached to the result, and
whether or not `resolved` is the boolean `true`.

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

#### Scenario: A contradicted service type withholds dispatch
- **WHEN** both paths resolve the query and agree on everything except the service type
- **THEN** `verification.serviceType` is `contradicted`, the result carries `VERIFICATION_CONTRADICTED` naming the service type,
  `dispatch.ready` is `false` and no confirmation token is issued

#### Scenario: Both fields contradicted give one warning
- **WHEN** the specification and the service type are both contradicted
- **THEN** the result carries exactly one `VERIFICATION_CONTRADICTED` warning, and it names both fields

#### Scenario: A verified specification and service type add no hold
- **WHEN** both paths resolve the query and agree on the specification id and the service type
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

#### Scenario: No AI reading, no new warning
- **WHEN** the AI path did not run, failed, or the result is not resolved
- **THEN** the result carries neither new warning

#### Scenario: Dispatch accepts the field
- **WHEN** a caller passes a `resolveResult` that includes the `verification` returned by `resolveIntent` to `dispatchIntent`
- **THEN** the input is accepted, and the call is processed according to the result's signed verdict

### Requirement: The contradiction warnings are the service's: an AI-written one never reaches the result
A warning with reason `VERIFICATION_CONTRADICTED` or `VERIFICATION_CONTRADICTED_ADVISORY` in the AI's JSON SHALL be removed
before the merge, like every other service-owned reason. Only the service SHALL add either warning, and only by the rule above.

#### Scenario: An AI-written hold is removed
- **WHEN** the AI's JSON carries a warning with reason `VERIFICATION_CONTRADICTED` and every field is `verified`
- **THEN** the result carries no `VERIFICATION_CONTRADICTED` warning and its readiness is what the other gates decide

#### Scenario: An AI-written advisory is removed
- **WHEN** the AI's JSON carries a warning with reason `VERIFICATION_CONTRADICTED_ADVISORY` and neither the operation nor the
  location is contradicted
- **THEN** the result carries no `VERIFICATION_CONTRADICTED_ADVISORY`

#### Scenario: An AI-written advisory does not replace the service's
- **WHEN** the AI's JSON carries a warning with reason `VERIFICATION_CONTRADICTED_ADVISORY` and the operation is contradicted
  without `OPERATION_DIVERGENCE`
- **THEN** the result carries exactly one `VERIFICATION_CONTRADICTED_ADVISORY`, with the service's fixed message naming the
  operation
