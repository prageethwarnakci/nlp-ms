# ai-error-entry-shape Specification

## Purpose
Defines the shape of the `errors` and `warnings` entries the AI resolution path
emits, so a genuine AI failure reason (such as `CONFIDENCE_TOO_LOW`) reaches
the caller intact instead of being discarded as malformed and replaced by an
unrelated deterministic-path error.

## Requirements

### Requirement: AI-emitted errors and warnings use the canonical entry shape
Every entry the AI path emits in `errors` or `warnings` SHALL contain a string
`code`, a string `reason`, a string `message` and a numeric `httpStatus`.
Error entries SHALL use `code: "VALIDATION_FAILED"` and warning entries SHALL
use `code: "VALIDATION_WARNING"`; the specific condition (for example
`CONFIDENCE_TOO_LOW`, `LOCATION_NOT_PROVIDED`, `AI_SEMANTICALLY_REASONED`) goes in
`reason`. The AI resolution prompt SHALL show a canonical example of each
failure it instructs the AI to emit, including `CONFIDENCE_TOO_LOW`
(`httpStatus: 422`).

#### Scenario: Confidence failure in the canonical shape is preserved
- **WHEN** the AI path fails an intent with an error entry
  `{ code: "VALIDATION_FAILED", reason: "CONFIDENCE_TOO_LOW", message: "...",
  httpStatus: 422 }`
- **THEN** that entry appears in the `resolveIntent` result's `errors`

#### Scenario: The AI's failure reason is not replaced by the deterministic path's
- **WHEN** both the AI path and the deterministic path fail, and the AI's
  error entry is in the canonical shape
- **THEN** the result's `errors` contain the AI's reason (for example
  `CONFIDENCE_TOO_LOW`) and not only the deterministic path's reason (for
  example `SPEC_NOT_FOUND`)

#### Scenario: Warning in the canonical shape is preserved
- **WHEN** the AI path resolves an intent with a warning entry
  `{ code: "VALIDATION_WARNING", reason: "AI_SEMANTICALLY_REASONED", message: "...",
  httpStatus: 200 }`
- **THEN** that entry appears in the `resolveIntent` result's `warnings`

### Requirement: Malformed AI entries continue to be rejected
An AI-emitted `errors` or `warnings` entry that lacks any of the required
fields, or has a field of the wrong type, SHALL continue to be dropped from the
result and logged. This change does not introduce lenient interpretation of
malformed entries. The log line SHALL describe what was dropped by the field
name, the number dropped and, for each dropped entry, the kind of value and the
names of the required fields it lacked or had the wrong type for; it SHALL NOT
carry a dropped value or any part of one.

#### Scenario: Entry missing the numeric status is dropped
- **WHEN** the AI emits an error entry with `code`, `reason` and `message` but
  no `httpStatus`
- **THEN** the entry is dropped from the result and a warning is logged that
  names `httpStatus` as missing and does not contain the entry's `message`

#### Scenario: Entry carrying the reason in the wrong field is dropped
- **WHEN** the AI emits an error entry with `code: "CONFIDENCE_TOO_LOW"` and no
  `reason`
- **THEN** the entry is dropped from the result and a warning is logged that
  names `reason` as missing and does not contain the entry's `code` value

#### Scenario: A value that is not an array is dropped without being printed
- **WHEN** the AI emits `warnings` as a string
- **THEN** the value is dropped from the result and a warning is logged that
  carries the kind `string` and not the string

### Requirement: Kept AI entries have bounded text and keep their identity when nothing is cut
An AI-emitted `errors` or `warnings` entry that survives the shape check SHALL reach the caller with
its `message` bounded to 500 characters (one line, credential-shaped content redacted) and its `reason`
and `code` capped at 64 characters by length alone, with no trimming. An entry that the rule leaves
unchanged, and an array in which nothing is malformed and no entry changed, SHALL be returned as the
same entry and the same array. The canonical entry shape, the `httpStatus`, and the set of entries kept SHALL NOT change.
The bounds are defined by the `bounded-ai-text` capability.

#### Scenario: A canonical warning within the bounds is returned untouched
- **WHEN** the AI emits `{ code: "VALIDATION_WARNING", reason: "AI_SEMANTICALLY_REASONED", message:
  "AI semantically reasoned 'laodbanse' to 'load balancer'.", httpStatus: 200 }`
- **THEN** that same entry object appears in the `resolveIntent` result's `warnings`

#### Scenario: An over-long message is bounded and the entry is still kept
- **WHEN** the AI emits a canonical error entry whose `message` is 5000 characters
- **THEN** an entry with the same `code`, `reason` and `httpStatus` and a `message` of at most 500
  characters appears in the result's `errors`
