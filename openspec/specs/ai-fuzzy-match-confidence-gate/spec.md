# ai-fuzzy-match-confidence-gate Specification

## Purpose
Defines when `resolveIntent`'s AI path resolves an intent whose service type or
location is recognised only because the AI semantically reasoned a misspelled
value to it (a fuzzy match, entity confidence 0.85), when it must still refuse,
and that a write resolved by the AI path alone stays dispatch-gated whatever the
AI put in its own output. Removes
the intermittent refusal of unambiguous typo'd intents. The AI-only gate is
decided by which path produced the result, so an empty location, a
model-supplied grounding status or an AI-claimed read or destructive operation
class no longer lets such a write through. It also covers the warnings that flag
a semantically reasoned resolution and state that a dispatch is withheld, when a
result is dispatch-ready, the result the post-resolution location check returns
(also when the deterministic path alone produces the result, and when the AI's
location is empty), the read exemption from the completeness check, and the
values that relax or fill a check, which are the service's and never the AI's:
the operation class and scope from the catalogue, the grounding status from the
deterministic path, the target id read under every key the dispatcher reads and
the request body of a spec-draft activation.
Created by change `fix-ai-typo-confidence-gate`; extended by changes
`harden-ai-only-dispatch-gate`,
`rename-typo-warning-to-ai-semantically-reasoned`,
`clarify-location-gate-warning-messages`,
`state-dispatch-withheld-in-gating-warnings`,
`location-gate-rescue-keeps-merge-warnings`,
`fail-closed-dispatch-gate-on-unresolved-result`,
`ai-only-hold-requires-matching-operation`,
`audit-accepted-dispatch-overrides`,
`own-ai-claimed-fields-in-resolve-intent`,
`own-spec-activation-body-in-resolve-intent`,
`catalogue-decides-remaining-label-checks` and
`one-target-id-rule-and-no-ai-location-check`.

## Requirements

### Requirement: Unambiguous fuzzy service-type and location matches resolve
When the AI path recognises the service type and/or the location of an intent
only because it semantically reasoned a misspelling to a term, and that term maps to exactly
one knowledge-base service type, specification and location, the system SHALL
resolve the intent (`resolved: true`) and SHALL NOT fail it with
`CONFIDENCE_TOO_LOW` solely because an entity confidence is below 0.95. The
reported overall `confidence` SHALL remain the lowest of the entity
confidences.

#### Scenario: Typo'd service type and location with one unambiguous match
- **WHEN** the intent `lonch laodbanse in Sydni DC` is resolved and the
  the terms the AI reasoned to map only to the load-balancing service, specification
  `ispec-lb-001` and location `AU-NSW-SYD-DC-001`
- **THEN** the result has `resolved: true`, carries a request body for that
  specification and location, and carries no `CONFIDENCE_TOO_LOW` error

#### Scenario: Repeated resolution of the same typo'd intent is consistent
- **WHEN** the same typo'd, unambiguous intent is resolved repeatedly
- **THEN** it does not alternate between `resolved: true` and a
  `CONFIDENCE_TOO_LOW` failure because of how the entities were scored

#### Scenario: A typo must not switch the domain
- **WHEN** the intent is `surgicle slise in sidny` (a misspelled surgical
  slice request)
- **THEN** the result resolves to the surgical-connectivity service and not to
  any other domain

### Requirement: Not-found, ambiguous or incomplete matches still fail
The system SHALL NOT resolve an intent whose service type or location is not
found (entity confidence 0.0), whose reasoned-to term is ambiguous between more
than one service or domain, or whose specification identity is incomplete
(only one of the specification id and expression IRI found). Every such result
SHALL have `resolved: false` and SHALL NOT be dispatch-ready. An ambiguous
match SHALL additionally set `refinementNeeded: true`, and an
incomplete-specification result SHALL carry a `CONFIDENCE_TOO_LOW` error. Any
error entry present SHALL be in the canonical shape defined by the
`ai-error-entry-shape` capability.

#### Scenario: No recognisable service type
- **WHEN** the intent names no service the knowledge base recognises (for
  example `book me a table in Sydney`)
- **THEN** the result has `resolved: false`, is not dispatch-ready, and any
  `errors` entry it carries is in the canonical shape

#### Scenario: Ambiguous fuzzy match
- **WHEN** a misspelled request could equally refer to more than one service or
  domain that the knowledge base contains (for example `surgicle slise with
  load balncer in Sydney`, which names both the surgical-slice and the
  load-balancer services; or, in a knowledge base that also has the
  fixed-connectivity and mobile-connectivity domains, `conectivity in Sydni`,
  where `enterprise connectivity` and `hospital connectivity` map to different
  services)
- **THEN** the result has `resolved: false` and `refinementNeeded: true`
  rather than selecting one candidate

#### Scenario: Incomplete specification identity
- **WHEN** only one of the specification id and expression IRI is found for
  the resolved service
- **THEN** the result has `resolved: false` with a `CONFIDENCE_TOO_LOW` error

### Requirement: Existing dispatch gating for unverified locations is unchanged
A resolved result whose location is not verified against knowledge-base aliases
SHALL continue to carry `LOCATION_NOT_GROUNDED` and SHALL continue to be not
dispatch-ready until the caller overrides.

#### Scenario: Typo'd location that is not a knowledge-base alias
- **WHEN** an intent resolves with a location that the AI semantically reasoned
  from a misspelling and that is not verified against the knowledge-base aliases
- **THEN** the result carries `LOCATION_NOT_GROUNDED` and `dispatch.ready` is
  false

### Requirement: A semantically reasoned resolution is flagged with a non-gating warning
When an intent resolves because the AI path inferred the intended term for a
misspelled service type or location (a term that was not an exact
knowledge-base alias), the result SHALL include a warning with
`code: "VALIDATION_WARNING"`, `reason: "AI_SEMANTICALLY_REASONED"`, a
human-readable `message` naming the input term(s) and the term(s) the AI
resolved them to (in the form `AI semantically reasoned '<input term>' to
'<resolved term>'.`), and `httpStatus: 200`. The AI writes this warning; it is
informational and is not verified against the knowledge base. This warning
SHALL NOT, on its own, make the result not dispatch-ready; dispatch protection
for a result resolved by the AI path alone comes from the requirement below,
not from this warning. The AI resolution prompt SHALL NOT name the retired
reason `INPUT_TYPO_CORRECTED`.

