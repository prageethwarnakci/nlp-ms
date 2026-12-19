## ADDED Requirements

### Requirement: Every field of the AI-written operation object is checked before a caller, a log or the audit row sees it
When the AI model's answer carries a top-level `operation` object that the existing check keeps (its `operation` and
`operationClass` are strings and its `inScope` is a boolean), the service SHALL check every other field of it once, where the
AI's answer becomes a result and before any merge, gate, log or response step reads it, on every path, whether the AI's answer is
resolved or not. A broken required field SHALL get the service's own value and SHALL NOT make the operation absent: an `operation`
that is not a catalogued operation or the `unknown` sentinel SHALL become `unknown`; an `operationClass` outside `create`,
`conditional`, `read`, `destructive` and `unknown` SHALL become `unknown`; a `service` other than `ic-ms` or `id-ms` SHALL become
the catalogue's service for the operation (`ic-ms` for `unknown`); a `confidence` that is not a finite number SHALL become `0`. A
`reason` SHALL be kept only if bounding it as an identifier (one line, credential-shaped content masked, at most
`MAX_AI_IDENTIFIER_LENGTH` characters) leaves it unchanged, and SHALL otherwise be removed; it SHALL never be rewritten. A
`confidenceReason` SHALL be bounded as AI text (`MAX_AI_TEXT_LENGTH`), and removed if it is not a string or is empty once
bounded. `null` in an optional field SHALL be left as it is. Any key other than `service`, `operation`, `operationClass`,
`inScope`, `confidence`, `confidenceReason`, `target`, `candidates` and `reason` SHALL be removed. No AI answer's operation object
SHALL make the response violate the tool's output schema. The check SHALL NOT change any dispatch decision, readiness,
confirmation token or warning for an answer in the shape the prompt asks for, and SHALL NOT make any answer dispatch-ready that
was not. An operation object in the prompt's shape SHALL be returned as the same object, with no log line. When the check changes
something, the service SHALL write one log line that names each changed field with its outcome and received type and counts the
removed keys, and SHALL NOT log a value.

#### Scenario: A missing or malformed confidence does not break the output schema and keeps the hold
- **WHEN** the AI's operation object has no `confidence`, or a `null` or string one, on a path that keeps the AI's operation
- **THEN** the response's `operation.confidence` is `0`, the response satisfies the tool's output schema, dispatch is withheld as
  for the same answer with a confidence, and `dispatchIntent` refuses `override: true` for it

#### Scenario: An unknown service does not break the output schema
- **WHEN** the AI's `service` is missing, a number, or a string other than `ic-ms` and `id-ms`
- **THEN** the response's `operation.service` is the catalogue's service for the named operation, the audit row records that
  service, and the response satisfies the tool's output schema

#### Scenario: An operation name that is AI text reaches no sink
- **WHEN** the AI's `operation.operation` is several thousand characters, credential-shaped, or a short name the catalogue does
  not hold
- **THEN** the response, the audit row and every log call carry `unknown` and not the AI's text, and dispatch is withheld

#### Scenario: A malformed operation is never replaced by the deterministic one
- **WHEN** both paths resolved, the AI's operation names a different operation from the deterministic one, and its
  `confidence` is missing or its name is not catalogued
- **THEN** the result is not dispatch-ready and carries no confirmation token

#### Scenario: An operation class that is AI text reaches no sink
- **WHEN** the AI's `operationClass` is several thousand characters or credential-shaped
- **THEN** the response, the audit row and every log call carry `unknown` and not the AI's text

#### Scenario: A reason that is not an identifier is removed, and `defined` is neither forged nor lost
- **WHEN** the AI's `reason` is a number, several thousand characters, credential-shaped, or `defined` with surrounding whitespace
- **THEN** the response's operation has no `reason`, so the answer is not treated as explicitly defined; and when the AI's
  `reason` is exactly `defined` it is kept and the answer is treated as explicitly defined, as before

#### Scenario: A confidence reason is bounded
- **WHEN** the AI's `confidenceReason` is several thousand characters or contains `Authorization: Bearer <token>` or
  `password=<value>`
- **THEN** the response carries at most 500 characters of it on one line, with neither the token nor the value

#### Scenario: An extra key on the operation object is removed
- **WHEN** the AI's operation object carries a key outside its own nine
- **THEN** the key appears in no response field and no log call

#### Scenario: An honest operation object is unchanged
- **WHEN** the AI's operation object is in the prompt's shape, including `"reason": null`, `"candidates": null` and the
  prompt's own `target`
- **THEN** the result's operation is the same object, the response, decision and token are those of today, and no line about
  the check is logged

### Requirement: An AI-written target id is validated before it can reach a request path
A target id the AI wrote (`id`, `intentId`, `draftId` or `specId` of the operation's `target`) SHALL be kept only if it is a string
of 1 to `MAX_AI_IDENTIFIER_LENGTH` characters that starts with a letter or a digit and holds only letters, digits, `.`, `_` and
`-`. Any other id value SHALL be removed, except `null`, which SHALL be left as it is. Any other key of `target` SHALL be removed.
A `target` that is not an object SHALL be removed, and so SHALL a `target` the check empties. An id SHALL NOT be cut, masked or
otherwise rewritten. An id in that shape SHALL be returned unchanged, so the request path an honest answer produces is unchanged.

#### Scenario: An id that would change the shape of the request path is removed
- **WHEN** the AI's `target.intentId` is `../../admin/x?y=1`, or a target id is credential-shaped or several thousand characters
- **THEN** the response carries no such id, and posting the response to `dispatchIntent` with `override: true` builds no request
  path containing it

#### Scenario: A target of the wrong type does not break the output schema
- **WHEN** the AI's `target` is a string, or one of its ids is a number
- **THEN** the response satisfies the tool's output schema

#### Scenario: A removed id leads to a renegotiation, not to another resource
- **WHEN** the AI's answer names an operation that needs a target and its only target id is removed
- **THEN** the result is not dispatch-ready and asks for the id

#### Scenario: A well-shaped id is unchanged
- **WHEN** the AI's target id is in the shape above, such as `int-4821`, `ispec-hss-001` or a UUID
- **THEN** the response carries it exactly as written

### Requirement: The incomplete-operation warning carries types, never values
When the existing check treats the AI's `operation` object as absent, its warning SHALL record the received type of the object
and of its `operation`, `operationClass` and `inScope` fields, and SHALL NOT record any value of the object.

#### Scenario: A credential in an incomplete operation object is not logged
- **WHEN** the AI's operation object has no `inScope` and its `reason` is credential-shaped
- **THEN** no log call carries the credential, and the warning names the received types
