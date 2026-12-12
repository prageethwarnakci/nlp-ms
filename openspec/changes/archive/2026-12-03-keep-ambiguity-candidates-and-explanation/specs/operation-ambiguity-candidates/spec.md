## ADDED Requirements

### Requirement: A domain-ambiguous result carries the complete domain candidates either path found
When `resolveIntent` returns a result that is domain-ambiguous because one or both resolution paths flagged competing
services (the hard refinement, or the override-gated divergence where the other path resolved), the result's `candidates`
SHALL be the complete entries of the kept result's own list when that list has at least one complete entry, and otherwise the
complete entries of the other path's list. An entry is complete when its `domainKey`, `serviceType` and `matchedAlias` are
non-empty strings and its `confidence` is a number, after the service has replaced the confidence of the candidate for the
service type the deterministic path resolved with the deterministic path's own number. A list value that is not an array, or
an entry that is not an object, SHALL count as having no complete entry and SHALL NOT make the call fail. When neither list
has a complete entry the result SHALL carry no `candidates`, and it SHALL still be `ambiguous: true` and not dispatch-ready.
When the kept result carried a list with no complete entry, the service SHALL write one log line that records it with a type,
a count and which list was returned, and SHALL NOT log any candidate's content. This requirement SHALL NOT change any dispatch
decision, readiness, confirmation token, warning code, or the tool's output schema.

#### Scenario: The AI flags the ambiguity and none of its candidates is complete
- **WHEN** both paths flag domain ambiguity, the merge keeps the AI's result, and every candidate the AI wrote lacks a
  required field or has a non-numeric `confidence`
- **THEN** the response's `candidates` are the deterministic path's, and the response has `ambiguous: true`,
  `refinementNeeded: true`, `resolved: false` and `dispatch.ready: false`

#### Scenario: The AI's candidates are not a list, or hold a value that is not an object
- **WHEN** the AI flags domain ambiguity and its `candidates` is a string, or a list containing `null`
- **THEN** the call succeeds and the response's `candidates` are the deterministic path's

#### Scenario: The AI resolves one service with incomplete candidates while the deterministic path flags ambiguity
- **WHEN** the AI resolves confidently, writes candidates none of which is complete, and the deterministic path flags domain
  ambiguity
- **THEN** the response keeps `resolved: true` and the `DOMAIN_AMBIGUITY_DIVERGENCE` warning, its `candidates` are the
  deterministic path's, and the warning names the contested services

#### Scenario: A list with one complete entry is kept alone
- **WHEN** the kept result's list has one complete entry and one incomplete entry
- **THEN** the response's `candidates` is that one complete entry, and the other path's list is not added to it

#### Scenario: Neither path has a complete candidate
- **WHEN** the kept result's list has no complete entry and the other path has no complete entry either
- **THEN** the response has no `candidates`, is `ambiguous: true` and is not dispatch-ready

#### Scenario: The deterministic number still completes a candidate before incomplete entries are dropped
- **WHEN** the AI flags domain ambiguity with a candidate whose only gap is a non-numeric `confidence`, for the service type
  the deterministic path resolved
- **THEN** that candidate is returned with the deterministic path's confidence

## MODIFIED Requirements

### Requirement: Domain-ambiguity guidance is not overwritten
When domain-ambiguity detection has already set a specific guidance message
on the result, the system SHALL NOT overwrite that guidance with the generic
operation-ambiguity guidance text, even when `operationCandidates` is being
attached per the requirement above. Likewise, when a result is blocked for
refinement (`refinementNeeded` or `ambiguous` is `true`) and already carries a
guidance sentence the service wrote, the `TARGET_DRAFT_REQUIRED` and
`TARGET_ID_REQUIRED` renegotiation SHALL NOT replace that sentence with its
"please provide the id" text; it SHALL still set `renegotiationNeeded`,
`renegotiationReason` and `dispatch.ready: false` exactly as it does on any
other result. Where such a result carries no service sentence, or the result
is not blocked for refinement, the renegotiation SHALL write its sentence as
before.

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
  operation needs a target id it does not have (a read, a delete, a draft
  submission or a specification draft activation)
- **THEN** the result's `guidance` remains the domain-ambiguity sentence, and
  `renegotiationNeeded` is `true`, `renegotiationReason` is
  `TARGET_ID_REQUIRED` or `TARGET_DRAFT_REQUIRED`, and `dispatch.ready` is
  `false`

#### Scenario: The override-gated divergence keeps its domain-ambiguity sentence
- **WHEN** the AI resolves a read with no target id and the deterministic path
  flags domain ambiguity, so the result is `ambiguous: true` with the
  `DOMAIN_AMBIGUITY_DIVERGENCE` warning
- **THEN** the result's `guidance` is the deterministic path's domain-ambiguity
  sentence and `renegotiationReason` is `TARGET_ID_REQUIRED`

#### Scenario: A blocked result with no service sentence still gets the id-required sentence
- **WHEN** a result is blocked for refinement only by a failure that carries
  no sentence (for example `LOCATION_NOT_PROVIDED` or `SPEC_NOT_FOUND`), and
  its operation needs a target id it does not have
- **THEN** the result's `guidance` is the id-required sentence, as before

#### Scenario: A result that is not blocked still gets the id-required sentence
- **WHEN** a result is resolved, not ambiguous, and its operation needs a
  target id it does not have
- **THEN** the result's `guidance` is the id-required sentence, as before
