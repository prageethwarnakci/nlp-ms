## ADDED Requirements

### Requirement: A write whose target id passes the path check is sent after its token
The HTTP client that sends a write with `If-Match` (the ETag read, then the write) SHALL accept every path whose last segment is
one that the dispatch path builder writes for a target id (the id's `encodeURIComponent` form, for any id other than `.`, `..`, a
non-string or a string with an unpaired surrogate). It SHALL refuse with status `400` before it sends any request a path whose
last segment is not such a segment, including `.`, `..`, a percent-encoded dot, a malformed or unnecessary percent escape, a raw
character that encoding would have escaped, and an empty segment. A result that `dispatchIntent` does not refuse for its target
id SHALL therefore never be refused by the client for that id after a confirmation token was issued for it. When `resolveIntent`
or the override bootstrap cannot build or sign a confirmation body, the warning it logs SHALL NOT name a cause. It SHALL carry the
thrown error's class and message, and the message SHALL NOT contain the target id.

#### Scenario: An honest id with an underscore or a dot is sent after the token
- **WHEN** a write that takes `If-Match` is dispatched with a valid confirmation token for the id `draft_77` or `ispec.v1`
- **THEN** the ETag GET and the write are both sent to the path the token signed, and the result is `dispatched`

#### Scenario: An id that needed encoding is sent after the token
- **WHEN** a write that takes `If-Match` is dispatched with a valid confirmation token for an id such as `a/b`, `ü-1` or `a?y=1`,
  through a result posted ready or through the override bootstrap
- **THEN** the ETag GET and the write are both sent to the path with the id's encoded form as its last segment

#### Scenario: A segment the builder never writes is refused by the client
- **WHEN** the client is given a path whose last segment is `.`, `..`, `%2E%2E`, `%61`, `a%2fb`, `%C3`, `a b` or empty
- **THEN** it returns status `400` and sends no request

#### Scenario: The gate's log entry carries the error, not a guess
- **WHEN** `resolveIntent` cannot sign the confirmation body because `DISPATCH_TOKEN_SECRET` is not set, or the path builder
  refuses the target id
- **THEN** the result is not dispatch-ready, and the one warning logged does not mention `DISPATCH_TOKEN_SECRET` in its text, and
  carries the error class (`Error` or `TargetIdPathError`) and the error message

#### Scenario: The bootstrap's log entry carries the error, not a guess
- **WHEN** an override of a not-ready write cannot bootstrap a confirmation token because `DISPATCH_TOKEN_SECRET` is not set
- **THEN** the result is `needs_confirmation` with no token, and the one warning logged does not mention `DISPATCH_TOKEN_SECRET`
  in its text, and carries the error class and the error message

### Requirement: A dispatched path never carries an unfilled placeholder
A catalogue operation whose path has a placeholder the dispatcher does not fill with a target id (any placeholder other than `{id}`
and `{draftId}`, such as the report reads' `{intentId}`) SHALL be refused by `dispatchIntent` with `status: "error"` and
`error.code: "UNSUPPORTED_OPERATION"`, for every target, as a dry run, a read, or an override, and SHALL send no request and
issue no confirmation token. Every catalogue operation with such a placeholder SHALL be a read. A read whose catalogue path takes
`{id}` or `{draftId}`, posted with a target that names no id (no target, or an empty or falsy id under every key), SHALL be refused
with `status: "needs_renegotiation"` and `error.code: "MISSING_TARGET_ID"`, as a write without an id is, and SHALL send no request.
A read whose path takes no placeholder SHALL be built and sent without a target as before. A write whose catalogue path takes
`{id}` or `{draftId}`, posted with a target that names no id, SHALL be refused by `dispatchIntent` with `status:
"needs_renegotiation"` and `error.code: "MISSING_TARGET_ID"` before any confirmation body is built or signed, so that the
override bootstrap issues no token for it and no preview is returned.

#### Scenario: A report read is refused
- **WHEN** `getIntentReport` or `listIntentReports` is posted to `dispatchIntent` with any target, ready, as a dry run or with
  `override: true`
- **THEN** the result has `status: "error"` and `error.code: "UNSUPPORTED_OPERATION"`, no request, no confirmation token, and
  nothing is sent

#### Scenario: A read with no id asks for the id
- **WHEN** `getIntent`, `getSpecification` or `getDraft` is posted with no target, an empty target or an empty id, ready or as a
  dry run
- **THEN** the result has `status: "needs_renegotiation"` and `error.code: "MISSING_TARGET_ID"`, no request, and nothing is sent

#### Scenario: A write with no id gets no token
- **WHEN** a not-ready `deleteIntent`, `submitExistingDraft`, `replaceIntent`, `deleteDraft` or `retireSpecification` with no id
  is posted with `override: true` and no token, or posted ready with no token
- **THEN** the result has `status: "needs_renegotiation"` and `error.code: "MISSING_TARGET_ID"`, no confirmation token, no
  request, and nothing is sent

#### Scenario: A list still needs no id
- **WHEN** `listIntents` is posted ready with no target
- **THEN** `GET /intentManagement/v5/intent` is sent, as before

### Requirement: The posted target id is bounded where it is logged and stored
The target id taken from the posted operation for the `Dispatch override accepted` log entry and the dispatch audit row's
`target_id` SHALL be at most 128 characters. A longer id SHALL be cut to its first 128 characters, and an id of at most 128
characters SHALL be recorded unchanged. The id SHALL NOT be trimmed, collapsed or redacted, so the recorded value is always a
prefix of the posted id. The log entry and the row SHALL carry the same value. The audit table's schema SHALL NOT change.

#### Scenario: A long posted id is cut
- **WHEN** a dispatch, with or without an accepted override, posts a target id of 10 000 characters
- **THEN** the row's `target_id`, and the log entry's `targetId` when the override is accepted, are its first 128 characters

#### Scenario: An id of at most 128 characters is recorded as posted
- **WHEN** a dispatch posts a target id of 128 characters, a UUID, or an id with leading whitespace, a tab or a `key=value` shape
- **THEN** the row and the log entry carry exactly that id

### Requirement: A sentence's full stop is not part of an extracted id
The deterministic classifier SHALL NOT include a trailing `.` in a target id it extracts from the request text. It SHALL keep every
`.` inside the id, and a trailing `-` or `_`. The minimum id length of three characters SHALL apply to the id without its trailing
`.`.

#### Scenario: A full stop after the id
- **WHEN** the request is "cancel intent int-123." or "delete intent int-123..."
- **THEN** the extracted `intentId` is `int-123`

#### Scenario: Dots inside the id are kept
- **WHEN** the request is "delete intent ispec.v1" or "activate specification draft ispec.v1."
- **THEN** the extracted id is `ispec.v1`

#### Scenario: Too short without the full stop
- **WHEN** the request is "delete intent a1."
- **THEN** no target id is extracted
