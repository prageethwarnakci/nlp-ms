## MODIFIED Requirements

### Requirement: A deterministic path that resolved only part of the query is named in a warning
When the result is resolved, the deterministic result for the query as received is resolved, and
`reasoning.deterministic` is `FAILED` (at least one of: `reasoning.operation` is `DIVERGED`,
`reasoning.serviceType` is `UNMATCHED`, `reasoning.location` is not `GROUNDED`), the result SHALL include
a warning with `code` `VALIDATION_WARNING`, `reason` `DETERMINISTIC_PATH_PARTIAL` and `httpStatus` 200. The
`message` SHALL state that the deterministic path only partly resolved the query, SHALL give the
`reasoning` statuses for operation, service type and location, and SHALL say that the deterministic path
did not confirm the result on its own. It SHALL contain no text from the query as received and no text from
the AI's output, and it SHALL NOT say that dispatch is withheld. The warning SHALL NOT withhold dispatch
and SHALL NOT change any other field: `dispatch.ready`, the confirmation token, `guidance`, and every other
warning, in content and in relative order, SHALL be the same as without it. The warning SHALL be omitted
when the service's own `DETERMINISTIC_PATH_FAILED` warning is present (an AI-written warning with that
reason is dropped and does not count), when `reasoning.deterministic` is `SUCCESS`, when the result is not
resolved, and when the result carries no `reasoning`. The reason is owned by the service: a warning with
reason `DETERMINISTIC_PATH_PARTIAL` that the AI writes SHALL NOT reach the result, whatever its message, so
the result carries this reason only when the service adds it under the rule above, and at most once. The
AI's warnings under the other reasons the service owns are dropped as well, as the requirement "A warning
the AI writes under a reason the service computes never reaches the result" says; the AI's warnings with
every other reason are not affected by this requirement. No existing warning reason is removed, renamed or
reworded.

#### Scenario: A location with no knowledge-base alias
- **WHEN** the query is `create lb in sydni`, the AI path resolves it, and the deterministic path resolves
  the operation and the service type but cannot verify the location against knowledge-base aliases
- **THEN** the result's warnings include `DETERMINISTIC_PATH_PARTIAL`, whose message gives operation
  `MATCHED`, service type `MATCHED` and location `NOT_GROUNDED`, and `dispatch.ready` is `false` exactly as
  it is without the new warning

#### Scenario: A query with a mistyped verb
- **WHEN** the query is `crat lb in melb`, and the deterministic path resolves it with a different
  operation and an unverified location
- **THEN** the result's warnings include `DETERMINISTIC_PATH_PARTIAL` in addition to the warnings it
  carries today, none of which is removed or changed

#### Scenario: A query the deterministic path fully resolves
- **WHEN** the query is `create lb in sydney` and `reasoning.deterministic` is `SUCCESS`
- **THEN** the result has no `DETERMINISTIC_PATH_PARTIAL` warning

#### Scenario: The deterministic path resolved nothing
- **WHEN** the AI path resolves the query and the deterministic result is unresolved, so
  `DETERMINISTIC_PATH_FAILED` is present
- **THEN** the result has no `DETERMINISTIC_PATH_PARTIAL` warning, and `DETERMINISTIC_PATH_FAILED` appears
  exactly once

#### Scenario: A forged DETERMINISTIC_PATH_FAILED does not stand in for the real one
- **WHEN** the deterministic path resolved the query only in part, so the service adds no
  `DETERMINISTIC_PATH_FAILED`, and the AI's output contains a warning with that reason
- **THEN** the AI's warning is dropped, and the result carries the service's own
  `DETERMINISTIC_PATH_PARTIAL` warning

#### Scenario: The AI path did not run
- **WHEN** no AI provider is available and the deterministic path resolves the query with an unverified
  location
- **THEN** `reasoning.semanticAi` is `SKIPPED` and the result's warnings include
  `DETERMINISTIC_PATH_PARTIAL`

#### Scenario: A result that is not resolved
- **WHEN** the result is not resolved
- **THEN** it has no `DETERMINISTIC_PATH_PARTIAL` warning

