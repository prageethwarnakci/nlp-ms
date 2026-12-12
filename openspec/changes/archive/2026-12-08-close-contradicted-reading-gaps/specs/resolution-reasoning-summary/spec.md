## REMOVED Requirements

### Requirement: A contradicted specification or service type withholds dispatch; a contradicted operation or location only warns
**Reason**: A contradicted operation now refuses override instead of only warning, so its scenario "A contradicted operation not otherwise reported gets an advisory warning" no longer holds, and the name says "only warns" of the operation. The OpenSpec CLI cannot modify a requirement while dropping a scenario by name, so the requirement is replaced under its new name.

**Migration**: Replaced by "A contradicted specification or service type withholds dispatch; a contradicted operation refuses override; a contradicted location only warns", added below.

## MODIFIED Requirements

### Requirement: The result carries a per-field verification of the AI's reading
When the `resolveIntent` result is resolved, carries `reasoning`, and `reasoning.semanticAi` is `SUCCESS`, the result SHALL
include `verification`, an object set by the service after the merge with exactly five keys: `overall`, `operation`,
`serviceType`, `location` and `specification`. Each value SHALL be one of `verified`, `contradicted` and `unverified`.

Each of the four fields compares the values of the returned result with a value of the deterministic result for the query as
received (the result the `reasoning` statuses describe). Where the returned result carries a field in more than one place, every
copy that the request body to be dispatched carries is compared, as well as the top-level ones:

- `operation`: the returned `operation.operation` with the operation the deterministic path classified, whether or not that
  result resolved. The deterministic path has no value when it classified no operation or classified `unknown`.
- `serviceType`: the returned `constraints.serviceType`, and the returned
  `requestBody.expression.expressionValue.context.constraints.serviceType`, each with the deterministic
  `constraints.serviceType`.
- `location`: the returned `constraints.locationId` with the deterministic `constraints.locationId`. The deterministic path has
  a value only when its location status is `grounded`: a location it kept without verifying it against the knowledge base is
  no value.
- `specification`:
  - the returned `specification.specId` and `requestBody.intentSpecification.id`, each with the deterministic
    `specification.specId`;
  - the returned `requestBody.expression.iri` with the deterministic `requestBody.expression.iri`;
  - the returned `specification.specKey` and `requestBody.intentSpecification.specKey`, each with the deterministic
    `requestBody.intentSpecification.specKey`.

For `serviceType`, `location` and `specification` the deterministic path has a value only when its result is resolved and the
value is a non-empty string. A field SHALL be `unverified` when the deterministic path has no value for it. Otherwise it SHALL be
`verified` when every compared copy is the same string as its deterministic value, and `contradicted` when any is not, including
when a copy is missing, empty or not a string.

Two of the specification comparisons depend on the deterministic body:
- The returned `requestBody.expression.iri` is compared only when the deterministic `requestBody.expression.iri` is a non-empty
  string.
- The returned `specKey` copies are compared only when the deterministic `requestBody.intentSpecification.specKey` is a
  non-empty string.

`overall` SHALL be `contradicted` when any field is `contradicted`, `verified` when all four are `verified`, and `unverified`
otherwise.

`verification` SHALL be omitted when no AI provider was available, when the AI path failed or returned an unresolved result (the
result is then the deterministic one), when the result is not resolved, and when the result carries no `reasoning` (a read, a
destructive operation, the authoring of a specification, a missing or too-short query). `interpretedQueryVerified` SHALL keep its
meaning and its value.

#### Scenario: Both paths agree
- **WHEN** the query is `create a surgical slice in Sydney`, and the AI path and the deterministic path both resolve it to
  `createIntent`, the same service type, the same specification and the same grounded location, in the top-level fields and in
  the request body, `specKey` included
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

#### Scenario: The AI's request body names a different specKey
- **WHEN** both paths resolve the query, every other compared copy agrees with the deterministic reading, and the returned
  `requestBody.intentSpecification.specKey` is another catalogue entry's key
- **THEN** `verification.specification` and `verification.overall` are `contradicted`

#### Scenario: The AI's top-level specKey differs over an agreeing body
- **WHEN** both paths resolve the query, every request-body copy agrees with the deterministic reading, and the returned
  `specification.specKey` differs from the deterministic `requestBody.intentSpecification.specKey`
- **THEN** `verification.specification` and `verification.overall` are `contradicted`

#### Scenario: A deterministic result without a specKey does not compare it
- **WHEN** both paths resolve the query, every other copy agrees, the deterministic request body carries no
  `intentSpecification.specKey`, and the returned `specKey` copies are missing or hold any value
