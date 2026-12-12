## ADDED Requirements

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
