## MODIFIED Requirements

### Requirement: Dry-run, override and readiness behaviour are unchanged
Deriving the confirmation requirement from the catalogue, and binding the executed
request to the signed confirmation body, SHALL NOT change how `dryRun`, `override` or
the readiness flag behave. A dry-run SHALL still skip token verification and send no
request, and SHALL still preview the request of the posted operation, which like every
returned request carries no `Authorization` header. `override:true`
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
- **THEN** the requests sent to IC-MS or ID-MS (method, URL, headers, including
  `Authorization`, and body, including the ETag read and `If-Match` of a conditional or
  destructive operation) are the same as they were before this change, and the `request`
  on the result is the same as it was before this change except that it carries no
  `Authorization` header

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

## ADDED Requirements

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
