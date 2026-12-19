# operation-ambiguity-candidates Specification

## Purpose
Defines the contract for surfacing competing operation candidates whenever a
`resolveIntent` result is flagged ambiguous, so a caller always has enough
information to disambiguate — regardless of which internal detection path
(domain-ambiguity or operation-ambiguity) first raised the ambiguity flag. It
also covers the candidates the AI model writes: the service alone writes
`operationCandidates`, the shape and the reason of each operation candidate the
AI wrote are checked and bounded before a caller or a log sees them, the domain
candidates the AI wrote are checked once before any path reads them and capped
at 8, and a domain-ambiguous result carries the complete domain candidates
either path found. Created by change `fix-operation-candidates-ambiguous-guard`;
extended by changes `strip-ai-operation-candidates-in-resolve-intent`,
`bound-ai-candidate-reasons-in-resolve-intent`,
`validate-ai-operation-candidates-in-resolve-intent`,
`keep-ambiguity-candidates-and-explanation`,
`check-ai-domain-candidates-at-ingress` and
`check-ai-confidence-numbers-at-ingress`.

## Requirements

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
attached per the requirement above. Likewise, when a result is blocked for
refinement (`refinementNeeded` or `ambiguous` is `true`) and already carries a
guidance sentence the service wrote, the `TARGET_DRAFT_REQUIRED` and
`TARGET_ID_REQUIRED` renegotiation SHALL NOT replace that sentence with its
"please provide the id" text. The `TARGET_DRAFT_REQUIRED` renegotiation SHALL
keep that sentence alone. The `TARGET_ID_REQUIRED` renegotiation (a read or
destructive operation, by the catalogue's class, that needs a target id and has
none) SHALL keep that sentence and append its id-required sentence to it,
separated by one space, as one `guidance` string. Both SHALL still set
`renegotiationNeeded`, `renegotiationReason` and `dispatch.ready: false` exactly
as they do on any other result. Where such a result carries no service
sentence, or the result is not blocked for refinement, the renegotiation SHALL
write its sentence alone, as before.

#### Scenario: Domain-ambiguity guidance takes precedence over generic text
- **WHEN** domain-ambiguity detection has already set `ambiguous: true` and a
  specific `guidance` message, and operation classification also produced
  candidate operations
- **THEN** the result's `guidance` field remains the domain-ambiguity message,
  not the generic "Ambiguous operation — please clarify: ..." text, while
  `operationCandidates` is still populated

#### Scenario: Domain-ambiguity guidance takes precedence over an id-required sentence
- **WHEN** a result is domain-ambiguous and blocked for refinement, carries
  the "Your intent matches multiple services (...)" sentence, and its
  operation is a draft submission or a specification draft activation with no
  draft id
- **THEN** the result's `guidance` remains the domain-ambiguity sentence alone,
  and `renegotiationNeeded` is `true`, `renegotiationReason` is
  `TARGET_DRAFT_REQUIRED`, and `dispatch.ready` is `false`

#### Scenario: A read or delete keeps the domain-ambiguity sentence and asks for the id in the same guidance
- **WHEN** a result is domain-ambiguous and blocked for refinement, carries
  the "Your intent matches multiple services (...)" sentence, and its
  operation is a read or a delete that needs a target id and has none
