## MODIFIED Requirements

### Requirement: A write resolved by the AI path alone stays dispatch-gated
A result that resolves on the AI path alone, because the deterministic path did
not resolve it, SHALL NOT be dispatch-ready and SHALL NOT carry a confirmation
token, regardless of any field the AI supplied in its own output (including the
location, the location grounding status, the entity confidences and the operation
class). A caller MAY still dispatch it by passing `override:true`. The only
exemption is a read or destructive operation: a result is exempt only when both
its own operation class and the deterministic classification of the request are
`read` or `destructive`; if the deterministic classification is unavailable the
result is not exempt. The exemption is from this AI-only hold only: it never makes
a result dispatch-ready by itself, and every result, exempt or not, must also meet
the conditions of the requirement "A result is dispatch-ready only when it is
resolved and unambiguous, by the catalogue's class". The existing `LOCATION_NOT_GROUNDED` warning is unchanged:
it is still added to a write with a non-empty location that the AI path cannot
have verified against knowledge-base aliases, except where the AI itself supplied
a grounding status or labelled the operation `read` or `destructive`, and those
exceptions are what the next sentence covers. When it would otherwise carry no
dispatch-gating warning (for example the AI returned an empty location, supplied
its own grounding status, or labelled a write request as `read` or
`destructive`), it SHALL carry an `AI_ONLY_UNCORROBORATED` warning
(`code: "VALIDATION_WARNING"`, `httpStatus: 200`, with a `message` that says the
write was resolved by the AI path alone, names the deterministic path's failure
reason, states that dispatch is withheld and that `override:true` is needed to dispatch), and the decision
SHALL be logged once as a structured entry. The `AI_ONLY_UNCORROBORATED` warning
SHALL NOT be added to a result that already carries a dispatch-gating warning, so
the ordinary AI-only result is unchanged. Dispatch readiness SHALL otherwise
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
  `This write was resolved by the AI path alone; the deterministic path failed (SPEC_NOT_FOUND) and nothing corroborates the result. Dispatch is withheld. Confirm the result, then use override:true to dispatch if the operation allows an override.`

#### Scenario: AI-only write where the AI claims its location is grounded
- **WHEN** a write resolves on the AI path alone and the AI's own output
  carries `entityConfidence.locationStatus: "grounded"`
- **THEN** the AI-supplied status is not trusted: the result carries
  `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false and no confirmation token
  is issued

#### Scenario: AI labels a write request as a read or destructive operation
- **WHEN** a request that the deterministic classification treats as a write
  resolves on the AI path alone and the AI's own operation class is `read` or
  `destructive`
- **THEN** the AI-supplied class does not make the result exempt: the result
  carries `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false and no
  confirmation token is issued

#### Scenario: Deterministic classification is unavailable
- **WHEN** a result resolves on the AI path alone and the deterministic path
  returned no operation classification
- **THEN** the result is not exempt and is gated in the same way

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
  deterministic classification is also `read` or `destructive`
- **THEN** the result carries no `AI_ONLY_UNCORROBORATED` warning and its
  dispatch readiness is determined by the conditions of the requirement "A result
  is dispatch-ready only when it is resolved and unambiguous, by the catalogue's
  class" (it is `resolved` here, so it can be ready)

#### Scenario: Results without an AI path are unaffected
- **WHEN** the result comes from the deterministic path alone, or the AI path
  was skipped
- **THEN** the result carries no `AI_ONLY_UNCORROBORATED` warning

## ADDED Requirements

### Requirement: A result is dispatch-ready only when it is resolved and unambiguous, by the catalogue's class
A result SHALL be dispatch-ready (`dispatch.ready: true`) only when every one of
the following holds, for every operation class including `read` and `destructive`:
it is `resolved`; it is not `refinementNeeded`; it is not `ambiguous`; its
operation is in scope and explicitly defined (`reason: "defined"`); its operation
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
and SHALL NOT change whether a dispatch-ready result carries a token. `inScope`,
`reason` and the dispatch-gating warnings SHALL be evaluated as before; `inScope`
is not recomputed from the catalogue. When the requirement withholds a result that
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
