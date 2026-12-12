## MODIFIED Requirements

### Requirement: The contradiction warnings are the service's: an AI-written one never reaches the result
A warning with reason `VERIFICATION_CONTRADICTED`, `VERIFICATION_CONTRADICTED_ADVISORY`, `REQUEST_BODY_INCONSISTENT`,
`SPEC_NOT_IN_CATALOGUE`, `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` or `OPERATION_DIVERGENCE` in the AI's JSON SHALL be removed before
the merge, like every other service-owned reason. Only the service SHALL add any of them, and only by the rules of this capability
and the merge.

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

#### Scenario: An AI-written catalogue hold is removed
- **WHEN** the AI's JSON carries a warning with reason `SPEC_NOT_IN_CATALOGUE` and its specification id, key and IRI are one row
  of the catalogue
- **THEN** the result carries no `SPEC_NOT_IN_CATALOGUE` warning and its readiness is what the other gates decide

#### Scenario: An AI-written service-type-domain hold is removed
- **WHEN** the AI's JSON carries a warning with reason `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` and its service type belongs to the
  domain of the catalogue entry its specification names
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` warning and its readiness is what the other gates decide

## ADDED Requirements

### Requirement: A service type outside the domain of the catalogue entry a result names withholds dispatch when the deterministic reading has no specification
For every result the `SPEC_NOT_IN_CATALOGUE` rule checks, whose deterministic path has no value for the specification and whose
top-level `specification.specId`, `specification.specKey` and `specification.expressionIri` together equal one row of the
specification catalogue, the result's top-level `constraints.serviceType` SHALL belong to the domain of a row those three values
equal. The results are the same ones: they went through entity resolution, their AI path resolved, and the dispatch gate treats
them as resolved. A read, a destructive operation and the authoring of a specification (`replaceDraft` included) are not
checked: they send no Intent request body. The deterministic path's "no value" is the same as in the per-field verification: the
specification is `unverified` there.

A domain SHALL be one group of the knowledge base chunks the deterministic path retrieved for this request, grouped as the
catalogue parse groups them (by the name of each chunk's uri parent directory, lower-cased, or one shared group for a uri with
no directory). A domain's rows SHALL be the specification entries parsed from that group's text. A domain's service types SHALL
be the canonical service types its text declares, plus its configured default service type when it has one. The result's service
type belongs to the domain of a row when at least one domain holds both that row (all three values) and that service type. The
service type matches a domain's only when it is exactly the same string as one of the domain's: no trimming, no change of case,
no alias resolution. A missing, empty or non-string service type is a difference of the check. A row that several domains hold,
or a service type that several domains declare, needs no special case: one domain holding both is enough. The domains SHALL be
those the deterministic path parsed from the knowledge base for this request, every domain and not only the one it selected. The
rule SHALL NOT add a knowledge base call. When a row matched but the per-domain information is not available to the check, the
result is held.

The rule runs only when a row matched. A result whose three values match no row, an empty or absent catalogue included, carries
`SPEC_NOT_IN_CATALOGUE` and never `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, so one result never carries both. A result the
`SPEC_NOT_IN_CATALOGUE` rule does not check, for lack of eligibility, is not checked by this one either.

When a row matched and its service type does not belong to the domain of any row the values equal, the result SHALL carry one
warning with reason `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, `code` `VALIDATION_WARNING` and `httpStatus` 200. The warning SHALL meet
all of the following:
- Its message says that the service type this result returns does not belong to the domain of the specification it names, says
  that dispatch is withheld, and asks for the request to be re-sent naming the specification and service type.
- Its message contains no value and no text written by the AI.
- It withholds dispatch: `dispatch.ready` is `false`, no confirmation token is issued, the dispatch verdict carries the hold, and
  the hold refuses `override:true`.

The check SHALL NOT throw on any shape of the top level that reaches it: a malformed service type is a difference, and the result
is held rather than failing with an internal error. `verification` SHALL be unchanged by this rule: the specification and the
service type stay `unverified`. A result for which the deterministic path has a specification SHALL NOT be checked by this rule;
the per-field verification compares it with that specification. The rule SHALL NOT compare the request body's copies with the
catalogue: whether the body carries the service type its top level returns is the `REQUEST_BODY_INCONSISTENT` rule's, so one
result MAY carry both warnings. The rule SHALL NOT change any other field of the result.

This requirement narrows two scenarios of "A specification that is not one catalogue row withholds dispatch when the
deterministic reading has no specification": "A correct entry of a domain the deterministic path did not select is accepted" and
"A correct catalogue entry keeps today's holds". Both stay true of `SPEC_NOT_IN_CATALOGUE`, which they name. The acceptance they
describe ("accepted", "an override is accepted as before") holds only when the result's service type belongs to that entry's
domain.

#### Scenario: A service type of another domain's row, written the same in both copies, is held
- **WHEN** the deterministic path fails with `LOCATION_NOT_PROVIDED`, and the AI path alone resolves `createIntent` with a
  location, returning the surgical slice's canonical service type and the load balancer's complete catalogue row (id, key and
  IRI), the same in both copies
- **THEN** the result carries `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` beside `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED`, and no `SPEC_NOT_IN_CATALOGUE`, `verification.specification` and `verification.serviceType` are
  `unverified`, `dispatch.ready` is `false`, the dispatch verdict refuses override for `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, and
  `dispatchIntent` refuses the result without `override` (`HOLDS`) and with `override:true` (`HOLD_NOT_OVERRIDABLE`) without
  issuing a token