#### Scenario: A result with no reasoning block
- **WHEN** the intent is a read operation, a destructive operation, a specification-authoring operation (`createSpecification`, `authorSpecDraft` or `replaceDraft`),
  or a missing or too-short query, so the result carries no `reasoning`
- **THEN** it has no `DETERMINISTIC_PATH_PARTIAL` warning

#### Scenario: The warning does not change the dispatch decision
- **WHEN** a result carries `DETERMINISTIC_PATH_PARTIAL`
- **THEN** `dispatch.ready` and the confirmation token are exactly what the existing dispatch gate gives
  from the other warnings alone, and `DETERMINISTIC_PATH_PARTIAL` is not among the reasons that withhold
  dispatch

#### Scenario: A warning the AI writes with this reason never reaches the caller
- **WHEN** the AI's JSON contains a warning with reason `DETERMINISTIC_PATH_PARTIAL` and any message,
  for a query on which the rule above applies
- **THEN** the result carries exactly one `DETERMINISTIC_PATH_PARTIAL` warning, it is the service's own
  with the message the service builds, and no text of the AI's entry appears anywhere in the result

#### Scenario: A forged warning is dropped even when the rule does not apply
- **WHEN** the AI's JSON contains a warning with reason `DETERMINISTIC_PATH_PARTIAL` and the rule above
  does not apply (for example `create lb in sydney`, where every status is matched or grounded)
- **THEN** the result carries no `DETERMINISTIC_PATH_PARTIAL` warning, and the AI's warnings with reasons
  the AI legitimately writes are returned exactly as they are without this requirement

#### Scenario: Dropping a forged warning logs no text
- **WHEN** the service drops an AI-written warning with reason `DETERMINISTIC_PATH_PARTIAL`
- **THEN** any log line about it carries a count and the reason name, and no part of the dropped entry

#### Scenario: The message carries no query text
- **WHEN** the query contains a double quotation mark, markup, or instruction-like text
- **THEN** the `DETERMINISTIC_PATH_PARTIAL` message is the same text it would be for any query with the
  same three statuses

### Requirement: The result reports which resolution paths succeeded
The `resolveIntent` result SHALL include a `reasoning` object whenever the intent went through entity
resolution, and SHALL omit it for results that carry none: a read or destructive operation, a
specification-authoring operation (`createSpecification`, `authorSpecDraft` or `replaceDraft`), a request no operation performs (a delete that names a report or a
specification, which the deterministic classifier reads as `unknown` with `reason: "unsupported"`), and a
missing or too-short query. `reasoning` SHALL be set by the
service from the outcome of the paths and SHALL NOT be taken from the AI's output. In this requirement
the deterministic result is the result of the deterministic path run on the query as received, whether
or not the AI path ran. `reasoning` SHALL contain:

- `semanticAi`: `SKIPPED` when the AI path did not run because no AI provider is available; `FAILED`
  when the AI path ran but failed or returned an unresolved result; otherwise `SUCCESS`. `SUCCESS` means
  the AI path returned a usable result, not that the result was verified.
- `operation`: omitted when the returned result has no operation. Otherwise `MATCHED` when the returned
  operation is the operation the deterministic result classified from the query and that operation is a
  determined one, and `DIVERGED` otherwise: when the returned operation differs, when the deterministic
  result has no operation, and when it classified the query as `unknown` because it found no verb.
- `serviceType`: `MATCHED` when the deterministic result matched a knowledge base service type for the
  query, by an exact or a partial alias, and `UNMATCHED` otherwise, including when the deterministic path stopped before establishing
  one. `UNMATCHED` means not established by the deterministic result, not that no such service exists.
- `location`: `GROUNDED` when the deterministic result verified the location against knowledge base
  aliases; `NOT_GROUNDED` when it resolved a named location without verifying it; `ABSENT` when the query
  names no location. When the deterministic path stopped before establishing a location status, the
  value is `ABSENT` if the query names no location and `NOT_GROUNDED` if it names one.
- `deterministic`: describes the query as received. `SUCCESS` only when the deterministic result is
  resolved, `operation` is `MATCHED`, `serviceType` is `MATCHED` and `location` is `GROUNDED`;
  `FAILED` otherwise.

