## RENAMED Requirements

- FROM: `### Requirement: A write resolved by the AI path alone with a non-empty location stays dispatch-gated`
- TO: `### Requirement: A write resolved by the AI path alone stays dispatch-gated`

## MODIFIED Requirements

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
reason and states that `override:true` is needed to dispatch), and the decision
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
- **WHEN** a caller dispatches such a result with `override: true`
- **THEN** the dispatch layer accepts it, whereas a plain dispatch (neither
  `override` nor `dryRun`) is refused as not ready; what acceptance looks like
  depends on the operation class: a create, conditional or destructive operation
  returns a confirmation request with a newly issued confirmation token, and a
  read, which never has a confirmation token, dispatches through the read path
  (with `dryRun` it returns the built request without executing it)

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
