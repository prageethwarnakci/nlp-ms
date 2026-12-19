# dispatch-override-audit Specification

## Purpose
Makes an accepted `override:true` on `dispatchIntent` visible after the fact: the dispatch audit
row and one structured log line say that an override was accepted, what readiness the caller
posted, which target and path the request named, and whether the class the caller supplied
disagreed with the operation catalogue. It records; it does not restrict. Which overrides are
accepted, and what is sent, are specified by `dispatch-confirmation-gate` and, for the caller's role in per-caller mode, by
`dispatch-override-authorization`; they are unchanged here.

## Requirements

### Requirement: Every dispatch audit row says whether an override was accepted
The audit row that `dispatchIntent` writes for a call, whatever its outcome (`dispatched`,
`needs_confirmation`, `rejected`, `error`, `dry_run`, `needs_renegotiation`), SHALL carry
`override_accepted`. It SHALL be `true` when the caller posted `override: true` and the call
passed every check that rejects an override: in per-caller mode the check of the caller's role (capability
`dispatch-override-authorization`; the scenarios of this capability are of a caller it does not refuse), the checks for an unresolvable operation
(confidence 0.0 or missing) and an ambiguous one (it has candidates), and the check that the
posted result carries a valid dispatch verdict whose holds all allow an override. It SHALL be
`false` in every other case, including a call with no `override`, a call with `override: false`,
and a call whose override was rejected with `OVERRIDE_NOT_ALLOWED`. It states that the override
gate was passed, not that the override changed the outcome: an accepted override on a result whose
verdict was already ready is recorded as accepted, and the posted readiness (next requirement) is
what tells the two apart. A row written before this requirement existed SHALL read `NULL`, never
`false`, so that a query can tell "no override" from "not recorded".

#### Scenario: An override bootstraps a token for a withheld result
- **WHEN** a caller posts a result whose verdict is not ready and allows an override, with
  `dispatch.ready: false`, `override: true` and no confirmation token, and the call returns
  `needs_confirmation`
- **THEN** the call's row has `override_accepted: true`, `posted_dispatch_ready: false` and
  `outcome: needs_confirmation`

#### Scenario: The confirmed call is recorded as an override too
- **WHEN** the caller posts the same result with `override: true` and the token that call returned,
  and the request is dispatched
- **THEN** that call's row has `override_accepted: true` and `outcome: dispatched`, and the
  earlier row is not altered, so the two calls leave two rows

#### Scenario: No override
- **WHEN** a dispatch-ready result is dispatched with its own token and no `override`
- **THEN** the row has `override_accepted: false`

#### Scenario: A rejected override is not an accepted one
- **WHEN** a caller posts `override: true` for a result whose operation confidence is `0` (or
  missing), whose `operation.candidates` is non-empty, whose verdict is missing, invalid, expired or
  does not match the posted request, or whose verdict has a hold that refuses an override
- **THEN** the call returns `OVERRIDE_NOT_ALLOWED` and the row has `override_accepted: false` and
  `outcome: rejected`

#### Scenario: An override on a result that was already ready
- **WHEN** a caller posts `override: true` for a result whose verdict is ready, with
  `dispatch.ready: true`
- **THEN** the row has `override_accepted: true` and `posted_dispatch_ready: true`

#### Scenario: A dry run with an override
- **WHEN** a caller posts `override: true` with `dryRun: true` for a result for a write operation
  that passes the override checks
