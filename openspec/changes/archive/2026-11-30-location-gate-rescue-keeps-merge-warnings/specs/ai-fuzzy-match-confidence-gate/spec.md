## ADDED Requirements

### Requirement: The post-resolution location check returns the result a normal merge would
When the AI path returned an unresolved result whose `errors` include `CONFIDENCE_TOO_LOW` and whose
`entityConfidence.location` is `0`, and the query names a location, the service SHALL re-run the deterministic
path once more on the query, with the `submit` value the caller sent (the post-resolution location check). If
that re-run resolves, the result returned SHALL be the result the normal merge gives for the same two
results, the AI's unresolved result and the re-run's result, as if the first deterministic run had produced
the re-run's result. That means, for a result that is not ambiguous:

- it carries an `AI_PATH_FAILED` warning, because the AI path failed;
- it carries `LOCATION_NOT_GROUNDED`, and so is not dispatch-ready until the caller overrides, whenever its
  location is not verified against knowledge-base aliases and the operation is not a read or destructive one;
- its `requestBody.submit` is the caller's `submit`, or, when the caller sent none, the value the
  deterministic path infers from the query (`false` when the query asks for a draft, `true` otherwise). The
  `submit` in the AI's own `requestBody` SHALL NOT be read.

When the AI's result also flagged domain ambiguity, the normal merge's treatment of an ambiguous side
SHALL apply: the ambiguity is kept and `DOMAIN_AMBIGUITY_DIVERGENCE` withholds dispatch.

A re-run that does not resolve SHALL be returned as it is, with no warning added. The check SHALL fire under
exactly the conditions in the first sentence and under no others, and SHALL NOT change the set of warning
reasons that withhold dispatch, the response schema or the prompts. A rescue whose location is verified
against knowledge-base aliases SHALL still resolve and still be dispatch-ready, with a confirmation token, as
before.

#### Scenario: A rescued result with an ungrounded location is gated
- **WHEN** the AI result is unresolved with `CONFIDENCE_TOO_LOW` and a location confidence of `0`, the
  first deterministic run failed, the query names a location (`create surgical slice in Atlantis`) that is
  not a knowledge-base alias, and the re-run resolves it with an unverified location
- **THEN** the result is `resolved: true` with `entityConfidence.locationStatus` `unverified`, carries
  `LOCATION_NOT_GROUNDED`, `dispatch.ready` is false and no confirmation token is issued

#### Scenario: A rescued result says the AI path failed
- **WHEN** the check replaces the AI's unresolved result with the re-run's resolved result
- **THEN** the result carries an `AI_PATH_FAILED` warning whose `message` is
  `AI resolution failed (CONFIDENCE_TOO_LOW); this result is from the deterministic path only.`
  (the reason is named only because it is one of the fixed set, see
  `intent-divergence-corroboration`)

#### Scenario: A rescued result equals the one the normal flow gives
- **WHEN** the same two results are merged where the first deterministic run had succeeded (the AI answer
  unchanged except that its self-reported location confidence is not `0`, so the check does not fire)
- **THEN** the rescued result has the same `warnings`, `dispatch.ready`, `requestBody.submit`,
  `reasoning`, `constraints` and `entityConfidence`

#### Scenario: The caller's submit is kept
- **WHEN** the caller sends `submit:false`, or `submit:true`, and the AI's own `requestBody.submit` is the
  opposite value
- **THEN** the rescued result's `requestBody.submit` is the caller's value

#### Scenario: An omitted submit follows the query
- **WHEN** the caller sends no `submit`, and the AI's own `requestBody.submit` is the opposite of what the
  query implies
- **THEN** the rescued result's `requestBody.submit` is `false` if the query asks for a draft and `true`
  if it does not

#### Scenario: A grounded rescue still dispatches
- **WHEN** the first deterministic run failed transiently and the re-run resolves a location that is a
  knowledge-base alias (`create surgical slice in Sydney`)
- **THEN** the result is `resolved: true` with `locationStatus` `grounded`, carries no
  `LOCATION_NOT_GROUNDED`, is dispatch-ready with a confirmation token, and its `reasoning` describes the
  re-run's result with `semanticAi` `FAILED`

#### Scenario: An ambiguous AI side keeps its gate
- **WHEN** the AI's result is unresolved with `ambiguous: true`, `CONFIDENCE_TOO_LOW` and a location
  confidence of `0`, and the re-run resolves
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE`, as the normal merge of the same two results
  does, and `dispatch.ready` is false

#### Scenario: A re-run that does not resolve is returned as it is
- **WHEN** the check fires and the re-run does not resolve (for example the knowledge base is still
  unavailable)
- **THEN** the result is the re-run's own failure, and it carries no `AI_PATH_FAILED` warning

#### Scenario: The check does not fire outside its conditions
- **WHEN** the AI's location confidence is not `0`, or the AI's error is not `CONFIDENCE_TOO_LOW`, or the
  query names no location, or the AI result is resolved
- **THEN** no re-run is made and the result is what the merge returned, as before
