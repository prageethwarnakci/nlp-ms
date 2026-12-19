# dispatch-confirmation-gate Specification

## Purpose
Defines how `dispatchIntent` decides that a real dispatch needs a verified
confirmation token, so that the decision is made from the operation catalogue and
not from the class label the caller sends back, and what a confirmed dispatch
executes: the request its confirmation token signed, sent to the service the
catalogue names for the operation, not what the caller posts back. It covers only
the confirmation requirement, the request executed under it (its path, target id
and destination), the copy of that request returned to the caller, the status a
dry run reports, and the target id `resolveIntent` hands on for it (an AI id
that ends in a full stop, and when a missing id is asked for), not the rest of
`dispatchIntent`. Created by change
`harden-dispatch-confirmation-class-trust`; extended by changes
`dispatch-bind-request-to-signed-body`,
`dispatch-strip-bearer-from-returned-request`,
`encode-target-ids-in-dispatch-path`, `close-dispatch-target-id-gaps`,
`summary-uses-catalogue-class-and-dry-run-status`,
`bound-dispatch-path-and-ai-id-trailing-dot` and
`one-target-id-rule-and-no-ai-location-check`.

## Requirements

### Requirement: The confirmation requirement is derived from the operation catalogue
For a real (non-dry-run) dispatch, `dispatchIntent` SHALL decide whether a
verified confirmation token is required from the safety class that the operation
catalogue assigns to the operation named in the resolve result, and SHALL NOT use
the `operationClass` value carried in the resolve result for that decision. Only
an operation the catalogue classifies as `read` is exempt. An operation that the
catalogue does not contain, or whose catalogue class is not one of `create`,
`conditional`, `read` or `destructive`, SHALL NOT be exempt. The decision SHALL be
the same whether or not the readiness flag in the resolve result is set and
whether or not `override:true` was passed. A token SHALL be accepted only when it
verifies against the confirmation body; an unverified token SHALL NOT reach
request execution.

#### Scenario: A write labelled as a read is verified, create
- **WHEN** a real dispatch names a catalogue `create` operation, the resolve
  result's `operationClass` is `read`, `override:true` is passed, and the
  confirmation token is a non-empty string that was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  and no request is sent to IC-MS or ID-MS

#### Scenario: A write labelled as a read is verified, conditional
- **WHEN** a real dispatch names a catalogue `conditional` operation with a
  target id, the resolve result's `operationClass` is `read`, and the
  confirmation token is a non-empty string that was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  and no request is sent to IC-MS or ID-MS

#### Scenario: A write labelled as a read is verified, destructive
- **WHEN** a real dispatch names a catalogue `destructive` operation with a
  target id, the resolve result's `operationClass` is `read`, and the
  confirmation token is a non-empty string that was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  and no request is sent to IC-MS or ID-MS

#### Scenario: A mislabelled write without a token enters the confirmation step
- **WHEN** a real dispatch with `override:true` names a catalogue write operation,
  the resolve result is not dispatch-ready, its `operationClass` is `read`, and no
  confirmation token is supplied
- **THEN** the result has `status: "needs_confirmation"`, carries a freshly signed
  confirmation token and the request that would be sent, and no request is sent
  to IC-MS or ID-MS

#### Scenario: A mislabelled write with a valid token dispatches exactly like the honest one
- **WHEN** a real dispatch names a catalogue write operation with the label
  `read` and supplies the token returned by the `needs_confirmation` step for the
  same operation, target and body
- **THEN** the dispatch proceeds and sends the same request it would send for the
  same input carrying the catalogue's own class

#### Scenario: An honestly labelled read needs no token
- **WHEN** a real dispatch names a catalogue `read` operation, the resolve result's
  `operationClass` is `read`, and no confirmation token is supplied
- **THEN** the read is dispatched and no confirmation token is demanded

#### Scenario: A read operation carrying a write-class label needs no token
- **WHEN** a real dispatch names a catalogue `read` operation and the resolve
  result's `operationClass` is a write class such as `create`
- **THEN** the read is dispatched without a confirmation token, because the class
  that governs the decision is the catalogue's

#### Scenario: An operation the catalogue does not contain is never exempt
- **WHEN** a real dispatch names an operation that is not in the catalogue and the
  resolve result's `operationClass` is `read`
- **THEN** the result is not `dispatched` and no request is sent to IC-MS or ID-MS

#### Scenario: An operation whose catalogue class is not a standard class is never exempt
- **WHEN** a real dispatch names an operation that the catalogue lists with a
  class other than `create`, `conditional`, `read` or `destructive` (for example a
  missing `x-safety-class`, which parses as `unknown`), the resolve result's
  `operationClass` is `read`, and the confirmation token is a non-empty string that
  was not signed by the server
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`,
  because the confirmation requirement applies, and no request is sent to IC-MS or
  ID-MS

### Requirement: A class that disagrees with the catalogue is observable and never trusted
When the `operationClass` in a resolve result differs from the catalogue's class
for a catalogued operation (a missing `operationClass` counts as a difference),
`dispatchIntent` SHALL log one structured warning that records the operation name,
the supplied class in a bounded form, the catalogue class and the request
identifier. The bounded form is the supplied class itself when it is one of
`create`, `conditional`, `read`, `destructive` or `unknown`; the fixed marker
`invalid` when it is any other string or a value that is not a string; and the
fixed marker `absent` when none was supplied (undefined or null). The warning
SHALL NOT include the raw supplied value when it is not one of those classes (it is
free text chosen by the caller), the request body, the confirmation body or any
token. The mismatch alone SHALL NOT produce a new status or error code. For a
catalogued operation, the `operationClass` on a `needs_confirmation`
response SHALL be the catalogue's class. For an operation the catalogue does not
contain there is no catalogue class to report: a `needs_confirmation` response
SHALL echo the supplied class unchanged, and the dispatcher's own
`UNKNOWN_OPERATION` and `UNSUPPORTED_CLASS` outcomes keep echoing the supplied
class as they do today. In none of those places SHALL the supplied class influence
whether confirmation is required or which request is built.

#### Scenario: A mismatch is logged
- **WHEN** a dispatch names a catalogue `create` operation and the supplied
  `operationClass` is `read`
- **THEN** exactly one structured warning is logged that names the operation, the
  supplied class `read` (a recognised class, so logged as it is) and the catalogue
  class `create`, and it contains no token or request body

#### Scenario: A non-class label is logged as invalid
- **WHEN** a dispatch names a catalogue `create` operation and the supplied
  `operationClass` is not one of the recognised classes, for example a nonsense
  word, an oversized string, a multi-line string, a string that looks like a token,
  or a value that is not a string
- **THEN** exactly one structured warning is logged whose supplied class is
  `invalid`, the raw supplied value appears nowhere in the logged call, and the
  request is otherwise handled exactly as for any other mismatching label

#### Scenario: A missing class is logged as absent
- **WHEN** a real dispatch with `override:true` and no token names a catalogue
  write operation, the resolve result is not dispatch-ready, and the result carries
  no `operationClass`
- **THEN** the confirmation requirement still applies, so the result has
  `status: "needs_confirmation"` with a freshly signed confirmation token and no
  request is sent to IC-MS or ID-MS, its `operationClass` is the catalogue's class,
  and exactly one structured warning is logged whose supplied class is `absent`

#### Scenario: A consistent class is not logged
- **WHEN** a dispatch names a catalogue `create` operation and the supplied
  `operationClass` is `create`
- **THEN** no class-mismatch warning is logged

#### Scenario: The echoed class is the catalogue's for a catalogued operation
- **WHEN** a mislabelled write on a catalogued operation receives a
  `needs_confirmation` response
- **THEN** the response's `operationClass` is the catalogue's class for the
  operation, not the supplied `read`

#### Scenario: An uncatalogued operation echoes the supplied class unchanged
- **WHEN** a real dispatch with `override:true` and no token names an operation
  that is not in the catalogue, the resolve result is not dispatch-ready, and its
  `operationClass` is `read`
- **THEN** the result has `status: "needs_confirmation"`, its `operationClass` is
  the supplied `read` because no catalogue class exists, and no request is sent to
  IC-MS or ID-MS

### Requirement: The signed path is the path that is dispatched
The confirmation body that `resolveIntent` signs and the request that `dispatchIntent`
builds SHALL fill the catalogue path of an operation with the same target id: the first
of `id`, `draftId`, `intentId`, `specId` that the target carries, for both the `{id}` and
the `{draftId}` placeholder. For every operation in the catalogue and every shape of
target, the signed `method` and `path` SHALL equal the method and path of the request the
dispatcher builds. A target with no id keeps an empty id segment in the signed path.

#### Scenario: A target that carries two different ids
- **WHEN** a destructive operation whose path takes `{id}` is resolved with a target
  that carries both an `intentId` and a different `draftId`
- **THEN** the signed `path` ends with the `draftId` and the request sent is the same
  request that was sent for this result before this change, to the same path

#### Scenario: A target that names the draft id as intentId
- **WHEN** a draft operation whose path takes `{draftId}` is resolved with a target
  that carries only an `intentId`
- **THEN** the signed `path` ends with that id, not with an empty segment, and the
  request sent is the same as before this change

#### Scenario: Every catalogue operation agrees
- **WHEN** the signed body and the dispatched request are built for each operation in the
  catalogue with each of: only `intentId`, only `draftId`, only `specId`, only `id`, and
  two different ids
- **THEN** their methods and paths are equal

### Requirement: The destination service follows the catalogue entry of the operation
`dispatchIntent` SHALL choose the service that receives a request, its base URL and its
bearer token from the `service` the operation catalogue assigns to the operation named in
the result, and SHALL NOT use the `service` value carried in the posted result for that.
This holds for real dispatches, dry-runs and the `needs_confirmation` preview alike. The
`target_service` of the dispatch audit row SHALL be that same catalogue service (and no service
when the named operation is not in the catalogue or the result names none), never the posted
`service`.

#### Scenario: An IC-MS operation posted as an ID-MS one
- **WHEN** a real dispatch of a catalogue `ic-ms` operation carries `service: "id-ms"`
- **THEN** the request is sent to the IC-MS base URL with the IC-MS bearer token

#### Scenario: An ID-MS operation posted as an IC-MS one
- **WHEN** a real dispatch of a catalogue `id-ms` operation carries `service: "ic-ms"`
- **THEN** the request is sent to the ID-MS base URL with the ID-MS bearer token

#### Scenario: A read or a dry-run does not take the service from the result either
- **WHEN** a read, or a dry-run, names a catalogue `ic-ms` operation and carries
  `service: "id-ms"`
- **THEN** the request is built for IC-MS, with the IC-MS bearer token

#### Scenario: The audit row names the service that was contacted
- **WHEN** a real dispatch of a catalogue `ic-ms` operation carries `service: "id-ms"` (or an
  `id-ms` operation carries `service: "ic-ms"`), and also when such a dispatch is refused with
  `CONFIRMATION_MISMATCH`
- **THEN** the audit row's `target_service` is the catalogue's service for the operation

### Requirement: The request returned to the caller carries no credential
Every `request` that `dispatchIntent` returns to its caller SHALL be free of the
`Authorization` header, whatever the outcome: `needs_confirmation`, `dry_run`,
`dispatched`, `rejected` after the downstream service answered, `needs_renegotiation`,
and any other status that carries a `request`. The service bearer token
(`IC_MS_BEARER_TOKEN`, or for an ID-MS operation `ID_MS_BEARER_TOKEN` falling back to
`IC_MS_BEARER_TOKEN`) SHALL NOT appear in the returned `request`, in a header or
anywhere else. The returned `request` SHALL keep its `method`, `path`, `body` and its
other headers (`Content-Type`), and SHALL still carry a `headers` object when no header
remains, so that the result keeps validating against the tool's output schema. The
requests actually sent to IC-MS and ID-MS SHALL still carry `Authorization: Bearer
<token>` exactly as before, including both calls of a conditional or destructive
operation (the ETag read and the update); removing the header from what is returned
SHALL NOT remove it from what is sent, and SHALL NOT change what is sent in any other
respect.

#### Scenario: A needs_confirmation preview carries no Authorization
- **WHEN** a write operation is dispatched without a confirmation token and the result
  is `status: "needs_confirmation"` with a `request`
- **THEN** that `request` has the method, path, body and `Content-Type` of the request
  that would be sent, has no `Authorization` header in any letter case, and the serialized
  `request` does not contain the configured token

#### Scenario: A dry run of a write carries no Authorization
- **WHEN** a dispatch with `dryRun:true` names a create, a conditional or a destructive
  operation
- **THEN** the result has `status: "dry_run"`, its `request` has no `Authorization`
  header, and no request is sent to IC-MS or ID-MS

#### Scenario: A dry run of a read carries no Authorization either
- **WHEN** a dispatch with `dryRun:true` names a read operation
- **THEN** the result carries the request that would be sent, with the status it carried
  before this change, that `request` has no `Authorization` header, and no request is
  sent to IC-MS or ID-MS

#### Scenario: An executed request is returned without Authorization and was sent with it
- **WHEN** a real dispatch of a read or of a confirmed write is sent and answered
  successfully
- **THEN** the result has `status: "dispatched"`, its `request` has no `Authorization`
  header, and the request received by the stubbed IC-MS or ID-MS carried
  `Authorization: Bearer <token>`

#### Scenario: A refused-by-the-service result carries no Authorization either
- **WHEN** a real dispatch is sent and the downstream service answers with a status the
  tool reports as `rejected` or `needs_renegotiation`
- **THEN** the result's `request` has no `Authorization` header, and the request that
  was sent carried it

#### Scenario: Both calls of a conditional write are authenticated
- **WHEN** a confirmed conditional or destructive operation is dispatched, which reads
  the ETag first and then sends the update with `If-Match`
- **THEN** both requests received by the service carry `Authorization: Bearer <token>`,
  the update also carries `If-Match`, and the `request` on the result has no
  `Authorization` header

#### Scenario: An ID-MS operation still uses the ID-MS token, or the IC-MS fallback
- **WHEN** an ID-MS operation is dispatched with `ID_MS_BEARER_TOKEN` set, and again with
  only `IC_MS_BEARER_TOKEN` set
- **THEN** the request received by ID-MS carries the ID-MS token in the first case and
  the IC-MS token in the second, and neither token appears in the returned `request`

#### Scenario: Nothing is added when no token is configured
- **WHEN** an operation is dispatched with neither `IC_MS_BEARER_TOKEN` nor
  `ID_MS_BEARER_TOKEN` set
- **THEN** no `Authorization` header is sent, none is returned, and the result is
  otherwise the same as before

### Requirement: A target id fills its request path as one encoded path segment
Wherever a catalogue path that takes `{id}` or `{draftId}` is filled with a target id (the path `resolveIntent` signs, the
`needs_confirmation` preview, a dry run, a read and a write that `dispatchIntent` sends), the id SHALL be encoded with
`encodeURIComponent` before it fills the placeholder, so that it fills exactly one path segment and no character of it is read as
a path, query or fragment delimiter, a dot segment, a replacement pattern or another placeholder. An id made only of characters
that `encodeURIComponent` leaves unchanged SHALL fill the path exactly as before, so its signed confirmation body and token are
unchanged. An id that cannot fill one segment naming one resource SHALL be refused: a value that is not a string, the strings
`.` and `..`, and a string that `encodeURIComponent` cannot encode (one with an unpaired surrogate). `dispatchIntent` SHALL refuse
such a result before it builds, signs or verifies a confirmation body, with `status: "needs_renegotiation"` and `error.code:
"INVALID_TARGET_ID"`, SHALL send no request to IC-MS or ID-MS and SHALL issue no token; the error message and the one log line for
the refusal SHALL NOT include the id. The empty string SHALL remain "no id", as before. An operation whose catalogue path takes no
id SHALL NOT be refused for its target. A confirmation token signed over a path the encoding now builds differently SHALL be
refused (`CONFIRMATION_MISMATCH` naming `path`, or `INVALID_TOKEN` when the body is rebuilt from the posted result) and SHALL NOT
cause a request to any path.

#### Scenario: An honest id fills the same path, and its token still dispatches
- **WHEN** a result for a catalogue operation whose path takes an id carries an id the deterministic extractor or the AI shape
  check can produce (for example `int-1234`, `draft-77`, `ispec.v1`, `draft_77`)
- **THEN** the signed `path`, the confirmation token, the dry-run `request.path` and the request sent are the same as before this
  change

#### Scenario: Delimiters in an id stay inside one segment
- **WHEN** a result posted to `dispatchIntent` for a read whose path takes `{id}` carries an id that contains `/`, `..` inside a
  longer id, `?`, `#`, `%`, a space, a tab, a newline, a non-ASCII character, `$` or `{draftId}`