The values SHALL be the same whichever path produced the returned result, including when the
post-resolution location check replaces an unresolved result with a deterministic one.

#### Scenario: A query only the AI path can resolve
- **WHEN** the query is `crat lb in melb`, and the AI path returns a usable result while the
  deterministic path does not agree on the operation and cannot verify the location
- **THEN** `reasoning.semanticAi` is `SUCCESS`, `reasoning.deterministic` is `FAILED`,
  `reasoning.operation` is `DIVERGED` and `reasoning.location` is `NOT_GROUNDED`

#### Scenario: A correctly typed query succeeds on both paths
- **WHEN** the query is `create lb in sydney`
- **THEN** `reasoning.semanticAi` is `SUCCESS`, `reasoning.deterministic` is `SUCCESS`,
  `reasoning.operation` is `MATCHED`, `reasoning.serviceType` is `MATCHED` and `reasoning.location` is
  `GROUNDED`

#### Scenario: The AI path is unavailable and the deterministic path resolves
- **WHEN** no AI provider is available and the deterministic path resolves `create lb in sydney`
- **THEN** `reasoning.semanticAi` is `SKIPPED`, `reasoning.deterministic` is `SUCCESS`,
  `reasoning.operation` is `MATCHED`, `reasoning.serviceType` is `MATCHED` and `reasoning.location` is
  `GROUNDED`

#### Scenario: The AI path fails and the deterministic path resolves
- **WHEN** the AI path rejects, returns a failed result, or returns an unresolved result, and the
  deterministic path resolves `create lb in sydney`, so the result falls back to the deterministic path
- **THEN** `reasoning.semanticAi` is `FAILED`, `reasoning.deterministic` is `SUCCESS` and
  `reasoning.operation` is `MATCHED`

#### Scenario: The AI path resolves and the deterministic path does not
- **WHEN** the AI path returns a resolved result and the deterministic result is unresolved
- **THEN** `reasoning.semanticAi` is `SUCCESS`, `reasoning.deterministic` is `FAILED`, and
  `reasoning.operation` is `MATCHED` if the returned operation is the one the deterministic result
  classified and `DIVERGED` if it is not

#### Scenario: The deterministic path stops before establishing entity confidence
- **WHEN** the deterministic result is unresolved because no location was provided, because no
  specification matched, or because the knowledge base returned nothing
- **THEN** `reasoning.serviceType` is `UNMATCHED`, `reasoning.location` is `ABSENT` if the query names
  no location and `NOT_GROUNDED` if it names one, and `reasoning.deterministic` is `FAILED`

#### Scenario: Neither path resolves
- **WHEN** both the AI path and the deterministic path are unresolved
- **THEN** `reasoning.semanticAi` is `FAILED`, `reasoning.deterministic` is `FAILED`, and the part
  statuses follow the same rules as above

#### Scenario: A rescued location reports the final result
- **WHEN** the AI result is unresolved on confidence with no location, the query does name a location,
  and the post-resolution location check replaces that result with the deterministic one
- **THEN** `reasoning.semanticAi` is `FAILED` and every other status describes the replacing result

#### Scenario: The deterministic path finds no verb
- **WHEN** the query is `crat lb in melb`, the deterministic result classified it as `unknown`, and the
  returned result is that deterministic result because the AI path did not run or failed
- **THEN** `reasoning.operation` is `DIVERGED`, not `MATCHED`, and `reasoning.deterministic` is `FAILED`

#### Scenario: A partial alias still counts as a matched service type
- **WHEN** the deterministic result matched the service type by a partial alias, for example `create lbs
  in sydney`
- **THEN** `reasoning.serviceType` is `MATCHED`

#### Scenario: No operation on the returned result
- **WHEN** the returned result carries no operation
- **THEN** `reasoning` has no `operation` and `reasoning.deterministic` is `FAILED`

#### Scenario: A specification-authoring or read operation has no reasoning block
- **WHEN** the operation is a read, a destructive operation, or the authoring of a specification (`createSpecification`, `authorSpecDraft` or `replaceDraft`)
- **THEN** the result has no `reasoning`

