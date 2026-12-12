## Purpose

Defines the contract for surfacing competing operation candidates whenever a
`resolveIntent` result is flagged ambiguous, so a caller always has enough
information to disambiguate — regardless of which internal detection path
(domain-ambiguity or operation-ambiguity) first raised the ambiguity flag.

## ADDED Requirements

### Requirement: Ambiguous operation results always include candidates
Whenever a `resolveIntent` result has `ambiguous: true` and `refinementNeeded`
is not `true`, and the underlying operation classification produced multiple
competing operation candidates, the result SHALL include a populated
`operationCandidates` array describing those candidates. This SHALL hold
regardless of whether `ambiguous` was first set by domain-ambiguity detection
or by operation-ambiguity detection.

#### Scenario: Operation ambiguity detected independently
- **WHEN** operation classification produces multiple candidate operations
  and no other code path has already set `ambiguous: true`
- **THEN** the result has `ambiguous: true` and `operationCandidates` is a
  populated array of the competing operations

#### Scenario: Domain ambiguity detected first, operation candidates also exist
- **WHEN** domain-ambiguity detection has already set `ambiguous: true` on the
  result, and operation classification independently produced multiple
  candidate operations for the same intent
- **THEN** the result retains `ambiguous: true` and `operationCandidates` is
  still a populated array of the competing operations — it is not suppressed
  because `ambiguous` was already set

#### Scenario: Hard-refinement path suppresses operationCandidates
- **WHEN** `refinementNeeded` is `true` (both domain-ambiguity and
  operation-ambiguity detection independently flagged the same intent, so a
  hard clarification is required rather than a divergence merge), even if
  operation classification produced multiple candidate operations and
  `ambiguous` is `true`
- **THEN** `operationCandidates` is intentionally NOT attached — this is a
  deliberate guard (`src/tools/intent-resolution.ts:3684`,
  `!gatedResult.refinementNeeded && gatedResult.operation?.candidates?.length`),
  distinct from the divergence path above, and is asserted directly by the
  integration regression test at
  `tests/integration/tools/intent-resolution.test.ts:1268-1273`

### Requirement: Domain-ambiguity guidance is not overwritten
When domain-ambiguity detection has already set a specific guidance message
on the result, the system SHALL NOT overwrite that guidance with the generic
operation-ambiguity guidance text, even when `operationCandidates` is being
attached per the requirement above.

#### Scenario: Domain-ambiguity guidance takes precedence over generic text
- **WHEN** domain-ambiguity detection has already set `ambiguous: true` and a
  specific `guidance` message, and operation classification also produced
  candidate operations
- **THEN** the result's `guidance` field remains the domain-ambiguity message,
  not the generic "Ambiguous operation — please clarify: ..." text, while
  `operationCandidates` is still populated