#### Scenario: A service type no domain declares is held
- **WHEN** the AI path alone resolves `createIntent` with a location and returns a service type that no domain's text declares
  (and that is no domain's default) with the surgical slice's complete catalogue row, the same in both copies
- **THEN** the result carries `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, refuses override and is in the signed verdict

#### Scenario: The service type of the row's own domain is accepted
- **WHEN** the AI path alone resolves `createIntent` with a location the knowledge base does not ground, and returns the
  surgical slice's canonical service type with the surgical slice's complete catalogue row, the same in both copies
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` and no `SPEC_NOT_IN_CATALOGUE`, it is held by
  `LOCATION_NOT_GROUNDED`, and an override is accepted as before

#### Scenario: A row and service type of a domain the deterministic path did not select are accepted
- **WHEN** the deterministic path selected no domain or another one, and the AI path alone resolves `createIntent` with a
  location and returns the load balancer's complete catalogue row with the load balancer's canonical service type, the same in
  both copies
- **THEN** the result carries neither `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` nor `SPEC_NOT_IN_CATALOGUE`

#### Scenario: A service type or a row that several domains hold needs one domain holding both
- **WHEN** two domains declare the same canonical service type, or two domains hold the same catalogue row, and the AI path
  alone resolves `createIntent` returning that row with that service type
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` when at least one domain holds both the row and the service
  type, and carries it when no domain does

#### Scenario: A domain's default service type counts as its service type
- **WHEN** the AI path alone resolves `createIntent` and returns a domain's catalogue row with that domain's configured default
  service type, which is not among the canonical service types its retrieved text declares
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: A service type that differs only in case, whitespace or form is held
- **WHEN** the AI path alone resolves `createIntent` and returns a catalogue row with that domain's canonical service type
  changed in case, with leading or trailing whitespace, or replaced by one of its aliases
- **THEN** the result carries `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: A malformed service type is held, not an error
- **WHEN** the AI path alone resolves a write with a catalogue row and a top-level `constraints.serviceType` that is truthy but
  not a string
- **THEN** the result carries `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` and is not dispatch-ready, `dispatchIntent` refuses
  `override:true` with `HOLD_NOT_OVERRIDABLE`, and the call does not fail with an internal error
- **AND** the check, called on its own with a missing, empty or non-string service type, or a `constraints` that is not an object,
  reports a difference and does not throw (the AI path's ingress drops an answer with a falsy `constraints.serviceType` as
  `INCOMPLETE_AI_RESPONSE` before the check runs, so no handler-level case reaches it with a missing or empty one)

#### Scenario: Missing per-domain information holds a matched row
- **WHEN** the result's specification equals one catalogue row and the check is given no per-domain information
- **THEN** the check reports a difference and the result carries `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: A specification the catalogue does not hold is the other rule's
- **WHEN** the AI path alone resolves `createIntent` and returns a specification id, key and IRI that no catalogue entry has,
  with any service type
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE` and no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: No catalogue rows leave the other rule's hold alone
- **WHEN** the knowledge base returns no chunks to the deterministic path, and the AI path resolves a write
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE` and no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: A domain ambiguity with one candidate's row and service type is accepted, with mixed domains it is held
- **WHEN** the deterministic path flags a domain ambiguity and the AI path resolves `createIntent` returning a row and a service
  type of the same candidate domain
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`
- **AND** when the row is one candidate domain's and the service type another's, the result carries it and refuses override

#### Scenario: A body that disagrees with a correct top level is the body rule's
- **WHEN** the AI path alone resolves `createIntent`, its top-level service type belongs to its catalogue entry's domain, and its
  request body's `constraints.serviceType` is another value
- **THEN** the result carries `REQUEST_BODY_INCONSISTENT` and no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: A result carrying a mismatching service type and a differing body carries both warnings
- **WHEN** the AI path alone resolves `createIntent`, its top-level service type does not belong to its catalogue entry's
  domain, and its request body carries a different service type
- **THEN** the result carries `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` and `REQUEST_BODY_INCONSISTENT`

#### Scenario: Both paths resolved is not checked by this rule
- **WHEN** both paths resolve the query and the AI's service type differs from the deterministic one
- **THEN** the result carries `VERIFICATION_CONTRADICTED` naming the service type and no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: A read, a destructive operation and an authoring result are not checked
- **WHEN** the AI path alone resolves a read, a destructive operation or the authoring of a specification, whatever its service
  type
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: Agreeing answers carry no domain hold
- **WHEN** both paths resolve the query and the AI's answer agrees with the deterministic one in every field
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH` and is dispatch-ready as before

#### Scenario: No AI reading, no hold
- **WHEN** the AI path did not run, failed, or the result is not resolved
- **THEN** the result carries no `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`