- **THEN** `verification.specification` is `verified`

#### Scenario: The AI chose a different service type
- **WHEN** both paths resolve the query and agree on everything except `constraints.serviceType`
- **THEN** `verification.serviceType` and `verification.overall` are `contradicted`

#### Scenario: The AI's request body names a different service type
- **WHEN** both paths resolve the query, the returned top-level `constraints.serviceType` is the deterministic one, and the
  service type in the returned request body is another
- **THEN** `verification.serviceType` and `verification.overall` are `contradicted`

#### Scenario: The AI's answer lacks a copy
- **WHEN** both paths resolve the query, the deterministic request body carries an `expression.iri` and an
  `intentSpecification.specKey`, the other copies agree, and the returned result has no `requestBody.intentSpecification.id`, no
  `requestBody.expression.iri`, no service type in the request body, no `requestBody.intentSpecification.specKey` or no
  `specification.specKey`
- **THEN** the field that copy belongs to is `contradicted`

#### Scenario: The AI's request body lacks a copy
- **WHEN** both paths resolve the query, the top-level fields agree, and the returned request body has no
  `intentSpecification.id`, no service type, or (when the deterministic request body carries an `expression.iri`) no
  `expression.iri`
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
- **THEN** `verification.specification` is `unverified`, because the deterministic path has no value to compare either copy
  with; the disagreement is held by `REQUEST_BODY_INCONSISTENT` instead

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

### Requirement: The contradiction warnings are the service's: an AI-written one never reaches the result
A warning with reason `VERIFICATION_CONTRADICTED`, `VERIFICATION_CONTRADICTED_ADVISORY`, `REQUEST_BODY_INCONSISTENT` or
`OPERATION_DIVERGENCE` in the AI's JSON SHALL be removed before the merge, like every other service-owned reason. Only the service
SHALL add any of them, and only by the rules of this capability and the merge.

#### Scenario: An AI-written hold is removed
- **WHEN** the AI's JSON carries a warning with reason `VERIFICATION_CONTRADICTED` and every field is `verified`
- **THEN** the result carries no `VERIFICATION_CONTRADICTED` warning and its readiness is what the other gates decide

#### Scenario: An AI-written advisory is removed
- **WHEN** the AI's JSON carries a warning with reason `VERIFICATION_CONTRADICTED_ADVISORY` and neither the operation nor the
  location is contradicted
- **THEN** the result carries no `VERIFICATION_CONTRADICTED_ADVISORY`

#### Scenario: An AI-written advisory does not replace the service's
- **WHEN** the AI's JSON carries a warning with reason `VERIFICATION_CONTRADICTED_ADVISORY` and the operation is contradicted
  without the merge's `OPERATION_DIVERGENCE`
- **THEN** the result carries no `VERIFICATION_CONTRADICTED_ADVISORY`, and exactly one `OPERATION_DIVERGENCE`, with the service's
  fixed message, that refuses override

#### Scenario: An AI-written body-inconsistency hold is removed
- **WHEN** the AI's JSON carries a warning with reason `REQUEST_BODY_INCONSISTENT` and its request body carries exactly the
  identity its top level returns
- **THEN** the result carries no `REQUEST_BODY_INCONSISTENT` warning and its readiness is what the other gates decide

## ADDED Requirements

### Requirement: A contradicted specification or service type withholds dispatch; a contradicted operation refuses override; a contradicted location only warns
`verification` SHALL stay optional and additive, with the same shape, values and presence. Whether the specification, the service
type or the location is contradicted SHALL be decided by the same field comparison that builds `verification`. That comparison
runs for every result that went through entity resolution (one that carries or would carry `reasoning`, so not a read, a
destructive operation or the authoring of a specification), whose AI path resolved, and that the dispatch gate treats as
resolved. It covers every copy of the specification and the service type that the returned result carries, the top-level ones
and those in the request body to be dispatched. That holds whether or not the `verification` field could be attached to the
result, and whether or not `resolved` is the boolean `true`. The operation rule below is broader: it does not require `reasoning`.

When the specification or the service type is contradicted, the result SHALL carry one warning with reason
`VERIFICATION_CONTRADICTED`, `code` `VALIDATION_WARNING` and `httpStatus` 200. Its message SHALL name each contradicted field among
these two, and SHALL say that dispatch is withheld and that the request must be re-sent. The warning SHALL withhold dispatch:
`dispatch.ready` SHALL be `false` and no confirmation token SHALL be issued, whatever the other gates decide. The hold SHALL NOT
offer `override:true`.

