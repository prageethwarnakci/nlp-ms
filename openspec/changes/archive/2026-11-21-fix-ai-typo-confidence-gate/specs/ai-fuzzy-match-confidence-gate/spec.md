## Purpose
Defines when `resolveIntent`'s AI path resolves an intent whose service type or
location is recognised only after typo correction (a fuzzy match, entity
confidence 0.85), when it must still refuse, and that a write resolved by the AI
path alone with a non-empty location stays dispatch-gated. Removes the
intermittent refusal of unambiguous typo'd intents. It does not close two
pre-existing dispatch-gating bypasses (an empty location, or a model-supplied
grounding status), which are an owner-accepted risk.

## ADDED Requirements

### Requirement: Unambiguous fuzzy service-type and location matches resolve
When the AI path recognises the service type and/or the location of an intent
only through typo correction, and the corrected term maps to exactly one
knowledge-base service type, specification and location, the system SHALL
resolve the intent (`resolved: true`) and SHALL NOT fail it with
`CONFIDENCE_TOO_LOW` solely because an entity confidence is below 0.95. The
reported overall `confidence` SHALL remain the lowest of the entity
confidences.

#### Scenario: Typo'd service type and location with one unambiguous match
- **WHEN** the intent `lonch laodbanse in Sydni DC` is resolved and the
  corrected terms map only to the load-balancing service, specification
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
found (entity confidence 0.0), whose corrected term is ambiguous between more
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

### Requirement: Typo correction is flagged with a non-gating warning
When an intent resolves by correcting a misspelling, the result SHALL include a
warning with `code: "VALIDATION_WARNING"`, `reason: "INPUT_TYPO_CORRECTED"`,
a human-readable `message` naming the corrected term(s), and
`httpStatus: 200`. This warning SHALL NOT, on its own, make the result
not dispatch-ready; dispatch protection for a result resolved by the AI path
alone comes from the requirement below, not from this warning.

#### Scenario: Typo-corrected resolution carries the warning
- **WHEN** an intent resolves only because a misspelled service type or
  location was corrected
- **THEN** the result's `warnings` include an `INPUT_TYPO_CORRECTED` entry in
  the canonical warning shape

#### Scenario: The warning alone does not block dispatch
- **WHEN** a resolved result has an `INPUT_TYPO_CORRECTED` warning and no other
  dispatch-gating condition (for example a result where the deterministic path
  also resolved the same service and location)
- **THEN** the `INPUT_TYPO_CORRECTED` warning does not set `dispatch.ready` to
  false

### Requirement: A write resolved by the AI path alone with a non-empty location stays dispatch-gated
A write operation (not read or destructive) resolved by the AI path alone, with
a non-empty location that the AI path cannot have verified against
knowledge-base aliases, SHALL carry the existing `LOCATION_NOT_GROUNDED`
warning, SHALL NOT be dispatch-ready and SHALL NOT carry a confirmation token; a
caller MAY still dispatch it by passing `override:true`. Dispatch readiness
SHALL otherwise continue to be determined only by the existing gating
conditions (resolved state, operation eligibility and the dispatch-gating
warnings).

This requirement does not apply to an AI result whose location is empty or that
carries a model-supplied grounding status: such a result is not gated by it, and
because the relaxed typo handling makes more typo'd intents resolve, this change
can newly make such a result dispatch-ready. That exposure is pre-existing in
cause, was not observed in 40 AI-only runs, and is an owner-accepted risk
recorded in the design, not a behaviour this specification guarantees.

#### Scenario: Typo'd intent resolved by the AI alone
- **WHEN** `lonch laodbanse in Sydni DC` resolves on the AI path and the
  deterministic path failed with `SPEC_NOT_FOUND`
- **THEN** the result has `resolved: true`, carries `DETERMINISTIC_PATH_FAILED`
  and `LOCATION_NOT_GROUNDED`, and `dispatch.ready` is false with no
  confirmation token

#### Scenario: A caller can still dispatch with an explicit override
- **WHEN** a caller dispatches such a result with `override: true`
- **THEN** the dispatch layer accepts it and returns a confirmation request,
  and without `override` it refuses it as not ready

#### Scenario: A result both paths resolved is unaffected
- **WHEN** both the AI path and the deterministic path resolve the intent
  against a knowledge-base location alias
- **THEN** the result is dispatch-ready with a confirmation token, as before
  this change

### Requirement: Existing dispatch gating for unverified locations is unchanged
A resolved result whose location is not verified against knowledge-base aliases
SHALL continue to carry `LOCATION_NOT_GROUNDED` and SHALL continue to be not
dispatch-ready until the caller overrides.

#### Scenario: Typo'd location that is not a knowledge-base alias
- **WHEN** an intent resolves with a typo-corrected location that is not
  verified against the knowledge-base aliases
- **THEN** the result carries `LOCATION_NOT_GROUNDED` and `dispatch.ready` is
  false
