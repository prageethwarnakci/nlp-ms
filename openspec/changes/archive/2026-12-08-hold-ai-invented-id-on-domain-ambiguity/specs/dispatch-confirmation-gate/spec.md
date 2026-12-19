## MODIFIED Requirements

### Requirement: An AI-chosen destructive operation on a domain-ambiguity result is held without override
When the deterministic path flagged a domain ambiguity and the AI path resolved confidently, so that the result carries the AI's
operation, and the catalogue's safety class of that operation is `destructive` (`deleteIntent`, `retireSpecification`,
`deleteDraft`, and any operation the catalogue marks destructive; never the `operationClass` label the result carries), the
result SHALL carry `AI_ONLY_UNCORROBORATED` beside `DOMAIN_AMBIGUITY_DIVERGENCE` unless the deterministic classification corroborates
the operation (the same catalogued operation, and no target id the classifier did not extract). The hold SHALL be signed into the
dispatch verdict as a hold that refuses override, so that `dispatchIntent` refuses `override: true` with `HOLD_NOT_OVERRIDABLE`,
names `AI_ONLY_UNCORROBORATED` and gives the instruction of that hold ("Re-send the request with an explicit operation and, for an
existing resource, its id."), issues no confirmation token and sends no request. A plain `dispatchIntent` call SHALL be refused
with `HOLDS`.

The decision SHALL read the catalogue and the deterministic classification only, never a field the AI wrote. A create or a read on a
domain-ambiguity result SHALL keep the same overridable warnings as before, for example `DOMAIN_AMBIGUITY_DIVERGENCE` (and
`LOCATION_NOT_GROUNDED` on a create whose location is not grounded), and SHALL get no `AI_ONLY_UNCORROBORATED`, so it stays
overridable; a conditional operation is held only as the requirement "An AI-chosen conditional operation whose target id the request
does not carry is held without override" says, and keeps the same overridable warnings otherwise. The both-resolved merge's
`OPERATION_DIVERGENCE` against a deterministic operation of `unknown` SHALL stay overridable, and a domain-ambiguity result whose
operation is the deterministic path's (the AI flagged the ambiguity) SHALL be unchanged. No MCP tool schema, REST path or response
shape SHALL change: the reason is an existing one.

#### Scenario: A verbless two-service query answered with a delete is refused with override
- **WHEN** the query names two services and no verb (for example `surgical slice with load balancing in Sydney`), the deterministic
  path flags the domain ambiguity, and the AI answers `resolved: true` with `deleteIntent` and an id the query does not contain
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false with no
  confirmation token, and the signed verdict's `noOverride` is `["AI_ONLY_UNCORROBORATED"]`
- **AND** `dispatchIntent` with `override: true` returns `status: rejected`, `reason: HOLD_NOT_OVERRIDABLE`, `error.code:
  OVERRIDE_NOT_ALLOWED`, names `AI_ONLY_UNCORROBORATED`, issues no confirmation token and sends no request

#### Scenario: Every destructive operation of the catalogue is held the same way
- **WHEN** the AI's operation on such a result is `retireSpecification` or `deleteDraft`, whatever `operationClass` label it carries
- **THEN** the result is held without override exactly as `deleteIntent` is

#### Scenario: A create or a read on the same query keeps the overridable divergence
- **WHEN** the same query is answered with `createIntent`, or with a read operation such as `getIntent`
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` (a create may also carry the overridable `LOCATION_NOT_GROUNDED`) and no
  `AI_ONLY_UNCORROBORATED`, the verdict's `noOverride` is empty and `dispatchIntent` with `override: true` accepts it as before

#### Scenario: A corroborated destructive operation is unchanged
- **WHEN** the deterministic path flags the ambiguity with the same catalogued destructive operation as the AI's and every target id the
  AI carries is one it extracted
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and no `AI_ONLY_UNCORROBORATED`

#### Scenario: The check is idempotent
- **WHEN** the provenance check is applied twice to the same destructive domain-ambiguity result
- **THEN** exactly one `AI_ONLY_UNCORROBORATED` is present after the second application

#### Scenario: A result already held by a warning that refuses override gets no second hold
- **WHEN** the result already carries a gating warning that refuses override when the merge reaches the check
- **THEN** no `AI_ONLY_UNCORROBORATED` is added, and the result carries the warnings it had

#### Scenario: A destructive operation against a concrete, different deterministic operation carries both holds
- **WHEN** the deterministic classifier read a concrete, different operation and the AI chose a destructive one on the domain ambiguity
- **THEN** the handler adds its `OPERATION_DIVERGENCE` after the merge, so the real result carries both holds,
  `AI_ONLY_UNCORROBORATED` and `OPERATION_DIVERGENCE`, both refusing override

#### Scenario: The both-resolved operation divergence against unknown is not changed
- **WHEN** both paths resolve, the deterministic operation is `unknown` and the AI's differs
- **THEN** the result carries an `OPERATION_DIVERGENCE` that offers override, as before

## ADDED Requirements

### Requirement: An AI-chosen conditional operation whose target id the request does not carry is held without override
When the deterministic path flagged a domain ambiguity and the AI path resolved confidently, so that the result carries the AI's
operation, and the catalogue's safety class of that operation is `conditional` (`replaceIntent`, `submitExistingDraft`, `replaceDraft`,
`authorSpecDraft`, and any operation the catalogue marks conditional; never the `operationClass` label the result carries), and the
result carries a target id (under `id`, `draftId`, `intentId` or `specId`) that the request does not carry, the result SHALL carry
`AI_ONLY_UNCORROBORATED` beside `DOMAIN_AMBIGUITY_DIVERGENCE`. The hold SHALL be signed into the dispatch verdict as a hold that refuses
override, so that `dispatchIntent` refuses `override: true` with `HOLD_NOT_OVERRIDABLE`, issues no confirmation token and sends no
request, and a plain call with `HOLDS`.

A target id is carried by the request only when its value equals, exactly and in full (case-sensitive), an id of the deterministic
reading of the request: a target id of the deterministic classification, or an id that the classifier's own id rules read from the
request text after the noun `intent`, `draft`, `spec` or `specification`, at any occurrence. The decision SHALL read that deterministic
data and the catalogue only, never a field the AI wrote other than the id under test. When every id the result carries is one the
request carries, the result SHALL keep its overridable `DOMAIN_AMBIGUITY_DIVERGENCE` and get no `AI_ONLY_UNCORROBORATED`. A conditional
operation that carries no id SHALL be unchanged by this requirement (it is already withheld by `TARGET_ID_REQUIRED`, which no override
lifts). A create, a read and a destructive operation SHALL be unaffected by this requirement.

On a domain-ambiguity result the `message` of `AI_ONLY_UNCORROBORATED` SHALL say that the write was resolved by the AI path alone and
that the request could mean more than one service, name the competing services (at most five, then "and N more", each name bounded to
one line of at most 64 characters and masked as other AI text is), name the target id when the request does not carry it (bounded and
masked in the same way, never raw, with a value that is not a string shown as `id`), state that dispatch is withheld, and close with
one instruction that names what to send: "Name the service, the operation and the intent you mean and send it again." The items are the
ones that are unclear: the service always, the operation when the AI's differs from the classifier's, the target when an id is not carried by the request,
named by the resource the operation's own catalogue path addresses (`intent` for `/intent/{id}`, `draft` for
`/intentSpecification/draft/{draftId}`, `specification` for `/intentSpecification/{id}`), whatever key the id sits under. The message SHALL NOT mention `override`.
No MCP tool schema, REST path or response shape SHALL change: the reason is an existing one.

#### Scenario: An invented replaceIntent id on a verbless two-service query is refused with override
- **WHEN** the query names two services and no verb, the deterministic path flags the domain ambiguity, and the AI answers
  `resolved: true` with `replaceIntent` and an id the query does not contain
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false with no
  confirmation token, and the signed verdict's `noOverride` is `["AI_ONLY_UNCORROBORATED"]`
- **AND** `dispatchIntent` with `override: true` returns `status: rejected`, `reason: HOLD_NOT_OVERRIDABLE`, names
  `AI_ONLY_UNCORROBORATED`, issues no confirmation token and sends no request

#### Scenario: Every conditional operation of the catalogue is held the same way
- **WHEN** the AI's operation on such a result is `submitExistingDraft`, `replaceDraft` or `authorSpecDraft`, with an id the request
  does not carry, whatever `operationClass` label it carries
- **THEN** the result is held without override exactly as `replaceIntent` is

#### Scenario: A typed id stays overridable
- **WHEN** the request carries the id the AI used (for example `replace intent int-5 ...` answered `replaceIntent int-5`)
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and no `AI_ONLY_UNCORROBORATED`, the verdict's `noOverride` is empty and
  `dispatchIntent` with `override: true` accepts it as before

#### Scenario: A different, partial or differently cased id is not the typed id
- **WHEN** the request carries `int-5` and the AI uses `int-6`, `int-55`, `int-` or `INT-5`
- **THEN** the id is not carried by the request and the result is held without override

#### Scenario: Two typed ids
- **WHEN** the request carries two ids and the AI uses either one
- **THEN** the id is carried by the request and the result is unchanged
- **AND** when the result carries one id the request carries and one it does not, the result is held

#### Scenario: A conditional operation with no id is not held by this requirement
- **WHEN** the AI's conditional operation carries no target id on a domain-ambiguity result
- **THEN** no `AI_ONLY_UNCORROBORATED` is added, and the verdict still refuses override through `TARGET_ID_REQUIRED`

#### Scenario: The hold names what is unclear and the one step
- **WHEN** the result is held for an id the request does not carry and the competing services are `surgical-connectivity` and
  `load-balancing`
- **THEN** the `AI_ONLY_UNCORROBORATED` message names `surgical-connectivity, load-balancing` as competing services, names the AI's id,
  says it does not appear in the request as an id, says dispatch is withheld, closes with one sentence that names the service, the
  operation and the intent, and does not contain `override`
- **AND** more than five competing services are named five and counted ("and N more")

#### Scenario: A hostile id is bounded in the message
- **WHEN** the AI's id is longer than 64 characters, contains a line break, or has the shape `user:password@host`
- **THEN** the message shows it cut to 64 characters on one line with the credential-shaped part masked, and never the raw value

#### Scenario: The hold is added once
- **WHEN** the provenance check is applied twice to the same held conditional result, or the result already carries a gating warning
  that refuses override
- **THEN** no second `AI_ONLY_UNCORROBORATED` is added

#### Scenario: A create and a read on the same query are unchanged
- **WHEN** the AI answers the same query with `createIntent` or with a read operation, with any id
- **THEN** the result keeps `DOMAIN_AMBIGUITY_DIVERGENCE` as its overridable hold and gets no `AI_ONLY_UNCORROBORATED`
