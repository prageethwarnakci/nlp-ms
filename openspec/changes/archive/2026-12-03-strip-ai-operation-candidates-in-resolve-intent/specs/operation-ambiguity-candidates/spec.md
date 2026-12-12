## ADDED Requirements

### Requirement: The service alone writes `operationCandidates`
The top-level `operationCandidates` of a `resolveIntent` result SHALL be written by the service only, from the
competing operations of the resolved operation, and only under the conditions of the requirement "Ambiguous operation
results always include candidates". A value of that key in the AI model's own answer SHALL NOT reach the response, on
any merge path: not when the AI and the deterministic path agree, not when both are domain-ambiguous (the hard
refinement), not when only one is ambiguous and the other resolved confidently, and not on a path where the AI's answer
is the result unchanged. This SHALL hold whatever the AI wrote, including a value that would satisfy the tool's output
schema and a value that would not (not an array, an object, entries without a numeric `confidence` or without a string
`operation`), so that an AI-written value can neither present itself as the service's own list of competing
operations nor make the response violate the output schema. The strip SHALL NOT remove the list the service itself
writes: an ambiguous operation SHALL still yield exactly the service-built `operationCandidates`, whether or not the AI
also wrote the key. Whether to keep the AI's other top-level text, such as `guidance`, is not decided by this
requirement.

#### Scenario: An AI-written list on an unambiguous resolution is not returned
- **WHEN** the AI resolves an intent whose operation is not ambiguous and its answer carries a top-level
  `operationCandidates`
- **THEN** the response has no `operationCandidates`, and no part of the AI's list appears in it

#### Scenario: An AI-written list on the hard-refinement path is not returned
- **WHEN** both the AI and the deterministic path flag domain ambiguity (so `refinementNeeded` is `true` and `resolved`
  is `false`) and the AI's answer carries a top-level `operationCandidates`
- **THEN** the response has `ambiguous: true` and `refinementNeeded: true`, and has no `operationCandidates`

#### Scenario: An AI-written list on the divergence path is not returned
- **WHEN** only the deterministic path flags domain ambiguity, the AI resolves confidently, and the AI's answer carries
  a top-level `operationCandidates`
- **THEN** the response keeps `resolved: true` and the `DOMAIN_AMBIGUITY_DIVERGENCE` warning, and has no
  `operationCandidates` unless the service itself found the operation ambiguous

#### Scenario: A malformed AI-written value cannot break the output schema
- **WHEN** the AI's answer carries a top-level `operationCandidates` that is a string, an object, or a list whose
  entries lack a numeric `confidence` or a string `operation`
- **THEN** the response has no `operationCandidates` and satisfies the tool's output schema

#### Scenario: The service's own list is still returned when the AI also wrote one
- **WHEN** the resolved operation has two competing candidates, `refinementNeeded` is not `true`, and the AI's answer
  also carries a different top-level `operationCandidates`
- **THEN** the response's `operationCandidates` is exactly the two candidates built from the operation, and nothing of
  the AI's top-level list is in the response
