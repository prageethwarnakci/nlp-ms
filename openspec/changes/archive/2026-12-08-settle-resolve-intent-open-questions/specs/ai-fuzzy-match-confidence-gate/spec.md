## MODIFIED Requirements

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
