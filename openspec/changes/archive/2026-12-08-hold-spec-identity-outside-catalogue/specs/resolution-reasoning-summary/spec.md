## MODIFIED Requirements

### Requirement: The contradiction warnings are the service's: an AI-written one never reaches the result
A warning with reason `VERIFICATION_CONTRADICTED`, `VERIFICATION_CONTRADICTED_ADVISORY`, `REQUEST_BODY_INCONSISTENT`,
`SPEC_NOT_IN_CATALOGUE` or `OPERATION_DIVERGENCE` in the AI's JSON SHALL be removed before the merge, like every other
service-owned reason. Only the service SHALL add any of them, and only by the rules of this capability and the merge.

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

## ADDED Requirements

### Requirement: A specification that is not one catalogue row withholds dispatch when the deterministic reading has no specification
For every result the `REQUEST_BODY_INCONSISTENT` hold compares, whose deterministic path has no value for the specification, the
result's top-level `specification.specId`, `specification.specKey` and `specification.expressionIri` SHALL together equal one row
of the specification catalogue. Those results went through entity resolution, their AI path resolved, and the dispatch gate
treats them as resolved. A read, a destructive operation and the authoring of a specification are not checked: they send no
Intent request body. The deterministic path's "no value" is the same as in the per-field verification: the specification is
`unverified` there.

A row SHALL be one specification entry the deterministic path's catalogue parse (`SpecCatalogueResolver`) yields from the
knowledge base text it retrieved, that is, its specification id, its `specKey` and its expression IRI. The parse reads every
retrieved chunk, whatever document it comes from and under whatever directory (each chunk is grouped by the name of its uri's
parent directory, and the rows of every group are used), not only `spec-identity-catalogue.md`, so a row is what the knowledge
base holds in that shape; the knowledge base is the service's evidence, and the AI cannot write to it. The result's three values
match a row only when each is exactly the same string as the row's: no trimming, no change of case. A missing, empty or
non-string value, and a set of values taken from different rows, are a difference of the check. (The AI path's ingress already
drops an answer whose `specification.specId` is missing or empty as `INCOMPLETE_AI_RESPONSE`, so through the service a missing
or empty `specId` never reaches the check.) The rows SHALL be those the deterministic path parsed from the knowledge base for this request, from every domain, not
only the domain it selected. The rule SHALL NOT add a knowledge base call. With no rows no single row matches, so the result is
held.

When no single row matches, the result SHALL carry one warning with reason `SPEC_NOT_IN_CATALOGUE`, `code` `VALIDATION_WARNING`
and `httpStatus` 200. The warning SHALL meet all of the following:
- Its message says that the specification this result returns does not match one entry of the specification catalogue, says that
  dispatch is withheld, and asks for the request to be re-sent naming the specification and service type.
- Its message contains no value and no text written by the AI.
- It withholds dispatch: `dispatch.ready` is `false`, no confirmation token is issued, the dispatch verdict carries the hold, and
  the hold refuses `override:true`.

The check SHALL NOT throw on any shape of the top level that reaches it: a malformed value is a difference, and the result is held
rather than failing with an internal error. `verification` SHALL be unchanged by this rule: the specification stays `unverified`.
A result for which the deterministic path has a specification SHALL NOT be checked by this rule; the per-field verification
compares it with that specification. The rule SHALL NOT compare the request body's copies with the catalogue: whether the body
carries the identity its top level returns is the `REQUEST_BODY_INCONSISTENT` rule's, so one result MAY carry both warnings. The
rule SHALL NOT change any other field of the result.

#### Scenario: A mixed-row specification written the same in both copies is held
- **WHEN** the AI path alone resolves `createIntent` with a location, and its top-level `specification` and its request body
  carry the id and IRI of one catalogue entry with the `specKey` of another, the same in both copies
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE` and no `REQUEST_BODY_INCONSISTENT`, `verification.specification` is
  `unverified`, `dispatch.ready` is `false`, the dispatch verdict refuses override for `SPEC_NOT_IN_CATALOGUE`, and
  `dispatchIntent` refuses the result without `override` (`HOLDS`) and with `override:true` (`HOLD_NOT_OVERRIDABLE`)

#### Scenario: A specification the catalogue does not hold is held
- **WHEN** the AI path alone resolves `createIntent` with a location and returns a specification id, key and IRI that no
  catalogue entry has, the same in both copies
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE`, refuses override and is in the signed verdict

#### Scenario: One wrong value among three correct ones is held
- **WHEN** the AI path alone resolves `createIntent` and returns a catalogue entry's id and IRI with its `specKey` changed, or
  its id and `specKey` with its IRI changed, in both copies
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE`

#### Scenario: A correct entry of a domain the deterministic path did not select is accepted
- **WHEN** the deterministic path selected no domain or another one, and the AI path alone resolves `createIntent` with a
  location and returns the id, key and IRI of one entry of a domain's catalogue, the same in both copies
- **THEN** the result carries no `SPEC_NOT_IN_CATALOGUE`

#### Scenario: A correct catalogue entry keeps today's holds
- **WHEN** the AI path alone resolves `createIntent` with a location the knowledge base does not ground, and its specification
  is one catalogue entry, the same in both copies
- **THEN** the result carries no `SPEC_NOT_IN_CATALOGUE`, it is held by `LOCATION_NOT_GROUNDED`, and an override is accepted as
  before

#### Scenario: A malformed top-level specification is held, not an error
- **WHEN** the AI path alone resolves a write and its top-level `specification` has a missing, empty or non-string `specKey` or
  `expressionIri`, or a `specId` that is truthy but not a string
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE` and is not dispatch-ready, `dispatchIntent` refuses `override:true` with
  `HOLD_NOT_OVERRIDABLE`, and the call does not fail with an internal error
- **AND** the check, called on its own with a `specification` that is not an object, or with a missing or empty `specId`, reports a
  difference and does not throw (the AI path's ingress drops such an answer as `INCOMPLETE_AI_RESPONSE` before the check runs, so no
  handler-level case reaches it)

#### Scenario: No catalogue rows hold the result
- **WHEN** the knowledge base returns no chunks to the deterministic path, and the AI path resolves a write
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE` beside `DETERMINISTIC_PATH_FAILED`, and an override is refused

#### Scenario: A body that disagrees with a correct top level is the body rule's
- **WHEN** the AI path alone resolves `createIntent`, its top-level specification is one catalogue entry, and its request body's
  `intentSpecification.specKey` is another entry's
- **THEN** the result carries `REQUEST_BODY_INCONSISTENT` and no `SPEC_NOT_IN_CATALOGUE`

#### Scenario: Both paths resolved is not checked by this rule
- **WHEN** both paths resolve the query and the AI's specification differs from the deterministic one
- **THEN** the result carries `VERIFICATION_CONTRADICTED` naming the specification and no `SPEC_NOT_IN_CATALOGUE`

#### Scenario: Agreeing answers carry no catalogue hold
- **WHEN** both paths resolve the query and the AI's answer agrees with the deterministic one in every field
- **THEN** the result carries no `SPEC_NOT_IN_CATALOGUE` and is dispatch-ready as before

#### Scenario: No AI reading, no hold
- **WHEN** the AI path did not run, failed, or the result is not resolved
- **THEN** the result carries no `SPEC_NOT_IN_CATALOGUE`
