## MODIFIED Requirements

### Requirement: The shape of each operation candidate the AI wrote is checked before a caller or a log sees it
Each entry of the resolved operation's `candidates` SHALL be checked when the AI model wrote it, before the response, the
service-built `operationCandidates`, the `guidance` the service writes for an ambiguous operation, or a log line carries it.
An entry SHALL be kept only if it is an object whose `operation` is a catalogued operation or the classifier's `unknown`
sentinel and whose `confidence` is a number from 0 to 1 inclusive; every other entry SHALL be removed, and a confidence SHALL
NOT be clamped into that range. A kept entry SHALL carry no key other
than `operation`, `confidence` and `reason` (the `reason` is then bounded as the requirement on candidate reasons says). If
the AI wrote a non-empty list and every entry is removed, the list SHALL hold exactly one service-written entry in their place,
with `operation` `unknown`, `confidence` 0 and a fixed reason, so a list that was non-empty stays non-empty. A `candidates`
value that is not an array SHALL be absent from the result; a `null` value SHALL be left as it is. No AI answer's candidate list
SHALL make the response violate the tool's output schema or turn the resolution into an internal error. The check SHALL NOT
change whether `operation.candidates` is a non-empty array, and so SHALL NOT change whether the result is ambiguous, whether
dispatch is withheld, whether an override is refused, or any warning. A list in the shape the prompt asks for and every
candidate the service itself writes SHALL be returned unchanged. The log SHALL record only counts of what was changed, never an
entry or its text.

#### Scenario: An operation name that is AI text does not reach the guidance or the log
- **WHEN** the AI's ambiguous operation carries a candidate with no reason whose `operation` is several thousand characters, or
  is credential-shaped (`Authorization: Bearer <token> password=<value>`), next to a catalogued one
- **THEN** that candidate is in none of `operation.candidates`, `operationCandidates`, `guidance` or any log call, the
  catalogued candidate is kept, and the result is still ambiguous with dispatch withheld

#### Scenario: A candidate of the wrong shape does not break the output schema
- **WHEN** a candidate's `confidence` is missing, a string or `null`, or its `operation` is a number, an object, `null` or
  missing, or the entry is not an object
- **THEN** that candidate is removed and the response satisfies the tool's output schema, including on a `refinementNeeded`
  response, where the service builds no `operationCandidates`

#### Scenario: A candidate confidence outside 0 to 1 is removed
- **WHEN** the AI's operation candidates carry one entry whose `confidence` is `1.5`, `-0.2` or `1e999` next to a valid one
- **THEN** that entry is in none of `operation.candidates`, `operationCandidates` or any log call, the valid entry is kept, and
  the result is still ambiguous with dispatch withheld

#### Scenario: A candidates value that is not a list is absent
- **WHEN** the AI's `operation.candidates` is a string, a number or an object
- **THEN** the response has no `operation.candidates`, carries no internal error, and satisfies the tool's output schema, and
  the result is not marked ambiguous by the operation's candidates

#### Scenario: A list whose every entry is removed keeps its hold
- **WHEN** the AI's ambiguous operation carries only candidates that the check removes
- **THEN** `operation.candidates` holds exactly the one service-written entry (`operation` `unknown`, `confidence` 0), the result
  is ambiguous, dispatch is withheld, and `dispatchIntent` still refuses `override: true` for it

#### Scenario: An extra key on a candidate is removed
- **WHEN** a candidate carries a key other than `operation`, `confidence` and `reason`
- **THEN** the key appears in no response field and no log call, and the candidate is otherwise kept

#### Scenario: An honest list and the service's own candidates are unchanged
- **WHEN** the AI's candidates are in the prompt's shape (`[{operation, confidence}]` with catalogued operations), or the
  deterministic classifier's own candidates are the ones kept
- **THEN** every place they are shown carries them exactly as written, in the same order, and no line about the check is logged
