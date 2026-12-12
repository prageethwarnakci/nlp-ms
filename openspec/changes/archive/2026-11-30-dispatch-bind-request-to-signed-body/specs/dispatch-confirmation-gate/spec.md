## MODIFIED Requirements

### Requirement: Dry-run, override and readiness behaviour are unchanged
Deriving the confirmation requirement from the catalogue, and binding the executed
request to the signed confirmation body, SHALL NOT change how `dryRun`, `override` or
the readiness flag behave. A dry-run SHALL still skip token verification and send no
request, and SHALL still preview the request of the posted operation. `override:true`
SHALL still be rejected for an unresolvable (confidence 0.0) or ambiguous operation and
SHALL still only bypass the readiness check. A result that is not dispatch-ready SHALL
still be refused with `DISPATCH_NOT_READY` when `override` is not set. A dispatch of a
catalogue `read` operation SHALL still need no token, still be built from the posted
operation, and carry nothing to bind.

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

#### Scenario: The override handshake sends the same request as a ready result
- **WHEN** a write is dispatched with `override:true` on a not-ready result, first
  without a token and then with the confirmation token the first call returned
- **THEN** the second call sends the same requests as the dispatch of the same
  operation, target and body from a ready result that carries a token

#### Scenario: A read is the request of the posted operation
- **WHEN** a dispatch names a catalogue `read` operation, with or without a
  confirmation body or token in the result
- **THEN** the result is the GET built from the posted operation, no token is
  demanded or verified, and nothing is bound

## ADDED Requirements

### Requirement: A real write executes the request its confirmation token signed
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
SHALL still be refused with `INVALID_TOKEN` before any of this, and the signed text,
including the order of its keys, is unchanged.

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
- **THEN** the message contains `differs in: path, requestBody, target` (the path
  changes with the target), contains no value from the result or the token, one
  structured warning is logged with the request identifier and those part names only,
  and no request is sent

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
- **THEN** the requests sent to IC-MS or ID-MS (method, URL, headers and body, including
  the ETag read and `If-Match` of a conditional or destructive operation) and the
  `request` on the result are the same as they were before this change

#### Scenario: A token issued before this change still dispatches
- **WHEN** a real dispatch carries a confirmation body and token issued before this
  change for a create, a conditional or a destructive operation whose target names its
  id under the label the path expects
- **THEN** the token verifies and the request described by that body is sent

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
