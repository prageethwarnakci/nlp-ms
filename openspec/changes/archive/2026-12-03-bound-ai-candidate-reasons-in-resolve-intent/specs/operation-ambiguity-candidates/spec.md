## ADDED Requirements

### Requirement: A candidate reason the AI wrote is bounded before a caller or a log sees it
The `reason` of each entry in the resolved operation's `candidates` SHALL be bounded when the AI model wrote it, wherever a
caller or a log can see it: `operation.candidates[].reason` in the response, `operationCandidates[].reason`, the
`guidance` the service writes for an ambiguous operation, and the log line recording the ambiguous operation. A string
reason SHALL be one line (every run of whitespace is one space), have credential-shaped content masked on a best-effort basis
(the rule of `boundAiText`), and be at most `MAX_AI_TEXT_LENGTH` (500) characters in total, a longer one ending in the
`...(truncated)` marker. A reason that is not a string, or that is empty after that rule, SHALL be removed, so the
`guidance` names the operation instead. At most `MAX_OPERATION_CANDIDATES` (8) candidates SHALL be kept, from the front of
the list. This SHALL hold on every path where the AI's `operation` is the one the result carries, including a response
where the service builds no `operationCandidates` (`refinementNeeded` is `true`). A reason the service itself wrote
SHALL be returned byte for byte unchanged, and so SHALL an AI-written reason that is one line, at most 500 characters and
has nothing credential-shaped in it. The bound SHALL NOT change which operations are candidates, their order, their
`confidence`, whether the result is ambiguous, or any dispatch decision, and the bound SHALL NOT make the response violate the
tool's output schema. Whether the reason is true is not decided by this requirement.

#### Scenario: A very long AI-written reason is cut everywhere it is shown
- **WHEN** the AI's answer names an ambiguous operation whose candidates carry a reason of several thousand characters
- **THEN** `operation.candidates[].reason`, `operationCandidates[].reason` and the `guidance` carry at most 500 characters of
  it per reason, ending in `...(truncated)`, and no log call carries the long text

#### Scenario: A credential-shaped AI-written reason is masked everywhere it is shown
- **WHEN** a candidate's AI-written reason contains `Authorization: Bearer <token>` or `password=<value>`
- **THEN** the token and the value appear in none of `operation.candidates`, `operationCandidates`, `guidance` or any log call

#### Scenario: The bound holds where the service builds no operationCandidates
- **WHEN** the AI's answer is unresolved with `refinementNeeded: true` and its `operation.candidates` carry a long reason
- **THEN** the response has no `operationCandidates` and its `operation.candidates[].reason` is bounded

#### Scenario: Many candidates are capped
- **WHEN** the AI's answer carries more than 8 candidates
- **THEN** the response's `operation.candidates` and `operationCandidates` hold the first 8, the result is still ambiguous
  and dispatch is still withheld, and the `guidance` names no more than 8

#### Scenario: A reason that is not text is removed
- **WHEN** a candidate's `reason` is a number, an object, `null` or blank
- **THEN** the candidate has no `reason`, the `guidance` names its operation, and the response satisfies the tool's output
  schema

#### Scenario: A reason the service wrote is unchanged
- **WHEN** the deterministic classifier's operation is the one kept and carries its own candidate reasons ("create verb
  detected", "delete verb also detected")
- **THEN** `operation.candidates[].reason`, `operationCandidates[].reason` and the `guidance` carry exactly those strings

#### Scenario: An honest short AI-written reason is unchanged
- **WHEN** the AI's operation is kept and its candidates carry a short, one-line reason with nothing credential-shaped in it
- **THEN** every place the reason is shown carries it byte for byte, and the `guidance` is the same text it was before