The operation SHALL be treated as contradicted when all of the following hold:
- the AI path resolved, and the dispatch gate treats the result as resolved;
- the deterministic path classified an operation that is neither absent nor `unknown`;
- the returned `operation.operation` is not that operation.

This SHALL hold whether or not the result carries `reasoning` or `verification`, so a read, a destructive operation and the
authoring of a specification are included. For a result that carries `verification`, it SHALL agree with
`verification.operation`.

A contradicted operation SHALL withhold dispatch with a warning with reason `OPERATION_DIVERGENCE`, `code` `VALIDATION_WARNING` and
`httpStatus` 200, that refuses `override:true`, as an `OPERATION_DIVERGENCE` against a concrete deterministic operation does when
both paths resolve. When the result already carries an `OPERATION_DIVERGENCE` that refuses override, no second one SHALL be
added. The added warning's message SHALL say that the deterministic reading contradicts the operation the result returns, that
dispatch is withheld, and that the request must be re-sent with an explicit operation.

When the location is contradicted, the result SHALL carry one warning with reason `VERIFICATION_CONTRADICTED_ADVISORY`, `code`
`VALIDATION_WARNING` and `httpStatus` 200, naming the location, unless the result already carries `LOCATION_DIVERGENCE`. This
warning SHALL NOT withhold dispatch, and it SHALL NOT be a hold in the dispatch verdict. A contradicted operation SHALL NOT be
named in `VERIFICATION_CONTRADICTED_ADVISORY`.

No message SHALL contain text written by the AI. A field that is `verified` or `unverified` SHALL add no warning. Apart from these
warnings and what they withhold, the rule SHALL NOT change any other field of the result: `guidance`, `reasoning`,
`interpretedQuery`, `originalQuery`, `interpretedQueryVerified`, `requestBody`, or the other warnings and errors.
`RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` SHALL declare `verification` as optional, and `dispatchIntent` SHALL accept a `resolveResult`
that carries the `verification` its `resolveIntent` call returned.

#### Scenario: A contradicted specification withholds dispatch
- **WHEN** both paths resolve the query and agree on everything except the specification id, and no other gating warning is
  computed
- **THEN** `verification.specification` is `contradicted`, the result carries `VERIFICATION_CONTRADICTED` naming the
  specification, `dispatch.ready` is `false` and no confirmation token is issued

#### Scenario: A specification contradicted only in the request body withholds dispatch
- **WHEN** both paths resolve the query, every top-level field agrees with the deterministic reading, the request body's
  `intentSpecification.id`, `intentSpecification.specKey` or `expression.iri` differs from the deterministic one, and no other
  gating warning is computed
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
- **WHEN** both paths resolve the query, the request body's specification id, specKey, IRI and service type agree with the
  deterministic reading, and the top-level `specification.specId`, `specification.specKey` or `constraints.serviceType` differs
  from it
- **THEN** the result carries `VERIFICATION_CONTRADICTED` naming that field and is not dispatch-ready

#### Scenario: Both fields contradicted give one warning
- **WHEN** the specification and the service type are both contradicted, in the top-level fields, in the request body, or one
  in each
- **THEN** the result carries exactly one `VERIFICATION_CONTRADICTED` warning, and it names both fields

#### Scenario: A verified specification and service type add no hold
- **WHEN** both paths resolve the query and agree on the specification id, specKey and IRI and on the service type, in the
  top-level fields and in the request body
- **THEN** the result carries no `VERIFICATION_CONTRADICTED`, and `dispatch.ready` is what the other gates decide

#### Scenario: A result the gate treats as resolved is checked
- **WHEN** the result's `resolved` is a truthy value other than `true`, the AI path resolved, and the specification is
  contradicted
- **THEN** the result carries `VERIFICATION_CONTRADICTED` and is not dispatch-ready

#### Scenario: A contradicted operation already reported adds no warning
- **WHEN** both paths resolve the query, the operations differ, and the result carries the merge's `OPERATION_DIVERGENCE`, which
  refuses override
- **THEN** `verification.operation` is `contradicted`, and the result carries exactly one `OPERATION_DIVERGENCE` and no
  `VERIFICATION_CONTRADICTED_ADVISORY`

#### Scenario: An AI-only contradicted operation refuses override
- **WHEN** the AI path alone resolves `createIntent` with a location, the deterministic classifier found `getIntent`, and the
  result is otherwise held only by `LOCATION_NOT_GROUNDED`