- **THEN** the result's `guidance` is the domain-ambiguity sentence, one
  space, and the id-required sentence ("Please provide the specific id
  (e.g. "intent int-1234") — this operation needs to know which resource to
  act on."), and `renegotiationNeeded` is `true`, `renegotiationReason` is
  `TARGET_ID_REQUIRED`, and `dispatch.ready` is `false`

#### Scenario: The id alone settles a read the deterministic path found ambiguous without it
- **WHEN** the AI path fails and the deterministic path resolves `show intent
  int-1234 for the surgical slice with load balancing in Sydney`, which
  without the id is domain-ambiguous
- **THEN** the result is `resolved: true`, not ambiguous and dispatch-ready,
  which is why the id request is part of the guidance of the same text without
  the id

#### Scenario: The override-gated divergence keeps its domain-ambiguity sentence
- **WHEN** the AI resolves a read with no target id and the deterministic path
  flags domain ambiguity, so the result is `ambiguous: true` with the
  `DOMAIN_AMBIGUITY_DIVERGENCE` warning
- **THEN** the result's `guidance` is the deterministic path's domain-ambiguity
  sentence followed by the id-required sentence, and `renegotiationReason` is
  `TARGET_ID_REQUIRED`

#### Scenario: A blocked result with no service sentence still gets the id-required sentence
- **WHEN** a result is blocked for refinement only by a failure that carries
  no sentence (for example `LOCATION_NOT_PROVIDED` or `SPEC_NOT_FOUND`), and
  its operation needs a target id it does not have
- **THEN** the result's `guidance` is the id-required sentence, as before

#### Scenario: A result that is not blocked still gets the id-required sentence
- **WHEN** a result is resolved, not ambiguous, and its operation needs a
  target id it does not have
- **THEN** the result's `guidance` is the id-required sentence, as before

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

### Requirement: A domain-ambiguous result carries the complete domain candidates either path found
When `resolveIntent` returns a result that is domain-ambiguous because one or both resolution paths flagged competing
services (the hard refinement, or the override-gated divergence where the other path resolved), the result's `candidates`
SHALL be the complete entries of the kept result's own list when that list has at least one complete entry, and otherwise the
complete entries of the other path's list. An entry is complete when its `domainKey`, `serviceType` and `matchedAlias` are
non-empty strings and its `confidence` is a number, after the service has replaced the confidence of the candidate for the
service type the deterministic path resolved with the deterministic path's own number. A list value that is not an array, or
an entry that is not an object, SHALL count as having no complete entry and SHALL NOT make the call fail. When neither list
has a complete entry the result SHALL carry no `candidates`, and it SHALL still be `ambiguous: true` and not dispatch-ready.
When the kept result carried a list with no complete entry, the service SHALL write one log line that records it with a type,
a count and which list was returned, and SHALL NOT log any candidate's content. This requirement SHALL NOT change any dispatch
decision, readiness, confirmation token, warning code, or the tool's output schema.

#### Scenario: The AI flags the ambiguity and none of its candidates is complete
- **WHEN** both paths flag domain ambiguity, the merge keeps the AI's result, and every candidate the AI wrote lacks a
  required field or has a non-numeric `confidence`
- **THEN** the response's `candidates` are the deterministic path's, and the response has `ambiguous: true`,
  `refinementNeeded: true`, `resolved: false` and `dispatch.ready: false`

#### Scenario: The AI's candidates are not a list, or hold a value that is not an object
- **WHEN** the AI flags domain ambiguity and its `candidates` is a string, or a list containing `null`
- **THEN** the call succeeds and the response's `candidates` are the deterministic path's

#### Scenario: The AI resolves one service with incomplete candidates while the deterministic path flags ambiguity
- **WHEN** the AI resolves confidently, writes candidates none of which is complete, and the deterministic path flags domain
  ambiguity
- **THEN** the response keeps `resolved: true` and the `DOMAIN_AMBIGUITY_DIVERGENCE` warning, its `candidates` are the
  deterministic path's, and the warning names the contested services

#### Scenario: A list with one complete entry is kept alone
- **WHEN** the kept result's list has one complete entry and one incomplete entry
- **THEN** the response's `candidates` is that one complete entry, and the other path's list is not added to it

#### Scenario: Neither path has a complete candidate
- **WHEN** the kept result's list has no complete entry and the other path has no complete entry either
- **THEN** the response has no `candidates`, is `ambiguous: true` and is not dispatch-ready

#### Scenario: The deterministic number still completes a candidate before incomplete entries are dropped
- **WHEN** the AI flags domain ambiguity with a candidate whose only gap is a non-numeric `confidence`, for the service type
  the deterministic path resolved
- **THEN** that candidate is returned with the deterministic path's confidence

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