#### Scenario: The replacement of a specification draft has no reasoning block
- **WHEN** the operation is `replaceDraft` (the replacement of the body of a specification draft)
- **THEN** the result has no `reasoning`, no `verification` and none of the identity holds (`VERIFICATION_CONTRADICTED`, `REQUEST_BODY_INCONSISTENT` and `SPEC_NOT_IN_CATALOGUE`), as for the other authoring of a specification

#### Scenario: A request no operation performs has no reasoning block
- **WHEN** the query is "delete report rep-2 of intent int-1", with or without an AI provider
- **THEN** the result has no `reasoning`

### Requirement: A read or destructive result is recognised by the catalogue class of its operation
The service SHALL decide that a result carries no `reasoning` because its operation is a read or a destructive one by the
class the operation catalogue gives that operation, and SHALL NOT decide it by the `operationClass` label on the returned
operation. Only for an operation the catalogue does not hold SHALL the label decide. The authoring of a specification (`createSpecification`, `authorSpecDraft` and `replaceDraft`) SHALL
still be recognised by the operation name. A result with no `reasoning` SHALL carry no `DETERMINISTIC_PATH_PARTIAL` warning,
as before. For a result whose label is the catalogue class of its operation, which is every result the classifier produces and
every AI answer written as the prompt asks, the `reasoning` and the warnings SHALL be unchanged.

#### Scenario: A destructive operation whose class label is broken has no reasoning
- **WHEN** the AI's operation is `deleteIntent` with an `operationClass` that is missing, of the wrong type, `null` or outside the
  vocabulary, so the service keeps the object with the class `unknown`, and the deterministic path classified a read
- **THEN** the result has no `reasoning` and no `DETERMINISTIC_PATH_PARTIAL` warning, as for the same answer with the class
  `destructive`; its `OPERATION_DIVERGENCE` warning and its dispatch decision are unchanged

#### Scenario: A read operation labelled with a wrong class has no reasoning
- **WHEN** the returned operation is a catalogue read, for example `listIntents`, and its label is `unknown` or `create`
- **THEN** the result has no `reasoning`

#### Scenario: A write labelled read has reasoning
- **WHEN** the returned operation is a catalogue write, for example `createIntent`, and its label is `read`
- **THEN** the result has a `reasoning` block, built as for any write

#### Scenario: An operation the catalogue does not hold falls back to the label
- **WHEN** the returned operation is `unknown`, or another name the catalogue does not hold
- **THEN** the result has no `reasoning` if its label is `read` or `destructive`, and has one otherwise, as before

#### Scenario: An honest result is unchanged for every catalogued operation
- **WHEN** the returned operation is any catalogued operation with its catalogue class as the label
- **THEN** the result has a `reasoning` block exactly when the class is neither `read` nor
  `destructive` and the operation is none of `createSpecification`, `authorSpecDraft` and `replaceDraft`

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
destructive operation, the authoring of a specification (`replaceDraft` included), a missing or too-short query). `interpretedQueryVerified` SHALL keep its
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

### Requirement: A contradicted specification or service type withholds dispatch; a contradicted operation refuses override; a contradicted location only warns
`verification` SHALL stay optional and additive, with the same shape, values and presence. Whether the specification, the service
type or the location is contradicted SHALL be decided by the same field comparison that builds `verification`. That comparison
runs for every result that went through entity resolution (one that carries or would carry `reasoning`, so not a read, a
destructive operation or the authoring of a specification, `replaceDraft` included), whose AI path resolved, and that the dispatch gate treats as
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
authoring of a specification (`replaceDraft` included) are not compared: they send no Intent request body. The deterministic path's "no value" is the same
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

### Requirement: A specification that is not one catalogue row withholds dispatch when the deterministic reading has no specification
For every result the `REQUEST_BODY_INCONSISTENT` hold compares, whose deterministic path has no value for the specification, the
result's top-level `specification.specId`, `specification.specKey` and `specification.expressionIri` SHALL together equal one row
of the specification catalogue. Those results went through entity resolution, their AI path resolved, and the dispatch gate
treats them as resolved. A read, a destructive operation and the authoring of a specification (`replaceDraft` included) are not checked: they send no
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