- **THEN** the result carries an `OPERATION_DIVERGENCE` that refuses override and no `VERIFICATION_CONTRADICTED_ADVISORY`,
  `dispatch.ready` is `false`, the dispatch verdict refuses override for `OPERATION_DIVERGENCE`, and `dispatchIntent` refuses
  `override:true` with `HOLD_NOT_OVERRIDABLE` naming it

#### Scenario: A contradicted operation on a domain-ambiguity result refuses override
- **WHEN** the deterministic path flags a domain ambiguity and classified `createIntent`, and the AI path resolves the query to
  another operation, so that the result carries `DOMAIN_AMBIGUITY_DIVERGENCE`
- **THEN** the result also carries an `OPERATION_DIVERGENCE` that refuses override, and `dispatchIntent` refuses `override:true`

#### Scenario: A contradicted read or destructive operation refuses override
- **WHEN** the deterministic path flags a domain ambiguity and classified `createIntent`, and the AI path resolves the query to
  `deleteIntent` with an id, so the result carries no `reasoning`
- **THEN** the result carries an `OPERATION_DIVERGENCE` that refuses override, and `dispatchIntent` refuses `override:true`

#### Scenario: An AI-only operation that matches adds no operation hold
- **WHEN** the AI path alone resolves the query with the operation the deterministic classifier found
- **THEN** no `OPERATION_DIVERGENCE` is added, and the result's holds and overrides are those it had before this change

#### Scenario: No concrete deterministic operation adds no operation hold
- **WHEN** the deterministic classifier found no operation or `unknown`, and the AI path resolves the query
- **THEN** no `OPERATION_DIVERGENCE` is added by this rule

#### Scenario: A contradicted location gets an advisory warning unless already reported
- **WHEN** a result's returned location differs from the deterministic grounded location
- **THEN** it carries `VERIFICATION_CONTRADICTED_ADVISORY` naming the location unless it carries `LOCATION_DIVERGENCE`, and the
  warning does not change `dispatch.ready`

#### Scenario: A verified operation and location add no warning
- **WHEN** the returned operation and location equal the deterministic ones
- **THEN** the result carries no `VERIFICATION_CONTRADICTED_ADVISORY` and no added `OPERATION_DIVERGENCE`

#### Scenario: The hold does not depend on the display step
- **WHEN** the step that attaches `reasoning` and `verification` fails, and the specification is contradicted
- **THEN** the result carries no `verification`, but it still carries `VERIFICATION_CONTRADICTED` and is not dispatch-ready

#### Scenario: A malformed id copy is held, not an error
- **WHEN** both paths resolve the query and the AI's request body carries `intentSpecification` as a value that is not an
  object, `intentSpecification.id`, `intentSpecification.specKey`, `expression.iri` or the body's service type as a value that is
  not a string, or `expression` as a value that is not an object, while the body's `context`, `constraints` and
  `constraints.location` (when present) are objects
- **THEN** the result carries `VERIFICATION_CONTRADICTED` and is not dispatch-ready, and the call does not fail with an internal
  error

#### Scenario: No AI reading, no new warning
- **WHEN** the AI path did not run, failed, or the result is not resolved
- **THEN** the result carries none of these warnings

#### Scenario: Dispatch accepts the field
- **WHEN** a caller passes a `resolveResult` that includes the `verification` returned by `resolveIntent` to `dispatchIntent`
- **THEN** the input is accepted, and the call is processed according to the result's signed verdict

### Requirement: A request body that disagrees with its own top level withholds dispatch when the deterministic reading has no value
For every result the `VERIFICATION_CONTRADICTED` hold compares, the request body to be dispatched SHALL be compared with the
result's own top level, for each field for which the deterministic path has no value. Those results went through entity
resolution, their AI path resolved, and the dispatch gate treats them as resolved. A read, a destructive operation and the
authoring of a specification are not compared: they send no Intent request body. The deterministic path's "no value" is the same
as in the per-field verification: the field is `unverified` there.

- specification:
  - `requestBody.intentSpecification.id` with `specification.specId`;
  - `requestBody.intentSpecification.specKey` with `specification.specKey`;
  - `requestBody.expression.iri` with `specification.expressionIri`.
- service type: `requestBody.expression.expressionValue.context.constraints.serviceType` with `constraints.serviceType`.