- **THEN** the dry-run `request.path` is the catalogue path with the id's `encodeURIComponent` form as its last segment, and the
  GET that is sent goes to that same path on the IC-MS or ID-MS host, not to another resource

#### Scenario: An id that cannot be one segment is refused before anything is signed or sent
- **WHEN** a result posted to `dispatchIntent` for an operation whose path takes an id carries `.`, `..`, a non-string id, or a string
  with an unpaired surrogate, as a dry run, a read, a write with a token, or with `override: true` and no token
- **THEN** the result has `status: "needs_renegotiation"` and `error.code: "INVALID_TARGET_ID"`, no confirmation token is returned,
  no request is sent, and neither the error message nor any log line contains the id

#### Scenario: An empty id is still no id
- **WHEN** a write whose path takes an id carries an empty id
- **THEN** the dispatch outcome is `MISSING_TARGET_ID`, as before this change

#### Scenario: A token signed before this change for an id that now encodes differently is refused
- **WHEN** a real dispatch carries a confirmation body and token signed over the raw path of an id that `encodeURIComponent` changes,
  posted as ready with that body, or posted not ready with `override: true`
- **THEN** the result has `status: "rejected"` with `error.code` `CONFIRMATION_MISMATCH` naming `path`, or `INVALID_TOKEN`, and no
  request is sent to any path

#### Scenario: A token signed before this change for an honest id still dispatches the same request
- **WHEN** a real dispatch carries a confirmation body and token signed before this change for an id made of unreserved characters
- **THEN** the token verifies and the requests sent are the ones that body describes

