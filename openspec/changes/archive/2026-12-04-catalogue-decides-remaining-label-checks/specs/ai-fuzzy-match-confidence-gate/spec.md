## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: A write resolved by the AI path alone stays dispatch-gated
A result that resolves on the AI path alone, because the deterministic path did
not resolve it, SHALL NOT be dispatch-ready and SHALL NOT carry a confirmation
token, regardless of any field the AI supplied in its own output (including the
location, the location grounding status, the entity confidences and the operation
class). A caller MAY still dispatch it by passing `override:true`. The only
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
the ordinary AI-only result is unchanged. Leaving `override:true` out of the message
changes the text only: whether the dispatch layer accepts `override:true` for such a result
is unchanged (see the scenario "A caller can still dispatch with an explicit override"). Dispatch readiness SHALL otherwise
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

#### Scenario: A caller can still dispatch with an explicit override
- **WHEN** a caller dispatches such a result with `override: true` and its operation is resolved
  and unambiguous
- **THEN** the dispatch layer accepts it, whereas a plain dispatch (neither
  `override` nor `dryRun`) is refused as not ready; what acceptance looks like
  depends on the operation class: a create, conditional or destructive operation
  returns a confirmation request with a newly issued confirmation token, and a
  read, which never has a confirmation token, dispatches through the read path
  (with `dryRun` it returns the built request without executing it)
- **AND** when the operation is unresolved (confidence 0.0) or ambiguous (it has candidates), the
  dispatch layer rejects the override with `OVERRIDE_NOT_ALLOWED`

#### Scenario: A result both paths resolved is unaffected
- **WHEN** both the AI path and the deterministic path resolve the intent
  against a knowledge-base location alias
- **THEN** the result is dispatch-ready with a confirmation token and carries
  no `AI_ONLY_UNCORROBORATED` warning

#### Scenario: One path flagged ambiguity and the AI resolved confidently
- **WHEN** the AI resolves the intent confidently while the deterministic path
  flags domain ambiguity
- **THEN** the result carries exactly one dispatch-gating warning,
  `DOMAIN_AMBIGUITY_DIVERGENCE`, and no `AI_ONLY_UNCORROBORATED`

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
scope. A result withheld for scope is not logged, as a result labelled out of
scope was not. When the requirement withholds a result that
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
