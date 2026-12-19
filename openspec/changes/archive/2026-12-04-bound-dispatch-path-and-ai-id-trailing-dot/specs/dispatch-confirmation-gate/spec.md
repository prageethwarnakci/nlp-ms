## ADDED Requirements

### Requirement: The request path is bounded where it is logged and stored
The request path that `dispatchIntent` records in the dispatch audit row's `request_path` and in the `Executing dispatch request`
log entry SHALL be at most 1280 characters. A longer path SHALL be cut to its first 1280 characters, and a path of at most 1280
characters SHALL be recorded unchanged. The path SHALL NOT be trimmed, collapsed or redacted, so the recorded value is always a
prefix of the built path. Every path whose target id is at most 128 characters SHALL be recorded whole, however the id is encoded.
The request that is sent, and the `request` returned to the caller, SHALL keep the whole path. A path that is not a string SHALL
still be recorded as null. The audit table's schema SHALL NOT change.

#### Scenario: A long id's path is cut in the row and the log entry
- **WHEN** a `getIntent` read with a target id of 10 000 characters is dispatched
- **THEN** the request is sent to the whole path, the result's `request.path` is the whole path, and the row's `request_path` and
  the `Executing dispatch request` entry's `path` are both its first 1280 characters

#### Scenario: A posted preview path is cut
- **WHEN** a result is posted with `dispatch.ready: true` and a confirmation body whose path has 10 000 or 1281 characters
- **THEN** the row's `request_path` is its first 1280 characters

#### Scenario: A path of at most 1280 characters is recorded as built
- **WHEN** the recorded path has exactly 1280 characters, or has leading whitespace, a tab or a `key=value` shape
- **THEN** the row carries exactly that path

#### Scenario: Every catalogue path with a 128-character id is recorded whole
- **WHEN** any catalogue operation whose path takes `{id}` or `{draftId}` is previewed with a target id of 128 characters that each
  encode to nine characters
- **THEN** the row's `request_path` equals the built path

### Requirement: An AI-written target id that ends in a full stop is not kept
`resolveIntent`'s check of the AI operation object SHALL NOT keep a target id whose last character is `.`, under any id key. Such an
id SHALL be removed, not cut, like any other malformed id, and a target it leaves with no id SHALL be removed. Every `.` inside an id
SHALL be kept, and so SHALL a trailing `-` or `_`, as the deterministic extractor keeps them.

#### Scenario: A full stop copied from the sentence
- **WHEN** the AI writes the target id `int-123.`, `int-123..` or `ispec.v1.`
- **THEN** that id is removed from the result's target

#### Scenario: Dots inside the id are kept
- **WHEN** the AI writes the target id `ispec.v1`, `int-1.2.3`, `draft_77` or `int-123-`
- **THEN** the target is returned unchanged

#### Scenario: The extractor and the check agree
- **WHEN** the request is "cancel intent int-123."
- **THEN** the deterministic id is `int-123`, which the check keeps, and the AI id `int-123.` is removed

### Requirement: The id-required renegotiation reads the target id the way the dispatcher does
`resolveIntent` SHALL return `renegotiationReason: "TARGET_ID_REQUIRED"` for an in-scope, explicitly stated read or destructive
operation that requires a target only when the target names no id under any key the dispatcher reads (`id`, `draftId`, `intentId`,
`specId`). A result whose target names its id under `id` SHALL receive the same dispatch decision as the same id under `intentId`.
No such result SHALL become dispatch-ready, or be issued a confirmation token, because of this requirement.

#### Scenario: An AI target id under `id`
- **WHEN** an AI-only or diverging result carries a `getIntent` or `deleteIntent` with `target: { id: "int-777" }`
- **THEN** the result keeps that target, its `renegotiationReason` is not `TARGET_ID_REQUIRED`, it is withheld by
  `AI_ONLY_UNCORROBORATED` or `OPERATION_DIVERGENCE`, it has no confirmation token, and its decision equals the one for
  `target: { intentId: "int-777" }`

#### Scenario: No id under any key
- **WHEN** an AI-only `getIntent` carries no target or an empty one
- **THEN** the result has `renegotiationReason: "TARGET_ID_REQUIRED"` and `dispatch: { ready: false }`

#### Scenario: An MCP caller cannot post `target.id` back
- **WHEN** a result held with `target: { id }` is posted to `dispatchIntent` through its MCP input schema with `override: true`
- **THEN** the schema removes `id`, and the call is refused with `MISSING_TARGET_ID`, with no confirmation token and no request
