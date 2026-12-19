## MODIFIED Requirements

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

### Requirement: A write resolved by the AI path alone stays dispatch-gated
A result that resolves on the AI path alone, because the deterministic path did
not resolve it, SHALL NOT be dispatch-ready and SHALL NOT carry a confirmation
token, regardless of any field the AI supplied in its own output (including the
location, the location grounding status, the entity confidences and the operation
class). A caller MAY still dispatch it by passing `override:true`. The only
exemption is a read or destructive operation: a result is exempt only when both
its own operation class and the deterministic classification of the request are
`read` or `destructive`; if the deterministic classification is unavailable the
result is not exempt. The existing `LOCATION_NOT_GROUNDED` warning is unchanged:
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
continue to be determined only by the existing gating conditions (resolved state,
operation eligibility and the dispatch-gating warnings).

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
  dispatch readiness is determined as before

#### Scenario: Results without an AI path are unaffected
- **WHEN** the result comes from the deterministic path alone, or the AI path
  was skipped
- **THEN** the result carries no `AI_ONLY_UNCORROBORATED` warning

### Requirement: Existing dispatch gating for unverified locations is unchanged
A resolved result whose location is not verified against knowledge-base aliases
SHALL continue to carry `LOCATION_NOT_GROUNDED` and SHALL continue to be not
dispatch-ready until the caller overrides.

#### Scenario: Typo'd location that is not a knowledge-base alias
- **WHEN** an intent resolves with a location that the AI semantically reasoned
  from a misspelling and that is not verified against the knowledge-base aliases
- **THEN** the result carries `LOCATION_NOT_GROUNDED` and `dispatch.ready` is
  false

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