A pair SHALL agree only when both copies are the same non-empty string. A missing, empty or non-string copy on either side is a
difference. So is a copy under a parent that is not an object. The comparison itself SHALL NOT throw on any shape of the body or the
top level that reaches it: a malformed copy is a difference, and the result is held rather than failing with an internal error.
This covers a request body that is itself not an object, and an `intentSpecification` or `expression` that is not an object.
Those reach the comparison and are held. An object level inside the body's `expression` that is present but not an object is
outside this rule: `expressionValue`, `context`, `targets`, `constraints`, `constraints.location` or `preferences`. Since #390 such
a level makes the AI answer a failed AI path at ingress, so no part of it is returned, signed or sent.

When either field disagrees, the result SHALL carry one warning with reason `REQUEST_BODY_INCONSISTENT`, `code`
`VALIDATION_WARNING` and `httpStatus` 200. The warning SHALL meet all of the following:
- Its message names each disagreeing field among `specification` and `service type`, says that the request body to be dispatched
  does not carry the identity this result returns, says that dispatch is withheld, and asks for the request to be re-sent naming
  the specification and service type.
- Its message contains no value and no text written by the AI.
- It withholds dispatch: `dispatch.ready` is `false`, no confirmation token is issued, the dispatch verdict carries the hold, and
  the hold refuses `override:true`.

`verification` SHALL be unchanged by this rule: such a field stays `unverified`. A field for which the deterministic path has a
value SHALL NOT be compared by this rule; the per-field verification compares it. The rule SHALL NOT change any other field of the
result.

#### Scenario: An AI-only create whose body names another specification is held
- **WHEN** the AI path alone resolves `createIntent` with a location, its top-level `specification.specId` is `ispec-hss-001` and
  its body's `intentSpecification.id` is `ispec-lb-001`
- **THEN** the result carries `REQUEST_BODY_INCONSISTENT` naming the specification, `verification.specification` is `unverified`,
  `dispatch.ready` is `false`, the dispatch verdict refuses override for `REQUEST_BODY_INCONSISTENT`, and `dispatchIntent` refuses
  the result without `override` (`HOLDS`) and with `override:true` (`HOLD_NOT_OVERRIDABLE`)

#### Scenario: An AI-only conditional write whose body names another service type is held
- **WHEN** the AI path alone resolves `submitExistingDraft` on a `draftId` target, and the service type in its body differs from
  its top-level `constraints.serviceType`
- **THEN** the result carries `REQUEST_BODY_INCONSISTENT` naming the service type, refuses override, and is in the signed verdict

#### Scenario: A domain-ambiguity result whose body disagrees is held
- **WHEN** the deterministic path flags a domain ambiguity, the AI path resolves the query, and its body's
  `intentSpecification.specKey` or `expression.iri` differs from its top-level `specification.specKey` or
  `specification.expressionIri`
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `REQUEST_BODY_INCONSISTENT`, and an override is refused

#### Scenario: A body missing a copy is held
- **WHEN** the AI path alone resolves a write and its request body has no `intentSpecification`, or no service type
- **THEN** the result carries `REQUEST_BODY_INCONSISTENT` naming that field

#### Scenario: A malformed copy is held, not an error
- **WHEN** the AI path alone resolves a write and any of the following holds:
  - its request body is itself not an object, for example the string `"x"`;
  - it carries `intentSpecification` or `expression` as a value that is not an object, for example `intentSpecification: 42` or
    `expression: "x"`;
  - it carries `intentSpecification.id`, `intentSpecification.specKey`, `expression.iri` or the body's service type as a value that
    is not a string;
  - its top-level `specification.specKey` or `specification.expressionIri` is not a string.

  The object levels inside the body's `expression`, when present, are objects.
- **THEN** the result carries `REQUEST_BODY_INCONSISTENT` and is not dispatch-ready, `dispatchIntent` refuses `override:true` with
  `HOLD_NOT_OVERRIDABLE`, and the call does not fail with an internal error

#### Scenario: Agreeing copies keep today's holds
- **WHEN** the AI path alone resolves `createIntent` with a location, and every body copy is the same string as its top-level
  counterpart
- **THEN** the result carries no `REQUEST_BODY_INCONSISTENT`, it is held by `LOCATION_NOT_GROUNDED`, and an override is accepted
  as before

#### Scenario: A field the deterministic path resolved is not compared by this rule
- **WHEN** both paths resolve the query, and the request body's specification id differs from the top level and from the
  deterministic one
- **THEN** the result carries `VERIFICATION_CONTRADICTED` naming the specification and no `REQUEST_BODY_INCONSISTENT`

#### Scenario: No AI reading, no hold
- **WHEN** the AI path did not run, failed, or the result is not resolved
- **THEN** the result carries no `REQUEST_BODY_INCONSISTENT`
