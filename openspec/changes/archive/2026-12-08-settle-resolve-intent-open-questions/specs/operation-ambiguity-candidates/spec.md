## MODIFIED Requirements

### Requirement: Domain-ambiguity guidance is not overwritten
When domain-ambiguity detection has already set a specific guidance message
on the result, the system SHALL NOT overwrite that guidance with the generic
operation-ambiguity guidance text, even when `operationCandidates` is being
attached per the requirement above. Likewise, when a result is blocked for
refinement (`refinementNeeded` or `ambiguous` is `true`) and already carries a
guidance sentence the service wrote, the `TARGET_DRAFT_REQUIRED` and
`TARGET_ID_REQUIRED` renegotiation SHALL NOT replace that sentence with its
"please provide the id" text. The `TARGET_DRAFT_REQUIRED` renegotiation SHALL
keep that sentence alone. The `TARGET_ID_REQUIRED` renegotiation (a read or
destructive operation, by the catalogue's class, that needs a target id and has
none) SHALL keep that sentence and append its id-required sentence to it,
separated by one space, as one `guidance` string. Both SHALL still set
`renegotiationNeeded`, `renegotiationReason` and `dispatch.ready: false` exactly
as they do on any other result. Where such a result carries no service
sentence, or the result is not blocked for refinement, the renegotiation SHALL
write its sentence alone, as before.

#### Scenario: Domain-ambiguity guidance takes precedence over generic text
- **WHEN** domain-ambiguity detection has already set `ambiguous: true` and a
  specific `guidance` message, and operation classification also produced
  candidate operations
- **THEN** the result's `guidance` field remains the domain-ambiguity message,
  not the generic "Ambiguous operation — please clarify: ..." text, while
  `operationCandidates` is still populated

#### Scenario: Domain-ambiguity guidance takes precedence over an id-required sentence
- **WHEN** a result is domain-ambiguous and blocked for refinement, carries
  the "Your intent matches multiple services (...)" sentence, and its
  operation is a draft submission or a specification draft activation with no
  draft id
- **THEN** the result's `guidance` remains the domain-ambiguity sentence alone,
  and `renegotiationNeeded` is `true`, `renegotiationReason` is
  `TARGET_DRAFT_REQUIRED`, and `dispatch.ready` is `false`

#### Scenario: A read or delete keeps the domain-ambiguity sentence and asks for the id in the same guidance
- **WHEN** a result is domain-ambiguous and blocked for refinement, carries
  the "Your intent matches multiple services (...)" sentence, and its
  operation is a read or a delete that needs a target id and has none
- **THEN** the result's `guidance` is the domain-ambiguity sentence, one
  space, and the id-required sentence ("Please provide the specific id
  (e.g. "intent int-1234") — this operation needs to know which resource to
  act on."), and `renegotiationNeeded` is `true`, `renegotiationReason` is
  `TARGET_ID_REQUIRED`, and `dispatch.ready` is `false`

#### Scenario: The id alone settles a read the deterministic path found ambiguous without it
- **WHEN** the AI path fails and the deterministic path resolves `show intent
  int-1234 for the surgical slice with load balancing in Sydney`, which
  without the id is domain-ambiguous
- **THEN** the result is `resolved: true`, not ambiguous and dispatch-ready,
  which is why the id request is part of the guidance of the same text without
  the id

#### Scenario: The override-gated divergence keeps its domain-ambiguity sentence
- **WHEN** the AI resolves a read with no target id and the deterministic path
  flags domain ambiguity, so the result is `ambiguous: true` with the
  `DOMAIN_AMBIGUITY_DIVERGENCE` warning
- **THEN** the result's `guidance` is the deterministic path's domain-ambiguity
  sentence followed by the id-required sentence, and `renegotiationReason` is
  `TARGET_ID_REQUIRED`

#### Scenario: A blocked result with no service sentence still gets the id-required sentence
- **WHEN** a result is blocked for refinement only by a failure that carries
  no sentence (for example `LOCATION_NOT_PROVIDED` or `SPEC_NOT_FOUND`), and
  its operation needs a target id it does not have
- **THEN** the result's `guidance` is the id-required sentence, as before

#### Scenario: A result that is not blocked still gets the id-required sentence
- **WHEN** a result is resolved, not ambiguous, and its operation needs a
  target id it does not have
- **THEN** the result's `guidance` is the id-required sentence, as before