#### Scenario: A semantically reasoned resolution carries the warning
- **WHEN** an intent resolves only because the AI path inferred the intended
  term for a misspelled service type or location
- **THEN** the result's `warnings` include an `AI_SEMANTICALLY_REASONED` entry
  in the canonical warning shape

#### Scenario: The warning alone does not block dispatch
- **WHEN** a resolved result has an `AI_SEMANTICALLY_REASONED` warning and no
  other dispatch-gating condition (for example a result where the
  deterministic path also resolved the same service and location)
- **THEN** the `AI_SEMANTICALLY_REASONED` warning does not set
  `dispatch.ready` to false

#### Scenario: The prompt names the new reason and not the retired one
- **WHEN** the AI resolution prompt is rendered
- **THEN** it instructs the AI to emit `AI_SEMANTICALLY_REASONED` for this case
  and does not contain the text `INPUT_TYPO_CORRECTED`

### Requirement: An unverified-location warning states that dispatch is withheld
The `message` of the `LOCATION_NOT_GROUNDED` warning SHALL say that the resolved
location could not be verified deterministically against knowledge base aliases, SHALL
say that dispatch is withheld, and SHALL tell the caller to confirm the location and then
use `override:true` if the operation allows an override (the dispatch layer rejects an
override for an unresolved or ambiguous operation). It SHALL NOT call the non-AI path "regex" and SHALL NOT attribute
the resolution to the AI: the warning is raised for any resolved write whose location is
not grounded, whichever path or paths produced it (the AI step, when there was one, is
reported by `AI_SEMANTICALLY_REASONED`). Only the wording changes: the warning keeps its
`code`, `reason` and `httpStatus`, is emitted under the same conditions, carries the same
interpolated location id, and gates dispatch exactly as before (the dispatch gate reads
`reason`, not `message`).

#### Scenario: Message text for an unverified location
- **WHEN** a resolved write has a non-empty location id that is not verified against the
  knowledge base aliases
- **THEN** the `LOCATION_NOT_GROUNDED` warning's `message` is
  `Location "<location id>" was resolved but could not be verified deterministically against knowledge base aliases. Dispatch is withheld. Confirm the location, then use override:true to dispatch if the operation allows an override.`

#### Scenario: The message names neither regex nor the AI
- **WHEN** a `LOCATION_NOT_GROUNDED` warning is emitted, whether the location came from
  the AI path, from the deterministic path or from both agreeing
- **THEN** its `message` contains the word "deterministically", does not contain the word
  "regex" in any letter case, and does not contain the word "AI"

#### Scenario: Reason, code and gating are unchanged
- **WHEN** a result carries `LOCATION_NOT_GROUNDED`
- **THEN** the warning's `code` is `VALIDATION_WARNING`, its `httpStatus` is `200` and its
  `reason` is `LOCATION_NOT_GROUNDED`
- **AND** `dispatch.ready` is false and no confirmation token is issued, exactly as
  before the wording change

