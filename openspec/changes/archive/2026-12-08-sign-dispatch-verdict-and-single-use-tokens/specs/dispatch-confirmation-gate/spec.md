## REMOVED Requirements

### Requirement: A real write executes the request its confirmation token signed
**Reason**: Its scenario "A token issued before this change still dispatches" is no longer true: tokens now carry an issue time and a nonce, and a token in the old format is refused (issue #237 Phase 2).

**Migration**: Replaced by "A real write executes the request its current confirmation token signed", which keeps every other rule and scenario and refuses an old-format token with `INVALID_TOKEN`. Callers resolve the intent again.

## RENAMED Requirements

- FROM: `### Requirement: Dry-run, override and readiness behaviour are unchanged`
- TO: `### Requirement: Dry-run is unchanged, and readiness and override follow the signed verdict`

## MODIFIED Requirements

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
another request. A dispatch of a catalogue `read` operation SHALL still need no token, still be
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

## ADDED Requirements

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
and the check cannot disagree.

Override SHALL be allowed only for:
- `LOCATION_NOT_GROUNDED`, `LOCATION_DIVERGENCE`, `TARGETS_DIVERGENCE`, `CONSTRAINTS_DIVERGENCE`, `PREFERENCE_DIVERGENCE` and
  `DOMAIN_AMBIGUITY_DIVERGENCE`;
- `OPERATION_DIVERGENCE` when the deterministic operation was missing or `unknown`;
- `OPERATION_INFERRED`, an operation whose `reason` is not `defined`.

Override SHALL be refused for:
- `AI_ONLY_UNCORROBORATED`;
- `OPERATION_DIVERGENCE` against a concrete deterministic operation;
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
- **THEN** its warning offers `override:true` exactly when `dispatchIntent` accepts an override for that result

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
