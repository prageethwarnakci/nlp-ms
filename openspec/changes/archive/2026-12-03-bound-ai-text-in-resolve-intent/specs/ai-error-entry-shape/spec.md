## ADDED Requirements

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

## MODIFIED Requirements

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
