## ADDED Requirements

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

The decision SHALL read the catalogue and the deterministic classification only, never a field the AI wrote. A create, a
conditional operation or a read on a domain-ambiguity result SHALL keep the same overridable warnings as before, for example
`DOMAIN_AMBIGUITY_DIVERGENCE` (and `LOCATION_NOT_GROUNDED` on a create whose location is not grounded), and SHALL get no
`AI_ONLY_UNCORROBORATED`, so it stays overridable. The both-resolved merge's `OPERATION_DIVERGENCE` against a deterministic operation of `unknown` SHALL stay
overridable, and a domain-ambiguity result whose operation is the deterministic path's (the AI flagged the ambiguity) SHALL be
unchanged. No MCP tool schema, REST path or response shape SHALL change: the reason is an existing one.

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
