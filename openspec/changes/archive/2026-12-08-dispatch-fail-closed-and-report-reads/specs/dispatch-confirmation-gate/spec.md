## ADDED Requirements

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

## MODIFIED Requirements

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

## REMOVED Requirements

### Requirement: The id-required renegotiation reads the target id the way the dispatcher does
**Reason**: Its scenario "An MCP caller cannot post `target.id` back" records the limitation decision 2 of issue #328 removes:
the MCP input schema now keeps `target.id`. Scenario titles cannot be changed through a MODIFIED delta, so the requirement is
replaced by "The id-required renegotiation asks for every id the path takes, read the way the dispatcher reads it", which keeps
every other scenario (including the draft scenarios of change `one-target-id-rule-and-no-ai-location-check`), replaces that one
with "An MCP caller can post `target.id` back", and adds the report reads.
**Migration**: See the ADDED requirement above. Behaviour for every operation whose path has one placeholder is unchanged.