- **THEN** the row has `override_accepted: true` and `outcome: dry_run`
- **AND** for a read operation the row has `override_accepted: true` too, and its `outcome` is
  whatever a dry run of a read returns today (`dry_run`, as for every dry run since GitHub issue
  #285: a read has no confirmation step and nothing is sent in a dry run)

#### Scenario: A row from before the change
- **WHEN** a dispatch row was written before the audit table carried `override_accepted`
- **THEN** the audit query returns `override_accepted: null` for it

### Requirement: The audit row records the posted readiness, the target and the request path
Every dispatch audit row SHALL also carry `posted_dispatch_ready`, `target_id` and
`request_path`, each `NULL` when the fact does not exist for that call.
`posted_dispatch_ready` SHALL be the `dispatch.ready` value the caller posted, read the way the
dispatch gate reads it (by truthiness, so a posted `"true"` is `true`), and `NULL` when the posted
result carried none. `posted_dispatch_ready` and `target_id` describe the posted input only, so
every row carries them, including one for a call that was rejected or failed before the override
checks were reached. `target_id` SHALL be the id the posted operation's
target names (the first of `id`, `draftId`, `intentId` and `specId` that it carries), and `NULL`
when it names none. `request_path` SHALL be the path of the request that was built for the call:
for a confirmed write, the path of the request that was sent, which is built from the signed body
and not from anything else the caller posted; for a `needs_confirmation` preview or a dry run, the
path of the preview request; and `NULL` when no request was built (a rejection or an error before
one) or when the built path is not a string. A preview for a result the caller posted with
`dispatch.ready: true` is built from the posted confirmation body, which nothing has verified, so
on such a row `request_path` is what the caller posted and not a path the service chose. A text
value that contains a NUL character SHALL be stored with each NUL replaced by U+FFFD (a database
cannot store NUL in text, and the row, and the warn entry that does not depend on it, must still be
written). These fields describe the call; they do not decide it.

#### Scenario: A forged readiness is recorded as posted
- **WHEN** a caller posts a result with `dispatch.ready: true` that `resolveIntent` did not
  produce
- **THEN** the row has `posted_dispatch_ready: true`, whatever the call's outcome

#### Scenario: A readiness the caller did not post
- **WHEN** the posted result carries no `dispatch` object
- **THEN** the row has `posted_dispatch_ready: null`

#### Scenario: The target and path of an overridden delete
- **WHEN** an override is accepted for a `deleteIntent` result whose target is `victim-123`
- **THEN** the row has `target_id: victim-123` and `request_path` equal to the intent
  resource path for `victim-123` (`/intentManagement/v5/intent/victim-123`)

#### Scenario: A call that built no request
- **WHEN** a call is rejected before a request is built (for example `OVERRIDE_NOT_ALLOWED` or
  `INVALID_TOKEN`)
- **THEN** the row has `request_path: null`

#### Scenario: A NUL in the posted target id
- **WHEN** an override is accepted for a result whose target id contains a NUL character
- **THEN** the audit row is still written, with `target_id` and `request_path` holding U+FFFD in
  place of the NUL, and the `warn` entry is written as for any accepted override

#### Scenario: A preview built from a posted confirmation body
- **WHEN** a caller posts `dispatch: { ready: true, confirmationBody }` with no token, and the call
  returns a `needs_confirmation` preview built from that body
- **THEN** `request_path` is the path of the posted confirmation body when that path is a string,
  and `NULL` when it is not

#### Scenario: A rejected override still records what was posted
- **WHEN** a caller posts `override: true` with `dispatch.ready: false` and a target `victim-123`
  for a result whose operation confidence is `0`, and the call returns `OVERRIDE_NOT_ALLOWED`
- **THEN** the row has `posted_dispatch_ready: false` and `target_id: victim-123`, alongside
  `override_accepted: false` and `request_path: null`

### Requirement: A disagreement between the supplied and the catalogue class is stored in the audit row
When the `operationClass` a posted result carries differs from the safety class the operation
catalogue assigns to its operation, the audit row SHALL carry `operation_class_mismatch` as an
object with the two classes, `supplied` and `catalogue`. `catalogue` is the catalogue's class.
`supplied` is one of the recognised classes when the result carried one of them, `invalid` when it
carried any other value of any type, and `absent` when it carried none; the raw supplied value
SHALL NOT be stored. The field SHALL be `NULL` when the classes agree, when the operation is
not in the catalogue, and when the catalogue could not be read at the moment the row was written
(see "An unreadable catalogue at audit time leaves the audit write and the result intact"). It describes the posted result, so it is recorded on every row, whether or not
the call got as far as the check that logs the disagreement (a call refused earlier, as not ready or
for an override that is not allowed, records it too). The catalogue's class still decides everything,
as before.

#### Scenario: A write labelled as a read
- **WHEN** a result for `deleteIntent` carries `operationClass: "read"`
- **THEN** the row has `operation_class_mismatch: {"supplied": "read", "catalogue": "destructive"}`

#### Scenario: A free-text label is never stored
- **WHEN** a result carries an `operationClass` that is not a recognised class, such as a long
  string
- **THEN** the row has `operation_class_mismatch.supplied: "invalid"` and no character of that
  string appears in the row

#### Scenario: A missing label
- **WHEN** a result for a catalogued operation carries no `operationClass`
- **THEN** the row has `operation_class_mismatch.supplied: "absent"`

#### Scenario: A mismatch on a call that was refused first
- **WHEN** a result for `deleteIntent` carries `operationClass: "read"` and `dispatch.ready: false`,
  and is dispatched without `override`, so the call returns `DISPATCH_NOT_READY`
- **THEN** the row has `operation_class_mismatch: {"supplied": "read", "catalogue": "destructive"}`
  and `override_accepted: false`

#### Scenario: Agreement
- **WHEN** the supplied class equals the catalogue's class
- **THEN** the row has `operation_class_mismatch: null`

### Requirement: An unreadable catalogue at audit time leaves the audit write and the result intact
Building the audit row reads the operation catalogue twice, after the call has produced its result:
once for `target_service` and once for `operation_class_mismatch`. The catalogue is loaded the first
time it is needed and throws when its file is missing or invalid, so either read can throw. When a
read throws, `dispatchIntent` SHALL log the exception on an error line, `Dispatch audit could not
read the operation catalogue`, with the call's `requestId` and `auditField` (the column the read
feeds) and the exception's text in bounded form with credential shapes redacted, SHALL record `NULL`
for that column, SHALL still make the call's audit write, as it does for every call, and SHALL
return the result the call had already produced. The catalogue failure never prevents the write; the
write itself stays fail-open, as before: the row exists once that write succeeds, and a write that
fails or exceeds its deadline is only logged, as before, and changes nothing in the call's result.
The two reads fail independently: a column whose read succeeded keeps its value. The exception's
text SHALL NOT reach the caller or the row, and the call SHALL NOT be turned into the generic answer
of the MCP and REST backstops (GitHub issue #399). The redaction in the log is best effort, as it is
for every other unexpected error: it recognises common credential shapes, not every one.

#### Scenario: Both reads fail after the call
- **WHEN** a dispatch completes and the catalogue read for `target_service` and the one for
  `operation_class_mismatch` both throw
- **THEN** the audit write is made with `target_service: null` and `operation_class_mismatch:
  null` (the row exists once that write succeeds), the call's own result is returned as it
  would be with a readable catalogue, and each failed read is logged with the row's `requestId` and
  its `auditField`

#### Scenario: Only one read fails
- **WHEN** only the `target_service` read throws, for a result whose `operationClass` the catalogue
  contradicts
- **THEN** `target_service` is `NULL` and `operation_class_mismatch` still holds the mismatch

#### Scenario: The exception's text stays out of the answer and the row
- **WHEN** a read throws an error whose text carries an internal detail and a credential in a shape
  the redaction recognises (the password of a URL's user info)
- **THEN** neither appears in the returned result or in the row, and the log line carries the detail
  with that credential redacted

### Requirement: An accepted override is logged once at warn level
When a call passes the override checks, `dispatchIntent` SHALL write exactly one structured log
entry at `warn` level for that call. The entry SHALL carry the dispatch call's request
identifier, the originating resolve request identifier (when the posted result carries one), the
operation name (a string of at most 128 characters, or `invalid` when the posted operation is not a
string), the target id (when there is one), the posted readiness, whether the override
bypassed the readiness check (it did when the posted readiness was not `true` and the call was
not a dry run), and whether the call was a dry run. A rejected override SHALL NOT produce this
entry (its rejection entry is unchanged), and a call with no override SHALL NOT produce it. The
entry is written whether or not the audit write succeeds, so that an override stays visible when
the audit store is unavailable.

#### Scenario: An accepted override
- **WHEN** a call is accepted with `override: true` on a result with `dispatch.ready: false`
- **THEN** exactly one `warn` entry for that call says an override was accepted, with
  `bypassedReadinessGate: true`

#### Scenario: An override on a result that was already ready
- **WHEN** a call is accepted with `override: true` on a result with `dispatch.ready: true`
- **THEN** one `warn` entry is written with `bypassedReadinessGate: false`

#### Scenario: No override, or a rejected one
- **WHEN** a call carries no override, or its override is rejected with `OVERRIDE_NOT_ALLOWED`
- **THEN** no entry that says an override was accepted is written

#### Scenario: The audit store is down
- **WHEN** the audit write fails (the existing fail-open behaviour) for a call whose override was
  accepted
- **THEN** the `warn` entry is still written and the dispatch result is unchanged

### Requirement: The audit row and the log never contain a secret or the request content
Neither the audit row nor any log entry this capability adds SHALL contain a confirmation token,
the service bearer token or any `Authorization` value, the posted or confirmed request body, or the
raw `operationClass` the caller supplied. The row stores names, ids, a path and booleans only. The
existing rule that the row stores no request is unchanged.

#### Scenario: Canaries stay out
- **WHEN** an override is accepted on a call whose posted `requestBody`, confirmation body and
  `confirmationToken` contain distinctive marker strings, and whose service bearer token is a
  marker string
- **THEN** no marker string appears in the audit row or in any log entry of that call

### Requirement: The new fields are readable through the existing audit query
`GET /api/v1/nlp/audit/dispatches` and the dispatches of
`GET /api/v1/nlp/audit/resolutions/:requestId` SHALL return `override_accepted`,
`posted_dispatch_ready`, `target_id`, `request_path` and `operation_class_mismatch` for every row,
`null` where the row has no value. The query's parameters, its filters, its pagination and its
response schema are unchanged: no parameter selects on the new fields.

#### Scenario: An overridden dispatch is visible in the audit query
- **WHEN** an override is accepted for a posted result whose `requestId` is `R`, and a client
  queries `GET /api/v1/nlp/audit/dispatches?resolutionRequestId=R`
- **THEN** the returned row has `override_accepted: true`, `posted_dispatch_ready: false`,
  the operation, `target_id` and `outcome: needs_confirmation`

#### Scenario: An ordinary dispatch in the same query
- **WHEN** a dispatch without an override is queried the same way
- **THEN** its row has `override_accepted: false`

### Requirement: Recording an override does not decide which overrides are accepted
Writing the new audit fields and the log entry SHALL NOT change which overrides are accepted, which
request is built or sent, the token, the status or any other field of the result the caller
receives, or the MCP and REST input and output shapes. Which overrides are accepted is decided by
`dispatch-confirmation-gate`: a result held with `AI_ONLY_UNCORROBORATED`, or with
`OPERATION_DIVERGENCE` against a concrete deterministic operation, is refused, and a result held
only by a hold that allows an override is accepted and dispatched on the confirmed second call, unless the role check of
`dispatch-override-authorization` refuses the caller.

#### Scenario: An override of an uncorroborated AI-only delete is refused
- **WHEN** a caller dispatches a result held with `AI_ONLY_UNCORROBORATED` with `override: true`,
  then again with any token
- **THEN** both calls return `OVERRIDE_NOT_ALLOWED`, no token is issued, nothing is sent, and both
  rows have `override_accepted: false`

### Requirement: Each refusal of a verdict, a hold or a token leaves its own audit row
A call refused because of its dispatch verdict, a hold that refuses an override, or its
confirmation token SHALL write the call's audit row, like every other call. The row SHALL have:
- `outcome` set to the refusal's status (`rejected` or `error`);
- `error_detail` set to its code (`DISPATCH_NOT_READY`, `CONFIRMATION_MISMATCH`,
  `OVERRIDE_NOT_ALLOWED`, `INVALID_TOKEN`, `TOKEN_EXPIRED` or `TOKEN_ALREADY_USED`) and its message;
- `override_accepted: false` for every override refusal;
- `request_path: null` when no request was built.

Neither the row nor any log line of the refusal SHALL contain the verdict string, a token, the
request body or the confirmation body. No column is added for these refusals.

#### Scenario: A forged ready result
- **WHEN** a hand-built `deleteIntent` result with `dispatch.ready: true` and no verdict is
  dispatched with a token it minted
- **THEN** the row has `outcome: error`, `error_detail.code: DISPATCH_NOT_READY`,
  `posted_dispatch_ready: true`, `override_accepted: false` and `request_path: null`

#### Scenario: A refused override
- **WHEN** a result held with `AI_ONLY_UNCORROBORATED` is dispatched with `override: true`
- **THEN** the row has `outcome: rejected`, `error_detail.code: OVERRIDE_NOT_ALLOWED`,
  `override_accepted: false`, the posted `target_id` and `request_path: null`

#### Scenario: A replayed token
- **WHEN** a spent token is posted again
- **THEN** that call's row has `outcome: rejected` and `error_detail.code: TOKEN_ALREADY_USED`,
  and the row of the call that spent it has `outcome: dispatched`
