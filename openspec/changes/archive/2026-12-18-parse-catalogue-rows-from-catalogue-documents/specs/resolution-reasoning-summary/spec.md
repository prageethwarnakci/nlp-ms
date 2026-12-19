## ADDED Requirements

### Requirement: Catalogue rows are read only from documents named spec-identity-catalogue.md
A specification catalogue row SHALL be read only from a retrieved chunk whose uri's last `/`-separated part is exactly
`spec-identity-catalogue.md`, under any directory; `\` in a uri counts as `/`. The match SHALL NOT fold case or strip a query
string or fragment. This SHALL hold for every reading of a row: the one that resolves a specification and supplies the rows the
catalogue holds compare against, and the one that picks a domain from the Query Patterns column. A table line of the catalogue's
shape in any other document SHALL NOT resolve a specification, pick a domain or count as a catalogue row. The domain of a row
SHALL still be named by the parent directory of its document's uri. Other content read from the knowledge base (authoring
templates, service types, locations, defaults) is not restricted by this requirement. The name is not access control: whoever
can write to the knowledge base can write a document of that name.

#### Scenario: A row in another document is not a row
- **WHEN** a retrieved document named `ops-notes.md` holds a catalogue-shaped line, in the directory of a domain or in any other
- **THEN** the deterministic path resolves no specification from it and it is not among the rows the catalogue holds compare against

#### Scenario: An AI answer naming a row of another document is held
- **WHEN** the AI path alone resolves `createIntent` with a location, and its specification is the id, key and IRI of a line held
  only by a document that is not named `spec-identity-catalogue.md`
- **THEN** the result carries `SPEC_NOT_IN_CATALOGUE` and `dispatchIntent` refuses `override:true`

#### Scenario: A row in a catalogue document of any directory is a row
- **WHEN** a retrieved document whose uri ends `/spec-identity-catalogue.md`, under any directory, holds a catalogue row
- **THEN** that row is a catalogue row of the directory's domain

#### Scenario: A query pattern in another document picks no domain
- **WHEN** the intent matches a Query Patterns cell of a table line held only by a document of another name, and a longer part of
  the intent than any catalogue row's pattern does
- **THEN** the domain is picked as if that line were not there

#### Scenario: A name that only resembles the catalogue's
- **WHEN** a uri ends `old-spec-identity-catalogue.md`, `Spec-Identity-Catalogue.md`, `spec-identity-catalogue.md.bak` or
  `spec-identity-catalogue.md?ref=main`, or has `spec-identity-catalogue.md` as a directory only
- **THEN** no row is read from that document

## MODIFIED Requirements

### Requirement: A specification that is not one catalogue row withholds dispatch when the deterministic reading has no specification
For every result the `REQUEST_BODY_INCONSISTENT` hold compares, whose deterministic path has no value for the specification, the
result's top-level `specification.specId`, `specification.specKey` and `specification.expressionIri` SHALL together equal one row
of the specification catalogue. Those results went through entity resolution, their AI path resolved, and the dispatch gate
treats them as resolved. A read, a destructive operation and the authoring of a specification (`replaceDraft` included) are not checked: they send no
Intent request body. The deterministic path's "no value" is the same as in the per-field verification: the specification is
`unverified` there.

A row SHALL be one specification entry the deterministic path's catalogue parse (`SpecCatalogueResolver`) yields from the
knowledge base text it retrieved, that is, its specification id, its `specKey` and its expression IRI. The parse reads rows
only from the documents "Catalogue rows are read only from documents named spec-identity-catalogue.md" names, so a row is what
such a document holds in that shape; the knowledge base is the service's evidence, and the AI cannot write to it. The result's three values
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

#### Scenario: A correct entry of a domain the deterministic path did not select is accepted when the service type belongs to that entry's domain
- **WHEN** the deterministic path selected no domain or another one, and the AI path alone resolves `createIntent` with a
  location and returns the id, key and IRI of one entry of a domain's catalogue, the same in both copies, with a service type
  that belongs to that entry's domain
- **THEN** the result carries neither `SPEC_NOT_IN_CATALOGUE` nor `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`

#### Scenario: A correct catalogue entry keeps today's holds
- **WHEN** the AI path alone resolves `createIntent` with a location the knowledge base does not ground, and its specification
  is one catalogue entry, the same in both copies, with a service type that belongs to that entry's domain
- **THEN** the result carries neither `SPEC_NOT_IN_CATALOGUE` nor `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, it is held by
  `LOCATION_NOT_GROUNDED`, and an override is accepted as before when the service type belongs to that entry's domain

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
no directory). A domain's rows SHALL be the specification entries parsed from the text of that group's catalogue documents, the
ones "Catalogue rows are read only from documents named spec-identity-catalogue.md" names. A domain's service types SHALL
be the canonical service types the whole group's text declares, plus its configured default service type when it has one. The result's service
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
deterministic reading has no specification": "A correct entry of a domain the deterministic path did not select is accepted when
the service type belongs to that entry's domain" and "A correct catalogue entry keeps today's holds". Both stay true of
`SPEC_NOT_IN_CATALOGUE`, which they name, and both now state that the acceptance they describe ("accepted", "an override is
accepted as before") holds only when the result's service type belongs to that entry's domain.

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
