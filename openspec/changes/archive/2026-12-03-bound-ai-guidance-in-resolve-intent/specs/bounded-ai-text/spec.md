## ADDED Requirements

### Requirement: The AI-written top-level guidance is bounded before a caller sees it
When the AI model's answer carries a top-level `guidance`, the service SHALL bound it once, where the AI's answer becomes a
result and before any merge, gate or response step reads it, on every path, whether the AI's answer is resolved or not. A
string `guidance` SHALL be one line (every run of whitespace is one space, trimmed), have credential-shaped content masked
on a best-effort basis (the rule of `boundAiText`), and be at most `MAX_AI_TEXT_LENGTH` (500) characters in total, a longer
one ending in the `...(truncated)` marker. A `guidance` that is not a string, or that is empty after that rule, SHALL be
removed from the result. A string that the rule leaves unchanged SHALL be kept as written and the result object SHALL NOT be
copied. When the rule changes or removes the value, the service SHALL write one log line that records the outcome, the
received type and, for a string, its length, and SHALL NOT log the text. Guidance the service writes itself SHALL be returned
byte for byte unchanged. The bound SHALL NOT change which guidance a response carries when the AI's bounded guidance is a
non-empty string, nor any dispatch decision, readiness, confirmation token, warning or the response's conformance to the
tool's output schema. Whether the AI's guidance is true, and whether it should be kept at all, is not decided by this
requirement.

#### Scenario: A very long AI-written guidance is cut
- **WHEN** the AI's answer carries a `guidance` of several thousand characters, on a path that returns the AI's result
- **THEN** the response's `guidance` is the first 486 characters followed by `...(truncated)`, 500 characters in total, and
  no log call and no audit write carries the long text

#### Scenario: A credential-shaped AI-written guidance is masked
- **WHEN** the AI's `guidance` contains `Authorization: Bearer <token>` or `password=<value>`
- **THEN** the token and the value appear in neither the response, any log call nor the audit write

#### Scenario: The bound holds on an unresolved AI answer
- **WHEN** the AI's answer is unresolved, with or without `refinementNeeded: true`, and carries a long `guidance`
- **THEN** the response's `guidance` is bounded

#### Scenario: A multi-line AI-written guidance becomes one line
- **WHEN** the AI's `guidance` spans several lines
- **THEN** the response's `guidance` is the same words on one line

#### Scenario: A guidance that is not text, or is blank, is removed
- **WHEN** the AI's `guidance` is an object, an array, a number, a boolean, `null`, an empty string or only whitespace
- **THEN** the AI's value is not in the response, and the response satisfies the tool's output schema

#### Scenario: An honest short AI-written guidance is unchanged
- **WHEN** the AI's `guidance` is one line, at most 500 characters and has nothing credential-shaped in it, such as the
  sentences the prompt gives as examples
- **THEN** the response's `guidance` is that text byte for byte, and no bound log line is written

#### Scenario: Guidance the service writes is unchanged
- **WHEN** the service writes its own guidance (the missing-intent and too-brief sentences, the deterministic path's
  domain-ambiguity and undetermined-service-type sentences, the ambiguous-operation sentence, the three renegotiation
  sentences, and the two proceed-or-re-send sentences for a rewritten query)
- **THEN** the response's `guidance` is that sentence byte for byte, including where the AI also wrote a guidance and the
  service's sentence replaces it

#### Scenario: The bound does not change the dispatch decision
- **WHEN** the same AI answer is resolved once with a long `guidance` and once without one
- **THEN** the two responses have the same `dispatch` (readiness and confirmation token), warnings and operation

#### Scenario: A bounded AI guidance still takes the place of a service sentence written only when unset
- **WHEN** the AI's bounded `guidance` is a non-empty string and the service would write the ambiguous-operation sentence
  only when no guidance is set
- **THEN** the response's `guidance` is the AI's bounded text, as before this change (the owner decision of issue #239)
