## MODIFIED Requirements

### Requirement: The domain candidates the AI wrote are checked once before any path reads them
When the AI's answer to `resolveIntent` carries a top-level `candidates` value, the service SHALL check it once, before any
merge path reads it, whether the AI resolved, flagged ambiguity or failed. A value that is not an array SHALL be removed. An
entry SHALL be kept only when it is an object whose `domainKey`, `serviceType` and `matchedAlias` are non-empty strings once
bounded and whose `confidence` is a finite number from 0 to 1 inclusive; a kept entry SHALL carry only those four keys. This
SHALL be the one definition of a complete domain candidate, used by this check and by the ambiguity merges. `domainKey` and
`serviceType` SHALL be cut to the AI identifier bound by length alone, never trimmed; `matchedAlias` SHALL be bounded as AI
text (one line, best-effort masking, at most the AI text bound). Before an entry is judged, an entry whose `confidence` is not
a finite number from 0 to 1, and whose `serviceType` is the service type the deterministic path resolved, SHALL take the
deterministic path's confidence; a valid confidence SHALL NOT be changed by this check. At most 8 entries SHALL be kept: the
first 8 that pass the check, in the order the AI wrote them, so a valid entry written after invalid ones is still kept. When no
entry is left, or the AI wrote an empty list, the result SHALL carry no `candidates` key. A list of at most 8 entries in which
every entry is already complete, bounded and has only the four keys SHALL be kept as written. When the check changes anything
the service SHALL write one log line with types and counts only, including how many valid entries the bound dropped, and
SHALL NOT log any candidate's content. This requirement SHALL NOT change any dispatch decision, readiness, confirmation
token, warning, the tool's output schema or a REST path.

#### Scenario: An incomplete, null or non-array value on a path that is not an ambiguity merge
- **WHEN** both paths agree, or only the AI resolved, or both failed, and the AI's `candidates` holds an entry missing
  `matchedAlias`, or a `null` entry, or is a string
- **THEN** the response carries only the AI's complete entries, or no `candidates` key when none is left, satisfies the tool's
  output schema, and has the same `resolved` and `dispatch` state it has for the same answer without `candidates`

#### Scenario: A confidence that is not a finite number from 0 to 1
- **WHEN** the AI writes a candidate whose `confidence` is `1e999`, `-0.2` or `1.5`, on any path, for a service type the
  deterministic path did not resolve
- **THEN** that entry is not returned, and the response satisfies the tool's output schema

#### Scenario: The deterministic number still completes a candidate for the service it resolved
- **WHEN** the AI writes a candidate whose only gap is its `confidence`, for the service type the deterministic path resolved,
  on the agree path or on the divergence merge where the AI flagged the ambiguity (the one ambiguity merge on which the
  deterministic path resolved)
- **THEN** that candidate is returned with the deterministic path's confidence

#### Scenario: A well-formed list is unchanged
- **WHEN** the AI writes at most 8 complete candidates with a confidence from 0 to 1, short one-line text and no other key
- **THEN** the response carries them exactly as written, and the check writes no log line

#### Scenario: AI text in a candidate is bounded and its extra keys removed
- **WHEN** the AI writes a candidate with a 2,000-character `matchedAlias`, a credential-shaped `matchedAlias`, a
  100-character `serviceType` or an extra key holding text
- **THEN** the returned `matchedAlias` is at most the AI text bound with the credential masked, the `serviceType` is at most
  the identifier bound, the extra key is absent, and none of that text is in a log line or the audit row

#### Scenario: The ambiguity merges still fall back and say so
- **WHEN** the AI flags domain ambiguity and the check leaves none of its candidates, while the deterministic path flagged the
  same ambiguity
- **THEN** the response carries the deterministic path's candidates, and the merge's log line records the type and count the
  AI wrote and that the other path's list was returned

#### Scenario: A long list is cut to 8 after the check
- **WHEN** the AI writes 50 complete candidates on any path, or invalid entries followed by more than 8 complete ones
- **THEN** the response carries the first 8 complete entries in the AI's order, satisfies the tool's output schema, has the
  same `resolved` and `dispatch` state it has for the same answer with those 8 entries, and the log line counts the dropped
  entries without their content
