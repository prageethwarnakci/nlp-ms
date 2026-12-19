# ai-confidence-numbers Specification

## Purpose
Defines how `resolveIntent` checks the confidence numbers the AI model writes: its top-level `confidence` and the three
`entityConfidence` numbers (`location`, `serviceType`, `spec`) are checked once, before any merge path reads them. It covers
what counts as a valid number, which broken number is removed and which takes the deterministic path's number, and what the
service logs when the check changes anything. Created by change `check-ai-confidence-numbers-at-ingress`.

## Requirements

### Requirement: The confidence numbers the AI wrote are checked once before any path reads them
When the AI's answer to `resolveIntent` carries a top-level `confidence` or an `entityConfidence`, the service SHALL check
them once, before any merge path reads them, whether the AI resolved, flagged ambiguity or failed. A confidence SHALL count as
valid only when it is a finite number from 0 to 1 inclusive, and the service SHALL NOT clamp a number into that range.
- A top-level `confidence` that is not valid SHALL be removed.
- An `entityConfidence` that is not an object (`null`, a string, a number, a boolean or an array) SHALL be removed.
- In an `entityConfidence` object, each of `location`, `serviceType` and `spec` that is valid SHALL be kept as written.
- A field that is missing or not valid SHALL take the deterministic path's number for that field only when the deterministic
  path resolved, resolved the same value for that entity (the same `constraints.locationId` for `location`, the same
  `constraints.serviceType` for `serviceType`, the same `specification.specId` for `spec`), and its number is valid.
- When any of the three fields is still without a valid number, the whole `entityConfidence` SHALL be removed.

An answer whose numbers are all valid SHALL be kept as written. When the check changes anything the service SHALL write one
log line that names each changed field with its outcome and the type it received, and SHALL NOT log any value. This
requirement SHALL NOT make any dispatch decision looser, and SHALL NOT change any warning code, the tool's output schema or a
REST path.

#### Scenario: A broken top-level confidence on a path that returns the AI's failure
- **WHEN** both paths fail, or the merge keeps the AI's ambiguous answer, and the AI's `confidence` is `1e999`, `-0.2`, `1.5`,
  a string or `null`
- **THEN** the response has no `confidence`, satisfies the tool's output schema, and equals the response to the same answer
  without `confidence`

#### Scenario: A broken top-level confidence on a resolved answer with entity numbers
- **WHEN** the AI resolves with valid entity numbers and a `confidence` that is not valid
- **THEN** the response's `confidence` is the minimum of the entity numbers, as for a valid one

#### Scenario: A broken entity number for the entity both paths resolved alike
- **WHEN** both paths resolve the same location, service type and specification, and the AI's `entityConfidence` lacks a field
  or has a field that is a string, `1e999`, `-0.2` or `1.5`
- **THEN** that field carries the deterministic path's number, the response satisfies the tool's output schema, and its
  `resolved` and `dispatch` state equal those for the same answer with the deterministic numbers written

#### Scenario: A broken entity number with no deterministic number for it
- **WHEN** only the AI resolved, or both failed, or the merge keeps the AI's ambiguous answer, or the AI resolved against a
  domain-ambiguous deterministic path, or the deterministic path resolved a different value for that entity, and the AI's
  `entityConfidence` has a field that is missing or not valid
- **THEN** the response has no `entityConfidence`, satisfies the tool's output schema, and is not dispatch-ready where the same
  answer without `entityConfidence` is not

#### Scenario: An entityConfidence that is not an object
- **WHEN** the AI's `entityConfidence` is a string, a number, a boolean or an array, on any path
- **THEN** the call does not fail with `UNEXPECTED_ERROR`, and the response equals the response to the same answer with no
  `entityConfidence`

#### Scenario: Honest numbers are unchanged
- **WHEN** the AI writes a `confidence` and entity numbers from 0 to 1, the bounds included
- **THEN** each reaches the merge exactly as written, no deterministic number replaces any of them, and the check writes no
  log line

#### Scenario: The log carries no value
- **WHEN** the check replaces or removes a number
- **THEN** one log line names each changed field with `replaced` or `removed` and the type received, and no number or text the
  AI wrote appears in it