#### Scenario: A target the path does not use is not checked
- **WHEN** a create or a list operation carries a target with `..` or a non-string id
- **THEN** the request is built and handled as before this change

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
A catalogue operation whose path has a placeholder the dispatcher does not fill (any placeholder other than `{id}`, `{draftId}` and
the report reads' `{intentId}`) SHALL be refused by `dispatchIntent` with `status: "error"` and `error.code: "UNSUPPORTED_OPERATION"`,
for every target, as a dry run, a read, or an override, and SHALL send no request and issue no confirmation token. No catalogue
operation SHALL have such a placeholder. An operation whose catalogue path takes a placeholder, posted with a target that does not
name the id that fills it (no target, or an empty or falsy id: for a path with one placeholder, under every key the dispatcher
reads; for a report read, `target.intentId`, and `target.id` for `getIntentReport`), SHALL be refused with `status:
"needs_renegotiation"` and `error.code: "MISSING_TARGET_ID"`, and SHALL send no request. A read whose path takes no placeholder SHALL
be built and sent without a target as before. A write whose catalogue path takes `{id}` or `{draftId}`, posted with a target that
names no id, SHALL be refused by `dispatchIntent` with `status: "needs_renegotiation"` and `error.code: "MISSING_TARGET_ID"` before
any confirmation body is built or signed, so that the override bootstrap issues no token for it and no preview is returned.

#### Scenario: A report read is refused
- **WHEN** `getIntentReport` or `listIntentReports` is posted to `dispatchIntent`, ready, as a dry run or with `override: true`,
  with a target that lacks an id its path takes (`intentId`, and `id` for `getIntentReport`)
- **THEN** the result has `status: "needs_renegotiation"` and `error.code: "MISSING_TARGET_ID"`, no request, no confirmation
  token, and nothing is sent

#### Scenario: No catalogue path has a placeholder the dispatcher cannot fill
- **WHEN** the catalogue is read
- **THEN** every placeholder of every path is `{id}`, `{draftId}` or `{intentId}`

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

### Requirement: A dry run of a read reports that nothing was sent
A dispatch of a catalogue `read` operation with `dryRun:true` SHALL return `status: "dry_run"`, the way a dry run of a create,
an update or a delete does, and SHALL NOT return `status: "dispatched"`. It SHALL carry the GET request that would be sent, with
the same method, path and headers (no `Authorization`) as the same read without `dryRun`, and no `response`. Nothing SHALL be
sent to IC-MS or ID-MS. The dispatch audit row for the call SHALL record `outcome: "dry_run"`. A dispatch of a read without
`dryRun` SHALL be unchanged: `status: "dispatched"`, the request sent, no token demanded. No tool schema gains or loses a status
value: `dry_run` is already one.

#### Scenario: A dry run of a read says it was a dry run
- **WHEN** a dispatch with `dryRun:true` names a catalogue read operation, for example `getIntent` with a target, `listIntents`,
  or a report read with its ids
- **THEN** the result has `status: "dry_run"` and carries the GET request that would be sent, no `response`, and nothing is
  sent to IC-MS or ID-MS

#### Scenario: A dry run of a read is audited as a dry run
- **WHEN** the same dispatch is made, with or without `override:true`
- **THEN** the audit row has `outcome: "dry_run"`, `http_status` and `downstream_response` null, and the request path that was
  built

#### Scenario: A real read is unchanged
- **WHEN** a dispatch without `dryRun` names a catalogue read operation
- **THEN** the result has `status: "dispatched"`, the GET is sent once, no token is demanded, and the audit row has
  `outcome: "dispatched"`

#### Scenario: A dry run of a read with a target that cannot fill the path is still refused
- **WHEN** a dispatch with `dryRun:true` names a read whose path takes an id and the id is `..`
- **THEN** the result is the `INVALID_TARGET_ID` refusal, as before

#### Scenario: A dry run of a report read is refused like the real read
- **WHEN** a dispatch with `dryRun:true` names `getIntentReport` or `listIntentReports` with a target that lacks an id its path takes
- **THEN** the result is the `MISSING_TARGET_ID` refusal that the same read without `dryRun` gets, and no request is built or sent

### Requirement: The request path is bounded where it is logged and stored
The request path that `dispatchIntent` records in the dispatch audit row's `request_path` and in the `Executing dispatch request`
log entry SHALL be at most 1280 characters. A longer path SHALL be cut to its first 1280 characters, and a path of at most 1280
characters SHALL be recorded unchanged. The path SHALL NOT be trimmed, collapsed or redacted, so the recorded value is always a
prefix of the built path. Every path with one target id of at most 128 characters SHALL be recorded whole, however the id is
encoded, and so SHALL every report path whose two ids are unreserved ASCII of at most 128 characters each. The request that is
sent, and the `request` returned to the caller, SHALL keep the whole path. A path that is not a string SHALL still be recorded as
null. The audit table's schema SHALL NOT change.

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
- **WHEN** any catalogue operation whose path takes only `{id}` or `{draftId}` is previewed with a target id of 128 characters that
  each encode to nine characters
- **THEN** the row's `request_path` equals the built path

#### Scenario: A report read's path is recorded within the same bound
- **WHEN** `getIntentReport` is dispatched with two unreserved 128-character ids, and again with two ids that encode to more than
  1238 characters together
- **THEN** the first row's `request_path` equals the built path, and the second is the path's first 1280 characters, while the
  request is sent to the whole path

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

### Requirement: A delete that names something no operation deletes is not deleteIntent
The deterministic classifier SHALL NOT classify a request with a delete verb and no create verb as `deleteIntent` when the
request names a report (`report`, `reports`, `intent report(s)`, `intentReport(s)`) or a specification (`spec`, `specs`,
`specification(s)`, `intent specification(s)`, `intentSpecification(s)`), in any letter case and anywhere in the text. A noun
SHALL count wherever the characters on both sides of it are not letters or digits, so a compound joined by any punctuation
(`intent-report`, `intent.report`, `weekly_report`) and an id written onto the noun (`report-7`, `spec.v1`) name it. Such a request SHALL be classified as the `unknown` operation with
`reason: "unsupported"`, confidence 0 and no target, and a `confidenceReason` that names the thing asked to be deleted, says that
the request cannot be dispatched and how to ask for an intent to be deleted, and repeats nothing from the request text. The id
the delete would target SHALL NOT be read as a noun, whatever it contains (`q3-report`, `spec-001`); only that occurrence SHALL be
exempt, and the same text elsewhere in the request SHALL still be read. A longer word SHALL NOT count (`reporting`,
`special`, `ispec`, `report2go`). Every other delete SHALL be classified as before.

`resolveIntent` SHALL return such a request with `resolved: false`, `refinementNeeded: true`, `dispatch.ready: false`, no
confirmation token, no request body, the classifier's operation, and the classifier's `confidenceReason` as `guidance`. It SHALL
NOT ask the AI path or search the knowledge base for it, and the result SHALL be the same with and without an AI provider.
`dispatchIntent` SHALL send nothing for it: it is refused with `DISPATCH_NOT_READY`, and with `OVERRIDE_NOT_ALLOWED` when
`override: true` is posted.

#### Scenario: A delete of a report of an intent
- **WHEN** the request is "delete report rep-2 of intent int-1" or "remove report REP-9 for intent INT-ABC1"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, confidence 0, no target, and a `confidenceReason` that
  begins "Asked to delete a report"

#### Scenario: The report is named after the intent
- **WHEN** the request is "delete intent int-1 report rep-2"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, not `deleteIntent`

#### Scenario: A compound or a joined id names the report
- **WHEN** the request is "delete intent-report rep-2 of intent int-1", "delete intent.report rep-2 of intent int-1", "delete
  the weekly-report of intent int-1" or "delete report-7 of intent int-1"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, not `deleteIntent`

#### Scenario: Text equal to the target id is still read elsewhere
- **WHEN** the request is "delete intent intent-report and delete its intent-report rep-2"
- **THEN** the classification is `unknown` with `reason: "unsupported"`, not `deleteIntent` of `intent-report`

#### Scenario: A delete of a specification
- **WHEN** the request is "remove the intent specification draft ispec-draft-1" or "delete specification ispec-001"
- **THEN** the classification is `unknown` with `reason: "unsupported"` and a `confidenceReason` that begins "Asked to delete a
  specification"

#### Scenario: A plain delete of an intent is unchanged
- **WHEN** the request is "delete intent int-1"
- **THEN** the classification is `deleteIntent` with target `{ intentId: "int-1" }`, confidence 1 and `reason: "defined"`

#### Scenario: The target id is an id, whatever it contains
- **WHEN** the request is "delete intent spec-001", "delete intent report-7", "delete intent q3-report" or "delete the
  reporting intent int-1"
- **THEN** the classification is `deleteIntent` of `spec-001`, `report-7`, `q3-report` or `int-1`

#### Scenario: resolveIntent asks the caller to rephrase
- **WHEN** `resolveIntent` is called with "delete report rep-2 of intent int-1", with or without an AI provider
- **THEN** the result is not resolved, needs refinement, is not dispatch-ready and carries no confirmation token; its `guidance`
  equals its operation's `confidenceReason`; the AI path is not asked and the knowledge base is not searched

#### Scenario: The refused result cannot be dispatched
- **WHEN** that result is posted to `dispatchIntent`, plainly or with `override: true`
- **THEN** it is refused with `DISPATCH_NOT_READY`, or `OVERRIDE_NOT_ALLOWED` with the classifier's reason, and no request is
  built or sent

### Requirement: An extracted id keeps the case of the request text
Every target id the deterministic classifier extracts SHALL be the token as it appears in the request text, in the case the user
typed, on every branch that extracts one (delete, read, report read, specification activation, draft submission). The noun before
the id, and an `id`, `number` or `#` marker, SHALL be matched in any letter case. Letter case SHALL NOT change whether a token is
read as an id.

#### Scenario: A read of a mixed-case intent id
- **WHEN** the request is "get intent INT-ABC123"
- **THEN** the classification is `getIntent` with target `{ intentId: "INT-ABC123" }`

#### Scenario: A report read with mixed-case ids
- **WHEN** the request is "show report Rep-7 of intent Int-42"
- **THEN** the classification is `getIntentReport` with target `{ intentId: "Int-42", id: "Rep-7" }`

#### Scenario: A resolved report read reaches the report as typed
- **WHEN** `resolveIntent` resolves "show report IR-<uuid>-001 of intent <uuid>" and the result is dispatched
- **THEN** the request path is `/intentManagement/v5/intent/<uuid>/intentReport/IR-<uuid>-001`, with the report id's capitals

#### Scenario: Capitals do not make a token an id
- **WHEN** the request is "show intent ABC"
- **THEN** no target id is extracted

### Requirement: A dispatch to a service whose base URL is unset is refused before anything is built
`dispatchIntent` SHALL refuse a call whose operation's catalogue service has no base URL, with `status: "error"`, `error.code:
"BASE_URL_NOT_CONFIGURED"` and a message that names the variable to set: `IC_MS_BASE_URL` for an `ic-ms` operation, and
`ID_MS_BASE_URL` (or `IC_MS_BASE_URL`, which an `id-ms` operation falls back to) for an `id-ms` operation. A base URL that is unset
or empty SHALL count as unset. The refusal SHALL come after the checks of the posted input (`INVALID_INPUT`, `NO_OPERATION`,
`OVERRIDE_NOT_ALLOWED`, `DISPATCH_NOT_READY`, `INVALID_TARGET_ID`, `MISSING_TARGET_ID`), which keep their answers, and before any
confirmation body, token, preview or request is built, in every mode: a real dispatch, a read, a dry run, a call without a token
and an override. Nothing SHALL be sent, and the dispatch audit row for the call SHALL be recorded with `outcome: "error"` and the
error. There SHALL be no default base URL. An `id-ms` operation SHALL still use `IC_MS_BASE_URL` when `ID_MS_BASE_URL` is unset.
`resolveIntent` SHALL NOT read either variable. The HTTP client SHALL send nothing without a base URL.

#### Scenario: A confirmed write with no base URL
- **WHEN** a dispatch-ready create or delete is posted with its confirmation token and `IC_MS_BASE_URL` and `ID_MS_BASE_URL` are
  unset
- **THEN** the result has `status: "error"`, `error.code: "BASE_URL_NOT_CONFIGURED"`, a message naming `IC_MS_BASE_URL`, no
  request and no response, nothing is sent, and the audit row records `outcome: "error"` with that error

#### Scenario: An ID-MS operation with neither URL
- **WHEN** an `id-ms` operation is dispatched with both variables unset
- **THEN** it is refused with `BASE_URL_NOT_CONFIGURED`, and the message names `ID_MS_BASE_URL` and `IC_MS_BASE_URL`

#### Scenario: No preview, token or dry run without a base URL
- **WHEN** a read, a dry run, a ready write without a token, or a not-ready write with `override: true` is posted with the
  service's base URL unset
- **THEN** each is refused with `BASE_URL_NOT_CONFIGURED`, with no request and no confirmation token

#### Scenario: A refusal of the posted input is unchanged
- **WHEN** a call is refused for its input (`DISPATCH_NOT_READY`, `OVERRIDE_NOT_ALLOWED`, `INVALID_TARGET_ID`, `MISSING_TARGET_ID`)
  and the base URL is unset
- **THEN** the result is that refusal, as before

#### Scenario: The ID-MS fallback stays
- **WHEN** an `id-ms` operation is dispatched with only `IC_MS_BASE_URL` set
- **THEN** the request is sent to `IC_MS_BASE_URL`, and an `ic-ms` operation with only `ID_MS_BASE_URL` set is refused

#### Scenario: resolveIntent does not read the base URLs
- **WHEN** a request is resolved with both variables unset
- **THEN** its `dispatch` block, confirmation token and signed body equal those with both set

#### Scenario: The HTTP client sends nothing without a base URL
- **WHEN** the client is asked to send a request with an empty base URL
- **THEN** it throws without calling `fetch`

### Requirement: A target id survives the MCP round trip
The operation `target` of `resolveIntent`'s output schema, which `dispatchIntent`'s MCP input schema reuses, SHALL declare an
optional string `id` beside `intentId`, `draftId` and `specId`. A result whose target names its id under `id` SHALL keep it when it is
parsed with `dispatchIntent`'s MCP input schema, and the dispatch SHALL fill the request path with it. The message of every
`MISSING_TARGET_ID` refusal SHALL name every key the dispatcher reads a target id from (`target.id`, `target.draftId`,
`target.intentId`, `target.specId`).

#### Scenario: `id` is kept by the MCP input schema
- **WHEN** a result with `operation.target: { id: "int-777" }` is parsed with `dispatchIntent`'s MCP input schema
- **THEN** the parsed target is `{ id: "int-777" }`

#### Scenario: An override over MCP reaches the path
- **WHEN** a result held with `target: { id: "int-777" }` for `deleteIntent` is parsed with that schema and posted with
  `override: true`, then posted again with the returned token
- **THEN** the first call returns `needs_confirmation` with a token and the request path `/intentManagement/v5/intent/int-777`, and
  the second sends the GET for the ETag and the DELETE to that path

#### Scenario: The missing-id message names every key
- **WHEN** a read, a conditional write or a destructive operation is refused with `MISSING_TARGET_ID`
- **THEN** the message names `target.id`, `target.draftId`, `target.intentId` and `target.specId`

### Requirement: The report reads name their intent and report ids
The deterministic classifier SHALL name `listIntentReports` for a read request that names reports, and `getIntentReport` when it
also names a report id after the word "report". The intent id SHALL be the id after the word "intent" that is not part of "intent
report(s)", and the report id SHALL be carried under `target.id`; each SHALL follow the extractor's id rules. A request that does
not name reports SHALL be classified as before. In the catalogue path of a report read, `{intentId}` SHALL be filled from
`target.intentId` and `{id}` from `target.id`, each encoded as one path segment by the same rule as every other target id. A report
read SHALL be dispatched, as a read with no confirmation token, when the target names every id its path takes. A dry run of it SHALL
return `status: "dry_run"` with the same GET the real read sends. A report read that names its ids SHALL be dispatch-ready from
`resolveIntent` with no token, as every other read with its id is.

#### Scenario: Reports for an intent
- **WHEN** the request is "show reports for intent int-1" or "list the intent reports of intent int-1"
- **THEN** the operation is `listIntentReports` with `target: { intentId: "int-1" }`, the result is dispatch-ready with no token,
  and dispatching it sends `GET /intentManagement/v5/intent/int-1/intentReport`

#### Scenario: One report of an intent
- **WHEN** the request is "show report rep-2 of intent int-1" or "get intent report rep-2 for intent int-1"
- **THEN** the operation is `getIntentReport` with `target: { intentId: "int-1", id: "rep-2" }`, and dispatching it sends
  `GET /intentManagement/v5/intent/int-1/intentReport/rep-2`

#### Scenario: Both ids are encoded
- **WHEN** a report read is posted with ids that need encoding, such as `a/b` and `r?1`
- **THEN** each fills exactly one segment, `a%2Fb` and `r%3F1`, and an id that cannot be a segment is refused with
  `INVALID_TARGET_ID` before anything is sent

#### Scenario: A dry run builds the real read
- **WHEN** a report read with both ids is posted with and without `dryRun: true`
- **THEN** the dry run returns `status: "dry_run"` with the same method, path and headers as the request the real read sends, and
  sends nothing

#### Scenario: The ids are missing
- **WHEN** the request is "show reports for intent" or "show report rep-2", or a report read is posted with no intent id, or a
  `getIntentReport` with no report id
- **THEN** resolveIntent answers `renegotiationReason: "TARGET_ID_REQUIRED"` with `dispatch: { ready: false }`, and `dispatchIntent`
  refuses the posted read with `MISSING_TARGET_ID` in every mode, with no request and nothing sent

#### Scenario: The intent id is not used as the report id
- **WHEN** `getIntentReport` is posted with `target: { intentId: "int-1" }`
- **THEN** it is refused with `MISSING_TARGET_ID`, and no request for `/intent/int-1/intentReport/int-1` is built

### Requirement: The id-required renegotiation asks for every id the path takes, read the way the dispatcher reads it
`resolveIntent` SHALL return `renegotiationReason: "TARGET_ID_REQUIRED"` for an in-scope, explicitly stated read or destructive
operation that requires a target only when the target does not name every id the operation's catalogue path takes, read the way the
dispatcher reads it: for a path with one placeholder, an id under any key the dispatcher reads (`id`, `draftId`, `intentId`,
`specId`); for a report read, `intentId`, and `id` for `getIntentReport`. A result whose target names its id under `id` SHALL receive
the same dispatch decision as the same id under `intentId`. `resolveIntent` SHALL return `renegotiationReason:
"TARGET_DRAFT_REQUIRED"` for a `submitExistingDraft` or `authorSpecDraft` operation only when its target names no id under any of
those four keys either. A draft operation whose target names its id under `intentId`, `id` or `specId` SHALL receive the same
dispatch decision as the same id under `draftId`. No such result SHALL become dispatch-ready, or be issued a confirmation token,
because of this requirement.

#### Scenario: An AI target id under `id`
- **WHEN** an AI-only or diverging result carries a `getIntent` or `deleteIntent` with `target: { id: "int-777" }`
- **THEN** the result keeps that target, its `renegotiationReason` is not `TARGET_ID_REQUIRED`, it is withheld by
  `AI_ONLY_UNCORROBORATED` or `OPERATION_DIVERGENCE`, it has no confirmation token, and its decision equals the one for
  `target: { intentId: "int-777" }`

#### Scenario: No id under any key
- **WHEN** an AI-only `getIntent` carries no target or an empty one
- **THEN** the result has `renegotiationReason: "TARGET_ID_REQUIRED"` and `dispatch: { ready: false }`

#### Scenario: An MCP caller can post `target.id` back
- **WHEN** a result held with `target: { id }` is posted to `dispatchIntent` through its MCP input schema with `override: true`
- **THEN** the schema keeps `id`, and the call returns `needs_confirmation` with a confirmation token for the path that `id` fills

#### Scenario: A report read without all its ids
- **WHEN** a `getIntentReport` names only its intent id or only its report id, or a `listIntentReports` names no intent id
- **THEN** the result has `renegotiationReason: "TARGET_ID_REQUIRED"` and `dispatch: { ready: false }`

#### Scenario: A draft id under another key is not asked for again
- **WHEN** an AI-only or diverging result carries a `submitExistingDraft` or `authorSpecDraft` whose target names its id under
  `intentId`, `id` or `specId`
- **THEN** the result keeps that target, has no `renegotiationReason` of `TARGET_DRAFT_REQUIRED`, is withheld by
  `LOCATION_NOT_GROUNDED`, `AI_ONLY_UNCORROBORATED` or `OPERATION_DIVERGENCE`, has no confirmation token, and its decision equals
  the one for the same id under `draftId`

#### Scenario: A draft operation with no id under any key
- **WHEN** a `submitExistingDraft` names no target id, whether the AI wrote it or the deterministic path resolved
  `submit existing draft`
- **THEN** the result has `renegotiationReason: "TARGET_DRAFT_REQUIRED"` and `dispatch: { ready: false }`, as before

#### Scenario: Both paths resolve the same draft operation
- **WHEN** both paths resolve `submit the draft intent specification ispec-edge-001` as `authorSpecDraft` and the AI names the id
  under `intentId` or `id`
- **THEN** the result's target is the deterministic one, `{ draftId: "ispec-edge-001" }`, as before

### Requirement: Dry-run is unchanged, and readiness and override follow the signed verdict
Deriving the confirmation requirement from the catalogue, and binding the executed
request to the signed confirmation body, SHALL NOT change how `dryRun` behaves. A dry-run
SHALL still skip the readiness check and token verification, SHALL NOT spend a token, and
SHALL send no request. It SHALL still preview the request of the posted operation, which,
like every returned request, carries no `Authorization` header. Readiness and override SHALL
follow the signed dispatch verdict (requirement "dispatchIntent takes readiness and holds only
from a valid verdict"). `override:true` SHALL still be rejected for an unresolvable (confidence
0.0) or ambiguous operation, with the existing messages and before any verdict check. A result
that is not dispatch-ready by its verdict SHALL be refused with `DISPATCH_NOT_READY` when
`override` is not set, or with `CONFIRMATION_MISMATCH` when its verdict verifies but describes
another request. In per-caller mode the role check of capability `dispatch-override-authorization` comes before all of these: a
call with `override: true` from a caller without `override-approver` is refused with `OVERRIDE_NOT_ALLOWED`, a message that
names the role and no `reason`. What this capability says elsewhere about a call with `override: true` is of a call that check
does not refuse. A dispatch of a catalogue `read` operation SHALL still need no token, still be
built from the posted operation, and carry nothing to bind. Like every class, it needs a valid,
ready verdict.

#### Scenario: A mislabelled write in dry-run is previewed as before
- **WHEN** a dispatch with `dryRun:true` names a catalogue write operation labelled
  `read`
- **THEN** the result has `status: "dry_run"`, carries the request that would be
  sent, no token is verified and no request is sent to IC-MS or ID-MS

#### Scenario: Override rules still apply to a mislabelled write
- **WHEN** a dispatch with `override:true` names a catalogue write operation
  labelled `read` whose confidence is 0.0
- **THEN** the result has `status: "rejected"` and `error.code:
  "OVERRIDE_NOT_ALLOWED"`

#### Scenario: A not-ready mislabelled write without override is refused as before
- **WHEN** a dispatch without `override` names a catalogue write operation labelled
  `read` in a result that is not dispatch-ready
- **THEN** the result has `status: "error"` and `error.code: "DISPATCH_NOT_READY"`

#### Scenario: A dry-run previews the posted request and sends nothing
- **WHEN** a dispatch with `dryRun:true` carries a confirmation body signed for one
  target and an `operation.target` that names another
- **THEN** the result has `status: "dry_run"` and carries the request of the posted
  target, no token is verified and no request is sent to IC-MS or ID-MS

#### Scenario: A dry run does not spend the token
- **WHEN** a dispatch-ready result is dispatched with `dryRun:true` and its token, then
  without `dryRun` and with the same token
- **THEN** the first call returns `dry_run` and sends nothing, and the second dispatches

#### Scenario: The override handshake sends the same request as a ready result
- **WHEN** a write whose verdict allows an override is dispatched with `override:true` on a
  not-ready result, first without a token and then with the confirmation token the first call
  returned
- **THEN** the second call sends the same requests as the dispatch of the same
  operation, target and body from a ready result that carries a token

#### Scenario: A read is the request of the posted operation
- **WHEN** a dispatch names a catalogue `read` operation whose result carries a valid, ready
  verdict, with or without a confirmation body or token in the result
- **THEN** the result is the GET built from the posted operation, no token is
  demanded or verified, and nothing is bound

### Requirement: A real write executes the request its current confirmation token signed
For a real (non-dry-run) dispatch of an operation that needs a confirmation token,
`dispatchIntent` SHALL, after the token verifies against the confirmation body, build
the request from that signed body and from nothing else the caller posted: its method,
path and body SHALL be the signed ones. The signed body SHALL first be reduced to the
form the signature covers, the parse of the JSON text that was signed, so that a member
the signature does not see (a `null` member) is not in it and is never sent. The
operation name, target and request body posted in the result SHALL describe the same
request: the confirmation body rebuilt from them SHALL equal the signed body, ignoring
the order of object keys and `null` members, and when it does not, `dispatchIntent`
SHALL return `status: "rejected"` with `error.code: "CONFIRMATION_MISMATCH"` and SHALL
NOT send any request to IC-MS or ID-MS. The error message SHALL name which of `method`,
`path`, `operation`, `requestBody` and `target` differ, in that order, and SHALL NOT
include any value from the result, the confirmation body or the token; the same part
names are all a log line for the refusal carries, besides the request identifier.
Immediately before sending, the built request's method and path SHALL equal the signed
ones and its body SHALL be absent or equal the signed `requestBody`; otherwise the
dispatch SHALL be refused the same way and nothing sent. A token that does not verify
SHALL still be refused with `INVALID_TOKEN` before any of this. The token's signed text
is versioned and carries the token's issue time and nonce (requirement "Confirmation
tokens expire and are used once"); the confirmation body inside it is serialised as
before, including the order of its keys.

#### Scenario: A token signed for target A cannot be aimed at target B
- **WHEN** a real dispatch of a catalogue conditional or destructive operation carries a
  confirmation body and token signed for target A and an `operation.target` that names
  target B
- **THEN** the result has `status: "rejected"` and `error.code:
  "CONFIRMATION_MISMATCH"`, the message names `target`, and no request, including the
  ETag read, is sent to IC-MS or ID-MS

#### Scenario: An edited operation name is refused
- **WHEN** a real dispatch carries a confirmation body and token signed for one
  operation and an `operation.operation` that names another write operation
- **THEN** the result has `status: "rejected"` and `error.code:
  "CONFIRMATION_MISMATCH"`, the message names `operation`, and no request is sent

#### Scenario: An edited request body is refused
- **WHEN** a real dispatch of a create or conditional operation carries a confirmation
  body and token signed for one `requestBody` and a posted `requestBody` that differs
- **THEN** the result has `status: "rejected"` and `error.code:
  "CONFIRMATION_MISMATCH"`, the message names `requestBody`, and no request is sent

#### Scenario: The refusal names parts, not values
- **WHEN** a result is refused for a changed `target` and a changed `requestBody`
- **THEN** the message names the parts that differ, contains no value from the result
  or the token, one structured warning is logged with the request identifier and those
  part names only, and no request is sent

#### Scenario: A null member in the posted request body is not sent
- **WHEN** a real dispatch of a PATCH operation posts a `requestBody` that has an extra
  member whose value is `null` (which a JSON merge patch reads as "remove this field")
  and the signed body has none
- **THEN** the dispatch proceeds and the body sent is the signed `requestBody` without
  that member

#### Scenario: A differently ordered target or request body is accepted and the signed one is sent
- **WHEN** a real dispatch posts `operation.target` or `requestBody` with the same
  members in another key order than the signed body
- **THEN** the dispatch proceeds and the JSON text sent is the signed `requestBody`, in
  the signed order

#### Scenario: An honest dispatch sends the same request as before
- **WHEN** a real dispatch posts the result exactly as `resolveIntent` returned it (as
  issued, after the JSON round trip of the response, or after the MCP input schema has
  parsed it) for a create, a conditional or a destructive catalogue operation
- **THEN** the requests sent to IC-MS or ID-MS (method, URL, headers, including
  `Authorization`, and body, including the ETag read and `If-Match` of a conditional or
  destructive operation) are the same as they were before this change, and the `request`
  on the result is the same as it was before this change except that it carries no
  `Authorization` header

#### Scenario: A token issued before this change is refused
- **WHEN** a real dispatch carries a confirmation token in the format issued before this
  change (64 hexadecimal characters)
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`, the
  message says to resolve the intent again, and no request is sent

#### Scenario: A confirmation body that was changed after signing is still invalid
- **WHEN** a real dispatch carries a confirmation body whose method, path, request body
  or target was changed after signing, or whose keys are posted in another order, with
  the original token
- **THEN** the result has `status: "rejected"` and `error.code: "INVALID_TOKEN"`, and no
  request is sent

#### Scenario: The request is checked once more before it is sent
- **WHEN** the request built for a verified write does not have the signed method or
  path, or has a body the signed body does not carry
- **THEN** the result has `status: "rejected"` and `error.code:
  "CONFIRMATION_MISMATCH"` and no request is sent

### Requirement: resolveIntent signs a dispatch verdict
Every result that reaches `resolveIntent`'s dispatch gate SHALL carry `dispatch.verdict`, a string signed with
`DISPATCH_TOKEN_SECRET` (HMAC-SHA256, under a prefix that no confirmation token's signed text carries). The verdict SHALL
cover:
- `dispatch.ready` as the gate set it;
- the holds of a not-ready result (requirement "One rule decides whether a hold's text offers override and whether
  dispatchIntent accepts it"), and which of them refuse an override;
- the operation name, with the catalogue's service and safety class for it;
- the target's `id`, `draftId`, `intentId` and `specId` members;
- a SHA-256 digest of `requestBody` in canonical form (object keys sorted, `null` members dropped);
- its issue time.

The verdict SHALL expire after the confirmation-token lifetime. `RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA` SHALL declare
`dispatch.verdict` as an optional string, so that `dispatchIntent`'s MCP input, which reuses that schema, keeps it. When the
secret is not set, the result SHALL carry no verdict, and one warn-level log line SHALL say so without any secret or body. The
verdict SHALL NOT change `dispatch.ready`, the confirmation token or any other field of the result.

#### Scenario: A ready write carries a verdict beside its token
- **WHEN** `resolveIntent` returns a dispatch-ready `deleteIntent` result with a confirmation token
- **THEN** `dispatch.verdict` is a string that `dispatchIntent` reads as valid and ready, for that operation, target and body

#### Scenario: A withheld result carries its holds
- **WHEN** `resolveIntent` returns a result withheld by `AI_ONLY_UNCORROBORATED`
- **THEN** its verdict is valid, not ready, lists `AI_ONLY_UNCORROBORATED` as withheld, and marks it as refusing an override

#### Scenario: The verdict survives the MCP input schema
- **WHEN** a result is parsed by `dispatchIntent`'s MCP input schema
- **THEN** `dispatch.verdict` is kept unchanged

#### Scenario: No secret, no verdict
- **WHEN** `DISPATCH_TOKEN_SECRET` is not set
- **THEN** the result carries no `dispatch.verdict`, and `dispatchIntent` treats it as not ready

### Requirement: dispatchIntent takes readiness and holds only from a valid verdict
`dispatchIntent` SHALL read readiness, the holds and their override permission only from a posted `dispatch.verdict` that:
- verifies;
- has not expired;
- matches the posted operation, its catalogue service and class, the target ids and the canonical digest of the posted
  `requestBody`.

The posted `dispatch.ready` and the posted warnings SHALL NOT decide anything. A missing, invalid, expired or mismatching
verdict SHALL count as "not ready, reasons unknown":
- without `override`, a mismatching verdict that verifies SHALL be refused with `status: "rejected"` and
  `error.code: "CONFIRMATION_MISMATCH"`, naming the differing parts out of `operation`, `target` and `requestBody`;
- without `override`, every other case SHALL be refused with `status: "error"` and `error.code: "DISPATCH_NOT_READY"`, with
  `reason` `VERDICT_MISSING`, `VERDICT_INVALID` or `VERDICT_EXPIRED`;
- a valid verdict that is not ready SHALL be refused the same way, with `reason: "HOLDS"`;
- with `override`, every such verdict SHALL be refused with `status: "rejected"`, `error.code: "OVERRIDE_NOT_ALLOWED"` and a
  `VERDICT_*` `reason`.

No refusal SHALL send any request, build or sign a confirmation body, or issue a token. Its message SHALL name the verdict
problem or the hold codes, never a value from the result, the verdict or a token. A dry run without `override` SHALL NOT read the
verdict; a dry run with `override` SHALL be checked like any other override.

#### Scenario: A forged ready result
- **WHEN** a caller posts a hand-built result with `dispatch.ready: true` and a confirmation body and token it minted, and no
  verdict
- **THEN** the result has `error.code: "DISPATCH_NOT_READY"` and `reason: "VERDICT_MISSING"`, and nothing is sent

#### Scenario: Edited warnings do not lift a hold
- **WHEN** a caller removes the warnings of a held result and sets `dispatch.ready: true`, keeping its verdict
- **THEN** a plain dispatch is refused with `DISPATCH_NOT_READY`, an override with `OVERRIDE_NOT_ALLOWED`, and nothing is sent

#### Scenario: An edited request under a valid verdict
- **WHEN** a caller edits the `requestBody` of a ready result and posts it with its verdict and token
- **THEN** the result has `error.code: "CONFIRMATION_MISMATCH"` naming `requestBody`, and nothing is sent

#### Scenario: A tampered verdict
- **WHEN** any character of a verdict's payload or signature is changed
- **THEN** the verdict reads as invalid and the result is treated as not ready

#### Scenario: An expired verdict
- **WHEN** a result is dispatched one token lifetime or more after `resolveIntent` issued it
- **THEN** it is refused with `reason: "VERDICT_EXPIRED"`, and nothing is sent

#### Scenario: A target id posted back over MCP
- **WHEN** a result whose target names its id under `id` is posted back through `dispatchIntent`'s MCP input schema, which keeps
  `id`
- **THEN** the verdict, which binds the target ids, still matches; an override follows the result's holds, so an AI-only delete
  held with `AI_ONLY_UNCORROBORATED` is refused with `reason: "HOLD_NOT_OVERRIDABLE"`; and a dry run builds the path the id fills

### Requirement: One rule decides whether a hold's text offers override and whether dispatchIntent accepts it
Every reason a result is withheld SHALL be one hold code, and one rule SHALL say whether that hold allows `override:true`.
The rule SHALL be the one that decides whether a gating warning's closing sentence offers `override:true`, so that the text
and the hold check cannot disagree. The text does not depend on who asks: in per-caller mode a caller without the role
`override-approver` is offered `override:true` too, and `dispatchIntent` refuses it from them (capability
`dispatch-override-authorization`).

Override SHALL be allowed only for:
- `LOCATION_NOT_GROUNDED`, `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `PREFERENCE_DIVERGENCE` and
  `DOMAIN_AMBIGUITY_DIVERGENCE`;
- `OPERATION_DIVERGENCE` when the deterministic operation was missing or `unknown`;
- `OPERATION_INFERRED`, an operation whose `reason` is not `defined`.

Override SHALL be refused for:
- `AI_ONLY_UNCORROBORATED`;
- `OPERATION_DIVERGENCE` against a concrete deterministic operation. This covers the merge's when both paths resolve, and the one
  a contradicted operation adds when only the AI path resolved or the deterministic path flagged a domain ambiguity;
- `VERIFICATION_CONTRADICTED`, a specification or service type the deterministic reading contradicts;
- `REQUEST_BODY_INCONSISTENT`, a request body that does not carry the specification or service type its own result returns,
  where the deterministic reading has no value;
- `SPEC_NOT_IN_CATALOGUE`, a specification whose id, key and IRI the result returns but that do not together match one entry of
  the specification catalogue, where the deterministic reading has no specification;
- `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, a service type the result returns that does not belong to the domain of the catalogue
  entry its specification names, where the deterministic reading has no specification;
- `RESULT_UNRESOLVED` and `REFINEMENT_NEEDED`;
- `RESULT_AMBIGUOUS`, an ambiguous result without `DOMAIN_AMBIGUITY_DIVERGENCE`;
- `OPERATION_MISSING`, `OPERATION_AMBIGUOUS`, `OPERATION_UNDETERMINED`, `OPERATION_NOT_CATALOGUED`, `OPERATION_OUT_OF_SCOPE`,
  `OPERATION_NOT_DISPATCHABLE` and `OPERATION_CLASS_MISMATCH`;
- `TARGET_ID_REQUIRED` and `INVALID_TARGET_ID`;
- `DISPATCH_WITHHELD`, a not-ready result for which no other hold applies.

A result's override is accepted only when every one of its holds allows it. A refused override SHALL return
`status: "rejected"`, `error.code: "OVERRIDE_NOT_ALLOWED"` and `reason: "HOLD_NOT_OVERRIDABLE"`, with a message that names the
refusing holds. The interpreted-query guidance that offers "dispatch with override:true" SHALL be written only for a result
whose holds all allow an override.

#### Scenario: An AI-only hold cannot be overridden
- **WHEN** a result held with `AI_ONLY_UNCORROBORATED` is dispatched with `override: true`, then with any token
- **THEN** both calls are refused with `OVERRIDE_NOT_ALLOWED`, no token is issued and nothing is sent

#### Scenario: A concrete operation divergence cannot be overridden
- **WHEN** the deterministic path classified `createIntent` and the AI's operation was kept with `OPERATION_DIVERGENCE`
- **THEN** the warning ends with the re-send sentence and an override is refused

#### Scenario: A contradicted operation on an AI-only result cannot be overridden
- **WHEN** the AI path alone resolved a write whose operation differs from the concrete operation the deterministic classifier
  found, the result is otherwise held only by holds that allow an override, and it is dispatched with `override: true`
- **THEN** the call is refused with `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming `OPERATION_DIVERGENCE`, the
  message closes with the instruction to re-send with an explicit operation, no token is issued and nothing is sent

#### Scenario: A contradicted specification or service type cannot be overridden
- **WHEN** a result held with `VERIFICATION_CONTRADICTED` is dispatched without `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `VERIFICATION_CONTRADICTED`, the second with
  `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it, no token is issued and nothing is sent

#### Scenario: A request body inconsistent with its own result cannot be overridden
- **WHEN** a result held with `REQUEST_BODY_INCONSISTENT` is dispatched without `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `REQUEST_BODY_INCONSISTENT`, the second with
  `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it and closing with the instruction to re-send naming the
  specification and service type, no token is issued and nothing is sent

#### Scenario: A specification outside the catalogue cannot be overridden
- **WHEN** a result held with `SPEC_NOT_IN_CATALOGUE`, whose other holds all allow an override, is dispatched without
  `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `SPEC_NOT_IN_CATALOGUE`, the second with
  `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it and closing with the instruction to re-send naming the
  specification and service type, no token is issued and nothing is sent

#### Scenario: A service type outside its specification's domain cannot be overridden
- **WHEN** a result held with `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, whose other holds all allow an override (an ungrounded
  location, for example), is dispatched without `override`, then with `override: true`
- **THEN** the first call is refused as not ready with `reason: "HOLDS"` naming `SPEC_SERVICE_TYPE_DOMAIN_MISMATCH`, the second
  with `OVERRIDE_NOT_ALLOWED` and `reason: "HOLD_NOT_OVERRIDABLE"` naming it and closing with the instruction to re-send naming
  the specification and service type, no token is issued and nothing is sent

#### Scenario: An operation divergence against no deterministic operation can be overridden
- **WHEN** the deterministic operation was `unknown` and the AI's was kept with `OPERATION_DIVERGENCE`
- **THEN** the warning offers `override:true` and an override is accepted

#### Scenario: An ungrounded location can be overridden
- **WHEN** a create is withheld only by `LOCATION_NOT_GROUNDED` and is dispatched with `override: true`, then with the returned
  token
- **THEN** the first call returns `needs_confirmation` with a token, and the second dispatches

#### Scenario: An inferred operation can be overridden
- **WHEN** `submit surgical slice in Sydney` resolves to an inferred `createIntent` and is dispatched with `override: true`
- **THEN** the call returns `needs_confirmation` with a token

#### Scenario: An unresolved result cannot be overridden
- **WHEN** a result with `resolved: false` and an operation confidence above 0 is dispatched with `override: true`
- **THEN** the call is refused with `OVERRIDE_NOT_ALLOWED` naming `RESULT_UNRESOLVED`

#### Scenario: Every gating reason, text and check together
- **WHEN** each gating reason is produced through `resolveIntent`
- **THEN** its warning offers `override:true` exactly when `dispatchIntent` accepts an override for that result from a caller
  the role check does not refuse

### Requirement: Confirmation tokens expire and are used once
A confirmation token SHALL carry a version, its issue time and a random nonce, signed with the confirmation body under one
HMAC. It SHALL be valid for `DISPATCH_TOKEN_TTL_SECONDS` seconds: an integer from 1 to 86400, 900 when unset or invalid. A
real dispatch SHALL refuse with `status: "rejected"`:
- `INVALID_TOKEN` for a token that does not verify or is not in the current format;
- `TOKEN_EXPIRED` for one past its lifetime;
- `TOKEN_ALREADY_USED` for one already spent.

A token SHALL be spent right after it verifies and the posted request matches its signed body, before anything is sent, with
no other request able to spend it in between. The same spend SHALL spend the result's verdict, which
carries a random nonce of its own: another token for a spent verdict SHALL be refused with `VERDICT_ALREADY_USED`, and no
bootstrap token SHALL be issued for one, so one resolve result sends at most one write. A dry run and a
`CONFIRMATION_MISMATCH` refusal SHALL NOT spend either. Where spent nonces are kept, and what happens when that store
cannot answer, is the requirement "Spent nonces are shared by every replica and survive a restart" and the requirements
after it in the change `share-dispatch-spent-nonce-store` (GitHub issue #350).

#### Scenario: A replayed token
- **WHEN** a dispatch-ready result's token is posted three times, each with a different `sessionId`
- **THEN** the first call dispatches, the second and third are refused with `TOKEN_ALREADY_USED`, and the request is sent once

#### Scenario: An old token beside a fresh verdict
- **WHEN** a token issued one lifetime ago is posted with a fresh verdict for the same request
- **THEN** the call is refused with `TOKEN_EXPIRED`, and nothing is sent

#### Scenario: The lifetime is configurable
- **WHEN** `DISPATCH_TOKEN_TTL_SECONDS` is `60`
- **THEN** a token is valid for 59 seconds after issue and expired at 60 seconds

#### Scenario: A new token for a spent verdict
- **WHEN** a ready write is dispatched with its token, and the same result is then posted without its confirmation body and
  token, or with an override, to get a new token
- **THEN** that call is refused with `VERDICT_ALREADY_USED`, no token is issued, and the request is sent once

#### Scenario: Two tokens issued for one verdict
- **WHEN** two bootstrap tokens are issued for one ready result, and the first dispatches
- **THEN** the second token, and the resolve's own token, are refused with `VERDICT_ALREADY_USED`

#### Scenario: A downstream failure spends the token
- **WHEN** a confirmed write is sent and IC-MS answers 500
- **THEN** a second call with the same token is refused with `TOKEN_ALREADY_USED`

### Requirement: A verified ready result with no confirmation body gets a bootstrap token
When a confirmable write is dispatched without a token, and its verdict is valid and ready, but the posted result carries no
`dispatch.confirmationBody`, `dispatchIntent` SHALL return `needs_confirmation` with a new token, signed over the confirmation
body built from the posted operation and request body. A result that posts its confirmation body SHALL get the preview without
a new token, as before. A result whose verdict is not valid and ready SHALL get no token, unless an override was accepted for it.

#### Scenario: A ready result posted without its confirmation body
- **WHEN** a dispatch-ready `deleteIntent` result is posted with its verdict, without `confirmationBody` and without a token
- **THEN** the call returns `needs_confirmation` with a token, and that token dispatches the request on the next call

#### Scenario: A forged ready result gets no token
- **WHEN** a hand-built result with `dispatch.ready: true` and no verdict is posted without a token
- **THEN** the call is refused with `DISPATCH_NOT_READY`, and no token is returned

### Requirement: Spent nonces are shared by every replica and survive a restart
When the server's spent-nonce store mode is `postgres` (a Postgres audit database is configured: `SPENT_NONCE_STORE=postgres`,
or any `POSTGRES_*` setting is set; amended by OpenSpec change `make-spent-nonce-store-mode-explicit`), each spend of a token
nonce and a verdict nonce SHALL be recorded in that database. The spend SHALL be atomic and unique across every server
process that uses the database:
- of two or more concurrent spends of one nonce, from one process or several, exactly one SHALL succeed;
- every other spend SHALL be refused with `TOKEN_ALREADY_USED` or `VERDICT_ALREADY_USED`, as a spend in one process is
  refused today.

A refused spend SHALL record nothing, so the token is refused first, then the verdict, and a refusal over the verdict
does not spend the token. A spent nonce SHALL stay spent after any server process restarts.

A spent nonce SHALL be kept at least until its token or verdict has expired, plus the maximum configurable lifetime
(86400 s), plus the allowed clock skew. A later increase of `DISPATCH_TOKEN_TTL_SECONDS`, or a replica's clock ahead of
another's, therefore cannot make a spent nonce spendable again. Expired entries SHALL be removed in runs of bounded work
that do not depend on dispatch traffic. A run that leaves expired entries behind SHALL log a warning.

The deployment documentation SHALL require one rotation procedure, both after any loss of recorded spends and on every
rollback to a version without the shared store:
1. stop every server pod, and keep the desired replica count at zero until the pods are started again;
2. deploy the target version with a new `DISPATCH_TOKEN_SECRET` value, never through a bare `helm rollback`, which
   restores the old value;
3. make any data change;
4. check that the Secret holds the new value, then start the pods;
5. verify that every pod's process environment holds the new value before dispatches resume.

For a target whose chart cannot render zero replicas, the documentation SHALL instead require that the Secret hold the
new value, and that this be checked, before the target is deployed. Traffic SHALL be taken away from the release before
that deployment and stay away until step 5 passes. It SHALL offer no waiting-period alternative. A running pod keeps the secret value it started with.

#### Scenario: A token spent before a restart
- **WHEN** a confirmed write is dispatched with its token, the server pod is restarted, and the same token is posted again
  within its lifetime
- **THEN** the call is refused with `TOKEN_ALREADY_USED`, and the request is sent once

#### Scenario: A verdict spent before a restart
- **WHEN** a confirmed write is dispatched, the server pod is restarted, and the same result is posted without its token and
  confirmation body to get a new token
- **THEN** the call is refused with `VERDICT_ALREADY_USED`, and no token is issued

#### Scenario: Two concurrent spends of one nonce
- **WHEN** two spends of the same token nonce run at the same time against the shared store
- **THEN** exactly one succeeds, and the other is refused with `TOKEN_ALREADY_USED`

#### Scenario: A refusal over the verdict leaves the token unspent
- **WHEN** a spend is refused because its verdict nonce is already spent
- **THEN** the token nonce is not recorded as spent

#### Scenario: A spent nonce outlives a raised lifetime
- **WHEN** a nonce was spent with its token lifetime at 900 s, and a token for it is checked later under a lifetime raised to
  86400 s
- **THEN** the nonce is still recorded as spent until 86400 s plus the clock-skew allowance after its original expiry

### Requirement: A store failure refuses the write and sends nothing
When the shared store is configured but cannot record or check a spend (unreachable, timed out, the table missing, or any
other database error), `dispatchIntent` SHALL fail closed:
- a real write SHALL be refused with `status: "error"` and error code `SPENT_NONCE_STORE_UNAVAILABLE`, and the outbound
  request SHALL NOT be sent;
- the check that guards a bootstrap token SHALL fail the same way, and no token SHALL be issued;
- a read, a dry run and a `needs_confirmation` preview that issues no token SHALL be unaffected, because they spend
  nothing.

A store operation SHALL end, as refused, no later than its deadline (3 s), measured from its start, whatever the network
or the database does. A spend whose commit has not been confirmed by its deadline SHALL be treated as refused, even if it
commits later. After the deadline, the operation SHALL issue no further statement and SHALL report no other outcome.

The refusal SHALL be written to the dispatch audit row like any other refusal. No log line and no audit row SHALL carry a
token, a nonce, a verdict, or a database error's message or detail. Store errors SHALL be logged only as an SQLSTATE code
and a fixed reason.

#### Scenario: The store is unreachable
- **WHEN** `POSTGRES_HOST` points at a database that does not answer, and a confirmed write is posted with a valid token
- **THEN** the call returns `status: "error"` with `SPENT_NONCE_STORE_UNAVAILABLE`, nothing is sent, and the response
  carries no request

#### Scenario: A read while the store is down
- **WHEN** the store is unreachable and a read is dispatched
- **THEN** the read is sent and answered as before

#### Scenario: A spend blocked past its deadline
- **WHEN** a spend waits on a key held by another open transaction for longer than its deadline
- **THEN** the store operation ends within its deadline, the write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`, and
  nothing is sent

#### Scenario: A commit confirmed after the deadline
- **WHEN** a spend's commit is confirmed only after its deadline has passed
- **THEN** the write stays refused, and nothing is sent

#### Scenario: A store error that quotes a nonce
- **WHEN** the store fails with an error whose message and detail contain the nonce and the token
- **THEN** neither appears in any log line or in the audit row

### Requirement: Tokens and verdicts from a version with a per-process store are refused
The confirmation token's and the verdict's format version and MAC domain SHALL differ from those of every version that kept
spent nonces in process memory only. A token or verdict issued by such a version SHALL NOT verify:
- the token SHALL be refused with `INVALID_TOKEN`;
- the verdict SHALL read as invalid, so its result is not ready and gets no bootstrap token.

A spend recorded only in an earlier version's process memory can therefore never be followed by a second dispatch on this
version.

#### Scenario: A token issued before the upgrade
- **WHEN** a token in the previous format, with a valid MAC under the previous domain, is posted to this version
- **THEN** the call is refused with `INVALID_TOKEN`, and nothing is sent

#### Scenario: A result resolved before the upgrade
- **WHEN** a result whose verdict is in the previous format is posted without a token
- **THEN** no bootstrap token is issued, and the call is refused as not ready

### Requirement: A server without a shared store keeps single use per process and says so
A server whose store mode is `memory` (`SPENT_NONCE_STORE=memory`, or derived with no `POSTGRES_*` setting set) SHALL keep
spent nonces in the server process's memory, with the same atomic spend within that process and the same retention bound.
The server SHALL log one warning, the first time the store is used, saying that single use then holds per process only. The
deployment documentation SHALL say that such a server must run as a single replica, and that a restart forgets the spent
nonces.

#### Scenario: No Postgres configured
- **WHEN** `SPENT_NONCE_STORE` is unset, no `POSTGRES_*` setting is set, and a confirmed write is dispatched twice with one
  token
- **THEN** the first call dispatches, the second is refused with `TOKEN_ALREADY_USED`, and one warning names the per-process
  store

### Requirement: An AI-chosen destructive operation on a domain-ambiguity result is held without override
When the deterministic path flagged a domain ambiguity and the AI path resolved confidently, so that the result carries the AI's
operation, and the catalogue's safety class of that operation is `destructive` (`deleteIntent`, `retireSpecification`,
`deleteDraft`, and any operation the catalogue marks destructive; never the `operationClass` label the result carries), the
result SHALL carry `AI_ONLY_UNCORROBORATED` beside `DOMAIN_AMBIGUITY_DIVERGENCE` unless the deterministic classification corroborates
the operation (the same catalogued operation, and no target id the classifier did not extract). The hold SHALL be signed into the
dispatch verdict as a hold that refuses override, so that `dispatchIntent` refuses `override: true` with `HOLD_NOT_OVERRIDABLE`,
names `AI_ONLY_UNCORROBORATED` and gives the instruction of that hold ("Re-send the request with an explicit operation and, for an
existing resource, its id."), issues no confirmation token and sends no request. A plain `dispatchIntent` call SHALL be refused
with `HOLDS`.

The decision SHALL read the catalogue and the deterministic classification only, never a field the AI wrote. A create or a read on a
domain-ambiguity result SHALL keep the same overridable warnings as before, for example `DOMAIN_AMBIGUITY_DIVERGENCE` (and
`LOCATION_NOT_GROUNDED` on a create whose location is not grounded), and SHALL get no `AI_ONLY_UNCORROBORATED`, so it stays
overridable; a conditional operation is held only as the requirement "An AI-chosen conditional operation whose target id the request
does not carry is held without override" says, and keeps the same overridable warnings otherwise. The both-resolved merge's
`OPERATION_DIVERGENCE` against a deterministic operation of `unknown` SHALL stay overridable, and a domain-ambiguity result whose
operation is the deterministic path's (the AI flagged the ambiguity) SHALL be unchanged. No MCP tool schema, REST path or response
shape SHALL change: the reason is an existing one.

#### Scenario: A verbless two-service query answered with a delete is refused with override
- **WHEN** the query names two services and no verb (for example `surgical slice with load balancing in Sydney`), the deterministic
  path flags the domain ambiguity, and the AI answers `resolved: true` with `deleteIntent` and an id the query does not contain
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false with no
  confirmation token, and the signed verdict's `noOverride` is `["AI_ONLY_UNCORROBORATED"]`
- **AND** `dispatchIntent` with `override: true` returns `status: rejected`, `reason: HOLD_NOT_OVERRIDABLE`, `error.code:
  OVERRIDE_NOT_ALLOWED`, names `AI_ONLY_UNCORROBORATED`, issues no confirmation token and sends no request

#### Scenario: Every destructive operation of the catalogue is held the same way
- **WHEN** the AI's operation on such a result is `retireSpecification` or `deleteDraft`, whatever `operationClass` label it carries
- **THEN** the result is held without override exactly as `deleteIntent` is

#### Scenario: A create or a read on the same query keeps the overridable divergence
- **WHEN** the same query is answered with `createIntent`, or with a read operation such as `getIntent`
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` (a create may also carry the overridable `LOCATION_NOT_GROUNDED`) and no
  `AI_ONLY_UNCORROBORATED`, the verdict's `noOverride` is empty and `dispatchIntent` with `override: true` accepts it as before

#### Scenario: A corroborated destructive operation is unchanged
- **WHEN** the deterministic path flags the ambiguity with the same catalogued destructive operation as the AI's and every target id the
  AI carries is one it extracted
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and no `AI_ONLY_UNCORROBORATED`

#### Scenario: The check is idempotent
- **WHEN** the provenance check is applied twice to the same destructive domain-ambiguity result
- **THEN** exactly one `AI_ONLY_UNCORROBORATED` is present after the second application

#### Scenario: A result already held by a warning that refuses override gets no second hold
- **WHEN** the result already carries a gating warning that refuses override when the merge reaches the check
- **THEN** no `AI_ONLY_UNCORROBORATED` is added, and the result carries the warnings it had

#### Scenario: A destructive operation against a concrete, different deterministic operation carries both holds
- **WHEN** the deterministic classifier read a concrete, different operation and the AI chose a destructive one on the domain ambiguity
- **THEN** the handler adds its `OPERATION_DIVERGENCE` after the merge, so the real result carries both holds,
  `AI_ONLY_UNCORROBORATED` and `OPERATION_DIVERGENCE`, both refusing override

#### Scenario: The both-resolved operation divergence against unknown is not changed
- **WHEN** both paths resolve, the deterministic operation is `unknown` and the AI's differs
- **THEN** the result carries an `OPERATION_DIVERGENCE` that offers override, as before

### Requirement: An AI-chosen conditional operation whose target id the request does not carry is held without override
When the deterministic path flagged a domain ambiguity and the AI path resolved confidently, so that the result carries the AI's
operation, and the catalogue's safety class of that operation is `conditional` (`replaceIntent`, `submitExistingDraft`, `replaceDraft`,
`authorSpecDraft`, and any operation the catalogue marks conditional; never the `operationClass` label the result carries), and the
result carries a target id (under `id`, `draftId`, `intentId` or `specId`) that the request does not carry, the result SHALL carry
`AI_ONLY_UNCORROBORATED` beside `DOMAIN_AMBIGUITY_DIVERGENCE`. The hold SHALL be signed into the dispatch verdict as a hold that refuses
override, so that `dispatchIntent` refuses `override: true` with `HOLD_NOT_OVERRIDABLE`, issues no confirmation token and sends no
request, and a plain call with `HOLDS`.

A target id is carried by the request only when its value equals, exactly and in full (case-sensitive), an id of the deterministic
reading of the request: a target id of the deterministic classification, or an id that the classifier's own id rules read from the
request text after the noun `intent`, `draft`, `spec` or `specification`, at any occurrence. The decision SHALL read that deterministic
data and the catalogue only, never a field the AI wrote other than the id under test. When every id the result carries is one the
request carries, the result SHALL keep its overridable `DOMAIN_AMBIGUITY_DIVERGENCE` and get no `AI_ONLY_UNCORROBORATED`. A conditional
operation that carries no id SHALL be unchanged by this requirement (it is already withheld by `TARGET_ID_REQUIRED`, which no override
lifts). A create, a read and a destructive operation SHALL be unaffected by this requirement.

On a domain-ambiguity result the `message` of `AI_ONLY_UNCORROBORATED` SHALL say that the write was resolved by the AI path alone and
that the request could mean more than one service, name the competing services (at most five, then "and N more", each name bounded to
one line of at most 64 characters and masked as other AI text is), name the target id when the request does not carry it (bounded and
masked in the same way, never raw, with a value that is not a string shown as `id`), state that dispatch is withheld, and close with
one instruction that names what to send: "Name the service, the operation and the intent you mean and send it again." The items are the
ones that are unclear: the service always, the operation when the AI's differs from the classifier's, the target when an id is not carried by the request,
named by the resource the operation's own catalogue path addresses (`intent` for `/intent/{id}`, `draft` for
`/intentSpecification/draft/{draftId}`, `specification` for `/intentSpecification/{id}`), whatever key the id sits under. The message SHALL NOT mention `override`.
No MCP tool schema, REST path or response shape SHALL change: the reason is an existing one.

#### Scenario: An invented replaceIntent id on a verbless two-service query is refused with override
- **WHEN** the query names two services and no verb, the deterministic path flags the domain ambiguity, and the AI answers
  `resolved: true` with `replaceIntent` and an id the query does not contain
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and `AI_ONLY_UNCORROBORATED`, `dispatch.ready` is false with no
  confirmation token, and the signed verdict's `noOverride` is `["AI_ONLY_UNCORROBORATED"]`
- **AND** `dispatchIntent` with `override: true` returns `status: rejected`, `reason: HOLD_NOT_OVERRIDABLE`, names
  `AI_ONLY_UNCORROBORATED`, issues no confirmation token and sends no request

#### Scenario: Every conditional operation of the catalogue is held the same way
- **WHEN** the AI's operation on such a result is `submitExistingDraft`, `replaceDraft` or `authorSpecDraft`, with an id the request
  does not carry, whatever `operationClass` label it carries
- **THEN** the result is held without override exactly as `replaceIntent` is

#### Scenario: A typed id stays overridable
- **WHEN** the request carries the id the AI used (for example `replace intent int-5 ...` answered `replaceIntent int-5`)
- **THEN** the result carries `DOMAIN_AMBIGUITY_DIVERGENCE` and no `AI_ONLY_UNCORROBORATED`, the verdict's `noOverride` is empty and
  `dispatchIntent` with `override: true` accepts it as before

#### Scenario: A different, partial or differently cased id is not the typed id
- **WHEN** the request carries `int-5` and the AI uses `int-6`, `int-55`, `int-` or `INT-5`
- **THEN** the id is not carried by the request and the result is held without override

#### Scenario: Two typed ids
- **WHEN** the request carries two ids and the AI uses either one
- **THEN** the id is carried by the request and the result is unchanged
- **AND** when the result carries one id the request carries and one it does not, the result is held

#### Scenario: A conditional operation with no id is not held by this requirement
- **WHEN** the AI's conditional operation carries no target id on a domain-ambiguity result
- **THEN** no `AI_ONLY_UNCORROBORATED` is added, and the verdict still refuses override through `TARGET_ID_REQUIRED`

#### Scenario: The hold names what is unclear and the one step
- **WHEN** the result is held for an id the request does not carry and the competing services are `surgical-connectivity` and
  `load-balancing`
- **THEN** the `AI_ONLY_UNCORROBORATED` message names `surgical-connectivity, load-balancing` as competing services, names the AI's id,
  says it does not appear in the request as an id, says dispatch is withheld, closes with one sentence that names the service, the
  operation and the intent, and does not contain `override`
- **AND** more than five competing services are named five and counted ("and N more")

#### Scenario: A hostile id is bounded in the message
- **WHEN** the AI's id is longer than 64 characters, contains a line break, or has the shape `user:password@host`
- **THEN** the message shows it cut to 64 characters on one line with the credential-shaped part masked, and never the raw value

#### Scenario: The hold is added once
- **WHEN** the provenance check is applied twice to the same held conditional result, or the result already carries a gating warning
  that refuses override
- **THEN** no second `AI_ONLY_UNCORROBORATED` is added

#### Scenario: A create and a read on the same query are unchanged
- **WHEN** the AI answers the same query with `createIntent` or with a read operation, with any id
- **THEN** the result keeps `DOMAIN_AMBIGUITY_DIVERGENCE` as its overridable hold and gets no `AI_ONLY_UNCORROBORATED`

### Requirement: The spent-nonce store mode is explicit, and an incomplete configuration fails closed
The server SHALL choose where spent nonces are recorded from the setting `SPENT_NONCE_STORE`, whose value, with surrounding
whitespace ignored, is exactly `postgres` or `memory`:
- `postgres` SHALL select the audit Postgres store, shared by every replica;
- `memory` SHALL select the server process's own memory, whatever `POSTGRES_*` holds;
- any other non-empty value SHALL select no usable store: every real write SHALL be refused, as in the requirement
  "A store failure refuses the write and sends nothing", and the server SHALL log one error that states the allowed values.

When `SPENT_NONCE_STORE` is unset, empty or blank, the mode SHALL be derived from the Postgres settings `POSTGRES_HOST`,
`POSTGRES_PORT`, `POSTGRES_DB`, `POSTGRES_USER` and `POSTGRES_PASSWORD`: `postgres` when any of them is set, and `memory` when
none is. A setting that is empty or whitespace-only counts as not set.

Whenever the mode is `postgres` and any of the five settings is missing, empty or whitespace-only, the store SHALL refuse every spend and
every check, so every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE` and nothing is sent, and no token SHALL be
spent in memory. The server SHALL log one error naming the missing settings, and no value of any setting. Reads, dry runs
and previews that issue no token SHALL be unaffected.

The chart SHALL set `SPENT_NONCE_STORE` to `postgres` on the server container when it configures Postgres
(`postgres.enabled`, or `postgres.external.host`), and SHALL set nothing otherwise. Above one replica, the chart SHALL refuse
to render when `extraEnv` defines `SPENT_NONCE_STORE`. The deployment documentation SHALL state the modes and how the mode
is chosen.

#### Scenario: Only the password is set
- **WHEN** `SPENT_NONCE_STORE` is unset and `POSTGRES_PASSWORD` is the only `POSTGRES_*` setting, and a confirmed write is
  posted with a valid token
- **THEN** the call returns `status: "error"` with `SPENT_NONCE_STORE_UNAVAILABLE`, nothing is sent, and the token is not
  recorded as spent in memory

#### Scenario: A setting is whitespace-only
- **WHEN** `POSTGRES_HOST` holds only spaces and the other four settings are set, with `SPENT_NONCE_STORE` unset or `postgres`
- **THEN** it counts as missing: every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE` from a configuration error
  (not a connection attempt), and the error line names `POSTGRES_HOST` and no value

#### Scenario: Every setting is whitespace-only
- **WHEN** `SPENT_NONCE_STORE` is unset and every `POSTGRES_*` setting holds only whitespace
- **THEN** the mode is derived as `memory`, as when they are empty

#### Scenario: Only the database name is set
- **WHEN** `SPENT_NONCE_STORE` is unset and `POSTGRES_DB` is the only `POSTGRES_*` setting
- **THEN** the store refuses every spend and check, and the missing settings are logged by name

#### Scenario: The host is empty and the rest are set
- **WHEN** `POSTGRES_HOST` is empty and the other four settings are set, with `SPENT_NONCE_STORE` unset or `postgres`
- **THEN** every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`, and no per-process store is used

#### Scenario: The host is set and the rest are missing
- **WHEN** only `POSTGRES_HOST` is set
- **THEN** every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`

#### Scenario: Postgres mode with no settings
- **WHEN** `SPENT_NONCE_STORE` is `postgres` and no `POSTGRES_*` setting is set
- **THEN** every real write is refused, and no per-process store is used

#### Scenario: Nothing is set
- **WHEN** `SPENT_NONCE_STORE` and every `POSTGRES_*` setting are unset or empty
- **THEN** the store is the server process's memory, with one warning, as for any server without Postgres

#### Scenario: Memory is chosen explicitly
- **WHEN** `SPENT_NONCE_STORE` is `memory`, with no, a partial or a complete `POSTGRES_*` configuration
- **THEN** spent nonces are kept in memory, one warning names `SPENT_NONCE_STORE`, no database connection is made, and a
  replayed token gets `TOKEN_ALREADY_USED`

#### Scenario: Postgres mode, complete settings
- **WHEN** `SPENT_NONCE_STORE` is `postgres` and all five settings are set
- **THEN** the Postgres store is selected, and nothing connects until the store is used

#### Scenario: An unknown mode
- **WHEN** `SPENT_NONCE_STORE` is `redis`, `Postgres` or `MEMORY`
- **THEN** every real write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`, one error states the allowed values and does not
  repeat the value given, and no per-process store is used

#### Scenario: The chart configures Postgres
- **WHEN** the chart renders with the default values, or with `postgres.external.host`
- **THEN** the server container has `SPENT_NONCE_STORE` set to `postgres` once, beside `POSTGRES_HOST`

#### Scenario: The chart configures no Postgres
- **WHEN** the chart renders with `postgres.enabled=false` and no `postgres.external.host`
- **THEN** it sets no `SPENT_NONCE_STORE`, and `POSTGRES_*` given through `extraEnv` still selects the Postgres store

#### Scenario: extraEnv defines the mode above one replica
- **WHEN** `replicaCount` is above 1 and `extraEnv` defines `SPENT_NONCE_STORE` in any form
- **THEN** the render fails, naming the entry

### Requirement: A flood of bootstrap checks cannot take every spent-nonce connection
The Postgres spent-nonce store SHALL limit the check that runs before a bootstrap confirmation token is issued (`isVerdictSpent`): at most two checks (the pool size minus two, and at least one) SHALL hold a connection or wait for one at once, at most eight further checks SHALL wait for a turn under the store's end-to-end deadline, and any check beyond those SHALL be refused at once without touching the pool. A refused check SHALL be refused as any store failure at the check is: `status: "error"` with `SPENT_NONCE_STORE_UNAVAILABLE`, no token and no request, and the warn line SHALL carry `reason: "busy"`. A spend SHALL NOT pass through this limit, so a spend SHALL always find a connection that checks do not hold. A check SHALL keep its slot until its request for a connection has ended (its connection is given back, its request failed, or the pool's checkout timeout ended it), though it is answered at its own deadline, so the requests that checks leave in the pool's queue are bounded by the same limit; a connection served to a check after its deadline SHALL go back to the pool at once, unused. A check that waits for a slot past its deadline SHALL leave the queue and be refused as a deadline, and a slot SHALL NOT be lost for good to a pool that never settles a request. The in-memory store SHALL be unaffected.

#### Scenario: A flood of checks does not make a spend fail
- **WHEN** many callers post one ready verdict again and again without a token, and a caller confirms a write with a valid token meanwhile
- **THEN** the confirmed write is spent and sent within the store deadline, and some of the flooding checks are refused with `SPENT_NONCE_STORE_UNAVAILABLE`

#### Scenario: A check over the limit is refused at once
- **WHEN** more checks arrive at one moment than the in-flight and waiting limits allow
- **THEN** each surplus check is refused at once, without waiting for a connection, with no token, and every other check is answered

#### Scenario: A flood of checks cannot queue for a held pool
- **WHEN** the pool's connections are all held by long statements and many callers keep posting one ready verdict without a token, each check reaching its deadline before the pool's checkout timeout
- **THEN** the pool never has more check requests waiting for a connection than the in-flight limit, and a spend made when the connections are given back is spent

#### Scenario: A stuck check frees its slot when its request ends
- **WHEN** checks wait for connections that are served late, and their deadline passes first
- **THEN** each is answered with the deadline error at its deadline and keeps its slot until its request has ended, a check that waits for a slot past its deadline rejects with the deadline error and leaves the queue, the connection served late goes back to the pool unused, and checks made afterwards are answered