### Requirement: A result is dispatch-ready only when it is resolved and unambiguous, by the catalogue's class
A result SHALL be dispatch-ready (`dispatch.ready: true`) only when every one of
the following holds, for every operation class including `read` and `destructive`:
it is `resolved`; it is not `refinementNeeded`; it is not `ambiguous`; its
operation is in scope, both by the `inScope` the result carries and by the
operation catalogue's `x-in-scope` for the named operation, and explicitly
defined (`reason: "defined"`); its operation
is in the operation catalogue with a safety class of `create`, `conditional`,
`read` or `destructive`; the `operationClass` that the result carries equals that
catalogue class; and it carries no dispatch-gating warning. The flags SHALL be
tested for truthiness, so a truthy value that is not a boolean counts. The class
that decides whether a confirmation token is issued SHALL be the catalogue's class
of the named operation and never the `operationClass` the result carries: only a
catalogue `read` is dispatch-ready without a token, and every other dispatch-ready
result carries a signed confirmation token and a confirmation body. An operation
that the operation catalogue does not contain, including the `unknown` sentinel,
SHALL NOT be dispatch-ready. A result that is not dispatch-ready SHALL carry
`dispatch.ready: false`, no confirmation token and no confirmation body, and
`dispatchIntent` SHALL refuse it without `override:true` and send no request. The
requirement only withholds: it SHALL NOT make a result dispatch-ready that was not,
and SHALL NOT change whether a dispatch-ready result carries a token. `reason`
and the dispatch-gating warnings SHALL be evaluated as before. The `inScope` the
result carries is a label the AI can write, so it SHALL only withhold: a result
labelled out of scope is withheld whatever the catalogue says, and a result
labelled in scope is withheld when the catalogue holds its operation out of
scope. A result withheld because the catalogue holds its operation out of scope
SHALL be logged once as a structured info entry that carries only the request
identifier and the operation (the catalogue's operation identifier), and
nothing else about it changes: it gets no `withheld` reason and the same
`dispatch` as before. A result labelled out of scope is withheld before the
catalogue is read and is not logged, as before. The overall `confidence` a
result carries SHALL NOT decide whether it is dispatch-ready: on a result the
AI path resolved it is the AI's own number or one the service derives from the
entity numbers, and readiness comes from the conditions above and the
deterministic corroboration the dispatch-gating warnings stand for. When the requirement withholds a result that
would otherwise be eligible, the decision SHALL be logged once as a structured
entry that carries only the request identifier, one of the fixed reasons
`RESULT_NOT_SETTLED`, `OPERATION_CLASS_MISMATCH` or `OPERATION_NOT_CATALOGUED`, the
catalogue class (or `absent`) and the three flags, and never the query, a target id,
an operation name, a class label supplied by the result, a message or any text the
AI wrote.

#### Scenario: An unresolved destructive AI answer is withheld
- **WHEN** the AI path returns `resolved: false` with a complete `deleteIntent`
  operation (`operationClass: "destructive"`, `inScope: true`, `reason: "defined"`)
  and a target id the user never typed, and the deterministic path also fails
  (the text has no delete verb)
- **THEN** the result has `resolved: false`, `dispatch.ready` is false, and it
  carries no confirmation token and no confirmation body

#### Scenario: A text with both a create and a delete verb is withheld the same way
- **WHEN** the same AI answer is returned for a text that has both a create verb
  and a delete verb and the deterministic path fails
- **THEN** `dispatch.ready` is false with no confirmation token, whether the AI's
  `errors` is empty or carries a non-infrastructure reason

#### Scenario: An ambiguous or refinement-needing AI answer is withheld
- **WHEN** the AI path returns `resolved: false` with `ambiguous: true`, or with
  `refinementNeeded: true`, and a complete read or destructive operation, and the
  deterministic path does not resolve
- **THEN** `dispatch.ready` is false with no confirmation token

#### Scenario: An unresolved read is withheld
- **WHEN** the AI path returns `resolved: false` with a complete `getIntent`
  operation and a target id the user never typed, and the deterministic path fails
- **THEN** `dispatch.ready` is false

#### Scenario: A create labelled destructive is withheld
- **WHEN** the AI path returns `resolved: false` with a `createIntent` operation
  whose `operationClass` is `destructive` and an AI-written `requestBody`
- **THEN** `dispatch.ready` is false, no confirmation token is issued and the
  request body is not signed

#### Scenario: A result that contradicts itself is withheld
- **WHEN** the AI answer carries `resolved: true` together with
  `refinementNeeded: true` for a read or destructive operation, even when the
  deterministic path resolved the same operation
- **THEN** `dispatch.ready` is false with no confirmation token

#### Scenario: A class label that disagrees with the catalogue is withheld
- **WHEN** an AI-only resolved result names `deleteIntent`, or `createIntent`, with
  an `operationClass` of `read` (or `destructive` for the create), and the
  deterministic classification of the text is `read`
- **THEN** `dispatch.ready` is false with no confirmation token, because the
  label differs from the catalogue class of the named operation

#### Scenario: A scope label the catalogue does not confirm is withheld
- **WHEN** the operation catalogue holds `getIntent` out of scope, and an AI-only
  resolved result names `getIntent` with no target id, `reason: "defined"` and
  `inScope: true`, and the deterministic classification is the same `getIntent`
- **THEN** `dispatch.ready` is false, as for the same answer with `inScope: false`

#### Scenario: A withhold by the catalogue's scope is logged once
- **WHEN** the operation catalogue holds `getIntent` out of scope, and an
  AI-only resolved result names `getIntent` with `inScope: true`
- **THEN** `dispatch.ready` is false, exactly one info entry is logged with the
  request identifier and the operation `getIntent` and nothing else, and the
  result carries no `withheld` reason

#### Scenario: A result labelled out of scope is not logged for scope
- **WHEN** a result carries `inScope: false`, whether the AI wrote it or the
  deterministic path copied it from the catalogue
- **THEN** it is withheld and no scope entry is logged

#### Scenario: A low AI confidence on a ready result does not withhold it
- **WHEN** both paths resolve `create surgical slice in Sydney` to the same
  grounded location and the AI's entity numbers are 1, 0.7 and 1
- **THEN** the result's `confidence` is 0.7, `dispatch.ready` is true with a
  confirmation token, and the warnings and dispatch decision are those of the
  same answer with entity numbers of 1

#### Scenario: A result labelled out of scope is still withheld
- **WHEN** a resolved and settled `getIntent` result carries `inScope: false` and
  the catalogue holds `getIntent` in scope
- **THEN** the result is not dispatchable

#### Scenario: An operation the catalogue does not contain is never dispatch-ready
- **WHEN** a resolved result names an operation that is not in the catalogue and
  labels it `read` or `destructive`
- **THEN** `dispatch.ready` is false

#### Scenario: A withheld result is refused by dispatchIntent
- **WHEN** a result withheld as unresolved is passed to `dispatchIntent` without
  `override`, with or without a confirmation token the caller made up
- **THEN** the call is refused with `DISPATCH_NOT_READY` and no request is sent to
  IC-MS or ID-MS

#### Scenario: A regex-only delete with an id stays dispatch-ready
- **WHEN** the deterministic path alone resolves `delete intent int-777`
- **THEN** the result is `resolved`, `dispatch.ready` is true and it carries a
  signed confirmation token over a `DELETE` confirmation body for that id

#### Scenario: A regex-only get with an id stays dispatch-ready
- **WHEN** the deterministic path alone resolves `get intent int-777`
- **THEN** the result is `resolved`, `dispatch.ready` is true and it carries no
  confirmation token

#### Scenario: An honest resolved create stays dispatch-ready
- **WHEN** both paths resolve a create against a knowledge-base location alias
- **THEN** `dispatch.ready` is true with a signed confirmation token over a `POST`
  confirmation body

#### Scenario: The withheld decision is logged without content
- **WHEN** the requirement withholds an otherwise eligible result
- **THEN** exactly one structured entry is logged with the request identifier, the
  fixed reason, the catalogue class and the three flags, and it contains no text
  from the query or from the AI

### Requirement: The post-resolution location check returns the result a normal merge would
When the AI path returned an unresolved result whose `errors` include `CONFIDENCE_TOO_LOW` and whose
`entityConfidence.location` is `0`, and the query names a location, the service SHALL re-run the deterministic
path once more on the query, with the `submit` value the caller sent (the post-resolution location check). If
that re-run resolves, the result returned SHALL be the result the normal merge gives for the same two
results, the AI's unresolved result and the re-run's result, as if the first deterministic run had produced
the re-run's result. That means, for a result that is not ambiguous:

- it carries an `AI_PATH_FAILED` warning, because the AI path failed;
- it carries `LOCATION_NOT_GROUNDED`, and so is not dispatch-ready until the caller overrides, whenever its
  location is not verified against knowledge-base aliases and the operation is not a read or destructive one;
- its `requestBody.submit` is the caller's `submit`, or, when the caller sent none, the value the
  deterministic path infers from the query (`false` when the query asks for a draft, `true` otherwise). The
  `submit` in the AI's own `requestBody` SHALL NOT be read.

When the AI's result also flagged domain ambiguity, the normal merge's treatment of an ambiguous side
SHALL apply: the ambiguity is kept and `DOMAIN_AMBIGUITY_DIVERGENCE` withholds dispatch.

A re-run that does not resolve SHALL be returned as it is, with no warning added. The check SHALL fire under
exactly the conditions in the first sentence and under no others, and SHALL NOT change the set of warning
reasons that withhold dispatch, the response schema or the prompts. A rescue whose location is verified
against knowledge-base aliases SHALL still resolve and still be dispatch-ready, with a confirmation token, as
before.

#### Scenario: A rescued result with an ungrounded location is gated
- **WHEN** the AI result is unresolved with `CONFIDENCE_TOO_LOW` and a location confidence of `0`, the
  first deterministic run failed, the query names a location (`create surgical slice in Atlantis`) that is
  not a knowledge-base alias, and the re-run resolves it with an unverified location
- **THEN** the result is `resolved: true` with `entityConfidence.locationStatus` `unverified`, carries
  `LOCATION_NOT_GROUNDED`, `dispatch.ready` is false and no confirmation token is issued

#### Scenario: A rescued result says the AI path failed
- **WHEN** the check replaces the AI's unresolved result with the re-run's resolved result
- **THEN** the result carries an `AI_PATH_FAILED` warning whose `message` is
  `AI resolution failed (CONFIDENCE_TOO_LOW); this result is from the deterministic path only.`
  (the reason is named only because it is one of the fixed set, see
  `intent-divergence-corroboration`)

#### Scenario: A rescued result equals the one the normal flow gives
- **WHEN** the same two results are merged where the first deterministic run had succeeded (the AI answer
  unchanged except that its self-reported location confidence is not `0`, so the check does not fire)
- **THEN** the rescued result has the same `warnings`, `dispatch.ready`, `requestBody.submit`,
  `reasoning`, `constraints` and `entityConfidence`

#### Scenario: The caller's submit is kept
- **WHEN** the caller sends `submit:false`, or `submit:true`, and the AI's own `requestBody.submit` is the
  opposite value
- **THEN** the rescued result's `requestBody.submit` is the caller's value

#### Scenario: An omitted submit follows the query
- **WHEN** the caller sends no `submit`, and the AI's own `requestBody.submit` is the opposite of what the
  query implies
- **THEN** the rescued result's `requestBody.submit` is `false` if the query asks for a draft and `true`
  if it does not

#### Scenario: A grounded rescue still dispatches
- **WHEN** the first deterministic run failed transiently and the re-run resolves a location that is a
  knowledge-base alias (`create surgical slice in Sydney`)
- **THEN** the result is `resolved: true` with `locationStatus` `grounded`, carries no
  `LOCATION_NOT_GROUNDED`, is dispatch-ready with a confirmation token, and its `reasoning` describes the
  re-run's result with `semanticAi` `FAILED`

#### Scenario: An ambiguous AI side keeps its gate
- **WHEN** the AI's result is unresolved with `ambiguous: true`, `CONFIDENCE_TOO_LOW` and a location
  confidence of `0`, and the re-run resolves
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE`, as the normal merge of the same two results
  does, and `dispatch.ready` is false

#### Scenario: A re-run that does not resolve is returned as it is
- **WHEN** the check fires and the re-run does not resolve (for example the knowledge base is still
  unavailable)
- **THEN** the result is the re-run's own failure, and it carries no `AI_PATH_FAILED` warning

#### Scenario: The check does not fire outside its conditions
- **WHEN** the AI's location confidence is not `0`, or the AI's error is not `CONFIDENCE_TOO_LOW`, or the
  query names no location, or the AI result is resolved
- **THEN** no re-run is made and the result is what the merge returned, as before

### Requirement: The grounding status of a result resolved by both paths belongs to the deterministic path
When both the AI path and the deterministic path resolve a request, the merged result's
`entityConfidence.locationStatus` SHALL be the status the deterministic path computed, and SHALL be absent when the
deterministic path computed none. A `locationStatus` the AI wrote SHALL NOT survive into such a result, and SHALL NOT
suppress `LOCATION_NOT_GROUNDED`, whether or not the deterministic path named a location. When the AI answer carries
no `entityConfidence` (it wrote none, or the check at ingress removed it), the result SHALL carry the deterministic
path's `entityConfidence`, with `locationStatus: "grounded"`, only when the deterministic path resolved and grounded the
same non-empty `locationId` the AI answer names, and the deterministic path names the same service type and
specification, so each of the three numbers describes the value the result carries; no number is invented. In every
other case such a result carries no `entityConfidence` and `LOCATION_NOT_GROUNDED`, as before. The requirement changes
only the both-resolved merge: the AI-only result, and the dispatch gating of an AI-only write, are as the requirement
"A write resolved by the AI path alone stays dispatch-gated" says.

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

#### Scenario: An AI answer with no entity numbers keeps a location the deterministic path grounded
- **WHEN** both paths resolve `create surgical slice in Sydney` to the same knowledge-base alias, service type and
  specification, and the AI answer carries no `entityConfidence`, or one that is not an object and is removed at ingress
- **THEN** the result's `entityConfidence` is the deterministic path's, with `locationStatus: "grounded"`, it carries no
  `LOCATION_NOT_GROUNDED`, and its warnings, `dispatch.ready` and confirmation-token presence equal those of the
  deterministic path alone and of the same AI answer with its numbers

#### Scenario: Every near miss stays held
- **WHEN** the AI answer carries no `entityConfidence` and the AI names a different location from the one the
  deterministic path grounded, or the deterministic location status is `unverified`, or the deterministic path did not
  resolve, or the deterministic result carries no status (a specification draft activation)
- **THEN** the result carries no `entityConfidence`, `warnings` contains `LOCATION_NOT_GROUNDED`, and `dispatch.ready`
  is false with no confirmation token

#### Scenario: The same location under another service type stays held
- **WHEN** the AI answer carries no `entityConfidence`, names the location the deterministic path grounded, and names a
  different service type from the deterministic path's
- **THEN** no `entityConfidence` is carried, `warnings` contains `LOCATION_NOT_GROUNDED` and `dispatch.ready` is false

### Requirement: The operation class that relaxes a check is the catalogue's, never the AI's label
A decision that skips or relaxes a check SHALL be made from the operation catalogue's safety class of the operation
the result names, never from the `operationClass` the AI wrote. This applies to two decisions: the exemption of an
AI answer from needing `constraints.serviceType` and `specification.specId` (an operation of catalogue class
`destructive`, or of class `read` with a target id or named `listIntents`, or one of `createSpecification`,
`authorSpecDraft` and `replaceDraft`, which author a specification and for which nothing reads the two fields, and then
only for an object the answer leaves out: a `constraints` or `specification` it writes is checked as for any other
operation), and the treatment of two read operations, or two destructive operations, as agreeing in the merge (no
`OPERATION_DIVERGENCE`). An operation that the catalogue does not contain SHALL NOT be exempt and SHALL NOT agree. An answer whose label equals the catalogue class of its
operation SHALL behave as before. The requirement SHALL NOT rewrite the label, and the dispatch gate's refusal of a
label that disagrees with the catalogue is unchanged. The skip of `LOCATION_NOT_GROUNDED` for a read or destructive
operation is not part of this requirement: "The location-grounding warning follows the catalogue's class, and the
grounding status is the deterministic path's on every path" decides it by the catalogue's class.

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

#### Scenario: The authoring of a specification may leave out both objects, and a label does not extend that
- **WHEN** the AI answers `replaceDraft` (or `createSpecification`, or `authorSpecDraft`) with no `constraints` and no
  `specification`
- **THEN** the answer is not treated as `INCOMPLETE_AI_RESPONSE`, and the result carries the same holds the answer gets
  with them, so `replaceDraft` stays held without override

#### Scenario: The exemption is the operation's, and only for an object left out
- **WHEN** the AI answers `createIntent` labelled `operationClass: "conditional"` with no `constraints` and no
  `specification`, or `replaceDraft` with a `constraints` that is `{}` or has no `serviceType`
- **THEN** the answer is treated as `INCOMPLETE_AI_RESPONSE`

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

### Requirement: The request body of a spec-draft activation is the service's constant
A `resolveIntent` result whose operation is `authorSpecDraft` (the activation of a specification draft,
`PATCH /intentSpecification/draft/{draftId}`) SHALL carry as its `requestBody` exactly the service's activation body,
`{ "lifecycleStatus": "ACTIVE" }` (`buildSpecActivationBody`), whichever path produced the result: both paths resolved,
the AI path alone, or the deterministic path alone. When such a result is dispatch-ready, `dispatch.confirmationBody` and
`dispatch.confirmationToken` SHALL be built over that body. A key, a `lifecycleStatus` value, or an omission in the
`requestBody` the AI wrote SHALL NOT change the body that is shown for confirmation or signed. The requirement changes only
the body: which operations are dispatch-ready, every warning and every output schema are as the other requirements of this
capability say. A result that carries no body and is not `resolved` SHALL be left without one. The service SHALL record
when it replaced a body (a log line with counts and booleans, never a key or a value the AI wrote).

#### Scenario: An extra key the AI wrote is not signed
- **WHEN** both paths resolve `submit the draft intent specification ispec-edge-001` as `authorSpecDraft`, the AI answer
  writes `requestBody: { "lifecycleStatus": "ACTIVE", "extra": "x" }` and the result is dispatch-ready
- **THEN** `requestBody` and `dispatch.confirmationBody.requestBody` are `{ "lifecycleStatus": "ACTIVE" }`, and
  `dispatch` (the token included) equals that of the same AI answer written without `extra`

#### Scenario: A lifecycleStatus other than ACTIVE is not signed
- **WHEN** the same request is resolved by both paths and the AI answer writes `requestBody: { "lifecycleStatus": "RETIRED" }`
- **THEN** the body shown and signed is `{ "lifecycleStatus": "ACTIVE" }` and `dispatch` equals that of the honest answer

#### Scenario: An empty or missing AI body is not signed as it is
- **WHEN** the same request is resolved by both paths and the AI answer writes `requestBody: {}`, or no `requestBody`
- **THEN** the body shown and signed is `{ "lifecycleStatus": "ACTIVE" }`, not `{}` and not a request with no body

#### Scenario: The AI path alone hands the caller the constant
- **WHEN** only the AI path resolves a request as `authorSpecDraft` (the deterministic path fails) and the AI answer writes
  `requestBody: { "lifecycleStatus": "RETIRED", "extra": "x" }`
- **THEN** the result is held exactly as for the honest answer (`dispatch: { "ready": false }`, same warnings), its
  `requestBody` is `{ "lifecycleStatus": "ACTIVE" }`, and the request `dispatchIntent` previews for it with `override: true`
  carries that body

#### Scenario: An honest or deterministic-only result is unchanged
- **WHEN** the AI answer writes the constant, or no AI provider answers
- **THEN** the body, the confirmation body and the token are those the service produced before, and no replacement is logged

#### Scenario: No warning changes
- **WHEN** only the AI path resolves a request with draft wording as `authorSpecDraft`, the caller sends `submit: true`
  and the AI answer writes `requestBody: { "lifecycleStatus": "ACTIVE", "submit": true }`
- **THEN** the result carries the `SUBMIT_OVERRIDE` warning (`NL_DRAFT_OVERRIDDEN`) it carried before this requirement, and its
  `requestBody` is `{ "lifecycleStatus": "ACTIVE" }`

#### Scenario: The log does not carry what the AI wrote
- **WHEN** a body is replaced and the AI's body held a key and a value of its own
- **THEN** no log entry contains that key or that value

#### Scenario: Another operation's body is not touched
- **WHEN** both paths resolve `create surgical slice in Sydney` as `createIntent`
- **THEN** the `requestBody` is the Intent body as before, with no `lifecycleStatus`

### Requirement: The location-grounding warning follows the catalogue's class, and the grounding status is the deterministic path's on every path
`LOCATION_NOT_GROUNDED` SHALL be skipped for a read or destructive operation by the
operation catalogue's safety class of the operation the result names, and never by
the `operationClass` label the result carries; the label SHALL decide only for an
operation the catalogue does not contain. An `entityConfidence.locationStatus` that
the AI wrote, of any value, SHALL be removed from the AI's answer before the merge,
so the `locationStatus` of every result is the one the deterministic path computed
or absent: on a result both paths resolved it is the deterministic status or
absent (as the requirement "The grounding status of a result resolved by both paths
belongs to the deterministic path" says), on a result that is the deterministic
path's own it is that result's status, and on a result the merge builds from the
AI's answer alone (only the AI resolved, both failed and the AI's failure is
returned, or the AI's side of a domain ambiguity is kept) it is absent. Each removal
SHALL be logged once as a structured entry carrying only the request identifier and
the type of the removed value, never the value. A result whose label equals the
catalogue class of its operation, and an AI answer with no `locationStatus`, SHALL
behave as before.

#### Scenario: A create labelled read is not exempt from the grounding warning
- **WHEN** only the AI path resolves a `createIntent` labelled `read` (or
  `destructive`) with a non-empty location
- **THEN** the result carries `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED`, as the same answer labelled `create` does, and
  `dispatch.ready` is false

#### Scenario: A catalogued read with another label is exempt, as the honest read is
- **WHEN** only the AI path resolves a `getIntent` with a target id and a location,
  labelled `create`, `conditional` or a broken class that becomes `unknown`
- **THEN** the result carries no `LOCATION_NOT_GROUNDED`, it carries
  `AI_ONLY_UNCORROBORATED` as the same answer labelled `read` does, and
  `dispatch.ready` is false

#### Scenario: A kept AI operation in a divergence gets the honest answer's warnings
- **WHEN** both paths resolve, the deterministic path names `deleteIntent` with a
  target id and the AI names `getIntent` with a location and any class label
- **THEN** the result carries `OPERATION_DIVERGENCE` and no `LOCATION_NOT_GROUNDED`,
  as the same answer labelled `read` does

#### Scenario: An operation the catalogue does not contain falls back to the label
- **WHEN** only the AI path resolves an operation the catalogue does not contain,
  with a location
- **THEN** a label of `read` or `destructive` skips `LOCATION_NOT_GROUNDED` (the
  result carries `AI_ONLY_UNCORROBORATED`), and any other label does not

#### Scenario: An AI-written status is not returned on an AI-only result
- **WHEN** only the AI path resolves and the AI's answer carries a
  `locationStatus` of `grounded`, `unverified`, `absent`, or a value outside that set
- **THEN** the result carries no `locationStatus`, its warnings, `dispatch.ready`
  and token are those of the same answer without the status, and the result
  satisfies the tool's output schema

#### Scenario: An AI-written status is not returned on an unresolved or ambiguous result
- **WHEN** both paths fail and the AI's failure is returned, or the AI flags a
  domain ambiguity and the deterministic path fails, or the deterministic path
  flags a domain ambiguity and the AI resolves, and the AI's answer carries a
  `locationStatus`
- **THEN** the result carries no `locationStatus`, and its warnings and
  `dispatch.ready` are those of the same answer without it

#### Scenario: The deterministic status is still returned
- **WHEN** the AI path fails and the deterministic path resolves a request whose
  location is a knowledge-base alias, even though the AI's failed answer carried
  `locationStatus: "unverified"`
- **THEN** the result's `locationStatus` is `grounded`

#### Scenario: The removal is logged without the value
- **WHEN** the AI's answer carries a `locationStatus`
- **THEN** exactly one structured entry is logged with the request identifier and
  the value's type, and it does not contain the value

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

### Requirement: A write resolved by the AI path alone stays dispatch-gated, and its AI-only hold cannot be overridden
A result that resolves on the AI path alone, because the deterministic path did
not resolve it, SHALL NOT be dispatch-ready and SHALL NOT carry a confirmation
token, regardless of any field the AI supplied in its own output (including the
location, the location grounding status, the entity confidences and the operation
class). Whether a caller MAY still dispatch it by passing `override:true` depends, in
per-caller mode, on the caller's role (`dispatch-override-authorization`), and on
its holds (`dispatch-confirmation-gate`, requirement "One rule decides whether a
hold's text offers override and whether dispatchIntent accepts it"): an AI-only
result held only by `LOCATION_NOT_GROUNDED` can be overridden, and one held by
`AI_ONLY_UNCORROBORATED` cannot. The only
exemption is a read or destructive operation that the deterministic
classification of the request corroborates. A result is exempt only when every
one of the following holds, where every class is the operation catalogue's safety
class of the named operation and never a class label that the result carries:
its operation and the deterministic classification's operation are both in the
operation catalogue with a safety class of `read` or `destructive`; the two
operation names are equal; the `operationClass` label each carries equals the
catalogue class of its operation (a label that the catalogue does not confirm is
not trusted); and every target id the result carries (under `id`, `draftId`,
`intentId` or `specId`, the keys the dispatch layer reads a target id from) equals
the id the deterministic classification extracted under the same key, so an id the
result carries when none was extracted, or a different one, is not corroborated
(an id the deterministic classification extracted and the result omits is not a
disagreement). A read classification therefore never corroborates a
destructive operation, nor the reverse, and two different read operations do not
corroborate each other. If the deterministic classification is unavailable the
result is not exempt. The exemption is from this AI-only hold only: it never makes
a result dispatch-ready by itself, and every result, exempt or not, must also meet
the conditions of the requirement "A result is dispatch-ready only when it is
resolved and unambiguous, by the catalogue's class". The existing `LOCATION_NOT_GROUNDED` warning is unchanged:
it is still added to a result with a non-empty location that the AI path cannot
have verified against knowledge-base aliases, except for an operation whose
catalogue class is `read` or `destructive`, as the requirement "The
location-grounding warning follows the catalogue's class, and the grounding
status is the deterministic path's on every path" says. A grounding status or a
class label the AI wrote does not switch it off. When it would otherwise carry no
dispatch-gating warning (for example the AI returned an empty location, or named
a read or destructive operation, or a target id, that the deterministic
classification does not corroborate), it SHALL carry an `AI_ONLY_UNCORROBORATED` warning
(`code: "VALIDATION_WARNING"`, `httpStatus: 200`, with a `message` that says the
write was resolved by the AI path alone, names the deterministic path's failure
reason, states that dispatch is withheld and tells the caller to re-send the request with an
explicit operation and, for an existing resource, its id; it does not mention `override:true`,
because the exposure an override lifts is the one this hold exists for), and the decision
SHALL be logged once as a structured entry that carries only the request
identifier, the deterministic path's failure reason and the catalogue class of
each of the two operations (or `absent` when an operation is not in the
catalogue), and never the query, an operation name, a target id or a class label
supplied by the result. The `AI_ONLY_UNCORROBORATED` warning
SHALL NOT be added to a result that already carries a dispatch-gating warning, so
the ordinary AI-only result is unchanged, with two exceptions on a domain-ambiguity result. When the
deterministic path flagged a domain ambiguity, the AI path resolved confidently, and every dispatch-gating warning the
result carries offers override (so `DOMAIN_AMBIGUITY_DIVERGENCE` alone is not "already gated"), the same test applies and the
warning is added when the deterministic classification does not corroborate the operation, in two cases. First, the catalogue's
safety class of the result's operation is `destructive` (`deleteIntent`, `retireSpecification`, `deleteDraft`, and any operation
the catalogue marks destructive; never the `operationClass` label). Second, the class is `conditional` (`replaceIntent`,
`submitExistingDraft`, `replaceDraft`, `authorSpecDraft`, and any operation the catalogue marks conditional) and the result carries
a target id (under `id`, `draftId`, `intentId` or `specId`) that the request does not carry: an id is carried by the request only
when it equals, exactly and in full (case-sensitive), a target id of the deterministic classification or an id that the
classifier's own id rules read from the request text after the noun `intent`, `draft`, `spec` or `specification`, at any
occurrence. The deterministic failure reason that the log entry carries is `DOMAIN_AMBIGUITY` when that path returned no error of its
own. On a domain-ambiguity result the `message` is the one that the requirement "An AI-chosen conditional operation whose target id
the request does not carry is held without override" (capability `dispatch-confirmation-gate`) states: it names the competing
services, names an AI-chosen target id (bounded and masked, never raw), says that dispatch is withheld and closes with one
instruction that names what to send. A create or a read on a domain-ambiguity result, and a conditional operation whose every id the
request carries or that carries no id, keeps the same overridable warnings as before, for example
`DOMAIN_AMBIGUITY_DIVERGENCE` (and `LOCATION_NOT_GROUNDED` on a create whose location is not grounded), and gets no
`AI_ONLY_UNCORROBORATED`; a result that already carries a gating warning that refuses override gets no second one.
The message leaves `override:true` out because
the dispatch layer refuses an override for this hold (see the scenario "An explicit override
is refused for this hold"). Dispatch readiness SHALL otherwise
be determined only by the conditions of the requirement "A result is dispatch-ready
only when it is resolved and unambiguous, by the catalogue's class".

#### Scenario: Typo'd intent resolved by the AI alone
- **WHEN** `lonch laodbanse in Sydni DC` resolves on the AI path and the
  deterministic path failed with `SPEC_NOT_FOUND`
- **THEN** the result has `resolved: true`, carries `DETERMINISTIC_PATH_FAILED`
  and `LOCATION_NOT_GROUNDED` and no other gating warning, and `dispatch.ready`
  is false with no confirmation token

#### Scenario: AI-only write with an empty location
- **WHEN** a write resolves on the AI path alone and the AI's result has an
  empty `constraints.locationId`
- **THEN** the result carries `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is
  false and no confirmation token is issued

#### Scenario: The AI-only warning says that dispatch is withheld
- **WHEN** a write resolves on the AI path alone, the AI's result has an empty
  `constraints.locationId`, and the deterministic path failed with `SPEC_NOT_FOUND`
- **THEN** the `AI_ONLY_UNCORROBORATED` warning's `message` is
  `This write was resolved by the AI path alone; the deterministic path failed (SPEC_NOT_FOUND) and nothing corroborates the result. Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.`
- **AND** the `message` does not contain `override`

#### Scenario: AI-only write where the AI claims its location is grounded
- **WHEN** a write with a non-empty location resolves on the AI path alone and
  the AI's own output carries `entityConfidence.locationStatus: "grounded"`
- **THEN** the AI-supplied status is not trusted: the result carries no
  `locationStatus`, it carries `DETERMINISTIC_PATH_FAILED` and
  `LOCATION_NOT_GROUNDED` as the same answer without the claim does,
  `dispatch.ready` is false and no confirmation token is issued

#### Scenario: AI labels a write request as a read or destructive operation
- **WHEN** a request that the deterministic classification treats as a write
  resolves on the AI path alone and the AI's own operation class is `read` or
  `destructive`
- **THEN** the AI-supplied class does not make the result exempt and does not
  switch `LOCATION_NOT_GROUNDED` off: with a non-empty location the result
  carries `LOCATION_NOT_GROUNDED`, with an empty one `AI_ONLY_UNCORROBORATED`,
  `dispatch.ready` is false and no confirmation token is issued

#### Scenario: Deterministic classification is unavailable
- **WHEN** a result resolves on the AI path alone and the deterministic path
  returned no operation classification
- **THEN** the result is not exempt and is gated in the same way

#### Scenario: A destructive answer to a request the deterministic path classifies as a read
- **WHEN** the deterministic path classifies the request as a read with no id
  (for example `show me the status of the old gateway`) and fails, and the AI
  answers `resolved: true` with a `deleteIntent` operation, an honest
  `destructive` label and a target id that the request does not contain
- **THEN** the result carries `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false
  and it carries no confirmation token and no confirmation body, and a plain
  `dispatchIntent` call is refused with `DISPATCH_NOT_READY`

#### Scenario: A create the AI labels destructive or read, for a request classified as a read
- **WHEN** the deterministic path classifies the request as a read and fails, and
  the AI answers `resolved: true` with a `createIntent` operation labelled
  `destructive` (or `read`)
- **THEN** `dispatch.ready` is false with no confirmation token, because the
  operation names differ and the class is the catalogue's class of
  `createIntent`, not the label: with an empty location the result carries
  `AI_ONLY_UNCORROBORATED`, and with a non-empty one it carries
  `LOCATION_NOT_GROUNDED`, as the same answer labelled `create` does

#### Scenario: A read does not corroborate a destructive operation, nor the reverse
- **WHEN** an AI-only result names a read operation and the deterministic
  classification names a destructive one, or the AI-only result names a
  destructive operation and the deterministic classification names a read
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: Two different read operations do not corroborate each other
- **WHEN** the deterministic path classifies the request as `getIntent` and fails,
  and the AI answers `resolved: true` with `listIntents`
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: A target id that the deterministic classification did not extract
- **WHEN** an AI-only result names the same read or destructive operation as the
  deterministic classification and carries a target id, and the deterministic
  classification extracted no id, or a different one
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: A class label that the catalogue does not confirm is not trusted
- **WHEN** an AI-only result names an operation the catalogue does not contain,
  or an operation whose `operationClass` label differs from the catalogue's class,
  and the deterministic classification names the same operation
- **THEN** the result is not exempt and carries `AI_ONLY_UNCORROBORATED`

#### Scenario: An explicit override is refused for this hold
- **WHEN** a caller dispatches a result held with `AI_ONLY_UNCORROBORATED` with `override: true`
- **THEN** the dispatch layer refuses it with `OVERRIDE_NOT_ALLOWED`, issues no confirmation
  token and sends nothing, and a plain dispatch (neither `override` nor `dryRun`) is refused as
  not ready
- **AND** an AI-only result held only by `LOCATION_NOT_GROUNDED` is still accepted with
  `override: true`: a create, conditional or destructive operation returns a confirmation request
  with a newly issued confirmation token

#### Scenario: A result both paths resolved is unaffected
- **WHEN** both the AI path and the deterministic path resolve the intent
  against a knowledge-base location alias
- **THEN** the result is dispatch-ready with a confirmation token and carries
  no `AI_ONLY_UNCORROBORATED` warning

#### Scenario: One path flagged ambiguity and the AI resolved confidently
- **WHEN** the AI resolves the intent confidently to a create, a read, or a conditional operation whose
  every target id the request carries (or that carries none), while the deterministic path flags domain ambiguity
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and only overridable warnings otherwise (a create can also carry
  `LOCATION_NOT_GROUNDED`), and no `AI_ONLY_UNCORROBORATED`

#### Scenario: One path flagged ambiguity and the AI chose a destructive operation nothing corroborates
- **WHEN** the deterministic path flags domain ambiguity on a query that names no verb (its operation
  is `unknown`) and the AI resolves confidently to `deleteIntent` with an id the request does not contain
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false,
  no confirmation token is issued, and the `AI_ONLY_UNCORROBORATED` `message` names the competing services and the AI-chosen
  id and closes with the one instruction that names what to send
- **AND** the same holds for every other operation the catalogue marks destructive, whatever `operationClass`
  label the AI wrote

#### Scenario: One path flagged ambiguity and the AI chose a conditional operation with an id the request does not carry
- **WHEN** the deterministic path flags domain ambiguity on a query that names no verb and the AI resolves confidently to
  `replaceIntent` (or another conditional operation) with an id the request does not carry
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false, no
  confirmation token is issued, and `override:true` is refused
- **AND** when the request carries that id, the result keeps only the overridable `DOMAIN_AMBIGUITY_DIVERGENCE`

#### Scenario: A destructive operation the classifier corroborates on a domain ambiguity is unchanged
- **WHEN** the deterministic path flags domain ambiguity with the same catalogued destructive operation
  as the AI's, and every target id the AI carries is one the classifier extracted
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and no `AI_ONLY_UNCORROBORATED`, as before

#### Scenario: The hold is added once
- **WHEN** a result that already carries `AI_ONLY_UNCORROBORATED` beside `DOMAIN_AMBIGUITY_DIVERGENCE` is
  put through the provenance check again, or already carries a gating warning that refuses override
- **THEN** no second `AI_ONLY_UNCORROBORATED` is added

#### Scenario: Read and destructive operations that the deterministic classification confirms
- **WHEN** a read or destructive operation resolves on the AI path alone and the
  deterministic classification names the same operation, both are in the
  catalogue with a class of `read` or `destructive` that each label confirms, and
  every target id the result carries is one the deterministic classification
  extracted (a result with no id has none to check)
- **THEN** the result carries no `AI_ONLY_UNCORROBORATED` warning and its
  dispatch readiness is determined by the conditions of the requirement "A result
  is dispatch-ready only when it is resolved and unambiguous, by the catalogue's
  class" (it is `resolved` here, so it can be ready)

#### Scenario: Results without an AI path are unaffected
- **WHEN** the result comes from the deterministic path alone, or the AI path
  was skipped
- **THEN** the result carries no `AI_ONLY_UNCORROBORATED` warning

#### Scenario: The hold decision is logged without content
- **WHEN** the hold adds `AI_ONLY_UNCORROBORATED`
- **THEN** exactly one structured entry is logged with the request identifier, the
  deterministic failure reason and the two catalogue classes (or `absent`), and it
  contains no text from the query or from the AI
